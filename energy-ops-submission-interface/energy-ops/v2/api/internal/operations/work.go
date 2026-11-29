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
	ID         int64  `json:"id"`
	Branch     string `json:"branch"`
	Title      string `json:"title"`
	Due        string `json:"due"`
	Completed  bool   `json:"completed"`
	Kind       string `json:"kind"`
	KindName   string `json:"kindName"`
	Assignee   string `json:"assignee"`
	Notes      string `json:"notes"`
	Recurrence string `json:"recurrence"`
	Reminder   string `json:"reminder"`
}

func CanManage(actor access.Account) bool {
	return actor.Role == "admin" || actor.Role == "operations" || actor.Role == "regional"
}

func List(ctx context.Context, db *pgxpool.Pool, actor access.Account, month, day string, limit, offset int, mine bool) ([]Work, error) {
	rows, err := db.Query(ctx, `
		SELECT w.id,b.name,w.title,w.due::text,w.completed_at IS NOT NULL,
			w.kind,d.label,w.assignee,w.notes,w.recurrence,
			CASE WHEN w.completed_at IS NOT NULL THEN ''
			     WHEN w.due<(now() AT TIME ZONE 'Europe/Moscow')::date THEN 'overdue'
			     WHEN w.due<=(now() AT TIME ZONE 'Europe/Moscow')::date+7 THEN 'upcoming' ELSE '' END
		FROM work_orders w JOIN branches b ON b.id=w.branch_id
		JOIN dictionaries d ON d.kind='work' AND d.code=w.kind
		WHERE `+inventory.Scope+` AND ($3::text='' OR
			(w.due>=NULLIF($3,'')::date AND w.due<NULLIF($3,'')::date+interval '1 month'))
		AND ($4::text='' OR w.due=NULLIF($4,'')::date)
		AND (NOT $7 OR search_text(w.assignee) IN (search_text($8),search_text($9)))
		ORDER BY w.completed_at IS NOT NULL,w.due,w.id LIMIT $5 OFFSET $6
	`, actor.RegionID, actor.BranchID, month, day, limit, offset, mine, actor.Login, actor.Name)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (Work, error) {
		var w Work
		err := row.Scan(&w.ID, &w.Branch, &w.Title, &w.Due, &w.Completed, &w.Kind, &w.KindName, &w.Assignee, &w.Notes, &w.Recurrence, &w.Reminder)
		return w, err
	})
}

func Create(ctx context.Context, db *pgxpool.Pool, actor access.Account, branch int64, resource string, month, due time.Time, assignee string) (int64, string, error) {
	assignee = strings.TrimSpace(assignee)
	if !validAssignee(assignee) {
		return 0, "", ErrWork
	}
	var id int64
	var scheduled string
	err := db.QueryRow(ctx, `
		INSERT INTO work_orders(branch_id,resource_code,month,title,due,created_by,assignee)
		SELECT b.id,r.code,$5,'Проверить расход: ' || lower(r.name),$6,$7,$8
		FROM branches b JOIN resources r ON r.code=$4 WHERE `+inventory.Scope+` AND b.id=$3
		ON CONFLICT (branch_id,resource_code,month) DO UPDATE
		SET assignee=COALESCE(NULLIF(work_orders.assignee,''),excluded.assignee)
		RETURNING id,due::text
	`, actor.RegionID, actor.BranchID, branch, resource, month, due, actor.Login, assignee).Scan(&id, &scheduled)
	return id, scheduled, err
}

func validAssignee(value string) bool {
	return value != "" && utf8.RuneCountInString(value) <= 160
}

func Reschedule(ctx context.Context, db *pgxpool.Pool, actor access.Account, id int64, due time.Time, assignee string) error {
	assignee = strings.TrimSpace(assignee)
	if !validAssignee(assignee) || due.Year() < 2000 || due.Year() > 2100 {
		return ErrWork
	}
	result, err := db.Exec(ctx, `UPDATE work_orders w SET due=$4, assignee=$5
		FROM branches b WHERE b.id=w.branch_id AND `+inventory.Scope+` AND w.id=$3 AND w.completed_at IS NULL`,
		actor.RegionID, actor.BranchID, id, due, assignee)
	if err == nil && result.RowsAffected() == 0 {
		return pgx.ErrNoRows
	}
	return err
}

type CalendarDay struct {
	Day     string `json:"day"`
	Count   int    `json:"count"`
	Overdue int    `json:"overdue"`
}

func Calendar(ctx context.Context, db *pgxpool.Pool, actor access.Account, month string, mine bool) ([]CalendarDay, error) {
	rows, err := db.Query(ctx, `SELECT w.due::text,count(*)::int,
		count(*) FILTER (WHERE w.completed_at IS NULL AND w.due<(now() AT TIME ZONE 'Europe/Moscow')::date)::int
		FROM work_orders w JOIN branches b ON b.id=w.branch_id
		WHERE `+inventory.Scope+` AND w.due >= $3::date AND w.due < $3::date+interval '1 month'
		AND (NOT $4 OR search_text(w.assignee) IN (search_text($5),search_text($6)))
		GROUP BY w.due ORDER BY w.due`, actor.RegionID, actor.BranchID, month, mine, actor.Login, actor.Name)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (CalendarDay, error) {
		var item CalendarDay
		err := row.Scan(&item.Day, &item.Count, &item.Overdue)
		return item, err
	})
}

func Complete(ctx context.Context, db *pgxpool.Pool, actor access.Account, id int64, completed bool) (bool, error) {
	var updated bool
	err := db.QueryRow(ctx, `
		WITH updated AS (
			UPDATE work_orders w SET completed_at=CASE WHEN $5 THEN COALESCE(w.completed_at,now()) END,
				completed_by=CASE WHEN $5 THEN COALESCE(w.completed_by,$4) END
			FROM branches b WHERE b.id=w.branch_id AND `+inventory.Scope+` AND w.id=$3
			RETURNING w.*
		), scheduled AS (
			INSERT INTO work_orders(branch_id,kind,title,due,assignee,notes,created_by,recurrence,anchor_day,previous_work_id)
			SELECT branch_id,kind,title,
				CASE recurrence WHEN 'weekly' THEN due+7 ELSE
					LEAST((date_trunc('month',due)+interval '1 month')::date+anchor_day-1,
						(date_trunc('month',due)+interval '2 months')::date-1) END,
				assignee,notes,$4,recurrence,anchor_day,id
			FROM updated WHERE $5 AND recurrence<>'' ON CONFLICT(previous_work_id) DO NOTHING
		)
		SELECT EXISTS(SELECT 1 FROM updated)
	`, actor.RegionID, actor.BranchID, id, actor.Login, completed).Scan(&updated)
	return updated, err
}

var ErrWork = errors.New("Укажите отделение, вид работы, название, исполнителя и срок.")

type ManualWork struct {
	BranchID   int64  `json:"branchId"`
	Kind       string `json:"kind"`
	Title      string `json:"title"`
	Due        string `json:"due"`
	Assignee   string `json:"assignee"`
	Notes      string `json:"notes"`
	Recurrence string `json:"recurrence"`
}

func CreateManual(ctx context.Context, db *pgxpool.Pool, actor access.Account, input ManualWork) (int64, error) {
	due, err := time.Parse(time.DateOnly, input.Due)
	input.Title = strings.TrimSpace(input.Title)
	input.Assignee = strings.TrimSpace(input.Assignee)
	if err != nil || due.Year() < 2000 || due.Year() > 2100 || input.BranchID < 1 || input.Kind == "" ||
		input.Title == "" || utf8.RuneCountInString(input.Title) > 160 ||
		!validAssignee(input.Assignee) || utf8.RuneCountInString(input.Notes) > 1000 ||
		(input.Recurrence != "" && input.Recurrence != "weekly" && input.Recurrence != "monthly") {
		return 0, ErrWork
	}
	var id int64
	err = db.QueryRow(ctx, `
		INSERT INTO work_orders(branch_id,kind,title,due,assignee,notes,created_by,recurrence,anchor_day)
		SELECT b.id,d.code,$5,$6,$7,$8,$9,$10,$11 FROM branches b JOIN dictionaries d ON d.kind='work' AND d.code=$4
		WHERE `+inventory.Scope+` AND b.id=$3 RETURNING id
	`, actor.RegionID, actor.BranchID, input.BranchID, input.Kind, input.Title, due, input.Assignee, input.Notes, actor.Login, input.Recurrence, due.Day()).Scan(&id)
	return id, err
}
