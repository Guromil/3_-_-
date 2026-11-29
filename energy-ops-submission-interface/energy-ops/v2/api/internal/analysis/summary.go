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
	OverdueWork         int     `json:"overdueWork"`
	UpcomingWork        int     `json:"upcomingWork"`
	Trend               []Point `json:"trend"`
	Alerts              []Alert `json:"alerts"`
	Sites               []Site  `json:"sites"`
}

type Site struct {
	BranchID      int64    `json:"branchId"`
	Name          string   `json:"name"`
	Region        string   `json:"region"`
	Actual        *float64 `json:"actual"`
	PerArea       *float64 `json:"perArea"`
	PerVisitor    *float64 `json:"perVisitor"`
	VisitorSource string   `json:"visitorSource"`
	HDD           *int     `json:"hdd"`
	Baseline      *float64 `json:"baseline"`
	Deviation     *float64 `json:"deviation"`
	Rank          int      `json:"rank"`
	Peers         int      `json:"peers"`
	PeerIDs       []int64  `json:"peerIds,omitempty"`
	Cost          *int64   `json:"costKopecks"`
	Flagged       bool     `json:"flagged"`
	Applicable    bool     `json:"applicable"`
	Rate          *int64   `json:"rateKopecks"`
}

type measurement struct {
	id, regionID                          int64
	name, region, branchType              string
	month                                 time.Time
	meters                                int
	area                                  float64
	hdd, visitors                         *int
	visitorSource                         string
	climate, building, heating, equipment string
	weeklyHours                           *float64
	used                                  *float64
	cost, rate                            *int64
}

func Build(ctx context.Context, db *pgxpool.Pool, a access.Account, month time.Time, resource string, region int64) (Summary, error) {
	return BuildWithScope(ctx, db, a, month, resource, region, false)
}

func BuildWithScope(ctx context.Context, db *pgxpool.Pool, a access.Account, month time.Time, resource string, region int64, network bool) (Summary, error) {
	result := Summary{Month: month.Format("2006-01"), Resource: resource, Trend: []Point{}, Alerts: []Alert{}}
	if err := db.QueryRow(ctx, "SELECT unit FROM resources WHERE code=$1", resource).Scan(&result.Unit); err != nil {
		return result, err
	}

	from := month.AddDate(0, -5, 0)
	rows, err := db.Query(ctx, `
		WITH scoped AS (
			SELECT b.*,r.name AS region
			FROM branches b JOIN regions r ON r.id=b.region_id
			WHERE `+inventory.Scope+` AND ($3::bigint=0 OR b.region_id=$3 OR $7::boolean)
		), months AS (
			SELECT d::date AS month,(d+interval '1 month')::date AS finish
			FROM generate_series($4::date::timestamp,$5::date::timestamp,interval '1 month') d
		)
		SELECT b.id,b.region_id,b.name,b.region,COALESCE(b.branch_type_code,b.branch_type),p.month,b.area::float8,c.heating_degree_days,c.visitors,
		       COALESCE(c.visitor_source,'visitors'),
		       COALESCE(profile.details->>'climate',''),COALESCE(profile.details->>'building',''),
		       COALESCE(profile.details->>'heating',''),COALESCE(NULLIF(profile.details->>'equipmentCode',''),profile.details->>'equipment',''),
		       (profile.details->>'weeklyHours')::float8,
		       count(m.id)::int,
		       CASE WHEN count(m.id)>0 AND count(hi.value-lo.value)=count(m.id)
		            THEN sum(hi.value-lo.value)::float8 END AS used,
		       CASE WHEN count(m.id)>0 AND count(hi.value-lo.value)=count(m.id) AND count(bill.kopecks)=count(m.id)
		            THEN sum(bill.kopecks)::bigint END AS cost,
		       rate.kopecks
		FROM scoped b CROSS JOIN months p
		LEFT JOIN branch_profiles profile ON profile.branch_id=b.id
		LEFT JOIN monthly_context c ON c.branch_id=b.id AND c.month=p.month
		LEFT JOIN meters m ON m.branch_id=b.id AND m.resource_code=$6
		LEFT JOIN readings lo ON lo.meter_id=m.id AND lo.day=p.month
		LEFT JOIN readings hi ON hi.meter_id=m.id AND hi.day=p.finish
		LEFT JOIN LATERAL (
			SELECT interval_tariff(b.region_id,$6,p.month,p.finish) AS kopecks
		) rate ON true
		LEFT JOIN LATERAL (
			SELECT (
				SELECT CASE WHEN count(amount)=count(*) THEN sum(amount) END FROM (
					SELECT round((value-previous)*interval_tariff(b.region_id,$6,starts,day)) AS amount
					FROM (
						SELECT day,value,lag(day) OVER w AS starts,lag(value) OVER w AS previous
						FROM readings WHERE lo.value IS NOT NULL AND hi.value IS NOT NULL
						AND meter_id=m.id AND day BETWEEN p.month AND p.finish
						WINDOW w AS (ORDER BY day)
					) readings_in_month WHERE starts IS NOT NULL
				) intervals
			) AS kopecks
		) bill ON true
		GROUP BY b.id,b.region_id,b.name,b.region,b.branch_type,b.branch_type_code,p.month,b.area,c.heating_degree_days,c.visitors,c.visitor_source,profile.details,rate.kopecks
		ORDER BY p.month,b.id
	`, a.RegionID, a.BranchID, region, from, month, resource, network)
	if err != nil {
		return result, err
	}
	records, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (measurement, error) {
		var m measurement
		err := row.Scan(&m.id, &m.regionID, &m.name, &m.region, &m.branchType, &m.month, &m.area, &m.hdd, &m.visitors,
			&m.visitorSource, &m.climate, &m.building, &m.heating, &m.equipment, &m.weeklyHours, &m.meters, &m.used, &m.cost, &m.rate)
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
		if key == result.Month {
			current = append(current, row)
		}
		if region != 0 && row.regionID != region {
			continue
		}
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
	result.Alerts, result.Rated, result.Sites = identify(current, resource, network, region)
	err = db.QueryRow(ctx, `
		SELECT count(*)::int,
			count(*) FILTER (WHERE w.due<(now() AT TIME ZONE 'Europe/Moscow')::date)::int,
			count(*) FILTER (WHERE w.due BETWEEN (now() AT TIME ZONE 'Europe/Moscow')::date
				AND (now() AT TIME ZONE 'Europe/Moscow')::date+7)::int
		FROM work_orders w JOIN branches b ON b.id=w.branch_id
		WHERE `+inventory.Scope+` AND ($3::bigint=0 OR b.region_id=$3) AND w.completed_at IS NULL
	`, a.RegionID, a.BranchID, region).Scan(&result.OpenWork, &result.OverdueWork, &result.UpcomingWork)
	return result, err
}

func identify(records []measurement, resource string, network bool, region int64) ([]Alert, int, []Site) {
	alerts := []Alert{}
	sites := make([]Site, 0, len(records))
	rated := 0
	for _, target := range records {
		if region != 0 && target.regionID != region {
			continue
		}
		sites = append(sites, Site{BranchID: target.id, Name: target.name, Region: target.region, Actual: target.used, HDD: target.hdd,
			VisitorSource: target.visitorSource, Applicable: target.meters > 0, Rate: target.rate, Cost: target.cost})
		detail := &sites[len(sites)-1]
		if target.used != nil && target.area > 0 {
			perArea := *target.used / target.area
			detail.PerArea = &perArea
			if target.visitors != nil && *target.visitors > 0 {
				perVisitor := *target.used / float64(*target.visitors)
				detail.PerVisitor = &perVisitor
			}
		}
		normalized, denominator, ok := intensity(target, resource)
		if !ok {
			continue
		}
		var peers []float64
		for _, candidate := range records {
			value, _, ok := intensity(candidate, resource)
			if ok && comparable(target, candidate, network) {
				peers = append(peers, value)
				detail.PeerIDs = append(detail.PeerIDs, candidate.id)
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
		siteBaseline := baseline * denominator
		siteDeviation := (normalized/baseline - 1) * 100
		detail.Baseline, detail.Deviation, detail.Peers = &siteBaseline, &siteDeviation, len(peers)
		detail.Rank = 1
		for _, peer := range peers {
			if peer > normalized+1e-12 {
				detail.Rank++
			}
		}
		deviations := make([]float64, len(peers))
		for i, value := range peers {
			deviations[i] = math.Abs(value - baseline)
		}
		threshold := math.Max(baseline*1.25, baseline+3*1.4826*median(deviations))
		if normalized <= threshold {
			continue
		}
		detail.Flagged = true
		alert := Alert{BranchID: target.id, Name: target.name, Region: target.region, Actual: *target.used,
			Baseline: baseline * denominator, Threshold: threshold * denominator,
			Deviation: (normalized/baseline - 1) * 100, Peers: len(peers)}
		if target.cost != nil && alert.Actual > 0 {
			rate := float64(*target.cost) / alert.Actual
			if target.rate != nil {
				rate = float64(*target.rate)
			}
			excess := (alert.Actual - alert.Baseline) * rate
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
	return alerts, rated, sites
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

func comparable(a, b measurement, network bool) bool {
	if a.id == b.id || !network && a.regionID != b.regionID || a.branchType != b.branchType || a.visitorSource != b.visitorSource ||
		a.climate != b.climate || a.building != b.building || a.heating != b.heating || a.equipment != b.equipment {
		return false
	}
	if (a.weeklyHours == nil) != (b.weeklyHours == nil) || a.weeklyHours != nil && math.Abs(*b.weeklyHours / *a.weeklyHours - 1) > .2 {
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
