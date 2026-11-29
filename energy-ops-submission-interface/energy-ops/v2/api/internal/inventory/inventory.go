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
	TypeCode string `json:"typeCode"`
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
	TypeCode  string   `json:"typeCode"`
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
	for _, field := range []*string{&input.Name, &input.Address, &input.Hours, &input.Contact} {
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
	if err := resolveType(ctx, tx, &input, ""); err != nil {
		return 0, err
	}
	var id int64
	err = tx.QueryRow(ctx, `
		INSERT INTO branches(region_id,code,name,branch_type,address,area,floors,hours,contact,branch_type_code)
		SELECT r.id,$3,$4,$5,$6,$7::text::numeric,$8,$9,$10,$11 FROM regions r
		WHERE r.id=$1 AND ($2::bigint IS NULL OR r.id=$2)
		RETURNING id
	`, input.RegionID, actor.RegionID, input.Code, input.Name, input.Type, input.Address, input.Area, input.Floors, input.Hours, input.Contact, input.TypeCode).Scan(&id)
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

func resolveType(ctx context.Context, tx pgx.Tx, input *BranchInput, legacy string) error {
	input.Type = strings.TrimSpace(input.Type)
	input.TypeCode = strings.TrimSpace(input.TypeCode)
	if input.TypeCode == "" && input.Type != "" && input.Type == legacy {
		return nil
	}
	err := tx.QueryRow(ctx, `SELECT code,label FROM dictionaries WHERE kind='building'
		AND (code=NULLIF($1,'') OR ($1='' AND label=$2)) ORDER BY code LIMIT 1`,
		input.TypeCode, input.Type).Scan(&input.TypeCode, &input.Type)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrInvalidBranch
	}
	return err
}

func Branches(ctx context.Context, db *pgxpool.Pool, a access.Account) ([]Branch, error) {
	return SearchBranches(ctx, db, a, 0, "", "", 0, 0)
}

func SearchBranches(ctx context.Context, db *pgxpool.Pool, a access.Account, region int64, kind, search string, limit, offset int) ([]Branch, error) {
	return selectBranches(ctx, db, a, region, kind, search, limit, offset, 0)
}

func GetBranch(ctx context.Context, db *pgxpool.Pool, a access.Account, id int64) (Branch, error) {
	rows, err := selectBranches(ctx, db, a, 0, "", "", 1, 0, id)
	if err != nil {
		return Branch{}, err
	}
	if len(rows) == 0 {
		return Branch{}, pgx.ErrNoRows
	}
	return rows[0], nil
}

func selectBranches(ctx context.Context, db *pgxpool.Pool, a access.Account, region int64, kind, search string, limit, offset int, id int64) ([]Branch, error) {
	rows, err := db.Query(ctx, `
		SELECT b.id,b.region_id,r.name,b.code,b.name,b.branch_type,coalesce(b.branch_type_code,''),b.address,b.area::text,b.floors,b.hours,b.contact
		FROM branches b JOIN regions r ON r.id=b.region_id WHERE `+Scope+`
		AND ($3::bigint=0 OR b.region_id=$3) AND ($4::text='' OR b.branch_type=$4 OR b.branch_type_code=$4)
		AND ($5::text='' OR strpos(search_text(concat_ws(' ',b.name,b.code,b.address)),search_text($5))>0)
		AND ($8::bigint=0 OR b.id=$8)
		ORDER BY b.name,b.id LIMIT NULLIF($6,0) OFFSET $7
	`, a.RegionID, a.BranchID, region, kind, search, limit, offset, id)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (Branch, error) {
		var b Branch
		err := row.Scan(&b.ID, &b.RegionID, &b.Region, &b.Code, &b.Name, &b.Type, &b.TypeCode, &b.Address, &b.Area, &b.Floors, &b.Hours, &b.Contact)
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
