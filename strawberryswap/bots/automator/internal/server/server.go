// Package server exposes the Automator's intake API. It is deliberately tiny and stateless-looking: no accounts,
// no cookies, no per-client state and no client address (package privacy), and it takes sealed requests only, so that
// what stands in front of it cannot read them (package ohttp).
package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"

	"strawberryswap/automator/internal/intent"
	"strawberryswap/automator/internal/ohttp"
	"strawberryswap/automator/internal/service"
)

const maxBody = 2 << 10 // an intent is ~400 bytes
const maxRelayBody = 32 << 10

type Backend interface {
	Submit(*intent.Intent) (string, error)
	Status(string) (service.Status, bool)
	Info() service.Info
	Relay(context.Context, *service.RelayRequest) (string, error)
}

// New returns the public handler: the API at one path, sealed to `gw`'s key, and a health check. A client that sends an
// intent in the clear finds nothing here, so an old or misconfigured one stops instead of leaking.
func New(b Backend, gw *ohttp.Gateway, maxInflight int) http.Handler {
	mux := http.NewServeMux()
	mux.Handle("POST /v1/ohttp", gw.Handler(api(b, maxInflight)))
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) })
	return cors(mux)
}

// api serves the opened requests. `maxInflight` bounds concurrent submissions (the only abuse control that does not
// need to know who the caller is); excess ones get 503 immediately.
func api(b Backend, maxInflight int) http.Handler {
	sem := make(chan struct{}, maxInflight)
	mux := http.NewServeMux()
	mux.HandleFunc("POST /v1/intents", func(w http.ResponseWriter, r *http.Request) {
		select {
		case sem <- struct{}{}:
			defer func() { <-sem }()
		default:
			writeErr(w, http.StatusServiceUnavailable, "busy")
			return
		}
		if ct := r.Header.Get("Content-Type"); ct != "application/json" {
			writeErr(w, http.StatusUnsupportedMediaType, "content-type must be application/json")
			return
		}
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBody))
		if err != nil {
			writeErr(w, http.StatusRequestEntityTooLarge, "body too large")
			return
		}
		var in intent.Intent
		if err := json.Unmarshal(body, &in); err != nil {
			writeErr(w, http.StatusBadRequest, "malformed intent")
			return
		}
		receipt, err := b.Submit(&in)
		switch {
		case err == nil:
			writeJSON(w, http.StatusAccepted, map[string]string{"receipt": receipt})
		case errors.Is(err, intent.ErrInvalid):
			writeErr(w, http.StatusBadRequest, "invalid intent")
		case errors.Is(err, service.ErrUnknownNote):
			writeErr(w, http.StatusNotFound, "intent note not found in the note tree")
		case errors.Is(err, service.ErrBusy):
			writeErr(w, http.StatusServiceUnavailable, "busy")
		default:
			writeErr(w, http.StatusInternalServerError, "internal error") // never echo internals
		}
	})
	mux.HandleFunc("GET /v1/intents/{receipt}", func(w http.ResponseWriter, r *http.Request) {
		st, ok := b.Status(r.PathValue("receipt"))
		if !ok {
			writeErr(w, http.StatusNotFound, "unknown receipt")
			return
		}
		writeJSON(w, http.StatusOK, st)
	})
	mux.HandleFunc("POST /v1/relay", func(w http.ResponseWriter, r *http.Request) {
		select {
		case sem <- struct{}{}:
			defer func() { <-sem }()
		default:
			writeErr(w, http.StatusServiceUnavailable, "busy")
			return
		}
		if ct := r.Header.Get("Content-Type"); ct != "application/json" {
			writeErr(w, http.StatusUnsupportedMediaType, "content-type must be application/json")
			return
		}
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxRelayBody))
		if err != nil {
			writeErr(w, http.StatusRequestEntityTooLarge, "body too large")
			return
		}
		var req service.RelayRequest
		if err := json.Unmarshal(body, &req); err != nil {
			writeErr(w, http.StatusBadRequest, "malformed relay request")
			return
		}
		txHash, err := b.Relay(r.Context(), &req)
		switch {
		case err == nil:
			writeJSON(w, http.StatusAccepted, map[string]string{"txHash": txHash})
		case errors.Is(err, service.ErrRelayDisabled):
			writeErr(w, http.StatusServiceUnavailable, "relay disabled")
		case errors.Is(err, service.ErrBadRelay):
			writeErr(w, http.StatusBadRequest, "invalid relay request")
		case errors.Is(err, service.ErrNullifierSpent):
			writeErr(w, http.StatusConflict, "nullifier already spent")
		default:
			writeErr(w, http.StatusInternalServerError, "internal error")
		}
	})
	mux.HandleFunc("GET /v1/info", func(w http.ResponseWriter, r *http.Request) { writeJSON(w, http.StatusOK, b.Info()) })
	return mux
}

// cors lets the static frontend (served from any origin: an IPFS gateway, an ENS name, localhost) call this API from
// the browser. The policy is a constant wildcard on purpose:
//   - privacy.Middleware strips `Origin` (and every other identifying header) before handlers run, so the server
//     CANNOT reflect an origin, and must not want to;
//   - it is safe because the API is credential-free: no cookies, no ambient authority, no per-client state — an
//     intent is only useful if its note exists on-chain, and "Allow-Credentials" is never sent.
func cors(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Access-Control-Allow-Origin", "*")
		h.Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
		h.Set("Access-Control-Allow-Headers", "Content-Type")
		h.Set("Access-Control-Max-Age", "600")
		if r.Method == http.MethodOptions { // preflight for the sealed POST
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, code int, msg string) {
	writeJSON(w, code, map[string]string{"error": msg})
}
