package httpapi

import (
	"errors"
	"math"
	"net/http"
	"strconv"
	"time"

	"energyops/internal/access"
	"energyops/internal/analysis"
	"energyops/internal/inventory"
	"energyops/internal/metering"
	"energyops/internal/operations"
)

func (s Server) analysisContext(w http.ResponseWriter, r *http.Request, a access.Account) {
	id, ok := planBranchID(w, r)
	if !ok {
		return
	}
	if r.Method == http.MethodGet {
		values, err := analysis.LoadContext(r.Context(), s.DB, a, id)
		if !failure(w, r, err) {
			send(w, 200, values)
		}
		return
	}
	if !allowed(w, operations.CanManage(a)) {
		return
	}
	var input analysis.MonthlyContext
	if !decode(w, r, &input) {
		return
	}
	err := analysis.SaveContext(r.Context(), s.DB, a, id, input)
	if !analysisFailure(w, r, err) {
		w.WriteHeader(204)
	}
}

func (s Server) analysisTools(w http.ResponseWriter, r *http.Request, a access.Account) {
	id, ok := planBranchID(w, r)
	if !ok {
		return
	}
	q := r.URL.Query()
	resource := q.Get("resource")
	if r.PathValue("tool") == "effect" {
		before, first := parseMonth(q.Get("before"))
		after, last := parseMonth(q.Get("after"))
		months, nErr := strconv.Atoi(q.Get("months"))
		if !first || !last || nErr != nil || months < 3 || months > 12 || before.AddDate(0, months, 0).After(after) {
			analysisFailure(w, r, analysis.ErrParameters)
			return
		}
		effect, err := analysis.HeatEffect(r.Context(), s.DB, a, id, before, after, months)
		if !analysisFailure(w, r, err) {
			send(w, 200, effect)
		}
		return
	}
	month, valid := parseMonth(q.Get("month"))
	if !valid || resource == "" {
		analysisFailure(w, r, analysis.ErrParameters)
		return
	}
	switch r.PathValue("tool") {
	case "detail":
		summary, err := analysis.BuildWithScope(r.Context(), s.DB, a, month, resource, 0, q.Get("scope") == "network")
		if analysisFailure(w, r, err) {
			return
		}
		site, err := analysis.FindSite(summary, id)
		if analysisFailure(w, r, err) {
			return
		}
		var estimate *float64
		if site.Actual == nil && site.Applicable {
			estimate, err = analysis.Estimate(r.Context(), s.DB, a, id, resource, month)
			if analysisFailure(w, r, err) {
				return
			}
		}
		send(w, 200, map[string]any{"site": site, "estimate": estimate, "unit": summary.Unit})
	case "forecast":
		hdd, hErr := strconv.ParseFloat(q.Get("hdd"), 64)
		reduction, rErr := strconv.ParseFloat(q.Get("reduction"), 64)
		if resource != "heat" {
			hdd, hErr = 0, nil
		}
		if hErr != nil || rErr != nil || math.IsNaN(hdd) || math.IsNaN(reduction) || hdd < 0 || hdd > 4000 || reduction < 0 || reduction > 100 {
			analysisFailure(w, r, analysis.ErrParameters)
			return
		}
		result, err := analysis.ForecastFor(r.Context(), s.DB, a, id, month, resource, hdd, reduction)
		if !analysisFailure(w, r, err) {
			send(w, 200, result)
		}
	case "assistant":
		if r.Method != http.MethodPost {
			w.WriteHeader(405)
			return
		}
		var input struct {
			Question string `json:"question"`
		}
		if !decode(w, r, &input) {
			return
		}
		summary, err := analysis.BuildWithScope(r.Context(), s.DB, a, month, resource, 0, q.Get("scope") == "network")
		if analysisFailure(w, r, err) {
			return
		}
		answer, err := analysis.Explain(r.Context(), summary, id, input.Question)
		if !analysisFailure(w, r, err) {
			send(w, 200, map[string]string{"answer": answer})
		}
	default:
		problem(w, 404, "analysis-tool", "Расчёт недоступен.")
	}
}

func parseMonth(value string) (time.Time, bool) {
	valueTime, err := time.Parse("2006-01", value)
	return valueTime, err == nil && valueTime.Year() >= 2000 && valueTime.Year() <= 2100
}

func analysisFailure(w http.ResponseWriter, r *http.Request, err error) bool {
	switch {
	case errors.Is(err, analysis.ErrParameters):
		problem(w, 400, "analysis-input", err.Error())
	case errors.Is(err, analysis.ErrIncomplete):
		problem(w, 422, "analysis-data", err.Error())
	default:
		return failure(w, r, err)
	}
	return true
}

func (s Server) comparePeriod(w http.ResponseWriter, r *http.Request, a access.Account) {
	id, valid := planBranchID(w, r)
	if !valid {
		return
	}
	filter, valid := intervalFilter(r, 0)
	if !valid || filter.Resource == "" || filter.From == "" || filter.To == "" {
		analysisFailure(w, r, analysis.ErrParameters)
		return
	}
	start, _ := time.Parse(time.DateOnly, filter.From)
	end, _ := time.Parse(time.DateOnly, filter.To)
	result, err := analysis.ComparePeriod(r.Context(), s.DB, a, id, filter.Resource, start, end.AddDate(0, 0, 1))
	if !analysisFailure(w, r, err) {
		send(w, 200, result)
	}
}

func (s Server) branchReport(w http.ResponseWriter, r *http.Request, a access.Account) {
	id, ok := planBranchID(w, r)
	if !ok {
		return
	}
	filter, ok := intervalFilter(r, 20001)
	if !ok || filter.From == "" || filter.To == "" {
		analysisFailure(w, r, analysis.ErrParameters)
		return
	}
	from, _ := time.Parse(time.DateOnly, filter.From)
	to, _ := time.Parse(time.DateOnly, filter.To)
	end := to.AddDate(0, 0, 1)
	if end.After(from.AddDate(10, 0, 0)) {
		problem(w, 400, "report-range", "Выберите период до десяти лет.")
		return
	}
	if _, err := inventory.ConditionsOf(r.Context(), s.DB, a, id); failure(w, r, err) {
		return
	}
	filter.Branch = id
	filter.To = end.Format(time.DateOnly)
	filter.WholeIntervals = true
	intervals, err := metering.Intervals(r.Context(), s.DB, a, filter)
	if failure(w, r, err) {
		return
	}
	if len(intervals) >= filter.Limit {
		problem(w, 400, "report-limit", "Сократите период отчёта.")
		return
	}
	resources := map[string]string{}
	for _, row := range intervals {
		resources[row.Resource] = row.Name
	}
	type recordedAlert struct {
		analysis.Alert
		Month    string `json:"month"`
		Resource string `json:"resource"`
		Unit     string `json:"unit"`
	}
	result := []recordedAlert{}
	checked := 0
	start := time.Date(from.Year(), from.Month(), 1, 0, 0, 0, 0, time.UTC)
	if start.Before(from) {
		start = start.AddDate(0, 1, 0)
	}
	for month := start; !month.AddDate(0, 1, 0).After(end); month = month.AddDate(0, 1, 0) {
		for resource, name := range resources {
			summary, err := analysis.Build(r.Context(), s.DB, a, month, resource, 0)
			if failure(w, r, err) {
				return
			}
			site, err := analysis.FindSite(summary, id)
			if err == nil && site.Baseline != nil {
				checked++
			}
			for _, alert := range summary.Alerts {
				if alert.BranchID == id {
					result = append(result, recordedAlert{Alert: alert, Month: summary.Month, Resource: name, Unit: summary.Unit})
				}
			}
		}
	}
	send(w, 200, map[string]any{"intervals": intervals, "alerts": result, "checked": checked})
}
