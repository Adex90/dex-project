package chain

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// A call is refused only if the node says that the pool reverts it. Anything else is trouble with the node.
func TestTryTellsARefusalFromTheNodesTrouble(t *testing.T) {
	mismatch := Selector("BalanceMismatch()")
	for _, c := range []struct {
		name, reply string
		refused     bool
		says        string // empty: no error
	}{
		{"it goes through", `"result":"0x"`, false, ""},
		{"a named error", fmt.Sprintf(`"error":{"code":3,"message":"execution reverted","data":"0x%x"}`, mismatch), true, "BalanceMismatch"},
		{"another one", `"error":{"code":3,"message":"execution reverted: custom error","data":"0x4e487b710011"}`, true, "0x4e487b71"},
		{"by its code only", fmt.Sprintf(`"error":{"code":3,"message":"VM execution error","data":"0x%x"}`, mismatch), true, "BalanceMismatch"},
		{"no reason", `"error":{"code":-32000,"message":"Execution Reverted"}`, true, "no reason given"},
		{"a limit", `"error":{"code":-32005,"message":"limit exceeded"}`, false, "limit exceeded"},
		{"no answer", `"`, false, "bad response"},
	} {
		var params []json.RawMessage
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var req struct {
				Method string            `json:"method"`
				Params []json.RawMessage `json:"params"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			if params = req.Params; req.Method != "eth_call" {
				t.Errorf("%s: %s", c.name, req.Method)
			}
			fmt.Fprintf(w, `{"jsonrpc":"2.0","id":1,%s}`, c.reply)
		}))
		rpc := &RPC{URL: srv.URL, Pool_: pool, HTTP: srv.Client(), GasLimit: 6_000_000}
		err := rpc.Try(context.Background(), []byte{0xc0, 0xff, 0xee})
		srv.Close()
		if c.says == "" && err != nil || c.says != "" && (err == nil || !strings.Contains(err.Error(), c.says)) {
			t.Errorf("%s: %v", c.name, err)
		}
		if errors.Is(err, ErrRefused) != c.refused {
			t.Errorf("%s: refused is %v", c.name, !c.refused)
		}
		// as it would be sent: to the pool, with the gas it would have
		if want := fmt.Sprintf(`{"data":"0xc0ffee","gas":"0x5b8d80","to":"%s"}`, pool); len(params) != 2 || string(params[0]) != want || string(params[1]) != `"latest"` {
			t.Errorf("%s: asked for %s", c.name, params)
		}
	}
}
