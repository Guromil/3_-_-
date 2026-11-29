package catalog

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"energyops/internal/access"
	"energyops/internal/inventory"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Entry struct {
	Kind  string `json:"kind"`
	Code  string `json:"code"`
	Label string `json:"label"`
	Unit  string `json:"unit"`
}

type Field struct {
	ID    int64  `json:"id"`
	Label string `json:"label"`
	Kind  string `json:"kind"`
}

type Catalog struct {
	Entries []Entry `json:"entries"`
	Fields  []Field `json:"fields"`
}

var (
	ErrInvalid   = errors.New("Проверьте название, код и тип.")
	ErrDuplicate = errors.New("Такой код или название уже используется.")
	codePattern  = regexp.MustCompile(`^[a-z0-9_]{2,35}$`)
)

func Load(ctx context.Context, db *pgxpool.Pool) (Catalog, error) {
	rows, err := db.Query(ctx, `SELECT kind,code,label,'' FROM dictionaries
		UNION ALL SELECT 'resource',code,name,unit FROM resources ORDER BY 1,3`)
	if err != nil {
		return Catalog{}, err
	}
	entries, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Entry, error) {
		var e Entry
		err := row.Scan(&e.Kind, &e.Code, &e.Label, &e.Unit)
		return e, err
	})
	if err != nil {
		return Catalog{}, err
	}
	rows, err = db.Query(ctx, `SELECT id,label,kind FROM custom_fields ORDER BY id`)
	if err != nil {
		return Catalog{}, err
	}
	fields, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Field, error) {
		var f Field
		err := row.Scan(&f.ID, &f.Label, &f.Kind)
		return f, err
	})
	return Catalog{Entries: entries, Fields: fields}, err
}

func AddEntry(ctx context.Context, db *pgxpool.Pool, e Entry) error {
	e.Label = strings.TrimSpace(e.Label)
	e.Unit = strings.TrimSpace(e.Unit)
	if !codePattern.MatchString(e.Code) || e.Label == "" || utf8.RuneCountInString(e.Label) > 100 {
		return ErrInvalid
	}
	var err error
	switch e.Kind {
	case "resource":
		if e.Unit == "" || utf8.RuneCountInString(e.Unit) > 20 {
			return ErrInvalid
		}
		_, err = db.Exec(ctx, `INSERT INTO resources(code,name,unit) VALUES($1,$2,$3)`, e.Code, e.Label, e.Unit)
	case "building", "equipment", "work":
		_, err = db.Exec(ctx, `INSERT INTO dictionaries(kind,code,label) VALUES($1,$2,$3)`, e.Kind, e.Code, e.Label)
	default:
		return ErrInvalid
	}
	return checkUnique(err)
}

func AddField(ctx context.Context, db *pgxpool.Pool, f Field) error {
	f.Label = strings.TrimSpace(f.Label)
	if f.Label == "" || utf8.RuneCountInString(f.Label) > 100 {
		return ErrInvalid
	}
	switch f.Kind {
	case "text", "number", "date", "boolean":
	default:
		return ErrInvalid
	}
	_, err := db.Exec(ctx, `INSERT INTO custom_fields(label,kind) VALUES($1,$2)`, f.Label, f.Kind)
	return checkUnique(err)
}

func Values(ctx context.Context, db *pgxpool.Pool, a access.Account, branch int64) (map[int64]json.RawMessage, error) {
	var allowed bool
	err := db.QueryRow(ctx, `SELECT true FROM branches b WHERE `+inventory.Scope+` AND b.id=$3`, a.RegionID, a.BranchID, branch).Scan(&allowed)
	if err != nil {
		return nil, err
	}
	rows, err := db.Query(ctx, `SELECT field_id,value FROM custom_values WHERE branch_id=$1`, branch)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	values := map[int64]json.RawMessage{}
	for rows.Next() {
		var id int64
		var value json.RawMessage
		if err := rows.Scan(&id, &value); err != nil {
			return nil, err
		}
		values[id] = value
	}
	return values, rows.Err()
}

func SaveValues(ctx context.Context, db *pgxpool.Pool, a access.Account, branch int64, values map[int64]json.RawMessage) error {
	if len(values) > 200 {
		return ErrInvalid
	}
	tx, err := db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var allowed bool
	err = tx.QueryRow(ctx, `SELECT true FROM branches b WHERE `+inventory.Scope+` AND b.id=$3 FOR UPDATE`, a.RegionID, a.BranchID, branch).Scan(&allowed)
	if err != nil {
		return err
	}
	for id, raw := range values {
		var kind string
		err := tx.QueryRow(ctx, `SELECT kind FROM custom_fields WHERE id=$1`, id).Scan(&kind)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrInvalid
		}
		if err != nil {
			return err
		}
		if string(raw) == "null" {
			_, err = tx.Exec(ctx, `DELETE FROM custom_values WHERE branch_id=$1 AND field_id=$2`, branch, id)
		} else {
			if !validValue(raw, kind) {
				return ErrInvalid
			}
			_, err = tx.Exec(ctx, `INSERT INTO custom_values VALUES($1,$2,$3)
				ON CONFLICT(branch_id,field_id) DO UPDATE SET value=excluded.value`, branch, id, raw)
		}
		if err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

func validValue(raw json.RawMessage, kind string) bool {
	var value any
	if json.Unmarshal(raw, &value) != nil {
		return false
	}
	switch v := value.(type) {
	case string:
		if kind == "text" {
			return utf8.RuneCountInString(v) <= 400
		}
		_, err := time.Parse(time.DateOnly, v)
		return kind == "date" && err == nil
	case bool:
		return kind == "boolean"
	case float64:
		return kind == "number"
	default:
		return false
	}
}

func checkUnique(err error) error {
	var e *pgconn.PgError
	if errors.As(err, &e) && e.Code == "23505" {
		return ErrDuplicate
	}
	return err
}
