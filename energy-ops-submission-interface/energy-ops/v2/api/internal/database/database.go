package database

import (
	"context"
	"embed"
	"fmt"

	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/crypto/bcrypt"
)

//go:embed *.sql
var migrations embed.FS

//go:embed demo.sql.txt
var demoSQL string

func SeedDemo(ctx context.Context, db *pgxpool.Pool, password string) error {
	hash, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
	if err != nil {
		return err
	}
	tx, err := db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)

	if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(61296002)"); err != nil {
		return err
	}
	var populated bool
	if err := tx.QueryRow(ctx, "SELECT EXISTS (SELECT 1 FROM branches)").Scan(&populated); err != nil {
		return err
	}
	if !populated {
		if _, err := tx.Exec(ctx, demoSQL); err != nil {
			return fmt.Errorf("demo data: %w", err)
		}
	}
	_, err = tx.Exec(ctx, `
		INSERT INTO accounts(login,name,role,password_hash)
		VALUES ('director','Руководитель сети','director',$1),
		       ('operations','Служба эксплуатации','operations',$1),
		       ('admin','Администратор','admin',$1)
		ON CONFLICT DO NOTHING
	`, hash)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `
		INSERT INTO accounts(login,name,role,password_hash,region_id)
		SELECT 'regional','Менеджер Северного региона','regional',$1,id
		FROM regions WHERE name='Северный регион' ON CONFLICT DO NOTHING
	`, hash)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `
		INSERT INTO accounts(login,name,role,password_hash,branch_id)
		SELECT 'employee','Сотрудник ОПС Кедровое','employee',$1,id
		FROM branches WHERE code='OPS-001' ON CONFLICT DO NOTHING
	`, hash)
	if err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func Migrate(ctx context.Context, db *pgxpool.Pool) error {
	tx, err := db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)

	if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(61296001)"); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)"); err != nil {
		return err
	}
	files, err := migrations.ReadDir(".")
	if err != nil {
		return err
	}
	for _, file := range files {
		name := file.Name()
		var applied bool
		if err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE name=$1)", name).Scan(&applied); err != nil {
			return err
		}
		if applied {
			continue
		}
		sql, err := migrations.ReadFile(name)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, string(sql)); err != nil {
			return fmt.Errorf("migration %s: %w", name, err)
		}
		if _, err := tx.Exec(ctx, "INSERT INTO schema_migrations(name) VALUES ($1)", name); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}
