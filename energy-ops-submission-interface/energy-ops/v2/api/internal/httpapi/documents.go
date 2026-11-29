package httpapi

import (
	"errors"
	"io"
	"mime"
	"net/http"
	"os"
	"strconv"
	"strings"

	"energyops/internal/access"
	"energyops/internal/documents"
	"energyops/internal/ocr"
	"energyops/internal/operations"
	"energyops/internal/reconciliation"
)

func (s Server) documents(w http.ResponseWriter, r *http.Request, a access.Account) {
	branch, ok := planBranchID(w, r)
	if !ok {
		return
	}
	if r.Method == http.MethodGet {
		items, err := documents.List(r.Context(), s.DB, a, branch)
		if !failure(w, r, err) {
			send(w, 200, items)
		}
		return
	}
	if !allowed(w, operations.CanManage(a)) {
		return
	}
	id, ok := documentID(w, r)
	if !ok {
		return
	}
	var payload documents.Input
	if !decodeLimited(w, r, &payload, 7_000_000) {
		return
	}
	saved, err := documents.Save(r.Context(), s.DB, a, branch, id, payload)
	if errors.Is(err, documents.ErrInvalid) {
		problem(w, 400, "invalid-document", err.Error())
		return
	}
	if !failure(w, r, err) {
		send(w, 200, map[string]int64{"id": saved})
	}
}

func documentID(w http.ResponseWriter, r *http.Request) (int64, bool) {
	raw := r.PathValue("document")
	if raw == "" {
		return 0, true
	}
	id, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || id < 1 {
		problem(w, 400, "invalid-document", "Проверьте номер документа.")
		return 0, false
	}
	return id, true
}

func (s Server) downloadDocument(w http.ResponseWriter, r *http.Request, a access.Account) {
	branch, ok := planBranchID(w, r)
	if !ok {
		return
	}
	id, ok := documentID(w, r)
	if !ok {
		return
	}
	name, raw, err := documents.Download(r.Context(), s.DB, a, branch, id)
	if failure(w, r, err) {
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": name}))
	_, _ = w.Write(raw)
}

func (s Server) reconciliation(w http.ResponseWriter, r *http.Request, a access.Account) {
	branch, ok := planBranchID(w, r)
	if !ok {
		return
	}
	if r.Method == http.MethodGet {
		history, err := reconciliation.History(r.Context(), s.DB, a, branch)
		if !failure(w, r, err) {
			send(w, 200, history)
		}
		return
	}
	if !allowed(w, a.CanWriteReadings()) {
		return
	}
	var input struct {
		Invoice     reconciliation.Invoice `json:"invoice"`
		Commit      bool                   `json:"commit"`
		Fingerprint string                 `json:"fingerprint"`
	}
	if !decode(w, r, &input) {
		return
	}
	result, err := reconciliation.Compare(r.Context(), s.DB, a, branch, input.Invoice, input.Commit, input.Fingerprint)
	switch {
	case errors.Is(err, reconciliation.ErrInvoice):
		problem(w, 400, "invalid-invoice", err.Error())
	case errors.Is(err, reconciliation.ErrStale):
		problem(w, 409, "stale-invoice", err.Error())
	case !failure(w, r, err):
		send(w, 200, result)
	}
}

func (s Server) recognize(w http.ResponseWriter, r *http.Request, a access.Account) {
	if !allowed(w, a.CanWriteReadings()) {
		return
	}
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 2_000_000))
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		problem(w, 413, "image-size", "Фото превышает 2 МБ.")
		return
	}
	if failure(w, r, err) {
		return
	}
	result, err := ocr.Recognize(r.Context(), os.Getenv("TESSERACT_BIN"), raw, strings.HasSuffix(r.URL.Path, "/receipt"))
	switch {
	case errors.Is(err, ocr.ErrImage):
		problem(w, 415, "image-type", err.Error())
	case errors.Is(err, ocr.ErrBusy):
		problem(w, 429, "ocr-busy", err.Error())
	case errors.Is(err, ocr.ErrUnavailable):
		problem(w, 503, "ocr-unavailable", err.Error())
	case errors.Is(err, ocr.ErrReading):
		problem(w, 422, "ocr-reading", err.Error())
	case !failure(w, r, err):
		send(w, 200, result)
	}
}
