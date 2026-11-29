package analysis

import (
	"context"
	"strconv"
	"time"

	"energyops/internal/access"
	"energyops/internal/inventory"
	"energyops/internal/metering"
	"github.com/jackc/pgx/v5/pgxpool"
)

func Estimate(ctx context.Context, db *pgxpool.Pool, a access.Account, branch int64, resource string, month time.Time) (*float64, error) {
	end := month.AddDate(0, 1, 0)
	meters, err := inventory.Meters(ctx, db, a)
	if err != nil {
		return nil, err
	}
	byMeter := map[int64][]metering.Consumption{}
	for _, m := range meters {
		if m.BranchID == branch && m.Resource == resource {
			byMeter[m.ID] = nil
		}
	}
	if len(byMeter) == 0 {
		return nil, nil
	}
	rows, err := metering.Intervals(ctx, db, a, metering.Filter{Branch: branch, Resource: resource,
		From: month.AddDate(0, 0, 1).Format(time.DateOnly), To: end.AddDate(0, 0, 62).Format(time.DateOnly), Limit: 25000})
	if err != nil || len(rows) >= 25000 {
		return nil, err
	}
	for i := len(rows) - 1; i >= 0; i-- {
		if rows[i].From < end.Format(time.DateOnly) {
			byMeter[rows[i].MeterID] = append(byMeter[rows[i].MeterID], rows[i])
		}
	}
	var weather map[string]int
	if resource == "heat" {
		contexts, err := LoadContext(ctx, db, a, branch)
		if err != nil {
			return nil, err
		}
		weather = make(map[string]int, len(contexts))
		for _, c := range contexts {
			if c.HDD != nil {
				weather[c.Month] = *c.HDD
			}
		}
	}
	total := 0.
	for _, list := range byMeter {
		cursor := month
		for _, row := range list {
			from, _ := time.Parse(time.DateOnly, row.From)
			to, _ := time.Parse(time.DateOnly, row.To)
			left, right := maxTime(from, month), minTime(to, end)
			if !cursor.Equal(left) || !right.After(left) {
				return nil, nil
			}
			value, err := strconv.ParseFloat(row.Volume, 64)
			if err != nil {
				return nil, err
			}
			if !left.Equal(from) || !right.Equal(to) {
				if days(from, to) > 62 {
					return nil, nil
				}
				whole, wholeOK := weight(from, to, weather)
				part, partOK := weight(left, right, weather)
				if !wholeOK || !partOK || whole <= 0 {
					return nil, nil
				}
				value *= part / whole
			}
			total += value
			cursor = right
		}
		if !cursor.Equal(end) {
			return nil, nil
		}
	}
	return &total, nil
}

func weight(from, to time.Time, weather map[string]int) (float64, bool) {
	if weather == nil {
		return days(from, to), true
	}
	month := time.Date(from.Year(), from.Month(), 1, 0, 0, 0, 0, time.UTC)
	total := 0.
	for ; month.Before(to); month = month.AddDate(0, 1, 0) {
		hdd, ok := weather[month.Format("2006-01")]
		if !ok {
			return 0, false
		}
		next := month.AddDate(0, 1, 0)
		total += float64(hdd) * days(maxTime(from, month), minTime(to, next)) / days(month, next)
	}
	return total, true
}

func days(from, to time.Time) float64 { return to.Sub(from).Hours() / 24 }
func maxTime(a, b time.Time) time.Time {
	if a.After(b) {
		return a
	}
	return b
}
func minTime(a, b time.Time) time.Time {
	if a.Before(b) {
		return a
	}
	return b
}
