package metering

import (
	"context"
	"errors"
	"regexp"
	"slices"
	"strings"
	"time"

	"energyops/internal/access"
	"energyops/internal/inventory"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var (
	ErrInput    = errors.New("Укажите счётчик, дату и неотрицательное показание с точностью до шести знаков.")
	ErrConflict = errors.New("На эту дату уже записано другое показание или число противоречит соседним замерам.")
	decimal     = regexp.MustCompile(`^[0-9]{1,14}(\.[0-9]{1,6})?$`)
)

type Input struct {
	MeterID int64  `json:"meterId"`
	Day     string `json:"day"`
	Value   string `json:"value"`
}

type Reading struct {
	MeterID int64  `json:"meterId"`
	Branch  string `json:"branch"`
	Label   string `json:"label"`
	Day     string `json:"day"`
	Value   string `json:"value"`
	Unit    string `json:"unit"`
}

func Save(ctx context.Context, db *pgxpool.Pool, actor access.Account, input Input) (bool, error) {
	tx, err := db.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	created, err := saveReading(ctx, tx, actor, input)
	if err != nil {
		return false, err
	}
	return created, tx.Commit(ctx)
}

func saveReading(ctx context.Context, tx pgx.Tx, actor access.Account, input Input) (bool, error) {
	day, err := time.Parse(time.DateOnly, input.Day)
	if err != nil || input.MeterID <= 0 || day.Year() < 2000 || day.Year() > 2100 || !decimal.MatchString(input.Value) {
		return false, ErrInput
	}
	var meterID int64
	err = tx.QueryRow(ctx, `
		SELECT m.id FROM meters m JOIN branches b ON b.id=m.branch_id WHERE `+inventory.Scope+` AND m.id=$3 FOR UPDATE OF m
	`, actor.RegionID, actor.BranchID, input.MeterID).Scan(&meterID)
	if err != nil {
		return false, err
	}

	var same *bool
	var conflicts bool
	err = tx.QueryRow(ctx, `
		SELECT (SELECT value=$3::text::numeric FROM readings WHERE meter_id=$1 AND day=$2),
		       COALESCE((SELECT value>$3::text::numeric FROM readings WHERE meter_id=$1 AND day<$2 ORDER BY day DESC LIMIT 1),false)
		       OR COALESCE((SELECT value<$3::text::numeric FROM readings WHERE meter_id=$1 AND day>$2 ORDER BY day LIMIT 1),false)
	`, meterID, day, input.Value).Scan(&same, &conflicts)
	if err != nil {
		return false, err
	}
	if conflicts || (same != nil && !*same) {
		return false, ErrConflict
	}
	if same != nil {
		return false, nil
	}
	_, err = tx.Exec(ctx, `INSERT INTO readings(meter_id,day,value,actor) VALUES ($1,$2,$3::text::numeric,$4)`,
		meterID, day, input.Value, actor.Login)
	if err != nil {
		return false, err
	}
	return true, nil
}

type ImportRow struct {
	Row int `json:"row"`
	Input
	Status string `json:"status"`
	Error  string `json:"error,omitempty"`
}

type ImportResult struct {
	Saved   bool        `json:"saved"`
	Results []ImportRow `json:"results"`
}

func Import(ctx context.Context, db *pgxpool.Pool, actor access.Account, rows []ImportRow, commit bool) (ImportResult, error) {
	result := ImportResult{Results: slices.Clone(rows)}
	order := make([]int, len(rows))
	for i := range rows {
		order[i] = i
	}
	// Acquire meter locks in the same order in every batch.
	slices.SortStableFunc(order, func(i, j int) int {
		if rows[i].MeterID < rows[j].MeterID {
			return -1
		}
		if rows[i].MeterID > rows[j].MeterID {
			return 1
		}
		return 0
	})
	tx, err := db.Begin(ctx)
	if err != nil {
		return result, err
	}
	defer tx.Rollback(ctx)
	valid := true
	for _, index := range order {
		row := &result.Results[index]
		row.Input.Value = strings.Replace(row.Input.Value, ",", ".", 1)
		created, err := saveReading(ctx, tx, actor, row.Input)
		switch {
		case errors.Is(err, pgx.ErrNoRows):
			row.Status, row.Error = "error", "Счётчик недоступен."
		case errors.Is(err, ErrInput), errors.Is(err, ErrConflict):
			row.Status, row.Error = "error", err.Error()
		case err != nil:
			return result, err
		case created:
			row.Status = "new"
		default:
			row.Status = "duplicate"
		}
		valid = valid && row.Status != "error"
	}
	if valid && commit {
		if err := tx.Commit(ctx); err != nil {
			return result, err
		}
		result.Saved = true
	}
	return result, nil
}

func List(ctx context.Context, db *pgxpool.Pool, actor access.Account, f Filter, own bool) ([]Reading, error) {
	rows, err := db.Query(ctx, `
		SELECT m.id,b.name,m.label,d.day::text,d.value::text,r.unit
		FROM readings d JOIN meters m ON m.id=d.meter_id
		JOIN branches b ON b.id=m.branch_id JOIN resources r ON r.code=m.resource_code
		WHERE `+inventory.Scope+` AND ($3::bigint=0 OR b.id=$3) AND (NOT $4 OR d.actor=$5)
		AND ($6::bigint=0 OR m.id=$6) AND ($7::bigint=0 OR b.region_id=$7) AND ($8::text='' OR m.resource_code=$8)
		AND ($9::text='' OR d.day>=NULLIF($9,'')::date) AND ($10::text='' OR d.day<=NULLIF($10,'')::date)
		ORDER BY d.day DESC,m.id LIMIT $11 OFFSET $12
	`, actor.RegionID, actor.BranchID, f.Branch, own, actor.Login, f.Meter, f.Region, f.Resource, f.From, f.To, f.Limit, f.Offset)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (Reading, error) {
		var d Reading
		err := row.Scan(&d.MeterID, &d.Branch, &d.Label, &d.Day, &d.Value, &d.Unit)
		return d, err
	})
}
