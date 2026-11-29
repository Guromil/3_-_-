package httpapi

import (
	"errors"
	"net/http"
	"strconv"
	"time"

	"energyops/internal/access"
	"energyops/internal/operations"
)

type pagination struct {
	limit, offset int
	explicit      bool
}

func readPage(w http.ResponseWriter, r *http.Request, fallback int) (pagination, bool) {
	q := r.URL.Query()
	if !q.Has("limit") && !q.Has("offset") {
		return pagination{limit: fallback}, true
	}
	limit, err := strconv.Atoi(q.Get("limit"))
	offset, offsetErr := strconv.Atoi("0" + q.Get("offset"))
	if err != nil || limit < 1 || limit > 100 || offsetErr != nil {
		problem(w, 400, "invalid-page", "Проверьте размер и смещение страницы.")
		return pagination{}, false
	}
	return pagination{limit: limit + 1, offset: offset, explicit: true}, true
}

func sendPage[T any](w http.ResponseWriter, page pagination, rows []T) {
	if page.explicit {
		more := len(rows) == page.limit
		if more {
			rows = rows[:page.limit-1]
		}
		w.Header().Set("X-Has-More", strconv.FormatBool(more))
	}
	send(w, 200, rows)
}

func (s Server) calendar(w http.ResponseWriter, r *http.Request, a access.Account) {
	month, ok := parseMonth(r.URL.Query().Get("month"))
	if !ok {
		problem(w, 400, "invalid-month", "Выберите месяц календаря.")
		return
	}
	result, err := operations.Calendar(r.Context(), s.DB, a, month.Format(time.DateOnly), r.URL.Query().Get("mine") == "1")
	if !failure(w, r, err) {
		send(w, 200, result)
	}
}

func (s Server) rescheduleWork(w http.ResponseWriter, r *http.Request, a access.Account) {
	if !allowed(w, operations.CanManage(a)) {
		return
	}
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id < 1 {
		problem(w, 400, "work-id", "Проверьте номер работы.")
		return
	}
	var input struct {
		Due      string `json:"due"`
		Assignee string `json:"assignee"`
	}
	if !decode(w, r, &input) {
		return
	}
	due, err := time.Parse(time.DateOnly, input.Due)
	if err != nil {
		problem(w, 400, "work-date", "Укажите срок работы.")
		return
	}
	err = operations.Reschedule(r.Context(), s.DB, a, id, due, input.Assignee)
	if errors.Is(err, operations.ErrWork) {
		problem(w, 400, "invalid-work", err.Error())
		return
	}
	if !failure(w, r, err) {
		w.WriteHeader(http.StatusNoContent)
	}
}
