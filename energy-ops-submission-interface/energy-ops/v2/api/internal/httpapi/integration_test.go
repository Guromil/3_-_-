package httpapi_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"energyops/internal/access"
	"energyops/internal/analysis"
	"energyops/internal/assistant"
	"energyops/internal/catalog"
	"energyops/internal/database"
	"energyops/internal/documents"
	"energyops/internal/exchange"
	"energyops/internal/floorplan"
	"energyops/internal/httpapi"
	"energyops/internal/inventory"
	"energyops/internal/metering"
	"energyops/internal/operations"
	"energyops/internal/reconciliation"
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
		if err := database.SeedFixtures(ctx, db, password); err != nil {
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
		if text, ok := body.(string); ok {
			raw = []byte(text)
		} else if body != nil {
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

	work := map[string]any{"branchId": alert.BranchID, "resource": "heat", "month": "2026-10", "due": "2026-12-01", "assignee": "Инженер"}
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
	planPath := fmt.Sprintf("/branches/%d/plan", alert.BranchID)
	var current floorplan.Plan
	call(employee, "GET", planPath, nil, 200, &current)
	if current.Revision != 1 || len(current.Floors) != 1 || len(current.Floors[0].Rooms) == 0 {
		t.Fatalf("expected an editable fixture plan: %+v", current)
	}
	call(employee, "PUT", planPath, current, 403, nil)
	call(employee, "GET", fmt.Sprintf("/branches/%d/plan", alert.BranchID+1), nil, 404, nil)
	current.Floors[0].Rooms[0].Name = "Новый тамбур"
	var saved floorplan.Plan
	call(operator, "PUT", planPath, current, 200, &saved)
	if saved.Revision != current.Revision+1 {
		t.Fatalf("expected plan revision %d, got %d", current.Revision+1, saved.Revision)
	}
	call(operator, "PUT", planPath, current, 409, nil)
	call(employee, "GET", planPath, nil, 200, &saved)
	if saved.Floors[0].Rooms[0].Name != "Новый тамбур" {
		t.Fatalf("the plan edit did not persist: %+v", saved)
	}
	saved.Floors[0].Width = 0
	call(operator, "PUT", planPath, saved, 400, nil)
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
	base := fmt.Sprintf("/branches/%d", alert.BranchID)
	var heatID int64
	for _, meter := range meters {
		if meter.BranchID == alert.BranchID && meter.Resource == "heat" {
			heatID = meter.ID
		}
	}
	var bill reconciliation.Result
	invoice := reconciliation.Invoice{MeterID: heatID, Supplier: "Поставщик", Reference: "Т-101", From: "2026-10-01", To: "2026-11-01", Amount: "24297", Volume: "9.1"}
	call(operator, "POST", base+"/reconciliations", map[string]any{"invoice": invoice, "commit": false}, 200, &bill)
	if bill.Status != "mismatch" || len(bill.Checks) != 2 || bill.Checks[1].Recorded != "23212.98" || bill.Checks[1].Difference != "1084.02" {
		t.Fatalf("unexpected reconciliation: %+v", bill)
	}
	call(operator, "POST", base+"/reconciliations", map[string]any{"invoice": invoice, "commit": true, "fingerprint": "stale"}, 409, nil)
	call(operator, "POST", base+"/reconciliations", map[string]any{"invoice": invoice, "commit": true, "fingerprint": bill.Fingerprint}, 200, &bill)
	var history []reconciliation.Result
	call(employee, "GET", base+"/reconciliations", nil, 200, &history)
	if len(history) != 1 || history[0].ID != bill.ID || bill.ID == 0 {
		t.Fatalf("reconciliation not persisted: %+v", history)
	}

	var report struct {
		Intervals []metering.Consumption
		Alerts    []analysis.Alert
	}
	call(operator, "GET", base+"/report?from=2026-10-01&to=2026-10-31", nil, 200, &report)
	if len(report.Intervals) == 0 || len(report.Alerts) != 1 || report.Alerts[0].ExcessKopecks == nil || *report.Alerts[0].ExcessKopecks != 824857 {
		t.Fatalf("unexpected charge report: %+v", report)
	}
	var compared analysis.PeriodComparison
	call(operator, "GET", base+"/comparison?resource=heat&from=2026-10-01&to=2026-10-31", nil, 200, &compared)
	if compared.Days != 31 || compared.Cost == nil || *compared.Cost != "23212.98" || compared.PerVisitor == nil {
		t.Fatalf("unexpected comparison: %+v", compared)
	}
	call(operator, "GET", base+"/comparison?resource=heat&from=2026-10-05&to=2026-10-31", nil, 200, &compared)
	if compared.Days != 0 || compared.Total != nil || compared.Cost != nil {
		t.Fatalf("partial interval was included: %+v", compared)
	}
	var branchIntervals []metering.Consumption
	consumptionURL := fmt.Sprintf("/consumption?branch=%d&resource=heat&whole=1", alert.BranchID)
	call(operator, "GET", consumptionURL+"&from=2026-10-01&to=2026-10-31", nil, 200, &branchIntervals)
	if len(branchIntervals) != 1 || branchIntervals[0].Start == "" || branchIntervals[0].End == "" || branchIntervals[0].To != "2026-11-01" {
		t.Fatalf("incorrect branch readings: %+v", branchIntervals)
	}
	call(operator, "GET", consumptionURL+"&from=2026-10-05&to=2026-10-31", nil, 200, &branchIntervals)
	if len(branchIntervals) != 0 {
		t.Fatalf("partial branch interval was included: %+v", branchIntervals)
	}
	call(employee, "GET", "/branches/2/comparison?resource=heat&from=2026-10-01&to=2026-10-31", nil, 404, nil)
	call(employee, "POST", base+"/meters", map[string]string{"resource": "gas"}, 403, nil)
	call(operator, "POST", base+"/meters", map[string]string{"resource": "invalid"}, 400, nil)
	call(operator, "POST", base+"/meters", map[string]string{"resource": "gas"}, 204, nil)
	call(operator, "POST", base+"/meters", map[string]string{"resource": "gas"}, 204, nil)
	var afterAdding []inventory.Meter
	call(employee, "GET", "/meters", nil, 200, &afterAdding)
	count := 0
	for _, meter := range afterAdding {
		if meter.Resource == "gas" {
			count++
		}
	}
	if count != 1 {
		t.Fatalf("expected one gas meter after retry, found %d", count)
	}
	var prediction analysis.Forecast
	call(operator, "GET", base+"/analytics/forecast?month=2026-10&resource=heat&hdd=350&reduction=10", nil, 200, &prediction)
	if prediction.Baseline <= 0 || prediction.Scenario >= prediction.Baseline {
		t.Fatalf("unexpected forecast: %+v", prediction)
	}

	doc := documents.Input{Item: documents.Item{Title: "Акт", Category: "Поверка", Day: "2026-11-01", Filename: "act.txt"}, File: "dGVzdA=="}
	var createdDoc struct{ ID int64 }
	call(operator, "POST", base+"/documents", doc, 200, &createdDoc)
	filePath := fmt.Sprintf("%s/documents/%d/file", base, createdDoc.ID)
	response, err := employee.Get(server.URL + "/api/v1" + filePath)
	if err != nil {
		t.Fatal(err)
	}
	file, readErr := io.ReadAll(response.Body)
	response.Body.Close()
	if readErr != nil || response.StatusCode != 200 || string(file) != "test" {
		t.Fatalf("document download: %d %q %v", response.StatusCode, file, readErr)
	}

	call(operator, "POST", "/work-orders/manual", operations.ManualWork{BranchID: alert.BranchID, Kind: "repair", Title: "Проверить дверь", Due: "2026-12-14", Assignee: "Инженер"}, 201, nil)
	var calendar []operations.Work
	call(operator, "GET", "/work-orders?month=2026-12", nil, 200, &calendar)
	if len(calendar) != 2 || calendar[1].Kind != "repair" || calendar[1].Assignee != "Инженер" {
		t.Fatalf("unexpected work calendar %+v", calendar)
	}
	call(operator, "POST", fmt.Sprintf("/work-orders/%d/complete", calendar[1].ID), nil, 204, nil)
	call(operator, "POST", fmt.Sprintf("/work-orders/%d/reopen", calendar[1].ID), nil, 204, nil)

	adminAccount := login("admin")
	call(operator, "POST", "/custom-fields", catalog.Field{Kind: "boolean", Label: "Есть тамбур"}, 403, nil)
	call(adminAccount, "POST", "/custom-fields", catalog.Field{Kind: "boolean", Label: "Есть тамбур"}, 204, nil)
	var dictionaries catalog.Catalog
	call(employee, "GET", "/catalog", nil, 200, &dictionaries)
	if len(dictionaries.Fields) != 1 {
		t.Fatalf("custom field missing: %+v", dictionaries)
	}
	fieldID := dictionaries.Fields[0].ID
	call(operator, "PUT", base+"/custom", map[int64]bool{fieldID: true}, 204, nil)
	var values map[int64]bool
	call(employee, "GET", base+"/custom", nil, 200, &values)
	if !values[fieldID] {
		t.Fatal("custom value not persisted")
	}
	call(employee, "PUT", "/me", access.Profile{FullName: "Сотрудник ОПС", Email: "test@example.test"}, 204, nil)
	call(employee, "PUT", "/preferences", access.Preferences{Font: "system", Size: "large", Theme: "dark", Work: true}, 204, nil)
	var details access.Details
	call(employee, "GET", "/me", nil, 200, &details)
	if details.Profile.Email != "test@example.test" || details.Preferences.Theme != "dark" {
		t.Fatalf("profile not persisted: %+v", details)
	}

	var book bytes.Buffer
	if err := exchange.Write(&book, "xlsx", [][]any{{"meter", "day", "value"}, {heatID, "2028-01-01", "99999.125"}}); err != nil {
		t.Fatal(err)
	}
	response, err = operator.Post(server.URL+"/api/v1/import?filename=test.xlsx", "application/octet-stream", &book)
	if err != nil {
		t.Fatal(err)
	}
	var workbook metering.ImportResult
	readErr = json.NewDecoder(response.Body).Decode(&workbook)
	response.Body.Close()
	if readErr != nil || response.StatusCode != 200 || len(workbook.Results) != 1 || workbook.Results[0].Status != "new" {
		t.Fatalf("XLSX preview: %+v status=%d err=%v", workbook, response.StatusCode, readErr)
	}
	batch := fmt.Sprintf("meter;day;value\n%d;2028-01-01;99999,125\n%d;2028-01-02;bad\n", heatID, heatID)
	var imported metering.ImportResult
	call(operator, "POST", "/import?filename=test.csv&commit=1", batch, 200, &imported)
	if imported.Saved || len(imported.Results) != 2 || imported.Results[1].Status != "error" {
		t.Fatalf("invalid import did not roll back: %+v", imported)
	}
	call(operator, "POST", "/readings", metering.Input{MeterID: heatID, Day: "2028-01-01", Value: "99999.125"}, 201, nil)

	t.Run("billing on a tariff boundary", func(t *testing.T) {
		change := metering.Tariff{Resource: "heat", From: "2026-10-15", Kopecks: 300000}
		call(operator, "POST", base+"/tariffs", change, 204, nil)
		var intervals []metering.Consumption
		call(operator, "GET", fmt.Sprintf("/consumption?branch=%d&resource=heat&from=2026-10-02&to=2026-11-01", alert.BranchID), nil, 200, &intervals)
		if len(intervals) != 1 || intervals[0].Amount != nil || intervals[0].RateChange == nil || *intervals[0].RateChange != "2026-10-15" {
			t.Fatalf("missing tariff boundary reading: %+v", intervals)
		}
		var middle string
		err := db.QueryRow(ctx, "SELECT ($1::text::numeric+4.347)::text", intervals[0].Start).Scan(&middle)
		if err != nil {
			t.Fatal(err)
		}
		call(operator, "POST", "/readings", metering.Input{MeterID: heatID, Day: "2026-10-15", Value: middle}, 201, nil)
		var compared analysis.PeriodComparison
		call(operator, "GET", base+"/comparison?resource=heat&from=2026-10-01&to=2026-10-31", nil, 200, &compared)
		var updated analysis.Summary
		call(operator, "GET", "/summary?month=2026-10&resource=heat", nil, 200, &updated)
		site, err := analysis.FindSite(updated, alert.BranchID)
		if err != nil || site.Cost == nil || *site.Cost != 2464749 || compared.Cost == nil || *compared.Cost != "24647.49" {
			t.Fatalf("billing mismatch: cost=%v comparison=%+v err=%v", site.Cost, compared, err)
		}
	})

	t.Run("work rescheduling and recurrence", func(t *testing.T) {
		call(employee, "PATCH", fmt.Sprintf("/work-orders/%d", first.ID), map[string]string{"due": "2027-01-31", "assignee": "Инженер"}, 403, nil)
		call(operator, "PATCH", fmt.Sprintf("/work-orders/%d", first.ID), map[string]string{"due": "2027-01-31", "assignee": "Инженер ОПС"}, 204, nil)
		var due []operations.Work
		call(operator, "GET", "/work-orders?month=2027-01&day=2027-01-31", nil, 200, &due)
		if len(due) != 1 || due[0].ID != first.ID || due[0].Assignee != "Инженер ОПС" {
			t.Fatalf("schedule not saved: %+v", due)
		}
		var recurring struct{ ID int64 }
		call(operator, "POST", "/work-orders/manual", operations.ManualWork{
			BranchID: alert.BranchID, Kind: "maintenance", Title: "Осмотр", Due: "2027-01-31", Assignee: "Инженер ОПС", Recurrence: "monthly",
		}, 201, &recurring)
		for range 2 {
			call(operator, "POST", fmt.Sprintf("/work-orders/%d/complete", recurring.ID), nil, 204, nil)
		}
		call(operator, "GET", "/work-orders?month=2027-02", nil, 200, &due)
		if len(due) != 1 || due[0].Due != "2027-02-28" || due[0].Completed {
			t.Fatalf("recurrence mismatch: %+v", due)
		}
	})

	t.Run("scoped assistant and server filters", func(t *testing.T) {
		t.Setenv("ENERGY_OLLAMA_URL", "")
		call(&http.Client{}, "POST", "/assistant", assistant.Input{Question: "Какие отделения мне доступны?"}, 401, nil)
		var reply assistant.Reply
		call(employee, "POST", "/assistant", assistant.Input{Question: "Какие отделения мне доступны?"}, 200, &reply)
		if !strings.Contains(reply.Answer, "Кедровое") || strings.Contains(reply.Answer, "Берёзовое") {
			t.Fatalf("unexpected scope: %+v", reply)
		}
		call(employee, "POST", "/assistant", assistant.Input{Question: "Какой расход тепла у ОПС Кедровое за 2026-10?"}, 200, &reply)
		if reply.Link == nil || !strings.Contains(reply.Answer, "8.694 Гкал") {
			t.Fatalf("data question routed incorrectly: %+v", reply)
		}
		reply = assistant.Reply{}
		call(employee, "POST", "/assistant", assistant.Input{Question: "Расход тепла ОПС Берёзовое за 2026-10", BranchID: alert.BranchID}, 200, &reply)
		if reply.Link != nil || strings.Contains(reply.Answer, "Берёзовое") {
			t.Fatalf("unscoped answer: %+v", reply)
		}
		simulator := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != "POST" || r.URL.Path != "/api/chat" {
				t.Errorf("wrong provider endpoint %s %s", r.Method, r.URL.Path)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"message": map[string]string{"content": "{\"action\":\"measure\",\"branch\":\"OPS-002\",\"resource\":\"heat\",\"month\":\"2026-10\"}"}})
		}))
		defer simulator.Close()
		t.Setenv("ENERGY_OLLAMA_URL", simulator.URL)
		t.Setenv("ENERGY_OLLAMA_MODEL", "test")
		reply = assistant.Reply{}
		call(employee, "POST", "/assistant", assistant.Input{Question: "Какой расход?"}, 200, &reply)
		if reply.Link != nil || strings.Contains(reply.Answer, "Берёзовое") {
			t.Fatalf("provider expanded scope: %+v", reply)
		}
		call(operator, "POST", "/assistant", assistant.Input{Question: "Какой расход?"}, 200, &reply)
		if reply.Link == nil || !strings.Contains(reply.Answer, "Берёзовое") {
			t.Fatalf("operator did not receive accessible data: %+v", reply)
		}
		var filtered []inventory.Branch
		call(operator, "GET", "/branches?type=urban&q=кедровое&limit=1", nil, 200, &filtered)
		if len(filtered) != 1 || filtered[0].TypeCode != "urban" || filtered[0].ID != alert.BranchID {
			t.Fatalf("branch filter: %+v", filtered)
		}
		call(employee, "GET", "/branches?q=OPS-002&limit=1", nil, 200, &filtered)
		if len(filtered) != 0 {
			t.Fatalf("branch filter escaped scope: %+v", filtered)
		}
		var readings []metering.Reading
		call(operator, "GET", "/readings?resource=heat&limit=1&offset=1", nil, 200, &readings)
		if len(readings) != 1 {
			t.Fatalf("reading page: %+v", readings)
		}
	})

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
	t.Fatal("fixture gas meter is missing")
}
