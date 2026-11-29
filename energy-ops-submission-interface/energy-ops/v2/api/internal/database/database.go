package database

import (
	"context"
	"embed"
	"encoding/json"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/crypto/bcrypt"
)

//go:embed *.sql
var migrations embed.FS

//go:embed fixtures.sql.txt
var fixturesSQL string

//go:embed fixture-plans.json
var fixturePlans []byte

func SeedFixtures(ctx context.Context, db *pgxpool.Pool, password string) error {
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
	var populated, hasAccounts, hasFixtures bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM branches),EXISTS(SELECT 1 FROM accounts),
		EXISTS(SELECT 1 FROM branches WHERE code BETWEEN 'OPS-001' AND 'OPS-007' AND address LIKE 'Учебная улица,%')`).
		Scan(&populated, &hasAccounts, &hasFixtures); err != nil {
		return err
	}
	if (populated || hasAccounts) && !hasFixtures {
		return fmt.Errorf("use a separate PostgreSQL database for test accounts")
	}
	if !populated {
		if _, err := tx.Exec(ctx, fixturesSQL); err != nil {
			return fmt.Errorf("fixtures: %w", err)
		}
	}
	if _, err := tx.Exec(ctx, `UPDATE branches b SET branch_type_code=d.code FROM dictionaries d
		WHERE d.kind='building' AND d.label=b.branch_type AND b.branch_type_code IS NULL
		AND b.address LIKE 'Учебная улица,%'`); err != nil {
		return err
	}
	if err := seedPlans(ctx, tx); err != nil {
		return fmt.Errorf("fixture plans: %w", err)
	}
	_, err = tx.Exec(ctx, `
		INSERT INTO branch_profiles(branch_id,details)
		SELECT b.id,jsonb_build_object('climate',CASE WHEN b.code='OPS-007' THEN 'Тёплый' ELSE 'Холодный' END,
			'building','Кирпич, типовое утепление','heating','Центральное','equipment','Стандартное ОПС','equipmentCode','standard','weeklyHours',54)
		FROM branches b WHERE b.code BETWEEN 'OPS-001' AND 'OPS-007' AND b.address LIKE 'Учебная улица,%'
		ON CONFLICT(branch_id) DO NOTHING
	`)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `
		INSERT INTO monthly_context(branch_id,month,heating_degree_days,visitors,visitor_source)
		SELECT b.id,date '2026-11-01',c.heating_degree_days,c.visitors,c.visitor_source
		FROM branches b JOIN monthly_context c ON c.branch_id=b.id AND c.month=date '2025-11-01'
		WHERE b.code BETWEEN 'OPS-001' AND 'OPS-007' AND b.address LIKE 'Учебная улица,%'
		ON CONFLICT(branch_id,month) DO NOTHING
	`)
	if err != nil {
		return err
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
		SELECT t.login,'Сотрудник ' || b.name,'employee',$1,b.id
		FROM (VALUES ('employee','OPS-001'),('employee_east','OPS-009'),('employee_south','OPS-007')) t(login,code)
		JOIN branches b ON b.code=t.code ON CONFLICT DO NOTHING
	`, hash)
	if err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func seedPlans(ctx context.Context, tx pgx.Tx) error {
	var plans []struct {
		Code   string
		Name   string
		Floors []json.RawMessage
	}
	if err := json.Unmarshal(fixturePlans, &plans); err != nil {
		return err
	}
	for _, plan := range plans {
		payload, err := json.Marshal(plan.Floors)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `
			WITH fixture_branch AS (
				UPDATE branches b SET floors=$3 WHERE b.code=$1 AND b.name=$2
					AND b.address LIKE 'Учебная улица,%'
					AND NOT EXISTS (SELECT 1 FROM branch_plans p WHERE p.branch_id=b.id)
				RETURNING id
			)
			INSERT INTO branch_plans(branch_id,revision,floors)
			SELECT id,1,$4 FROM fixture_branch ON CONFLICT DO NOTHING
		`, plan.Code, plan.Name, len(plan.Floors), payload)
		if err != nil {
			return err
		}
	}
	return nil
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
