package server

import (
	"errors"
	"net/http"
	"strings"
	"testing"

	"strawberryswap/automator/internal/service"
)

func TestRelayEndpoint(t *testing.T) {
	ok := New(&fakeBackend{}, 4)
	if r := do(ok, "POST", "/v1/relay", "application/json", `{"kind":"transfer"}`); r.Code != http.StatusAccepted || !strings.Contains(r.Body.String(), "0xabc") {
		t.Fatalf("ok: %d %s", r.Code, r.Body.String())
	}
	if r := do(ok, "POST", "/v1/relay", "text/plain", `{}`); r.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("ct: %d", r.Code)
	}
	if r := do(ok, "POST", "/v1/relay", "application/json", `{bad`); r.Code != http.StatusBadRequest {
		t.Fatalf("json: %d", r.Code)
	}
	if r := do(ok, "POST", "/v1/relay", "application/json", strings.Repeat("a", maxRelayBody+1)); r.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("big: %d", r.Code)
	}
	for _, tc := range []struct {
		err  error
		code int
	}{
		{service.ErrRelayDisabled, http.StatusServiceUnavailable},
		{service.ErrBadRelay, http.StatusBadRequest},
		{service.ErrNullifierSpent, http.StatusConflict},
		{errors.New("boom"), http.StatusInternalServerError},
	} {
		if r := do(New(&fakeBackend{err: tc.err}, 4), "POST", "/v1/relay", "application/json", `{}`); r.Code != tc.code {
			t.Fatalf("%v: got %d want %d", tc.err, r.Code, tc.code)
		}
	}
}
