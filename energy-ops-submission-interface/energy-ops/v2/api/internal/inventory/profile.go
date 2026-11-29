package inventory

import (
	"context"
	"encoding/base64"
	"errors"
	"math"
	"strings"
	"unicode/utf8"

	"energyops/internal/access"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Conditions struct {
	Climate       string   `json:"climate"`
	Building      string   `json:"building"`
	Heating       string   `json:"heating"`
	EquipmentCode string   `json:"equipmentCode"`
	Equipment     string   `json:"equipment"`
	WeeklyHours   *float64 `json:"weeklyHours"`
	PowerHours    string   `json:"powerHours"`
	Comfort       string   `json:"comfort"`
	Temperature   *float64 `json:"temperature"`
	Notes         string   `json:"notes"`
	Photo         string   `json:"photo"`
}

type BranchProfile struct {
	BranchInput
	Conditions Conditions `json:"conditions"`
}

var ErrFloorCount = errors.New("Этажность должна совпадать с сохранённым планом.")

func ConditionsOf(ctx context.Context, db *pgxpool.Pool, a access.Account, id int64) (Conditions, error) {
	var result Conditions
	err := db.QueryRow(ctx, `SELECT COALESCE(p.details,'{}'::jsonb) FROM branches b
		LEFT JOIN branch_profiles p ON p.branch_id=b.id WHERE `+Scope+` AND b.id=$3`, a.RegionID, a.BranchID, id).Scan(&result)
	return result, err
}

func UpdateBranch(ctx context.Context, db *pgxpool.Pool, a access.Account, id int64, input BranchProfile) error {
	input.Code = strings.ToUpper(strings.TrimSpace(input.Code))
	if input.RegionID < 1 || !branchCode.MatchString(input.Code) || !branchArea.MatchString(input.Area) ||
		strings.Trim(input.Area, "0.") == "" || input.Floors < 1 || input.Floors > 24 {
		return ErrInvalidBranch
	}
	for _, text := range []*string{&input.Name, &input.Address, &input.Hours, &input.Contact} {
		*text = strings.TrimSpace(*text)
		if *text == "" || utf8.RuneCountInString(*text) > 160 || strings.ContainsAny(*text, "\x00\r\n") {
			return ErrInvalidBranch
		}
	}
	if !validConditions(input.Conditions) {
		return ErrInvalidBranch
	}
	tx, err := db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var region int64
	var legacyType string
	err = tx.QueryRow(ctx, `SELECT b.region_id,CASE WHEN b.branch_type_code IS NULL THEN b.branch_type ELSE '' END FROM branches b WHERE `+Scope+` AND b.id=$3 FOR UPDATE`,
		a.RegionID, a.BranchID, id).Scan(&region, &legacyType)
	if err != nil {
		return err
	}
	if a.RegionID != nil && input.RegionID != region {
		return ErrInvalidBranch
	}
	if err := resolveType(ctx, tx, &input.BranchInput, legacyType); err != nil {
		return err
	}
	if c := &input.Conditions; c.EquipmentCode != "" || c.Equipment != "" {
		err = tx.QueryRow(ctx, `SELECT code,label FROM dictionaries WHERE kind='equipment'
			AND (code=NULLIF($1,'') OR ($1='' AND label=$2)) ORDER BY code LIMIT 1`,
			c.EquipmentCode, c.Equipment).Scan(&c.EquipmentCode, &c.Equipment)
		if errors.Is(err, pgx.ErrNoRows) && c.EquipmentCode == "" {
			var previous string
			err = tx.QueryRow(ctx, `SELECT COALESCE((SELECT details->>'equipment' FROM branch_profiles WHERE branch_id=$1),'')`, id).Scan(&previous)
			if err == nil && previous != c.Equipment {
				return ErrInvalidBranch
			}
		}
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrInvalidBranch
		}
		if err != nil {
			return err
		}
	}
	var floors int
	err = tx.QueryRow(ctx, `SELECT COALESCE((SELECT jsonb_array_length(floors) FROM branch_plans WHERE branch_id=$1),0)`, id).Scan(&floors)
	if err != nil {
		return err
	}
	if floors > 0 && floors != input.Floors {
		return ErrFloorCount
	}
	_, err = tx.Exec(ctx, `UPDATE branches SET region_id=$2,code=$3,name=$4,branch_type=$5,address=$6,area=$7::text::numeric,
		floors=$8,hours=$9,contact=$10,branch_type_code=NULLIF($11,'') WHERE id=$1`, id, input.RegionID, input.Code, input.Name, input.Type, input.Address,
		input.Area, input.Floors, input.Hours, input.Contact, input.TypeCode)
	var pg *pgconn.PgError
	if errors.As(err, &pg) {
		switch pg.Code {
		case "23505":
			return ErrDuplicateCode
		case "23503":
			return ErrInvalidBranch
		}
	}
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO branch_profiles VALUES($1,$2) ON CONFLICT(branch_id) DO UPDATE SET details=excluded.details`,
		id, input.Conditions)
	if err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func validConditions(c Conditions) bool {
	for _, value := range []string{c.Climate, c.Building, c.Heating, c.Equipment, c.PowerHours, c.Comfort} {
		if utf8.RuneCountInString(value) > 200 {
			return false
		}
	}
	if utf8.RuneCountInString(c.Notes) > 2000 || c.Temperature != nil && (math.Abs(*c.Temperature) > 100) ||
		c.WeeklyHours != nil && (*c.WeeklyHours <= 0 || *c.WeeklyHours > 168) {
		return false
	}
	if c.Photo == "" {
		return true
	}
	data, ok := strings.CutPrefix(c.Photo, "data:image/jpeg;base64,")
	if !ok || len(data) > 360_000 {
		return false
	}
	raw, err := base64.StdEncoding.Strict().DecodeString(data)
	return err == nil && len(raw) > 3 && raw[0] == 255 && raw[1] == 216 && raw[2] == 255
}

func AddRegion(ctx context.Context, db *pgxpool.Pool, name string) (int64, error) {
	name = strings.TrimSpace(name)
	if name == "" || utf8.RuneCountInString(name) > 120 || strings.ContainsAny(name, "\x00\r\n") {
		return 0, ErrInvalidBranch
	}
	var id int64
	err := db.QueryRow(ctx, `INSERT INTO regions(name) VALUES($1) ON CONFLICT(name) DO UPDATE SET name=excluded.name RETURNING id`, name).Scan(&id)
	return id, err
}

type Region struct {
	ID   int64  `json:"id"`
	Name string `json:"name"`
}

func Regions(ctx context.Context, db *pgxpool.Pool, a access.Account) ([]Region, error) {
	rows, err := db.Query(ctx, `SELECT r.id,r.name FROM regions r WHERE ($1::bigint IS NULL OR r.id=$1)
		AND ($2::bigint IS NULL OR EXISTS(SELECT 1 FROM branches b WHERE b.id=$2 AND b.region_id=r.id)) ORDER BY r.name`,
		a.RegionID, a.BranchID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []Region{}
	for rows.Next() {
		var item Region
		if err := rows.Scan(&item.ID, &item.Name); err != nil {
			return nil, err
		}
		result = append(result, item)
	}
	return result, rows.Err()
}
