package service

import (
	"bytes"
	"context"
	"encoding/hex"
	"math/big"
	"os"
	"path/filepath"
	"testing"
)

func TestParseStateKey(t *testing.T) {
	if key, err := ParseStateKey(""); err != nil || key != nil {
		t.Fatalf("empty key: got (%v, %v), want (nil, nil)", key, err)
	}
	validHex := hex.EncodeToString(bytes.Repeat([]byte{0xab}, 32))
	key, err := ParseStateKey(validHex)
	if err != nil || len(key) != 32 {
		t.Fatalf("valid key: got len=%d err=%v, want len=32 err=nil", len(key), err)
	}
	if _, err := ParseStateKey("deadbeef"); err == nil {
		t.Fatal("expected error for short key")
	}
}

func TestPersistStateRoundTripAndWrongKey(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "state.enc")
	key := bytes.Repeat([]byte{0x11}, 32)
	wrongKey := bytes.Repeat([]byte{0x22}, 32)

	s1 := New(Config{StateFile: path, StateKey: key, TreeDepth: 4}, nil, nil, nil)
	s1.receipts["rcpt-1"] = "commit-1"
	if err := s1.saveStateLocked(); err != nil {
		t.Fatalf("saveStateLocked: %v", err)
	}

	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat state file: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("state file perms = %o, want 600", perm)
	}

	s2 := New(Config{StateFile: path, StateKey: wrongKey, TreeDepth: 4}, nil, nil, nil)
	if err := s2.loadStateLocked(); err == nil {
		t.Fatal("expected decryption error with wrong key")
	}
}

func TestReconcileLockedPersistsState(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "state.enc")
	key := bytes.Repeat([]byte{0x33}, 32)
	ch := newFakeDepth(4)

	s1 := New(Config{StateFile: path, StateKey: key, TreeDepth: 4}, ch, nil, quiet())
	s1.epoch = s1.cfg.RetainEpochs + 2

	inSettled := mkIntent(1, 0, tok(10), 15)
	inSettled.NotBefore = 1_800_000_123
	outCommit := big.NewInt(12345)
	s1.entries["commit-settled"] = &entry{in: inSettled, state: Inflight, outCommit: outCommit}
	s1.receipts["rcpt-settled"] = "commit-settled"
	_, _ = s1.tree.Insert(outCommit)

	inExpired := mkIntent(2, 0, tok(10), 15)
	s1.entries["commit-expired"] = &entry{in: inExpired, state: Settled, doneEpoch: 0}
	s1.receipts["rcpt-expired"] = "commit-expired"

	if err := s1.saveStateLocked(); err != nil {
		t.Fatalf("seed saveStateLocked: %v", err)
	}

	s1.reconcileLocked(context.Background())

	s2 := New(Config{StateFile: path, StateKey: key, TreeDepth: 4}, ch, nil, quiet())
	if err := s2.loadStateLocked(); err != nil {
		t.Fatalf("loadStateLocked: %v", err)
	}
	got, ok := s2.entries["commit-settled"]
	if !ok {
		t.Fatal("settled entry missing after reload")
	}
	if got.state != Settled {
		t.Fatalf("settled entry state = %v, want Settled (%v)", got.state, Settled)
	}
	if got.doneEpoch != s1.epoch {
		t.Fatalf("settled entry doneEpoch = %d, want %d", got.doneEpoch, s1.epoch)
	}
	if got.in.Value.Cmp(tok(10)) != 0 {
		t.Fatalf("settled entry value = %s, want %s", got.in.Value, tok(10))
	}
	if got.in.NotBefore != 1_800_000_123 {
		t.Fatalf("settled entry notBefore = %d, want 1800000123", got.in.NotBefore)
	}
	if s2.receipts["rcpt-settled"] != "commit-settled" {
		t.Fatalf("settled receipt = %q, want commit-settled", s2.receipts["rcpt-settled"])
	}
	if _, exists := s2.entries["commit-expired"]; exists {
		t.Fatal("expired entry should have been pruned and persisted")
	}
	if _, exists := s2.receipts["rcpt-expired"]; exists {
		t.Fatal("expired receipt should have been pruned and persisted")
	}
}
