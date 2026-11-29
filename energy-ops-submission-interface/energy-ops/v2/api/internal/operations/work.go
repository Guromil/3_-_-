package operations

import (
	"context"
	"time"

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
}

func CanManage(actor access.Account) bool {
	return actor.Role == "admin" || actor.Role == "operations" || actor.Role == "regional"
}

func List(ctx context.Context, db *pgxpool.Pool, actor access.Account) ([]Work, error) {
	rows, err := db.Query(ctx, `
		SELECT w.id,b.name,w.title,w.due::text,w.completed_at IS NOT NULL
		FROM work_orders w JOIN branches b ON b.id=w.branch_id WHERE `+inventory.Scope+`
		ORDER BY w.completed_at IS NOT NULL,w.due,w.id LIMIT 100
	`, actor.RegionID, actor.BranchID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (Work, error) {
		var w Work
		err := row.Scan(&w.ID, &w.Branch, &w.Title, &w.Due, &w.Completed)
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

func Complete(ctx context.Context, db *pgxpool.Pool, actor access.Account, id int64) (bool, error) {
	result, err := db.Exec(ctx, `
		UPDATE work_orders w SET completed_at=COALESCE(w.completed_at,now()),
			completed_by=COALESCE(w.completed_by,$4)
		FROM branches b WHERE b.id=w.branch_id AND `+inventory.Scope+` AND w.id=$3
	`, actor.RegionID, actor.BranchID, id, actor.Login)
	return result.RowsAffected() > 0, err
}
