package httpapi

import (
	"errors"
	"net/http"

	"energyops/internal/access"
)

func (s Server) profile(w http.ResponseWriter, r *http.Request, a access.Account) {
	if r.Method == http.MethodGet {
		details, err := s.Access.Details(r.Context(), a)
		if !failure(w, r, err) {
			send(w, 200, details)
		}
		return
	}
	var input access.Profile
	if !decodeLimited(w, r, &input, 400_000) {
		return
	}
	profileResult(w, r, s.Access.SaveProfile(r.Context(), a, input))
}

func (s Server) preferences(w http.ResponseWriter, r *http.Request, a access.Account) {
	var input access.Preferences
	if !decode(w, r, &input) {
		return
	}
	profileResult(w, r, s.Access.SavePreferences(r.Context(), a, input))
}

func (s Server) password(w http.ResponseWriter, r *http.Request, a access.Account) {
	var input struct {
		Current  string `json:"current"`
		Password string `json:"password"`
	}
	if !decode(w, r, &input) {
		return
	}
	err := s.Access.ChangePassword(r.Context(), a, input.Current, input.Password)
	if err == nil {
		s.setSession(w, "", -1)
	}
	profileResult(w, r, err)
}

func (s Server) addAccount(w http.ResponseWriter, r *http.Request, a access.Account) {
	if !allowed(w, a.Role == "admin") {
		return
	}
	var input access.NewAccount
	if !decode(w, r, &input) {
		return
	}
	profileResult(w, r, s.Access.AddAccount(r.Context(), input))
}

func profileResult(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, access.ErrProfile), errors.Is(err, access.ErrAccount), errors.Is(err, access.ErrInvalidLogin):
		problem(w, 400, "invalid-profile", err.Error())
	case errors.Is(err, access.ErrAccountExists):
		problem(w, 409, "account-exists", err.Error())
	case !failure(w, r, err):
		w.WriteHeader(http.StatusNoContent)
	}
}
