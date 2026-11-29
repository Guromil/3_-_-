package metering

import (
	"context"
	"errors"
	"time"

	"energyops/internal/access"
	"energyops/internal/inventory"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Consumption struct {
	BranchID   int64   `json:"branchId"`
	Branch     string  `json:"branch"`
	Region     string  `json:"region"`
	MeterID    int64   `json:"meterId"`
	Resource   string  `json:"resource"`
	Name       string  `json:"name"`
	Unit       string  `json:"unit"`
	From       string  `json:"from"`
	To         string  `json:"to"`
	Start      string  `json:"startValue"`
	End        string  `json:"endValue"`
	Volume     string  `json:"volume"`
	PerArea    string  `json:"perArea"`
	Rate       *int64  `json:"rateKopecks"`
	Amount     *string `json:"amount"`
	RateChange *string `json:"rateChange"`
}

type Filter struct {
	Branch, Region, Meter int64
	Resource              string
	From, To              string
	Limit                 int
	WholeIntervals        bool
	Sort, Direction       string
	Offset                int
}

type Querier interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}

func Intervals(ctx context.Context, db Querier, actor access.Account, f Filter) ([]Consumption, error) {
	rows, err := db.Query(ctx, `
		WITH readings_scoped AS (
			SELECT b.id AS branch,b.name AS branch_name,b.area,b.region_id,rg.name AS region,
				m.id AS meter,r.code,r.name AS resource,r.unit,d.day,d.value,
				lag(d.day) OVER w AS starts,lag(d.value) OVER w AS previous
			FROM branches b JOIN regions rg ON rg.id=b.region_id JOIN meters m ON m.branch_id=b.id
			JOIN resources r ON r.code=m.resource_code JOIN readings d ON d.meter_id=m.id
			WHERE `+inventory.Scope+` AND ($3::bigint=0 OR b.id=$3) AND ($4::bigint=0 OR b.region_id=$4)
				AND ($5::text='' OR r.code=$5) AND ($6::bigint=0 OR m.id=$6)
				AND ($8::text='' OR d.day<=NULLIF($8,'')::date)
			WINDOW w AS (PARTITION BY m.id ORDER BY d.day)
		)
		SELECT t.branch,t.branch_name,t.region,t.meter,t.code,t.resource,t.unit,t.starts::text,t.day::text,
			t.previous::text,t.value::text,
			(t.value-t.previous)::text,round((t.value-t.previous)/t.area,6)::text,p.kopecks,
			(round((t.value-t.previous)*p.kopecks)/100)::numeric(30,2)::text, change.day
		FROM readings_scoped t LEFT JOIN LATERAL (
			SELECT interval_tariff(t.region_id,t.code,t.starts,t.day) AS kopecks
		) p ON true
		LEFT JOIN LATERAL (
			SELECT min(starts)::text AS day FROM tariffs
			WHERE p.kopecks IS NULL AND region_id=t.region_id AND resource_code=t.code
			AND starts>t.starts AND starts<t.day
		) change ON true
		WHERE t.starts IS NOT NULL AND ($7::text='' OR
			(CASE WHEN $10 THEN t.starts ELSE t.day END)>=NULLIF($7,'')::date)
		ORDER BY
			CASE WHEN $12='branch' AND $13='ascending' THEN t.branch_name END,
			CASE WHEN $12='branch' AND $13='descending' THEN t.branch_name END DESC,
			CASE WHEN $12='name' AND $13='ascending' THEN t.resource END,
			CASE WHEN $12='name' AND $13='descending' THEN t.resource END DESC,
			CASE WHEN $12='to' AND $13='ascending' THEN t.day END,
			t.day DESC,t.meter LIMIT $9 OFFSET $11
	`, actor.RegionID, actor.BranchID, f.Branch, f.Region, f.Resource, f.Meter, f.From, f.To, f.Limit, f.WholeIntervals, f.Offset, f.Sort, f.Direction)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (Consumption, error) {
		var v Consumption
		err := row.Scan(&v.BranchID, &v.Branch, &v.Region, &v.MeterID, &v.Resource, &v.Name, &v.Unit, &v.From, &v.To,
			&v.Start, &v.End, &v.Volume, &v.PerArea, &v.Rate, &v.Amount, &v.RateChange)
		return v, err
	})
}

type Tariff struct {
	Resource string `json:"resource"`
	Name     string `json:"name"`
	From     string `json:"from"`
	Kopecks  int64  `json:"kopecks"`
}

func Tariffs(ctx context.Context, db *pgxpool.Pool, actor access.Account, branch int64) ([]Tariff, error) {
	rows, err := db.Query(ctx, `
		SELECT t.resource_code,r.name,t.starts::text,t.kopecks
		FROM branches b JOIN tariffs t ON t.region_id=b.region_id JOIN resources r ON r.code=t.resource_code
		WHERE `+inventory.Scope+` AND b.id=$3 ORDER BY r.name,t.starts DESC
	`, actor.RegionID, actor.BranchID, branch)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (Tariff, error) {
		var t Tariff
		err := row.Scan(&t.Resource, &t.Name, &t.From, &t.Kopecks)
		return t, err
	})
}

var ErrTariffConflict = errors.New("На эту дату уже установлен другой тариф.")

func SaveTariff(ctx context.Context, db *pgxpool.Pool, actor access.Account, branch int64, t Tariff) error {
	day, err := time.Parse(time.DateOnly, t.From)
	if err != nil || day.Year() < 2000 || day.Year() > 2100 || t.Kopecks < 0 || t.Kopecks > 100_000_000 || t.Resource == "" {
		return ErrInput
	}
	var region int64
	err = db.QueryRow(ctx, `SELECT b.region_id FROM branches b JOIN resources r ON r.code=$4
		WHERE `+inventory.Scope+` AND b.id=$3`, actor.RegionID, actor.BranchID, branch, t.Resource).Scan(&region)
	if err != nil {
		return err
	}
	var applied int64
	err = db.QueryRow(ctx, `
		INSERT INTO tariffs(region_id,resource_code,starts,kopecks) VALUES ($1,$2,$3,$4)
		ON CONFLICT(region_id,resource_code,starts) DO UPDATE SET kopecks=tariffs.kopecks RETURNING kopecks
	`, region, t.Resource, day, t.Kopecks).Scan(&applied)
	if err == nil && applied != t.Kopecks {
		return ErrTariffConflict
	}
	return err
}
