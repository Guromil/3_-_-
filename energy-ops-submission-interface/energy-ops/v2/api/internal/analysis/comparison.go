package analysis

import (
	"context"
	"fmt"
	"math/big"
	"slices"
	"strings"
	"time"

	"energyops/internal/access"
	"energyops/internal/inventory"
	"energyops/internal/metering"
	"github.com/jackc/pgx/v5/pgxpool"
)

type PeriodComparison struct {
	Unit          string  `json:"unit"`
	Days          int     `json:"days"`
	DaysRequested int     `json:"daysRequested"`
	Total         *string `json:"total"`
	Daily         *string `json:"daily"`
	PerArea       *string `json:"perArea"`
	DailyArea     *string `json:"dailyArea"`
	Cost          *string `json:"cost"`
	PerVisitor    *string `json:"perVisitor"`
	VisitorSource string  `json:"visitorSource"`
}

// ComparePeriod counts complete reading intervals within [start, end).
func ComparePeriod(ctx context.Context, db *pgxpool.Pool, actor access.Account, id int64, resource string, start, end time.Time) (PeriodComparison, error) {
	var output PeriodComparison
	if !end.After(start) || end.After(start.AddDate(10, 0, 0)) {
		return output, ErrParameters
	}
	output.DaysRequested = int(end.Sub(start).Hours() / 24)
	var area string
	err := db.QueryRow(ctx, `SELECT b.area::text,r.unit FROM branches b CROSS JOIN resources r
		WHERE `+inventory.Scope+` AND b.id=$3 AND r.code=$4`, actor.RegionID, actor.BranchID, id, resource).Scan(&area, &output.Unit)
	if err != nil {
		return output, err
	}

	const limit = 20001
	rows, err := metering.Intervals(ctx, db, actor, metering.Filter{
		Branch: id, Resource: resource, From: start.Format(time.DateOnly),
		To: end.Format(time.DateOnly), WholeIntervals: true, Limit: limit,
	})
	if err != nil || len(rows) == 0 {
		return output, err
	}
	if len(rows) == limit {
		return output, ErrParameters
	}

	slices.SortFunc(rows, func(a, b metering.Consumption) int { return strings.Compare(a.From, b.From) })
	var total, cost big.Rat
	priced := true
	coveredUntil := start
	for _, row := range rows {
		first, err := time.Parse(time.DateOnly, row.From)
		if err != nil {
			return output, err
		}
		last, err := time.Parse(time.DateOnly, row.To)
		if err != nil {
			return output, err
		}
		if last.After(coveredUntil) {
			if first.Before(coveredUntil) {
				first = coveredUntil
			}
			output.Days += int(last.Sub(first).Hours() / 24)
			coveredUntil = last
		}
		volume, ok := new(big.Rat).SetString(row.Volume)
		if !ok {
			return output, fmt.Errorf("invalid interval volume")
		}
		total.Add(&total, volume)
		if row.Amount == nil {
			priced = false
			continue
		}
		amount, ok := new(big.Rat).SetString(*row.Amount)
		if !ok {
			return output, fmt.Errorf("invalid interval amount")
		}
		cost.Add(&cost, amount)
	}
	areaValue, ok := new(big.Rat).SetString(area)
	if !ok || areaValue.Sign() <= 0 || output.Days == 0 {
		return output, fmt.Errorf("invalid comparison area or coverage")
	}
	dayCount := big.NewRat(int64(output.Days), 1)
	byArea := new(big.Rat).Quo(&total, areaValue)
	output.Total = decimal(&total, 6)
	output.PerArea = decimal(byArea, 6)
	output.Daily = decimal(new(big.Rat).Quo(&total, dayCount), 6)
	output.DailyArea = decimal(new(big.Rat).Quo(byArea, dayCount), 6)
	if priced {
		output.Cost = decimal(&cost, 2)
	}
	if output.Days == output.DaysRequested && start.Day() == 1 && end.Day() == 1 {
		if err := compareVisitors(ctx, db, actor, id, start, end, &total, &output); err != nil {
			return output, err
		}
	}
	return output, nil
}

func compareVisitors(ctx context.Context, db *pgxpool.Pool, actor access.Account, id int64, start, end time.Time, total *big.Rat, output *PeriodComparison) error {
	var visits int64
	var months, sources int
	var source string
	err := db.QueryRow(ctx, `SELECT coalesce(sum(c.visitors),0),count(c.visitors),count(DISTINCT c.visitor_source),
		coalesce(min(c.visitor_source),'') FROM branches b JOIN monthly_context c ON c.branch_id=b.id
		WHERE `+inventory.Scope+` AND b.id=$3 AND c.month >= $4 AND c.month < $5`,
		actor.RegionID, actor.BranchID, id, start, end).Scan(&visits, &months, &sources, &source)
	if err != nil {
		return err
	}
	count := (end.Year()-start.Year())*12 + int(end.Month()-start.Month())
	if visits > 0 && sources == 1 && months == count {
		output.PerVisitor = decimal(new(big.Rat).Quo(total, big.NewRat(visits, 1)), 6)
		output.VisitorSource = source
	}
	return nil
}

func decimal(value *big.Rat, places int) *string {
	text := value.FloatString(places)
	return &text
}
