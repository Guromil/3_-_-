package httpapi

import (
	"errors"
	"net/http"
	"os"

	"energyops/internal/access"
	"energyops/internal/assistant"
)

func (s Server) askAssistant(w http.ResponseWriter, r *http.Request, actor access.Account) {
	var input assistant.Input
	if !decode(w, r, &input) {
		return
	}
	service := assistant.Service{DB: s.DB}
	if url, model := os.Getenv("ENERGY_OLLAMA_URL"), os.Getenv("ENERGY_OLLAMA_MODEL"); url != "" && model != "" {
		service.Model = assistant.Ollama{URL: url, Model: model}
	}
	answer, err := service.Answer(r.Context(), actor, input)
	if errors.Is(err, assistant.ErrQuestion) {
		problem(w, 400, "assistant-question", err.Error())
		return
	}
	if !failure(w, r, err) {
		send(w, 200, answer)
	}
}
