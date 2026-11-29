package httpapi

import (
	"errors"
	"net/http"

	"energyops/internal/access"
	"energyops/internal/inventory"
	"energyops/internal/operations"
)

func (s Server) branchProfile(w http.ResponseWriter, r *http.Request, a access.Account) {
	id, ok := planBranchID(w, r)
	if !ok {
		return
	}
	if r.Method == http.MethodGet {
		profile, err := inventory.ConditionsOf(r.Context(), s.DB, a, id)
		if !failure(w, r, err) {
			send(w, 200, profile)
		}
		return
	}
	if !allowed(w, operations.CanManage(a)) {
		return
	}
	var input inventory.BranchProfile
	if !decodeLimited(w, r, &input, 450_000) {
		return
	}
	err := inventory.UpdateBranch(r.Context(), s.DB, a, id, input)
	switch {
	case errors.Is(err, inventory.ErrInvalidBranch):
		problem(w, 400, "branch-invalid", err.Error())
	case errors.Is(err, inventory.ErrDuplicateCode), errors.Is(err, inventory.ErrFloorCount):
		problem(w, 409, "branch-conflict", err.Error())
	case !failure(w, r, err):
		w.WriteHeader(204)
	}
}

func (s Server) regions(w http.ResponseWriter, r *http.Request, a access.Account) {
	if r.Method == http.MethodGet {
		regions, err := inventory.Regions(r.Context(), s.DB, a)
		if !failure(w, r, err) {
			send(w, 200, regions)
		}
		return
	}
	if !allowed(w, a.Role == "admin") {
		return
	}
	var input struct {
		Name string `json:"name"`
	}
	if !decode(w, r, &input) {
		return
	}
	id, err := inventory.AddRegion(r.Context(), s.DB, input.Name)
	if errors.Is(err, inventory.ErrInvalidBranch) {
		problem(w, 400, "invalid-region", "Проверьте название региона.")
		return
	}
	if !failure(w, r, err) {
		send(w, 201, map[string]int64{"id": id})
	}
}
