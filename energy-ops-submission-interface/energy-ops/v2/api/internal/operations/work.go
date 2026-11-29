package operations

import (
	"context"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"energyops/internal/access"
	"energyops/internal/inventory"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Work struct {
	ID        int64  `json:"id"`
	Branch    string `json:"branch"`
	Title     string `json:"title"`
	Due       string `json:"due"`
	Completed bool   `json:"completed"`
	Kind      string `json:"kind"`
	KindName  string `json:"kindName"`
	Assignee  string `json:"assignee"`
	Notes     string `json:"notes"`
}

func CanManage(actor access.Account) bool {
	return actor.Role == "admin" || actor.Role == "operations" || actor.Role == "regional"
}

func List(ctx context.Context, db *pgxpool.Pool, actor access.Account, month string) ([]Work, error) {
	rows, err := db.Query(ctx, `
		SELECT w.id,b.name,w.title,w.due::text,w.completed_at IS NOT NULL,
			w.kind,d.label,w.assignee,w.notes
		FROM work_orders w JOIN branches b ON b.id=w.branch_id
		JOIN dictionaries d ON d.kind='work' AND d.code=w.kind
		WHERE `+inventory.Scope+` AND ($3::text='' OR
			(w.due>=NULLIF($3,'')::date AND w.due<NULLIF($3,'')::date+interval '1 month'))
		ORDER BY w.completed_at IS NOT NULL,w.due,w.id LIMIT 500
	`, actor.RegionID, actor.BranchID, month)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (Work, error) {
		var w Work
		err := row.Scan(&w.ID, &w.Branch, &w.Title, &w.Due, &w.Completed, &w.Kind, &w.KindName, &w.Assignee, &w.Notes)
		return w, err
	})
}

func Create(ctx context.Context, db *pgxpool.Pool, actor access.Account, branch int64, resource string, month, due time.Time) (int64, error) {
	var id int64
	err := db.QueryRow(ctx, `
		INSERT INTO work_orders(branch_id,resource_code,month,title,due,created_by)
		SELECT b.id,r.code,$5,'Проверить расход: ' || lower(r.name),$6,$7
		FROM branches b JOIN resources r ON r.code=$4 WHERE `+inventory.Scope+` AND b.id=$3
		ON CONFLICT (branch_id,resource_code,month) DO UPDATE SET title=work_orders.title
		RETURNING id
	`, actor.RegionID, actor.BranchID, branch, resource, month, due, actor.Login).Scan(&id)
	return id, err
}

func Complete(ctx context.Context, db *pgxpool.Pool, actor access.Account, id int64, completed bool) (bool, error) {
	result, err := db.Exec(ctx, `
		UPDATE work_orders w SET completed_at=CASE WHEN $5 THEN COALESCE(w.completed_at,now()) END,
			completed_by=CASE WHEN $5 THEN COALESCE(w.completed_by,$4) END
		FROM branches b WHERE b.id=w.branch_id AND `+inventory.Scope+` AND w.id=$3
	`, actor.RegionID, actor.BranchID, id, actor.Login, completed)
	return result.RowsAffected() > 0, err
}

var ErrWork = errors.New("Укажите отделение, вид работы, название, исполнителя и срок.")

type ManualWork struct {
	BranchID int64  `json:"branchId"`
	Kind     string `json:"kind"`
	Title    string `json:"title"`
	Due      string `json:"due"`
	Assignee string `json:"assignee"`
	Notes    string `json:"notes"`
}

func CreateManual(ctx context.Context, db *pgxpool.Pool, actor access.Account, input ManualWork) (int64, error) {
	due, err := time.Parse(time.DateOnly, input.Due)
	input.Title = strings.TrimSpace(input.Title)
	input.Assignee = strings.TrimSpace(input.Assignee)
	if err != nil || due.Year() < 2000 || due.Year() > 2100 || input.BranchID < 1 || input.Kind == "" ||
		input.Title == "" || utf8.RuneCountInString(input.Title) > 160 ||
		input.Assignee == "" || utf8.RuneCountInString(input.Assignee) > 160 || utf8.RuneCountInString(input.Notes) > 1000 {
		return 0, ErrWork
	}
	var id int64
	err = db.QueryRow(ctx, `
		INSERT INTO work_orders(branch_id,kind,title,due,assignee,notes,created_by)
		SELECT b.id,d.code,$5,$6,$7,$8,$9 FROM branches b JOIN dictionaries d ON d.kind='work' AND d.code=$4
		WHERE `+inventory.Scope+` AND b.id=$3 RETURNING id
	`, actor.RegionID, actor.BranchID, input.BranchID, input.Kind, input.Title, due, input.Assignee, input.Notes, actor.Login).Scan(&id)
	return id, err
}
