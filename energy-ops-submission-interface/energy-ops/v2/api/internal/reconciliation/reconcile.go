package reconciliation

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"energyops/internal/access"
	"energyops/internal/inventory"
	"energyops/internal/metering"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var (
	ErrInvoice = errors.New("Проверьте реквизиты квитанции, даты и значения.")
	ErrStale   = errors.New("Данные изменились. Повторите проверку перед сохранением.")
	decimal    = regexp.MustCompile(`^[0-9]{1,14}(\.[0-9]{1,6})?$`)
)

type Invoice struct {
	MeterID   int64  `json:"meterId"`
	Supplier  string `json:"supplier"`
	Reference string `json:"reference"`
	From      string `json:"from"`
	To        string `json:"to"`
	Previous  string `json:"previous"`
	Current   string `json:"current"`
	Volume    string `json:"volume"`
	Amount    string `json:"amount"`
	Tariff    string `json:"tariff"`
}

type Check struct {
	Field      string `json:"field"`
	Billed     string `json:"billed"`
	Recorded   string `json:"recorded"`
	Difference string `json:"difference"`
	Status     string `json:"status"`
}

type Result struct {
	ID          int64    `json:"id,omitempty"`
	Invoice     Invoice  `json:"invoice"`
	Unit        string   `json:"unit"`
	Checks      []Check  `json:"checks"`
	Status      string   `json:"status"`
	Issues      []string `json:"issues"`
	Fingerprint string   `json:"fingerprint,omitempty"`
	Reviewer    string   `json:"reviewer,omitempty"`
	Created     string   `json:"created,omitempty"`
}

func findDecimal(value string, scale int) (int64, bool) {
	if !decimal.MatchString(value) {
		return 0, false
	}
	whole, fraction, _ := strings.Cut(value, ".")
	if len(fraction) > scale {
		return 0, false
	}
	number, err := strconv.ParseInt(whole+fraction+strings.Repeat("0", scale-len(fraction)), 10, 64)
	return number, err == nil
}

func asDecimal(value int64, scale int) string {
	text := strconv.FormatInt(value, 10)
	sign := ""
	if strings.HasPrefix(text, "-") {
		sign = "-"
		text = text[1:]
	}
	if len(text) <= scale {
		text = strings.Repeat("0", scale+1-len(text)) + text
	}
	return sign + text[:len(text)-scale] + "." + text[len(text)-scale:]
}

func Compare(ctx context.Context, db *pgxpool.Pool, actor access.Account, branch int64, invoice Invoice, commit bool, fingerprint string) (Result, error) {
	from, firstErr := time.Parse(time.DateOnly, invoice.From)
	to, lastErr := time.Parse(time.DateOnly, invoice.To)
	invoice.Supplier = strings.TrimSpace(invoice.Supplier)
	invoice.Reference = strings.TrimSpace(invoice.Reference)
	if firstErr != nil || lastErr != nil || !to.After(from) || from.Year() < 2000 || to.Year() > 2100 ||
		invoice.Supplier == "" || invoice.Reference == "" || utf8.RuneCountInString(invoice.Supplier) > 120 || utf8.RuneCountInString(invoice.Reference) > 120 {
		return Result{}, ErrInvoice
	}
	amount, ok := findDecimal(invoice.Amount, 2)
	if !ok {
		return Result{}, ErrInvoice
	}
	billed := map[string]int64{"amount": amount}
	for key, raw := range map[string]string{"volume": invoice.Volume, "previous": invoice.Previous, "current": invoice.Current, "tariff": invoice.Tariff} {
		if raw == "" {
			continue
		}
		scale := 6
		if key == "tariff" {
			scale = 2
		}
		n, ok := findDecimal(raw, scale)
		if !ok {
			return Result{}, ErrInvoice
		}
		billed[key] = n
	}
	result := Result{Invoice: invoice, Status: "match", Issues: []string{}, Checks: []Check{}}
	previous, hasPrevious := billed["previous"]
	current, hasCurrent := billed["current"]
	volume, hasVolume := billed["volume"]
	if !hasVolume && !(hasPrevious && hasCurrent) || hasPrevious && hasCurrent && current < previous {
		return Result{}, ErrInvoice
	}
	if hasPrevious && hasCurrent {
		if !hasVolume {
			billed["volume"] = current - previous
		} else if current-previous != volume {
			result.Status = "mismatch"
			result.Issues = append(result.Issues, "Расход в квитанции отличается от разницы показаний.")
		}
	}
	tx, err := db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead})
	if err != nil {
		return Result{}, err
	}
	defer tx.Rollback(ctx)
	var start, end *string
	err = tx.QueryRow(ctx, `
		SELECT r.unit,lo.value::text,hi.value::text FROM branches b
		JOIN meters m ON m.branch_id=b.id JOIN resources r ON r.code=m.resource_code
		LEFT JOIN readings lo ON lo.meter_id=m.id AND lo.day=$5
		LEFT JOIN readings hi ON hi.meter_id=m.id AND hi.day=$6
		WHERE `+inventory.Scope+` AND b.id=$3 AND m.id=$4
	`, actor.RegionID, actor.BranchID, branch, invoice.MeterID, from, to).Scan(&result.Unit, &start, &end)
	if err != nil {
		return Result{}, err
	}
	recorded := map[string]int64{}
	if start != nil {
		if v, ok := findDecimal(*start, 6); ok {
			recorded["previous"] = v
		}
	} else {
		result.Issues = append(result.Issues, "Нет начального замера.")
	}
	if end != nil {
		if v, ok := findDecimal(*end, 6); ok {
			recorded["current"] = v
		}
	} else {
		result.Issues = append(result.Issues, "Нет конечного замера.")
	}
	if a, startOK := recorded["previous"]; startOK {
		if b, endOK := recorded["current"]; endOK {
			recorded["volume"] = b - a
			rows, err := metering.Intervals(ctx, tx, actor, metering.Filter{Branch: branch, Meter: invoice.MeterID, From: invoice.From, To: invoice.To, Limit: 40000})
			if err != nil {
				return Result{}, err
			}
			var sum, firstRate int64
			rated, uniform := true, true
			count := 0
			for _, row := range rows {
				if row.From < invoice.From {
					continue
				}
				if row.Amount == nil || row.Rate == nil {
					rated = false
					break
				}
				value, ok := findDecimal(*row.Amount, 2)
				if !ok || math.MaxInt64-sum < value {
					return Result{}, ErrInvoice
				}
				sum += value
				if count == 0 {
					firstRate = *row.Rate
				} else if *row.Rate != firstRate {
					uniform = false
				}
				count++
			}
			if rated && count > 0 && len(rows) < 40000 {
				recorded["amount"] = sum
				if uniform {
					recorded["tariff"] = firstRate
				}
			} else {
				result.Issues = append(result.Issues, "Проверьте тарифы и замеры на даты смены тарифа.")
			}
		}
	}
	for _, field := range []string{"previous", "current", "volume", "amount", "tariff"} {
		value, ok := billed[field]
		if !ok {
			continue
		}
		scale := 6
		if field == "amount" || field == "tariff" {
			scale = 2
		}
		check := Check{Field: field, Billed: asDecimal(value, scale), Status: "pending"}
		if valueInLog, ok := recorded[field]; ok {
			check.Recorded = asDecimal(valueInLog, scale)
			diff := value - valueInLog
			check.Difference = asDecimal(diff, scale)
			check.Status = "match"
			if diff != 0 && !(field == "amount" && diff >= -1 && diff <= 1) {
				check.Status = "mismatch"
			}
		}
		if check.Status == "mismatch" || check.Status == "pending" && result.Status == "match" {
			result.Status = check.Status
		}
		result.Checks = append(result.Checks, check)
	}
	payload, err := json.Marshal(result)
	if err != nil {
		return Result{}, err
	}
	digest := sha256.Sum256(payload)
	result.Fingerprint = hex.EncodeToString(digest[:])
	if !commit {
		return result, tx.Commit(ctx)
	}
	if fingerprint != result.Fingerprint {
		return Result{}, ErrStale
	}
	err = tx.QueryRow(ctx, `
		INSERT INTO supplier_checks(branch_id,meter_id,fingerprint,snapshot,reviewer) VALUES($1,$2,$3,$4,$5)
		ON CONFLICT(fingerprint) DO UPDATE SET fingerprint=excluded.fingerprint RETURNING id
	`, branch, invoice.MeterID, result.Fingerprint, payload, actor.Name).Scan(&result.ID)
	if err != nil {
		return Result{}, err
	}
	return result, tx.Commit(ctx)
}

func History(ctx context.Context, db *pgxpool.Pool, a access.Account, branch int64) ([]Result, error) {
	rows, err := db.Query(ctx, `SELECT h.id,h.snapshot,h.reviewer,h.created_at FROM branches b
		JOIN supplier_checks h ON h.branch_id=b.id WHERE `+inventory.Scope+` AND b.id=$3 ORDER BY h.id DESC LIMIT 100`,
		a.RegionID, a.BranchID, branch)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (Result, error) {
		var result Result
		var id int64
		var reviewer string
		var created time.Time
		err := row.Scan(&id, &result, &reviewer, &created)
		result.ID, result.Reviewer, result.Created = id, reviewer, created.UTC().Format(time.RFC3339)
		return result, err
	})
}
