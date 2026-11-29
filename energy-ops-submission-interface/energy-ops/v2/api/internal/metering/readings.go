package metering

import (
	"context"
	"errors"
	"regexp"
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
	day, err := time.Parse(time.DateOnly, input.Day)
	if err != nil || input.MeterID <= 0 || day.Year() < 2000 || day.Year() > 2100 || !decimal.MatchString(input.Value) {
		return false, ErrInput
	}
	tx, err := db.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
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
		return false, tx.Commit(ctx)
	}
	_, err = tx.Exec(ctx, `INSERT INTO readings(meter_id,day,value,actor) VALUES ($1,$2,$3::text::numeric,$4)`,
		meterID, day, input.Value, actor.Login)
	if err != nil {
		return false, err
	}
	return true, tx.Commit(ctx)
}

func List(ctx context.Context, db *pgxpool.Pool, actor access.Account, branch int64) ([]Reading, error) {
	rows, err := db.Query(ctx, `
		SELECT m.id,b.name,m.label,d.day::text,d.value::text,r.unit
		FROM readings d JOIN meters m ON m.id=d.meter_id
		JOIN branches b ON b.id=m.branch_id JOIN resources r ON r.code=m.resource_code
		WHERE `+inventory.Scope+` AND ($3::bigint=0 OR b.id=$3) ORDER BY d.day DESC,m.id LIMIT 100
	`, actor.RegionID, actor.BranchID, branch)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (Reading, error) {
		var d Reading
		err := row.Scan(&d.MeterID, &d.Branch, &d.Label, &d.Day, &d.Value, &d.Unit)
		return d, err
	})
}
