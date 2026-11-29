package httpapi

import (
	"encoding/json"
	"errors"
	"net/http"

	"energyops/internal/access"
	"energyops/internal/catalog"
	"energyops/internal/operations"
)

func (s Server) getCatalog(w http.ResponseWriter, r *http.Request, _ access.Account) {
	result, err := catalog.Load(r.Context(), s.DB)
	if !failure(w, r, err) {
		send(w, 200, result)
	}
}

func (s Server) addCatalog(w http.ResponseWriter, r *http.Request, a access.Account) {
	if !allowed(w, a.Role == "admin") {
		return
	}
	var err error
	if r.URL.Path == "/api/v1/custom-fields" {
		var input catalog.Field
		if !decode(w, r, &input) {
			return
		}
		err = catalog.AddField(r.Context(), s.DB, input)
	} else {
		var input catalog.Entry
		if !decode(w, r, &input) {
			return
		}
		err = catalog.AddEntry(r.Context(), s.DB, input)
	}
	catalogResult(w, r, err)
}

func (s Server) customValues(w http.ResponseWriter, r *http.Request, a access.Account) {
	id, ok := planBranchID(w, r)
	if !ok {
		return
	}
	if r.Method == http.MethodGet {
		result, err := catalog.Values(r.Context(), s.DB, a, id)
		if !failure(w, r, err) {
			send(w, 200, result)
		}
		return
	}
	if !allowed(w, operations.CanManage(a)) {
		return
	}
	var values map[int64]json.RawMessage
	if !decodeLimited(w, r, &values, 100*1024) {
		return
	}
	catalogResult(w, r, catalog.SaveValues(r.Context(), s.DB, a, id, values))
}

func catalogResult(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, catalog.ErrInvalid):
		problem(w, 400, "catalog-invalid", err.Error())
	case errors.Is(err, catalog.ErrDuplicate):
		problem(w, 409, "catalog-duplicate", err.Error())
	case !failure(w, r, err):
		w.WriteHeader(204)
	}
}
