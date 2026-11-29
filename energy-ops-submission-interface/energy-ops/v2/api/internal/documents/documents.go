package documents

import (
	"context"
	"encoding/base64"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"energyops/internal/access"
	"energyops/internal/inventory"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var ErrInvalid = errors.New("Проверьте реквизиты документа и вложение до 5 МБ.")

type Item struct {
	ID       int64  `json:"id"`
	Title    string `json:"title"`
	Category string `json:"category"`
	Day      string `json:"day"`
	Notes    string `json:"notes"`
	Filename string `json:"filename"`
}

type Input struct {
	Item
	File string `json:"file"`
}

func List(ctx context.Context, db *pgxpool.Pool, a access.Account, branch int64) ([]Item, error) {
	rows, err := db.Query(ctx, `SELECT d.id,d.title,d.category,d.day::text,d.notes,d.filename FROM branches b
		JOIN branch_documents d ON d.branch_id=b.id WHERE `+inventory.Scope+` AND b.id=$3
		ORDER BY d.day DESC,d.id DESC LIMIT 200`, a.RegionID, a.BranchID, branch)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (Item, error) {
		var d Item
		err := row.Scan(&d.ID, &d.Title, &d.Category, &d.Day, &d.Notes, &d.Filename)
		return d, err
	})
}

func Save(ctx context.Context, db *pgxpool.Pool, a access.Account, branch, id int64, d Input) (int64, error) {
	day, err := time.Parse(time.DateOnly, d.Day)
	d.Title = strings.TrimSpace(d.Title)
	d.Category = strings.TrimSpace(d.Category)
	if err != nil || day.Year() < 2000 || day.Year() > 2100 || d.Title == "" || d.Category == "" ||
		utf8.RuneCountInString(d.Title) > 160 || utf8.RuneCountInString(d.Category) > 160 ||
		utf8.RuneCountInString(d.Notes) > 4000 || len(d.Filename) > 250 ||
		strings.ContainsAny(d.Filename, "\x00\r\n/\\") || (d.Filename == "") != (d.File == "") {
		return 0, ErrInvalid
	}
	var raw []byte
	if d.File != "" {
		raw, err = base64.StdEncoding.Strict().DecodeString(d.File)
		if err != nil || len(raw) == 0 || len(raw) > 5_000_000 {
			return 0, ErrInvalid
		}
	}
	if id == 0 {
		err = db.QueryRow(ctx, `
			INSERT INTO branch_documents(branch_id,title,category,day,notes,filename,attachment,created_by)
			SELECT b.id,$4,$5,$6,$7,$8,$9,$10 FROM branches b WHERE `+inventory.Scope+` AND b.id=$3 RETURNING id
		`, a.RegionID, a.BranchID, branch, d.Title, d.Category, day, d.Notes, d.Filename, raw, a.Login).Scan(&id)
	} else {
		err = db.QueryRow(ctx, `
			UPDATE branch_documents d SET title=$5,category=$6,day=$7,notes=$8,
				filename=COALESCE(NULLIF($9::text,''),d.filename),attachment=COALESCE($10::bytea,d.attachment)
			FROM branches b WHERE b.id=d.branch_id AND `+inventory.Scope+` AND b.id=$3 AND d.id=$4 RETURNING d.id
		`, a.RegionID, a.BranchID, branch, id, d.Title, d.Category, day, d.Notes, d.Filename, raw).Scan(&id)
	}
	return id, err
}

func Download(ctx context.Context, db *pgxpool.Pool, a access.Account, branch, id int64) (string, []byte, error) {
	var name string
	var raw []byte
	err := db.QueryRow(ctx, `SELECT d.filename,d.attachment FROM branches b JOIN branch_documents d ON d.branch_id=b.id
		WHERE `+inventory.Scope+` AND b.id=$3 AND d.id=$4 AND d.attachment IS NOT NULL`,
		a.RegionID, a.BranchID, branch, id).Scan(&name, &raw)
	return name, raw, err
}
