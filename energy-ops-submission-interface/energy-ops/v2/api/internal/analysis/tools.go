package analysis

import (
	"context"
	"errors"
	"time"

	"energyops/internal/access"
	"energyops/internal/inventory"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var (
	ErrParameters = errors.New("Проверьте выбранный объект, период и параметры расчёта.")
	ErrIncomplete = errors.New("Для расчёта недостаточно полных замеров или сопоставимых отделений.")
)

type MonthlyContext struct {
	Month    string `json:"month"`
	HDD      *int   `json:"hdd"`
	Visitors *int   `json:"visitors"`
	Source   string `json:"source"`
}

func LoadContext(ctx context.Context, db *pgxpool.Pool, a access.Account, id int64) ([]MonthlyContext, error) {
	rows, err := db.Query(ctx, `
		SELECT to_char(c.month,'YYYY-MM'),c.heating_degree_days,c.visitors,c.visitor_source
		FROM branches b JOIN monthly_context c ON c.branch_id=b.id WHERE `+inventory.Scope+` AND b.id=$3
		ORDER BY c.month DESC LIMIT 120
	`, a.RegionID, a.BranchID, id)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (MonthlyContext, error) {
		var c MonthlyContext
		err := row.Scan(&c.Month, &c.HDD, &c.Visitors, &c.Source)
		return c, err
	})
}

func SaveContext(ctx context.Context, db *pgxpool.Pool, a access.Account, id int64, c MonthlyContext) error {
	month, err := time.Parse("2006-01", c.Month)
	if err != nil || month.Year() < 2000 || month.Year() > 2100 ||
		c.HDD != nil && (*c.HDD < 0 || *c.HDD > 4000) || c.Visitors != nil && (*c.Visitors < 0 || *c.Visitors > 10_000_000) ||
		(c.Source != "visitors" && c.Source != "operations") {
		return ErrParameters
	}
	tag, err := db.Exec(ctx, `INSERT INTO monthly_context(branch_id,month,heating_degree_days,visitors,visitor_source)
		SELECT b.id,$4,$5,$6,$7 FROM branches b WHERE `+inventory.Scope+` AND b.id=$3
		ON CONFLICT(branch_id,month) DO UPDATE SET heating_degree_days=excluded.heating_degree_days,
			visitors=excluded.visitors,visitor_source=excluded.visitor_source`, a.RegionID, a.BranchID, id, month, c.HDD, c.Visitors, c.Source)
	if err == nil && tag.RowsAffected() == 0 {
		return pgx.ErrNoRows
	}
	return err
}

func FindSite(summary Summary, id int64) (Site, error) {
	for _, site := range summary.Sites {
		if site.BranchID == id {
			return site, nil
		}
	}
	return Site{}, pgx.ErrNoRows
}

type Forecast struct {
	Baseline  float64  `json:"baseline"`
	Scenario  float64  `json:"scenario"`
	Savings   *float64 `json:"savings"`
	Reference string   `json:"reference"`
	Unit      string   `json:"unit"`
}

func ForecastFor(ctx context.Context, db *pgxpool.Pool, a access.Account, id int64, month time.Time, resource string, hdd, reduction float64) (Forecast, error) {
	reference := month.AddDate(-1, 0, 0)
	old, err := Build(ctx, db, a, reference, resource, 0)
	if err != nil {
		return Forecast{}, err
	}
	site, err := FindSite(old, id)
	if err != nil {
		return Forecast{}, err
	}
	if site.Actual == nil || (resource == "heat" && (site.HDD == nil || *site.HDD < 30)) {
		return Forecast{}, ErrIncomplete
	}
	result := Forecast{Baseline: *site.Actual, Reference: old.Month, Unit: old.Unit}
	if resource == "heat" {
		result.Baseline *= hdd / float64(*site.HDD)
	}
	result.Scenario = result.Baseline * (1 - reduction/100)
	var rate *int64
	err = db.QueryRow(ctx, `
		SELECT (SELECT t.kopecks FROM tariffs t WHERE t.region_id=b.region_id AND t.resource_code=$4
			AND t.starts<$5 ORDER BY t.starts DESC LIMIT 1)
		FROM branches b WHERE `+inventory.Scope+` AND b.id=$3
	`, a.RegionID, a.BranchID, id, resource, month.AddDate(0, 1, 0)).Scan(&rate)
	if err != nil {
		return Forecast{}, err
	}
	if rate != nil {
		savings := (result.Baseline - result.Scenario) * float64(*rate) / 100
		result.Savings = &savings
	}
	return result, nil
}

type Effects struct {
	Periods [2]EffectPeriod `json:"periods"`
	Change  float64         `json:"change"`
}

type EffectPeriod struct {
	Months   int     `json:"months"`
	Actual   float64 `json:"actual"`
	Baseline float64 `json:"baseline"`
}

func HeatEffect(ctx context.Context, db *pgxpool.Pool, a access.Account, id int64, before, after time.Time, months int) (Effects, error) {
	result := Effects{}
	for i, start := range []time.Time{before, after} {
		for n := range months {
			summary, err := Build(ctx, db, a, start.AddDate(0, n, 0), "heat", 0)
			if err != nil {
				return Effects{}, err
			}
			site, err := FindSite(summary, id)
			if err != nil {
				return Effects{}, err
			}
			if site.Actual == nil || site.Baseline == nil || *site.Baseline <= 0 {
				continue
			}
			result.Periods[i].Months++
			result.Periods[i].Actual += *site.Actual
			result.Periods[i].Baseline += *site.Baseline
		}
		if result.Periods[i].Months < 3 {
			return Effects{}, ErrIncomplete
		}
	}
	x, y := result.Periods[0], result.Periods[1]
	result.Change = (y.Actual/y.Baseline - x.Actual/x.Baseline) * 100
	return result, nil
}
