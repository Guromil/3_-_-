package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"time"

	"energyops/internal/access"
	"energyops/internal/analysis"
	"energyops/internal/floorplan"
	"energyops/internal/inventory"
	"energyops/internal/metering"
	"energyops/internal/operations"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const sessionCookie = "energy_v2_session"

type Server struct {
	DB           *pgxpool.Pool
	Access       *access.Service
	SecureCookie bool
	PublicOrigin string
	LocalSetup   bool
}

func (s Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", s.health)
	mux.HandleFunc("GET /api/v1/session", s.session)
	mux.HandleFunc("POST /api/v1/session", s.login)
	mux.HandleFunc("POST /api/v1/register", s.register)
	mux.HandleFunc("DELETE /api/v1/session", s.logout)
	mux.HandleFunc("GET /api/v1/me", s.protected(s.profile))
	mux.HandleFunc("PUT /api/v1/me", s.protected(s.profile))
	mux.HandleFunc("PUT /api/v1/preferences", s.protected(s.preferences))
	mux.HandleFunc("POST /api/v1/password", s.protected(s.password))
	mux.HandleFunc("POST /api/v1/accounts", s.protected(s.addAccount))
	mux.HandleFunc("GET /api/v1/branches", s.protected(s.branches))
	mux.HandleFunc("POST /api/v1/branches", s.protected(s.createBranch))
	mux.HandleFunc("GET /api/v1/branches/{id}", s.protected(s.branch))
	mux.HandleFunc("GET /api/v1/regions", s.protected(s.regions))
	mux.HandleFunc("POST /api/v1/regions", s.protected(s.regions))
	mux.HandleFunc("GET /api/v1/branches/{id}/profile", s.protected(s.branchProfile))
	mux.HandleFunc("PUT /api/v1/branches/{id}/profile", s.protected(s.branchProfile))
	mux.HandleFunc("GET /api/v1/branches/{id}/plan", s.protected(s.loadPlan))
	mux.HandleFunc("GET /api/v1/branches/{id}/documents", s.protected(s.documents))
	mux.HandleFunc("GET /api/v1/branches/{id}/report", s.protected(s.branchReport))
	mux.HandleFunc("GET /api/v1/branches/{id}/comparison", s.protected(s.comparePeriod))
	mux.HandleFunc("POST /api/v1/branches/{id}/documents", s.protected(s.documents))
	mux.HandleFunc("PUT /api/v1/branches/{id}/documents/{document}", s.protected(s.documents))
	mux.HandleFunc("GET /api/v1/branches/{id}/documents/{document}/file", s.protected(s.downloadDocument))
	mux.HandleFunc("GET /api/v1/branches/{id}/reconciliations", s.protected(s.reconciliation))
	mux.HandleFunc("POST /api/v1/branches/{id}/reconciliations", s.protected(s.reconciliation))
	mux.HandleFunc("POST /api/v1/ocr/meter", s.protected(s.recognize))
	mux.HandleFunc("POST /api/v1/ocr/receipt", s.protected(s.recognize))
	mux.HandleFunc("PUT /api/v1/branches/{id}/plan", s.protected(s.savePlan))
	mux.HandleFunc("GET /api/v1/meters", s.protected(s.meters))
	mux.HandleFunc("POST /api/v1/branches/{id}/meters", s.protected(s.addResourceMeter))
	mux.HandleFunc("GET /api/v1/readings", s.protected(s.readings))
	mux.HandleFunc("GET /api/v1/my-readings", s.protected(s.readings))
	mux.HandleFunc("POST /api/v1/readings", s.protected(s.saveReading))
	mux.HandleFunc("GET /api/v1/consumption", s.protected(s.consumption))
	mux.HandleFunc("POST /api/v1/import", s.protected(s.importReadings))
	mux.HandleFunc("GET /api/v1/export", s.protected(s.exportReadings))
	mux.HandleFunc("GET /api/v1/branches/{id}/tariffs", s.protected(s.tariffs))
	mux.HandleFunc("GET /api/v1/catalog", s.protected(s.getCatalog))
	mux.HandleFunc("POST /api/v1/catalog", s.protected(s.addCatalog))
	mux.HandleFunc("POST /api/v1/custom-fields", s.protected(s.addCatalog))
	mux.HandleFunc("GET /api/v1/branches/{id}/custom", s.protected(s.customValues))
	mux.HandleFunc("PUT /api/v1/branches/{id}/custom", s.protected(s.customValues))
	mux.HandleFunc("POST /api/v1/branches/{id}/tariffs", s.protected(s.tariffs))
	mux.HandleFunc("GET /api/v1/summary", s.protected(s.summary))
	mux.HandleFunc("POST /api/v1/assistant", s.protected(s.askAssistant))
	mux.HandleFunc("GET /api/v1/branches/{id}/context", s.protected(s.analysisContext))
	mux.HandleFunc("PUT /api/v1/branches/{id}/context", s.protected(s.analysisContext))
	mux.HandleFunc("GET /api/v1/branches/{id}/analytics/{tool}", s.protected(s.analysisTools))
	mux.HandleFunc("GET /api/v1/work-orders", s.protected(s.work))
	mux.HandleFunc("GET /api/v1/work-calendar", s.protected(s.calendar))
	mux.HandleFunc("PATCH /api/v1/work-orders/{id}", s.protected(s.rescheduleWork))
	mux.HandleFunc("POST /api/v1/work-orders", s.protected(s.addWork))
	mux.HandleFunc("POST /api/v1/work-orders/manual", s.protected(s.manualWork))
	mux.HandleFunc("POST /api/v1/work-orders/{id}/complete", s.protected(s.completeWork))
	mux.HandleFunc("POST /api/v1/work-orders/{id}/reopen", s.protected(s.completeWork))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			origin := r.Header.Get("Origin")
			fetchSite := r.Header.Get("Sec-Fetch-Site")
			if (origin != "" && origin != s.PublicOrigin) || fetchSite == "cross-site" {
				problem(w, http.StatusForbidden, "origin", "Источник запроса не разрешён.")
				return
			}
		}
		mux.ServeHTTP(w, r)
	})
}

func (s Server) health(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), time.Second)
	defer cancel()
	if err := s.DB.Ping(ctx); err != nil {
		problem(w, http.StatusServiceUnavailable, "database", "База данных недоступна.")
		return
	}
	send(w, http.StatusOK, map[string]bool{"ready": true})
}

func token(r *http.Request) string {
	cookie, err := r.Cookie(sessionCookie)
	if err != nil {
		return ""
	}
	return cookie.Value
}

func (s Server) setSession(w http.ResponseWriter, value string, age int) {
	http.SetCookie(w, &http.Cookie{Name: sessionCookie, Value: value, Path: "/", MaxAge: age,
		HttpOnly: true, Secure: s.SecureCookie, SameSite: http.SameSiteStrictMode})
}

func (s Server) session(w http.ResponseWriter, r *http.Request) {
	account, err := s.Access.Account(r.Context(), token(r))
	if errors.Is(err, pgx.ErrNoRows) {
		mode, err := s.registrationMode(r)
		if !failure(w, r, err) {
			send(w, http.StatusOK, map[string]any{"account": nil, "registration": mode})
		}
		return
	}
	if failure(w, r, err) {
		return
	}
	send(w, http.StatusOK, map[string]any{"account": account})
}

func (s Server) registrationMode(r *http.Request) (string, error) {
	if !s.LocalSetup {
		return "", nil
	}
	empty, err := s.Access.SetupNeeded(r.Context())
	if empty {
		return "setup", err
	}
	return "", err
}

func (s Server) register(w http.ResponseWriter, r *http.Request) {
	mode, err := s.registrationMode(r)
	if failure(w, r, err) || !allowed(w, mode != "") {
		return
	}
	var input access.NewAccount
	if !decode(w, r, &input) {
		return
	}
	err = s.Access.FirstAdmin(r.Context(), input)
	if err != nil {
		profileResult(w, r, err)
		return
	}
	session, err := s.Access.Start(r.Context(), input.Login, input.Password)
	if failure(w, r, err) {
		return
	}
	s.setSession(w, session, int(access.Lifetime.Seconds()))
	send(w, 201, map[string]bool{"signedIn": true})
}

func (s Server) login(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Login    string `json:"login"`
		Password string `json:"password"`
	}
	if !decode(w, r, &input) {
		return
	}
	session, err := s.Access.Start(r.Context(), input.Login, input.Password)
	if errors.Is(err, access.ErrInvalidLogin) {
		problem(w, http.StatusUnauthorized, "invalid-login", err.Error())
		return
	}
	if failure(w, r, err) {
		return
	}
	if old := token(r); old != "" {
		if err := s.Access.End(r.Context(), old); err != nil {
			slog.Warn("discard previous session", "error", err)
		}
	}
	s.setSession(w, session, int(access.Lifetime.Seconds()))
	send(w, http.StatusOK, map[string]bool{"signedIn": true})
}

func (s Server) logout(w http.ResponseWriter, r *http.Request) {
	if failure(w, r, s.Access.End(r.Context(), token(r))) {
		return
	}
	s.setSession(w, "", -1)
	w.WriteHeader(http.StatusNoContent)
}

type signedHandler func(http.ResponseWriter, *http.Request, access.Account)

func (s Server) protected(handler signedHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		account, err := s.Access.Account(r.Context(), token(r))
		if errors.Is(err, pgx.ErrNoRows) {
			problem(w, http.StatusUnauthorized, "login-required", "Войдите в сервис.")
			return
		}
		if !failure(w, r, err) {
			handler(w, r, account)
		}
	}
}

func (s Server) branches(w http.ResponseWriter, r *http.Request, a access.Account) {
	page, ok := readPage(w, r, 0)
	if !ok {
		return
	}
	q := r.URL.Query()
	region, err := strconv.ParseInt("0"+q.Get("region"), 10, 64)
	if err != nil || len(q.Get("q")) > 400 || len(q.Get("type")) > 160 {
		problem(w, 400, "invalid-filter", "Проверьте фильтры реестра.")
		return
	}
	result, err := inventory.SearchBranches(r.Context(), s.DB, a, region, q.Get("type"), strings.TrimSpace(q.Get("q")), page.limit, page.offset)
	if !failure(w, r, err) {
		sendPage(w, page, result)
	}
}

func (s Server) branch(w http.ResponseWriter, r *http.Request, a access.Account) {
	id, ok := planBranchID(w, r)
	if !ok {
		return
	}
	branch, err := inventory.GetBranch(r.Context(), s.DB, a, id)
	if !failure(w, r, err) {
		send(w, 200, branch)
	}
}

func (s Server) createBranch(w http.ResponseWriter, r *http.Request, a access.Account) {
	if !allowed(w, operations.CanManage(a)) {
		return
	}
	var input inventory.BranchInput
	if !decode(w, r, &input) {
		return
	}
	id, err := inventory.CreateBranch(r.Context(), s.DB, a, input)
	switch {
	case errors.Is(err, inventory.ErrInvalidBranch):
		problem(w, http.StatusBadRequest, "branch-invalid", err.Error())
	case errors.Is(err, inventory.ErrDuplicateCode):
		problem(w, http.StatusConflict, "branch-code-exists", err.Error())
	case failure(w, r, err):
		return
	default:
		send(w, http.StatusCreated, map[string]int64{"id": id})
	}
}

func (s Server) meters(w http.ResponseWriter, r *http.Request, a access.Account) {
	result, err := inventory.Meters(r.Context(), s.DB, a)
	if !failure(w, r, err) {
		send(w, http.StatusOK, result)
	}
}

func (s Server) addResourceMeter(w http.ResponseWriter, r *http.Request, a access.Account) {
	if !allowed(w, operations.CanManage(a)) {
		return
	}
	id, ok := planBranchID(w, r)
	if !ok {
		return
	}
	var input struct {
		Resource string `json:"resource"`
	}
	if !decode(w, r, &input) {
		return
	}
	err := inventory.AddResourceMeter(r.Context(), s.DB, a, id, input.Resource)
	if errors.Is(err, inventory.ErrMeterResource) {
		problem(w, 400, "meter-resource", err.Error())
		return
	}
	if !failure(w, r, err) {
		w.WriteHeader(http.StatusNoContent)
	}
}

func (s Server) readings(w http.ResponseWriter, r *http.Request, a access.Account) {
	page, ok := readPage(w, r, 100)
	if !ok {
		return
	}
	filter, ok := intervalFilter(r, page.limit)
	if !ok {
		problem(w, 400, "invalid-filter", "Проверьте фильтры журнала показаний.")
		return
	}
	filter.Offset = page.offset
	result, err := metering.List(r.Context(), s.DB, a, filter, r.URL.Path == "/api/v1/my-readings")
	if !failure(w, r, err) {
		sendPage(w, page, result)
	}
}

func (s Server) saveReading(w http.ResponseWriter, r *http.Request, a access.Account) {
	if !allowed(w, a.CanWriteReadings()) {
		return
	}
	var input metering.Input
	if !decode(w, r, &input) {
		return
	}
	created, err := metering.Save(r.Context(), s.DB, a, input)
	switch {
	case errors.Is(err, metering.ErrInput):
		problem(w, http.StatusBadRequest, "reading-invalid", err.Error())
	case errors.Is(err, metering.ErrConflict):
		problem(w, http.StatusConflict, "reading-conflict", err.Error())
	case failure(w, r, err):
		return
	default:
		status := http.StatusOK
		if created {
			status = http.StatusCreated
		}
		send(w, status, map[string]bool{"created": created})
	}
}

func (s Server) summary(w http.ResponseWriter, r *http.Request, a access.Account) {
	q := r.URL.Query()
	month, err := time.Parse("2006-01", q.Get("month"))
	region, regionErr := strconv.ParseInt(q.Get("region"), 10, 64)
	if q.Get("region") == "" {
		regionErr = nil
	}
	resource := q.Get("resource")
	if err != nil || month.Year() < 2000 || month.Year() > 2100 || regionErr != nil || region < 0 || resource == "" {
		problem(w, http.StatusBadRequest, "invalid-filter", "Проверьте месяц, регион и ресурс.")
		return
	}
	if a.RegionID != nil && region != 0 && region != *a.RegionID {
		problem(w, http.StatusNotFound, "not-found", "Регион недоступен.")
		return
	}
	result, err := analysis.BuildWithScope(r.Context(), s.DB, a, month, resource, region, q.Get("scope") == "network")
	if !failure(w, r, err) {
		send(w, http.StatusOK, result)
	}
}

func (s Server) work(w http.ResponseWriter, r *http.Request, a access.Account) {
	month := r.URL.Query().Get("month")
	if month != "" {
		if _, err := time.Parse("2006-01", month); err != nil {
			problem(w, 400, "invalid-month", "Выберите месяц календаря.")
			return
		}
		month += "-01"
	}
	page, ok := readPage(w, r, 500)
	if !ok {
		return
	}
	day := r.URL.Query().Get("day")
	if day != "" {
		if _, err := time.Parse(time.DateOnly, day); err != nil {
			problem(w, 400, "invalid-day", "Выберите день календаря.")
			return
		}
	}
	result, err := operations.List(r.Context(), s.DB, a, month, day, page.limit, page.offset, r.URL.Query().Get("mine") == "1")
	if !failure(w, r, err) {
		sendPage(w, page, result)
	}
}

func (s Server) addWork(w http.ResponseWriter, r *http.Request, a access.Account) {
	if !allowed(w, operations.CanManage(a)) {
		return
	}
	var input struct {
		BranchID int64  `json:"branchId"`
		Resource string `json:"resource"`
		Month    string `json:"month"`
		Due      string `json:"due"`
		Assignee string `json:"assignee"`
	}
	if !decode(w, r, &input) {
		return
	}
	month, monthErr := time.Parse("2006-01", input.Month)
	due, dueErr := time.Parse(time.DateOnly, input.Due)
	if monthErr != nil || dueErr != nil || due.Year() < 2000 || due.Year() > 2100 || month.Year() < 2000 || month.Year() > 2100 {
		problem(w, http.StatusBadRequest, "work-date", "Укажите месяц и срок проверки.")
		return
	}
	id, scheduled, err := operations.Create(r.Context(), s.DB, a, input.BranchID, input.Resource, month, due, input.Assignee)
	if errors.Is(err, operations.ErrWork) {
		problem(w, 400, "invalid-work", err.Error())
		return
	}
	if !failure(w, r, err) {
		send(w, http.StatusOK, map[string]any{"id": id, "due": scheduled})
	}
}

func (s Server) completeWork(w http.ResponseWriter, r *http.Request, a access.Account) {
	if !allowed(w, operations.CanManage(a)) {
		return
	}
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		problem(w, http.StatusBadRequest, "work-id", "Проверьте номер работы.")
		return
	}
	updated, err := operations.Complete(r.Context(), s.DB, a, id, strings.HasSuffix(r.URL.Path, "/complete"))
	if failure(w, r, err) {
		return
	}
	if !updated {
		problem(w, http.StatusNotFound, "not-found", "Работа недоступна.")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s Server) manualWork(w http.ResponseWriter, r *http.Request, a access.Account) {
	if !allowed(w, operations.CanManage(a)) {
		return
	}
	var input operations.ManualWork
	if !decode(w, r, &input) {
		return
	}
	id, err := operations.CreateManual(r.Context(), s.DB, a, input)
	if errors.Is(err, operations.ErrWork) {
		problem(w, 400, "invalid-work", err.Error())
		return
	}
	if !failure(w, r, err) {
		send(w, 201, map[string]int64{"id": id})
	}
}

func send(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func (s Server) loadPlan(w http.ResponseWriter, r *http.Request, a access.Account) {
	id, ok := planBranchID(w, r)
	if !ok {
		return
	}
	result, err := floorplan.Load(r.Context(), s.DB, a, id)
	if !failure(w, r, err) {
		send(w, http.StatusOK, result)
	}
}

func (s Server) savePlan(w http.ResponseWriter, r *http.Request, a access.Account) {
	if !allowed(w, operations.CanManage(a)) {
		return
	}
	id, ok := planBranchID(w, r)
	if !ok {
		return
	}
	var input floorplan.Plan
	if !decodeLimited(w, r, &input, floorplan.MaxBody) {
		return
	}
	result, err := floorplan.Save(r.Context(), s.DB, a, id, input)
	switch {
	case errors.Is(err, floorplan.ErrInvalid):
		problem(w, http.StatusBadRequest, "invalid-plan", err.Error())
	case errors.Is(err, floorplan.ErrConflict):
		problem(w, http.StatusConflict, "plan-conflict", err.Error())
	case failure(w, r, err):
		return
	default:
		send(w, http.StatusOK, result)
	}
}

func planBranchID(w http.ResponseWriter, r *http.Request) (int64, bool) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id <= 0 {
		problem(w, http.StatusBadRequest, "invalid-branch", "Проверьте номер отделения.")
		return 0, false
	}
	return id, true
}

func problem(w http.ResponseWriter, status int, code, message string) {
	send(w, status, map[string]string{"code": code, "message": message})
}

func allowed(w http.ResponseWriter, permitted bool) bool {
	if !permitted {
		problem(w, http.StatusForbidden, "forbidden", "У вашей роли нет права на это действие.")
	}
	return permitted
}

func failure(w http.ResponseWriter, r *http.Request, err error) bool {
	switch {
	case err == nil:
		return false
	case errors.Is(err, pgx.ErrNoRows):
		problem(w, http.StatusNotFound, "not-found", "Запись недоступна.")
	default:
		slog.Error("request failed", "method", r.Method, "route", r.Pattern, "error", err)
		problem(w, http.StatusInternalServerError, "server-error", "Сервис не смог выполнить запрос.")
	}
	return true
}

func decode(w http.ResponseWriter, r *http.Request, value any) bool {
	return decodeLimited(w, r, value, 8*1024)
}

func decodeLimited(w http.ResponseWriter, r *http.Request, value any, limit int64) bool {
	media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || media != "application/json" {
		problem(w, http.StatusUnsupportedMediaType, "json-required", "Отправьте данные в формате JSON.")
		return false
	}
	parser := json.NewDecoder(http.MaxBytesReader(w, r.Body, limit))
	parser.DisallowUnknownFields()
	err = parser.Decode(value)
	if err == nil {
		if err = parser.Decode(new(any)); err == io.EOF {
			return true
		}
	}
	var oversized *http.MaxBytesError
	if errors.As(err, &oversized) {
		problem(w, http.StatusRequestEntityTooLarge, "body-too-large", "Файл или запрос превышает допустимый размер.")
	} else {
		problem(w, http.StatusBadRequest, "invalid-json", "Проверьте формат запроса.")
	}
	return false
}
