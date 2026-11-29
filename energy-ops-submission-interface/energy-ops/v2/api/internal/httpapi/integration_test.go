package httpapi_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"energyops/internal/access"
	"energyops/internal/analysis"
	"energyops/internal/database"
	"energyops/internal/httpapi"
	"energyops/internal/inventory"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

func TestDispatcherWorkflow(t *testing.T) {
	dsn := os.Getenv("ENERGY_TEST_DATABASE")
	if dsn == "" {
		t.Skip("set ENERGY_TEST_DATABASE to an empty PostgreSQL database dedicated to tests")
	}

	ctx := context.Background()
	admin, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close()
	config := admin.Config()
	schema := fmt.Sprintf("dispatcher_test_%d", time.Now().UnixNano())
	quoted := pgx.Identifier{schema}.Sanitize()
	if _, err := admin.Exec(ctx, "CREATE SCHEMA "+quoted); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if _, err := admin.Exec(ctx, "DROP SCHEMA "+quoted+" CASCADE"); err != nil {
			t.Error(err)
		}
	}()
	config.ConnConfig.RuntimeParams["search_path"] = schema
	db, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	const password = "integration-test-password"
	for range 2 {
		if err := database.Migrate(ctx, db); err != nil {
			t.Fatal(err)
		}
		if err := database.SeedDemo(ctx, db, password); err != nil {
			t.Fatal(err)
		}
	}
	accounts, err := access.New(db)
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(httpapi.Server{DB: db, Access: accounts}.Handler())
	defer server.Close()

	call := func(client *http.Client, method, path string, body any, want int, output any) {
		t.Helper()
		var raw []byte
		if body != nil {
			raw, err = json.Marshal(body)
			if err != nil {
				t.Fatal(err)
			}
		}
		req, err := http.NewRequest(method, server.URL+"/api/v1"+path, bytes.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if res.StatusCode != want {
			var problem any
			_ = json.NewDecoder(res.Body).Decode(&problem)
			t.Fatalf("%s %s returned %d, want %d (%v)", method, path, res.StatusCode, want, problem)
		}
		if output != nil {
			if err := json.NewDecoder(res.Body).Decode(output); err != nil {
				t.Fatal(err)
			}
		}
	}
	login := func(role string) *http.Client {
		jar, err := cookiejar.New(nil)
		if err != nil {
			t.Fatal(err)
		}
		client := &http.Client{Jar: jar}
		call(client, "POST", "/session", map[string]string{"login": role, "password": password}, 200, nil)
		return client
	}

	operator := login("operations")
	var summary analysis.Summary
	call(operator, "GET", "/summary?month=2026-10&resource=heat", nil, 200, &summary)
	if summary.Branches != 10 || summary.Complete != 7 || len(summary.Alerts) != 1 {
		t.Fatalf("unexpected summary: %+v", summary)
	}
	alert := summary.Alerts[0]
	if alert.Name != "ОПС Кедровое" || alert.Peers != 5 || alert.ExcessKopecks == nil || *alert.ExcessKopecks != 824857 {
		t.Fatalf("unexpected alert: %+v", alert)
	}

	work := map[string]any{"branchId": alert.BranchID, "resource": "heat", "month": "2026-10", "due": "2026-12-01"}
	var first, second struct {
		ID int64 `json:"id"`
	}
	call(operator, "POST", "/work-orders", work, 200, &first)
	call(operator, "POST", "/work-orders", work, 200, &second)
	if first.ID == 0 || first.ID != second.ID {
		t.Fatalf("repeat work request created a different order: %v, %v", first, second)
	}

	employee := login("employee")
	var branches []inventory.Branch
	call(employee, "GET", "/branches", nil, 200, &branches)
	if len(branches) != 1 || branches[0].ID != alert.BranchID {
		t.Fatalf("employee scope returned unexpected branches: %+v", branches)
	}
	input := inventory.BranchInput{
		RegionID: branches[0].RegionID, Code: "OPS-TEST", Name: "Тестовое ОПС",
		Type: "Городское", Address: "Учебная улица", Area: "123.45", Floors: 2,
		Hours: "09:00–18:00", Contact: "Оператор", Resources: []string{"unknown"},
	}
	call(operator, "POST", "/branches", input, 400, nil)
	input.Resources = []string{"water"}
	call(employee, "POST", "/branches", input, 403, nil)
	var createdBranch struct {
		ID int64 `json:"id"`
	}
	call(operator, "POST", "/branches", input, 201, &createdBranch)
	call(operator, "POST", "/branches", input, 409, nil)
	var meters []inventory.Meter
	call(operator, "GET", "/meters", nil, 200, &meters)
	var attached bool
	for _, meter := range meters {
		if meter.BranchID == createdBranch.ID && meter.Resource == "water" {
			attached = true
		}
	}
	if !attached {
		t.Fatal("the selected water meter was not created with the branch")
	}
	for _, meter := range meters {
		if meter.Resource != "gas" {
			continue
		}
		reading := map[string]any{"meterId": meter.ID, "day": "2027-01-08", "value": "9000.123456"}
		call(employee, "POST", "/readings", reading, 404, nil)
		var duplicate struct {
			Created bool `json:"created"`
		}
		call(operator, "POST", "/readings", reading, 201, nil)
		call(operator, "POST", "/readings", reading, 200, &duplicate)
		if duplicate.Created {
			t.Fatal("duplicate reading was marked as created")
		}
		reading["value"] = "9001"
		call(operator, "POST", "/readings", reading, 409, nil)
		return
	}
	t.Fatal("demo gas meter is missing")
}
