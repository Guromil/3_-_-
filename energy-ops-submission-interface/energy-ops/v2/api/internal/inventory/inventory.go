package inventory

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"unicode/utf8"

	"energyops/internal/access"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Scope filters must be applied within every query before returning data.
const Scope = `($1::bigint IS NULL OR b.region_id=$1) AND ($2::bigint IS NULL OR b.id=$2)`

type Branch struct {
	ID       int64  `json:"id"`
	RegionID int64  `json:"regionId"`
	Region   string `json:"region"`
	Code     string `json:"code"`
	Name     string `json:"name"`
	Type     string `json:"type"`
	Address  string `json:"address"`
	Area     string `json:"area"`
	Floors   int    `json:"floors"`
	Hours    string `json:"hours"`
	Contact  string `json:"contact"`
}

type Meter struct {
	ID        int64   `json:"id"`
	BranchID  int64   `json:"branchId"`
	Branch    string  `json:"branch"`
	Resource  string  `json:"resource"`
	Label     string  `json:"label"`
	Unit      string  `json:"unit"`
	LastDay   *string `json:"lastDay"`
	LastValue *string `json:"lastValue"`
}

var (
	ErrInvalidBranch = errors.New("Проверьте код, регион, реквизиты, площадь и этажность отделения.")
	ErrDuplicateCode = errors.New("Отделение с таким кодом уже существует.")
	ErrMeterResource = errors.New("Выберите ресурс из справочника.")
	branchCode       = regexp.MustCompile(`^[A-Z0-9][A-Z0-9-]{2,31}$`)
	branchArea       = regexp.MustCompile(`^[0-9]{1,10}(\.[0-9]{1,2})?$`)
)

type BranchInput struct {
	RegionID  int64    `json:"regionId"`
	Code      string   `json:"code"`
	Name      string   `json:"name"`
	Type      string   `json:"type"`
	Address   string   `json:"address"`
	Area      string   `json:"area"`
	Floors    int      `json:"floors"`
	Hours     string   `json:"hours"`
	Contact   string   `json:"contact"`
	Resources []string `json:"resources"`
}

func CreateBranch(ctx context.Context, db *pgxpool.Pool, actor access.Account, input BranchInput) (int64, error) {
	input.Code = strings.ToUpper(strings.TrimSpace(input.Code))
	if input.RegionID < 1 || !branchCode.MatchString(input.Code) || !branchArea.MatchString(input.Area) ||
		strings.Trim(input.Area, "0.") == "" || input.Floors < 1 || input.Floors > 24 {
		return 0, ErrInvalidBranch
	}
	for _, field := range []*string{&input.Name, &input.Type, &input.Address, &input.Hours, &input.Contact} {
		*field = strings.TrimSpace(*field)
		if *field == "" || utf8.RuneCountInString(*field) > 160 || strings.ContainsAny(*field, "\x00\r\n") {
			return 0, ErrInvalidBranch
		}
	}
	if len(input.Resources) > 32 {
		return 0, ErrInvalidBranch
	}
	tx, err := db.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback(ctx)
	var id int64
	err = tx.QueryRow(ctx, `
		INSERT INTO branches(region_id,code,name,branch_type,address,area,floors,hours,contact)
		SELECT r.id,$3,$4,$5,$6,$7::text::numeric,$8,$9,$10 FROM regions r
		WHERE r.id=$1 AND ($2::bigint IS NULL OR r.id=$2)
		RETURNING id
	`, input.RegionID, actor.RegionID, input.Code, input.Name, input.Type, input.Address, input.Area, input.Floors, input.Hours, input.Contact).Scan(&id)
	var constraint *pgconn.PgError
	if errors.As(err, &constraint) && constraint.Code == "23505" && constraint.ConstraintName == "branches_code_key" {
		return 0, ErrDuplicateCode
	}
	if err != nil {
		return 0, err
	}
	if len(input.Resources) > 0 {
		inserted, err := tx.Exec(ctx, `
			INSERT INTO meters(branch_id,resource_code,label)
			SELECT $1,code,name FROM resources WHERE code=ANY($2::text[])
		`, id, input.Resources)
		if err != nil {
			return 0, err
		}
		if inserted.RowsAffected() != int64(len(input.Resources)) {
			return 0, ErrInvalidBranch
		}
	}
	return id, tx.Commit(ctx)
}

func Branches(ctx context.Context, db *pgxpool.Pool, a access.Account) ([]Branch, error) {
	rows, err := db.Query(ctx, `
		SELECT b.id,b.region_id,r.name,b.code,b.name,b.branch_type,b.address,b.area::text,b.floors,b.hours,b.contact
		FROM branches b JOIN regions r ON r.id=b.region_id WHERE `+Scope+` ORDER BY b.name
	`, a.RegionID, a.BranchID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (Branch, error) {
		var b Branch
		err := row.Scan(&b.ID, &b.RegionID, &b.Region, &b.Code, &b.Name, &b.Type, &b.Address, &b.Area, &b.Floors, &b.Hours, &b.Contact)
		return b, err
	})
}

func Meters(ctx context.Context, db *pgxpool.Pool, a access.Account) ([]Meter, error) {
	rows, err := db.Query(ctx, `
		SELECT m.id,b.id,b.name,m.resource_code,m.label,r.unit,last.day::text,last.value::text
		FROM meters m JOIN branches b ON b.id=m.branch_id JOIN resources r ON r.code=m.resource_code
		LEFT JOIN LATERAL (SELECT day,value FROM readings WHERE meter_id=m.id ORDER BY day DESC LIMIT 1) last ON true
		WHERE `+Scope+` ORDER BY b.name,m.resource_code,m.id
	`, a.RegionID, a.BranchID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (Meter, error) {
		var m Meter
		err := row.Scan(&m.ID, &m.BranchID, &m.Branch, &m.Resource, &m.Label, &m.Unit, &m.LastDay, &m.LastValue)
		return m, err
	})
}

func AddResourceMeter(ctx context.Context, db *pgxpool.Pool, a access.Account, branch int64, resource string) error {
	tx, err := db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var id int64
	err = tx.QueryRow(ctx, `SELECT b.id FROM branches b WHERE `+Scope+` AND b.id=$3 FOR UPDATE`, a.RegionID, a.BranchID, branch).Scan(&id)
	if err != nil {
		return err
	}
	var label string
	err = tx.QueryRow(ctx, `SELECT name FROM resources WHERE code=$1`, resource).Scan(&label)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrMeterResource
	}
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO meters(branch_id,resource_code,label)
		SELECT $1,$2,$3 WHERE NOT EXISTS (SELECT 1 FROM meters WHERE branch_id=$1 AND resource_code=$2)`, id, resource, label)
	if err != nil {
		return err
	}
	return tx.Commit(ctx)
}
