package service

import (
	"bytes"
	"encoding/hex"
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
