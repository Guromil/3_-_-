package httpapi

import (
	"bytes"
	"errors"
	"io"
	"net/http"
	"strconv"
	"time"

	"energyops/internal/access"
	"energyops/internal/exchange"
	"energyops/internal/inventory"
	"energyops/internal/metering"
	"energyops/internal/operations"
)

func (s Server) importReadings(w http.ResponseWriter, r *http.Request, a access.Account) {
	if !allowed(w, a.CanWriteReadings()) {
		return
	}
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, exchange.MaxBytes))
	var oversized *http.MaxBytesError
	if errors.As(err, &oversized) {
		problem(w, 413, "file-size", "Допустимый размер файла — до 2 МБ.")
		return
	}
	if failure(w, r, err) {
		return
	}
	rows, err := exchange.Parse(r.URL.Query().Get("filename"), raw)
	if err != nil {
		problem(w, 400, "invalid-file", err.Error())
		return
	}
	result, err := metering.Import(r.Context(), s.DB, a, rows, r.URL.Query().Get("commit") == "1")
	if !failure(w, r, err) {
		send(w, 200, result)
	}
}

func intervalFilter(r *http.Request, limit int) (metering.Filter, bool) {
	q := r.URL.Query()
	filter := metering.Filter{Resource: q.Get("resource"), From: q.Get("from"), To: q.Get("to"), Limit: limit}
	for key, target := range map[string]*int64{"branch": &filter.Branch, "region": &filter.Region, "meter": &filter.Meter} {
		if q.Get(key) == "" {
			continue
		}
		n, err := strconv.ParseInt(q.Get(key), 10, 64)
		if err != nil || n < 1 {
			return filter, false
		}
		*target = n
	}
	for _, input := range []string{filter.From, filter.To} {
		if input == "" {
			continue
		}
		day, err := time.Parse(time.DateOnly, input)
		if err != nil || day.Year() < 2000 || day.Year() > 2100 {
			return filter, false
		}
	}
	if filter.From != "" && filter.To != "" && filter.From > filter.To {
		return filter, false
	}
	return filter, true
}

func wholeIntervals(r *http.Request, filter *metering.Filter) {
	filter.WholeIntervals = r.URL.Query().Get("whole") == "1"
	if filter.WholeIntervals && filter.To != "" {
		to, _ := time.Parse(time.DateOnly, filter.To)
		filter.To = to.AddDate(0, 0, 1).Format(time.DateOnly)
	}
}

func (s Server) consumption(w http.ResponseWriter, r *http.Request, a access.Account) {
	filter, ok := intervalFilter(r, 500)
	if !ok {
		problem(w, 400, "invalid-filter", "Проверьте даты и фильтры расходов.")
		return
	}
	wholeIntervals(r, &filter)
	result, err := metering.Intervals(r.Context(), s.DB, a, filter)
	if !failure(w, r, err) {
		send(w, 200, result)
	}
}

func (s Server) exportReadings(w http.ResponseWriter, r *http.Request, a access.Account) {
	q := r.URL.Query()
	format, kind := q.Get("format"), q.Get("kind")
	if format != "csv" && format != "xlsx" {
		problem(w, 400, "invalid-format", "Выберите CSV или XLSX.")
		return
	}
	var rows [][]any
	switch kind {
	case "demo":
		if !allowed(w, s.Demo && a.CanWriteReadings()) {
			return
		}
		example, err := metering.DemoNovember(r.Context(), s.DB, a)
		if failure(w, r, err) {
			return
		}
		if len(example) == 0 {
			problem(w, 404, "example-empty", "Для ваших отделений нет демопримера.")
			return
		}
		rows = [][]any{{"meter", "day", "value"}}
		for _, item := range example {
			rows = append(rows, []any{item.MeterID, item.Day, numberCell(item.Value)})
		}
	case "template":
		rows = [][]any{{"meter", "day", "value"}}
	case "meters":
		meters, err := inventory.Meters(r.Context(), s.DB, a)
		if failure(w, r, err) {
			return
		}
		rows = [][]any{{"meter", "ОПС", "Счётчик", "Единица"}}
		for _, item := range meters {
			rows = append(rows, []any{item.ID, item.Branch, item.Label, item.Unit})
		}
	case "", "consumption":
		filter, ok := intervalFilter(r, 20001)
		if !ok {
			problem(w, 400, "invalid-filter", "Проверьте даты и фильтры расходов.")
			return
		}
		wholeIntervals(r, &filter)
		intervals, err := metering.Intervals(r.Context(), s.DB, a, filter)
		if failure(w, r, err) {
			return
		}
		if len(intervals) > 20000 {
			problem(w, 400, "export-limit", "Сократите период выгрузки до 20 000 строк.")
			return
		}
		rows = [][]any{{"ОПС", "Регион", "Ресурс", "Счётчик", "Начало", "Конец", "Объём", "Единица", "Стоимость, ₽"}}
		for _, item := range intervals {
			var amount any
			if item.Amount != nil {
				amount = numberCell(*item.Amount)
			}
			rows = append(rows, []any{item.Branch, item.Region, item.Name, item.MeterID, item.From, item.To, numberCell(item.Volume), item.Unit, amount})
		}
	default:
		problem(w, 400, "invalid-export", "Выберите тип выгрузки.")
		return
	}
	var output bytes.Buffer
	if failure(w, r, exchange.Write(&output, format, rows)) {
		return
	}
	contentType := "text/csv; charset=utf-8"
	if format == "xlsx" {
		contentType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Disposition", "attachment; filename=energy."+format)
	_, _ = w.Write(output.Bytes())
}

func numberCell(decimal string) any {
	if len(decimal) <= 15 {
		if value, err := strconv.ParseFloat(decimal, 64); err == nil {
			return value
		}
	}
	return decimal
}

func (s Server) tariffs(w http.ResponseWriter, r *http.Request, a access.Account) {
	id, ok := planBranchID(w, r)
	if !ok {
		return
	}
	if r.Method == http.MethodGet {
		result, err := metering.Tariffs(r.Context(), s.DB, a, id)
		if !failure(w, r, err) {
			send(w, 200, result)
		}
		return
	}
	if !allowed(w, operations.CanManage(a)) {
		return
	}
	var tariff metering.Tariff
	if !decode(w, r, &tariff) {
		return
	}
	err := metering.SaveTariff(r.Context(), s.DB, a, id, tariff)
	switch {
	case errors.Is(err, metering.ErrInput):
		problem(w, 400, "invalid-tariff", "Проверьте дату, ресурс и значение тарифа.")
	case errors.Is(err, metering.ErrTariffConflict):
		problem(w, 409, "tariff-conflict", err.Error())
	case !failure(w, r, err):
		w.WriteHeader(http.StatusNoContent)
	}
}
