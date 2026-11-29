package assistant

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"energyops/internal/access"
	"energyops/internal/analysis"
	"energyops/internal/inventory"
	"energyops/internal/metering"
	"energyops/internal/operations"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var ErrQuestion = errors.New("Введите вопрос длиной до 600 символов.")

type Input struct {
	Question         string `json:"question"`
	PreviousQuestion string `json:"previousQuestion"`
	BranchID         int64  `json:"branchId"`
	Resource         string `json:"resource"`
	Month            string `json:"month"`
}

type Link struct {
	Label string `json:"label"`
	Path  string `json:"path"`
}

type Reply struct {
	Answer string `json:"answer"`
	Link   *Link  `json:"link,omitempty"`
}

type Intent struct {
	Action   string `json:"action"`
	Branch   string `json:"branch"`
	Resource string `json:"resource"`
	Month    string `json:"month"`
}

type Interpreter interface {
	Interpret(context.Context, string, string) (Intent, error)
}

type Service struct {
	DB    *pgxpool.Pool
	Model Interpreter
}

type guide struct {
	action, label, path, steps string
	manager                    bool
}

var guides = []guide{
	{"reading", "Показания", "/readings#new-reading", "Откройте «Ресурсы → Показания» и нажмите «Внести показание». Выберите счётчик, укажите дату и значение, затем сохраните запись.", false},
	{"exchange", "Импорт и выгрузка", "/exchange", "Откройте «Ресурсы → Импорт и выгрузка». Скачайте шаблон и список счётчиков, заполните файл и проверьте его перед записью. Выгрузка потребления доступна в этом же разделе.", false},
	{"consumption", "Потребление", "/consumption", "Откройте «Ресурсы → Потребление», выберите отделение, ресурс и даты. В таблице будут расход и начисления между показаниями.", false},
	{"registry", "Отделения", "/registry", "Откройте «Отделения», найдите объект по названию, коду или адресу и откройте карточку. План и ресурсы находятся на вкладках карточки.", false},
	{"create_branch", "Отделения", "/registry", "В разделе «Отделения» нажмите «Добавить отделение». Заполните карточку и выберите установленные счётчики.", true},
	{"calendar", "Работы", "/works", "Откройте «Работы» и выберите месяц или день. В журнале указаны исполнитель, срок и статус.", false},
	{"assign", "Работы", "/works", "Откройте «Работы» и нажмите «Назначить работу». Укажите отделение, работу, исполнителя и срок. Проверку расхода можно назначить из карточки сигнала на обзоре.", true},
	{"compare", "Сравнение", "/compare", "Откройте «Аналитика → Сравнение». Выберите ресурс, два отделения или два периода и проверьте покрытие показаниями.", false},
	{"analytics", "Аналитика", "/analytics", "Откройте «Аналитика → Отклонения». Выберите месяц и ресурс, затем откройте отделение, чтобы увидеть ориентир, аналоги и прогноз.", false},
	{"documents", "Документы", "/documents", "В разделе «Документы» выберите отделение. Там доступны файлы, отчёт и план помещения.", false},
	{"receipt", "Сверка квитанций", "/reconciliation", "Откройте «Документы → Сверка квитанций», выберите отделение и счётчик, загрузите фото или введите значения, затем запустите сверку.", false},
	{"settings", "Справочники и доступ", "/settings", "Откройте профиль и перейдите в «Справочники и доступ». Добавьте запись справочника, поле карточки или учётную запись.", false},
}

var monthPattern = regexp.MustCompile(`\b20[0-9]{2}-(?:0[1-9]|1[0-2])\b`)

func (s Service) Answer(ctx context.Context, actor access.Account, input Input) (Reply, error) {
	question := strings.TrimSpace(input.Question)
	if question == "" || utf8.RuneCountInString(question) > 600 || utf8.RuneCountInString(input.PreviousQuestion) > 600 {
		return Reply{}, ErrQuestion
	}
	intent := guess(question)
	if s.Model != nil {
		if parsed, err := s.Model.Interpret(ctx, question, input.PreviousQuestion); err == nil && parsed.Action != "" {
			intent = parsed
		}
	}
	for _, item := range guides {
		if item.action != intent.Action {
			continue
		}
		if item.manager && !operations.CanManage(actor) || item.action == "settings" && actor.Role != "admin" ||
			(item.action == "reading" || item.action == "receipt") && !actor.CanWriteReadings() {
			return Reply{Answer: "Эта операция недоступна вашей роли. Журналы и отчёты открываются в пределах вашей области доступа."}, nil
		}
		return Reply{item.steps, &Link{item.label, item.path}}, nil
	}
	switch intent.Action {
	case "branches":
		branches, err := inventory.SearchBranches(ctx, s.DB, actor, 0, "", "", 11, 0)
		if err != nil {
			return Reply{}, err
		}
		if len(branches) == 0 {
			return Reply{Answer: "В вашей области доступа пока нет отделений."}, nil
		}
		names := make([]string, 0, 10)
		for _, b := range branches[:min(len(branches), 10)] {
			names = append(names, b.Name)
		}
		answer := "Доступные отделения: " + strings.Join(names, ", ") + "."
		if len(branches) > 10 {
			answer += " Полный список открыт в реестре."
		}
		return Reply{answer, &Link{"Отделения", "/registry"}}, nil
	case "measure", "last_reading", "excess":
		return s.measure(ctx, actor, input, intent)
	default:
		return Reply{Answer: "Спросите, как внести показание, сравнить периоды или назначить работу. Для запроса о расходе укажите отделение, ресурс и месяц в формате ГГГГ-ММ."}, nil
	}
}

func guess(question string) Intent {
	q := strings.ToLower(question)
	have := func(parts ...string) bool {
		for _, part := range parts {
			if strings.Contains(q, part) {
				return true
			}
		}
		return false
	}
	result := Intent{Month: monthPattern.FindString(q)}
	navigation := have("как ", "где ", "куда ", "открыть")
	switch {
	case have("тепл", "отоплен"):
		result.Resource = "heat"
	case have("электр", "свет"):
		result.Resource = "electric"
	case have("вод"):
		result.Resource = "water"
	case have("газ"):
		result.Resource = "gas"
	}
	switch {
	case have("последн") && have("замер", "показан"):
		result.Action = "last_reading"
	case have("доступн", "какие") && have("отделени", "опс"):
		result.Action = "branches"
	case have("импорт", "экспорт", "выгруз", "xlsx", "csv", "шаблон"):
		result.Action = "exchange"
	case have("квитанц", "сверк"):
		result.Action = "receipt"
	case have("справочник", "пользовательское поле", "учётную запись"):
		result.Action = "settings"
	case have("сравн"):
		result.Action = "compare"
	case have("назнач", "запланир") && have("работ", "проверк"):
		result.Action = "assign"
	case have("календар", "работ", "поверк"):
		result.Action = "calendar"
	case have("добав", "созда") && have("отделени", "опс"):
		result.Action = "create_branch"
	case have("план помещен", "карточк", "реестр"):
		result.Action = "registry"
	case have("документ", "отчёт", "отчет"):
		result.Action = "documents"
	case (navigation || have("внести", "добав", "записа", "распозн")) && have("показан", "замер", "счётчик"):
		result.Action = "reading"
	case navigation && have("расход", "потреблен", "начислен"):
		result.Action = "consumption"
	case navigation && have("отклонен", "аномали", "экономи"):
		result.Action = "analytics"
	case have("перерасход", "аномали", "отклонен", "экономи", "почему"):
		result.Action = "excess"
	case have("расход", "потреблен", "начислен", "стоимост"):
		result.Action = "measure"
	}
	return result
}

func (s Service) resolveBranch(ctx context.Context, actor access.Account, input Input, name string) (int64, string, error) {
	var id int64
	var label string
	match := strings.TrimSpace(name)
	if match != "" {
		err := s.DB.QueryRow(ctx, `SELECT b.id,b.name FROM branches b WHERE `+inventory.Scope+`
			AND search_text($3)=ANY(ARRAY[search_text(b.name),search_text(b.code),search_text(regexp_replace(b.name,'^ОПС ',''))])
			ORDER BY b.id LIMIT 1`, actor.RegionID, actor.BranchID, match).Scan(&id, &label)
		return id, label, err
	}
	err := s.DB.QueryRow(ctx, `SELECT b.id,b.name FROM branches b WHERE `+inventory.Scope+`
		AND (strpos(search_text($3),search_text(b.code))>0 OR strpos(search_text($3),search_text(b.name))>0
			OR strpos(search_text($3),search_text(regexp_replace(b.name,'^ОПС ','')))>0)
		ORDER BY length(b.name) DESC,b.id LIMIT 1`, actor.RegionID, actor.BranchID, input.Question).Scan(&id, &label)
	if errors.Is(err, pgx.ErrNoRows) && input.BranchID > 0 && !strings.Contains(strings.ToLower(input.Question), "опс ") {
		err = s.DB.QueryRow(ctx, `SELECT b.id,b.name FROM branches b WHERE `+inventory.Scope+` AND b.id=$3`,
			actor.RegionID, actor.BranchID, input.BranchID).Scan(&id, &label)
	}
	return id, label, err
}

func (s Service) measure(ctx context.Context, actor access.Account, input Input, intent Intent) (Reply, error) {
	id, name, err := s.resolveBranch(ctx, actor, input, intent.Branch)
	if errors.Is(err, pgx.ErrNoRows) {
		return Reply{Answer: "Выберите доступное отделение в реестре или укажите его точное название либо код."}, nil
	}
	if err != nil {
		return Reply{}, err
	}
	resource := intent.Resource
	if resource == "" {
		resource = input.Resource
	}
	if intent.Action == "last_reading" {
		rows, err := metering.List(ctx, s.DB, actor, metering.Filter{Branch: id, Resource: resource, Limit: 1}, false)
		if err != nil {
			return Reply{}, err
		}
		if len(rows) == 0 {
			return Reply{Answer: "По выбранному отделению и ресурсу показаний нет."}, nil
		}
		item := rows[0]
		return Reply{fmt.Sprintf("%s. Последнее показание по счётчику «%s» за %s — %s %s.", name, item.Label, item.Day, item.Value, item.Unit),
			&Link{"Показания отделения", fmt.Sprintf("/readings?branch=%d", id)}}, nil
	}
	monthText := intent.Month
	if monthText == "" {
		monthText = input.Month
	}
	month, err := time.Parse("2006-01", monthText)
	var exists bool
	if qErr := s.DB.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM resources WHERE code=$1)", resource).Scan(&exists); qErr != nil {
		return Reply{}, qErr
	}
	if err != nil || month.Year() < 2000 || month.Year() > 2100 || !exists {
		return Reply{Answer: "Уточните ресурс и месяц в формате ГГГГ-ММ, например «тепло за 2026-10»."}, nil
	}
	summary, err := analysis.Build(ctx, s.DB, actor, month, resource, 0)
	if err != nil {
		return Reply{}, err
	}
	site, err := analysis.FindSite(summary, id)
	if err != nil {
		return Reply{}, err
	}
	link := &Link{"Ресурсы отделения", fmt.Sprintf("/registry/%d/resources?resource=%s&from=%s&to=%s", id, resource,
		month.Format(time.DateOnly), month.AddDate(0, 1, -1).Format(time.DateOnly))}
	if site.Actual == nil {
		return Reply{fmt.Sprintf("%s, %s. Для месячного итога нужны показания на обе границы месяца.", name, monthText), link}, nil
	}
	answer := fmt.Sprintf("%s, %s. Расход: %.3f %s.", name, monthText, *site.Actual, summary.Unit)
	if site.Cost != nil {
		answer += fmt.Sprintf(" Стоимость: %.2f ₽.", float64(*site.Cost)/100)
	}
	if intent.Action == "excess" {
		if site.Baseline == nil {
			answer += " Для сравнения нужны полные данные минимум по трём сопоставимым отделениям."
		} else {
			answer += fmt.Sprintf(" Ориентир: %.3f %s. Отклонение: %+.1f%%.", *site.Baseline, summary.Unit, *site.Deviation)
			for _, alert := range summary.Alerts {
				if alert.BranchID == id && alert.SavingsKopecks != nil {
					answer += fmt.Sprintf(" Сценарная экономия при устранении 35%% превышения: %.2f ₽.", float64(*alert.SavingsKopecks)/100)
				}
			}
		}
	}
	return Reply{answer, link}, nil
}
