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
	"time"

	"energyops/internal/access"
	"energyops/internal/analysis"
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
}

func (s Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", s.health)
	mux.HandleFunc("GET /api/v1/session", s.session)
	mux.HandleFunc("POST /api/v1/session", s.login)
	mux.HandleFunc("DELETE /api/v1/session", s.logout)
	mux.HandleFunc("GET /api/v1/branches", s.protected(s.branches))
	mux.HandleFunc("POST /api/v1/branches", s.protected(s.createBranch))
	mux.HandleFunc("GET /api/v1/meters", s.protected(s.meters))
	mux.HandleFunc("GET /api/v1/readings", s.protected(s.readings))
	mux.HandleFunc("POST /api/v1/readings", s.protected(s.saveReading))
	mux.HandleFunc("GET /api/v1/summary", s.protected(s.summary))
	mux.HandleFunc("GET /api/v1/work-orders", s.protected(s.work))
	mux.HandleFunc("POST /api/v1/work-orders", s.protected(s.addWork))
	mux.HandleFunc("POST /api/v1/work-orders/{id}/complete", s.protected(s.completeWork))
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
		send(w, http.StatusOK, map[string]any{"account": nil})
		return
	}
	if failure(w, r, err) {
		return
	}
	send(w, http.StatusOK, map[string]any{"account": account})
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
	result, err := inventory.Branches(r.Context(), s.DB, a)
	if !failure(w, r, err) {
		send(w, http.StatusOK, result)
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

func (s Server) readings(w http.ResponseWriter, r *http.Request, a access.Account) {
	var branch int64
	if value := r.URL.Query().Get("branch"); value != "" {
		id, err := strconv.ParseInt(value, 10, 64)
		if err != nil || id <= 0 {
			problem(w, http.StatusBadRequest, "invalid-branch", "Проверьте номер отделения.")
			return
		}
		branch = id
	}
	result, err := metering.List(r.Context(), s.DB, a, branch)
	if !failure(w, r, err) {
		send(w, http.StatusOK, result)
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
	result, err := analysis.Build(r.Context(), s.DB, a, month, resource, region)
	if !failure(w, r, err) {
		send(w, http.StatusOK, result)
	}
}

func (s Server) work(w http.ResponseWriter, r *http.Request, a access.Account) {
	result, err := operations.List(r.Context(), s.DB, a)
	if !failure(w, r, err) {
		send(w, http.StatusOK, result)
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
	id, err := operations.Create(r.Context(), s.DB, a, input.BranchID, input.Resource, month, due)
	if !failure(w, r, err) {
		send(w, http.StatusOK, map[string]int64{"id": id})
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
	updated, err := operations.Complete(r.Context(), s.DB, a, id)
	if failure(w, r, err) {
		return
	}
	if !updated {
		problem(w, http.StatusNotFound, "not-found", "Работа недоступна.")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func send(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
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
	media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || media != "application/json" {
		problem(w, http.StatusUnsupportedMediaType, "json-required", "Отправьте данные в формате JSON.")
		return false
	}
	parser := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8*1024))
	parser.DisallowUnknownFields()
	if parser.Decode(value) != nil || parser.Decode(new(any)) != io.EOF {
		problem(w, http.StatusBadRequest, "invalid-json", "Проверьте формат запроса.")
		return false
	}
	return true
}
