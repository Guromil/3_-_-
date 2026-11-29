package analysis

import (
	"context"
	"math"
	"slices"
	"time"

	"energyops/internal/access"
	"energyops/internal/inventory"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Point struct {
	Month    string   `json:"month"`
	Volume   *float64 `json:"volume"`
	Complete int      `json:"complete"`
}

type Alert struct {
	BranchID       int64   `json:"branchId"`
	Name           string  `json:"name"`
	Region         string  `json:"region"`
	Actual         float64 `json:"actual"`
	Baseline       float64 `json:"baseline"`
	Threshold      float64 `json:"threshold"`
	Deviation      float64 `json:"deviation"`
	Peers          int     `json:"peers"`
	ExcessKopecks  *int64  `json:"excessKopecks"`
	SavingsKopecks *int64  `json:"savingsKopecks"`
}

type Summary struct {
	Month               string  `json:"month"`
	Resource            string  `json:"resource"`
	Unit                string  `json:"unit"`
	Branches            int     `json:"branches"`
	Applicable          int     `json:"applicable"`
	Complete            int     `json:"complete"`
	Rated               int     `json:"rated"`
	Priced              int     `json:"priced"`
	CostKopecks         *int64  `json:"costKopecks"`
	PreviousCostKopecks *int64  `json:"previousCostKopecks"`
	OpenWork            int     `json:"openWork"`
	Trend               []Point `json:"trend"`
	Alerts              []Alert `json:"alerts"`
}

type measurement struct {
	id, regionID             int64
	name, region, branchType string
	month                    time.Time
	meters                   int
	area                     float64
	hdd, visitors            *int
	used                     *float64
	cost, rate               *int64
}

func Build(ctx context.Context, db *pgxpool.Pool, a access.Account, month time.Time, resource string, region int64) (Summary, error) {
	result := Summary{Month: month.Format("2006-01"), Resource: resource, Trend: []Point{}, Alerts: []Alert{}}
	if err := db.QueryRow(ctx, "SELECT unit FROM resources WHERE code=$1", resource).Scan(&result.Unit); err != nil {
		return result, err
	}

	from := month.AddDate(0, -5, 0)
	rows, err := db.Query(ctx, `
		WITH scoped AS (
			SELECT b.*,r.name AS region
			FROM branches b JOIN regions r ON r.id=b.region_id
			WHERE `+inventory.Scope+` AND ($3::bigint=0 OR b.region_id=$3)
		), months AS (
			SELECT d::date AS month,(d+interval '1 month')::date AS finish
			FROM generate_series($4::date::timestamp,$5::date::timestamp,interval '1 month') d
		)
		SELECT b.id,b.region_id,b.name,b.region,b.branch_type,p.month,b.area::float8,c.heating_degree_days,c.visitors,
		       count(m.id)::int,
		       CASE WHEN count(m.id)>0 AND count(hi.value-lo.value)=count(m.id)
		            THEN sum(hi.value-lo.value)::float8 END AS used,
		       CASE WHEN count(m.id)>0 AND count(hi.value-lo.value)=count(m.id) AND rate.kopecks IS NOT NULL
		            THEN sum(round((hi.value-lo.value)*rate.kopecks))::bigint END AS cost,
		       rate.kopecks
		FROM scoped b CROSS JOIN months p
		LEFT JOIN monthly_context c ON c.branch_id=b.id AND c.month=p.month
		LEFT JOIN meters m ON m.branch_id=b.id AND m.resource_code=$6
		LEFT JOIN readings lo ON lo.meter_id=m.id AND lo.day=p.month
		LEFT JOIN readings hi ON hi.meter_id=m.id AND hi.day=p.finish
		LEFT JOIN LATERAL (
			SELECT t.kopecks FROM tariffs t WHERE t.region_id=b.region_id AND t.resource_code=$6 AND t.starts<=p.month
			AND NOT EXISTS (
				SELECT 1 FROM tariffs n WHERE n.region_id=b.region_id AND n.resource_code=$6 AND n.starts>p.month AND n.starts<p.finish
			)
			ORDER BY t.starts DESC LIMIT 1
		) rate ON true
		GROUP BY b.id,b.region_id,b.name,b.region,b.branch_type,p.month,b.area,c.heating_degree_days,c.visitors,rate.kopecks
		ORDER BY p.month,b.id
	`, a.RegionID, a.BranchID, region, from, month, resource)
	if err != nil {
		return result, err
	}
	records, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (measurement, error) {
		var m measurement
		err := row.Scan(&m.id, &m.regionID, &m.name, &m.region, &m.branchType, &m.month, &m.area, &m.hdd, &m.visitors, &m.meters, &m.used, &m.cost, &m.rate)
		return m, err
	})
	if err != nil {
		return result, err
	}

	var current []measurement
	type totals struct {
		volume   *float64
		complete int
	}
	byMonth := make(map[string]totals)
	var cost, previousCost int64
	var previousPriced int
	for _, row := range records {
		key := row.month.Format("2006-01")
		if row.used != nil {
			entry := byMonth[key]
			var volume float64
			if entry.volume != nil {
				volume = *entry.volume
			}
			volume += *row.used
			entry.volume = &volume
			entry.complete++
			byMonth[key] = entry
		}
		if key == month.AddDate(0, -1, 0).Format("2006-01") && row.cost != nil {
			previousPriced++
			previousCost += *row.cost
		}
		if key != result.Month {
			continue
		}
		result.Branches++
		if row.meters > 0 {
			result.Applicable++
		}
		if row.cost != nil {
			result.Priced++
			cost += *row.cost
		}
		current = append(current, row)
	}
	result.Complete = byMonth[result.Month].complete
	if result.Priced > 0 {
		result.CostKopecks = &cost
	}
	if previousPriced > 0 {
		result.PreviousCostKopecks = &previousCost
	}
	for day := from; !day.After(month); day = day.AddDate(0, 1, 0) {
		key := day.Format("2006-01")
		item := byMonth[key]
		result.Trend = append(result.Trend, Point{key, item.volume, item.complete})
	}
	result.Alerts, result.Rated = identify(current, resource)
	err = db.QueryRow(ctx, `
		SELECT count(*)::int FROM work_orders w JOIN branches b ON b.id=w.branch_id
		WHERE `+inventory.Scope+` AND ($3::bigint=0 OR b.region_id=$3) AND w.completed_at IS NULL
	`, a.RegionID, a.BranchID, region).Scan(&result.OpenWork)
	return result, err
}

func identify(records []measurement, resource string) ([]Alert, int) {
	alerts := []Alert{}
	rated := 0
	for _, target := range records {
		normalized, denominator, ok := intensity(target, resource)
		if !ok {
			continue
		}
		var peers []float64
		for _, candidate := range records {
			value, _, ok := intensity(candidate, resource)
			if ok && comparable(target, candidate) {
				peers = append(peers, value)
			}
		}
		if len(peers) < 3 {
			continue
		}
		baseline := median(peers)
		if baseline <= 0 {
			continue
		}
		rated++
		deviations := make([]float64, len(peers))
		for i, value := range peers {
			deviations[i] = math.Abs(value - baseline)
		}
		threshold := math.Max(baseline*1.25, baseline+3*1.4826*median(deviations))
		if normalized <= threshold {
			continue
		}
		alert := Alert{BranchID: target.id, Name: target.name, Region: target.region, Actual: *target.used,
			Baseline: baseline * denominator, Threshold: threshold * denominator,
			Deviation: (normalized/baseline - 1) * 100, Peers: len(peers)}
		if target.rate != nil {
			excess := (alert.Actual - alert.Baseline) * float64(*target.rate)
			excessKopecks := int64(math.Round(excess))
			savingsKopecks := int64(math.Round(excess * 0.35))
			alert.ExcessKopecks = &excessKopecks
			alert.SavingsKopecks = &savingsKopecks
		}
		alerts = append(alerts, alert)
	}
	slices.SortStableFunc(alerts, func(a, b Alert) int {
		switch {
		case a.ExcessKopecks != nil && b.ExcessKopecks == nil:
			return -1
		case a.ExcessKopecks == nil && b.ExcessKopecks != nil:
			return 1
		case a.ExcessKopecks != nil && b.ExcessKopecks != nil && *a.ExcessKopecks != *b.ExcessKopecks:
			if *a.ExcessKopecks > *b.ExcessKopecks {
				return -1
			}
			return 1
		case a.Deviation > b.Deviation:
			return -1
		case a.Deviation < b.Deviation:
			return 1
		default:
			return 0
		}
	})
	return alerts, rated
}

func intensity(m measurement, resource string) (float64, float64, bool) {
	if m.used == nil || m.visitors == nil || m.area <= 0 {
		return 0, 0, false
	}
	denominator := m.area
	if resource == "heat" {
		if m.hdd == nil || *m.hdd < 30 {
			return 0, 0, false
		}
		denominator *= float64(*m.hdd)
	}
	return *m.used / denominator, denominator, true
}

func comparable(a, b measurement) bool {
	if a.id == b.id || a.regionID != b.regionID || a.branchType != b.branchType {
		return false
	}
	ratio := b.area / a.area
	if ratio < 0.67 || ratio > 1.5 {
		return false
	}
	density := float64(*a.visitors) / a.area
	if density == 0 {
		return *b.visitors == 0
	}
	return math.Abs(float64(*b.visitors)/b.area/density-1) <= 0.35
}

func median(values []float64) float64 {
	slices.Sort(values)
	middle := len(values) / 2
	if len(values)%2 == 1 {
		return values[middle]
	}
	return (values[middle-1] + values[middle]) / 2
}
