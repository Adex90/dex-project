package service

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"os"
	"path/filepath"

	"strawberryswap/automator/internal/intent"
)

type persistedEntry struct {
	Intent    *intent.Intent `json:"intent"`
	State     State          `json:"state"`
	Tx        string         `json:"tx,omitempty"`
	OutCommit string         `json:"outCommit,omitempty"`
	IsRefund  bool           `json:"isRefund,omitempty"`
	TNow      uint64         `json:"tNow,omitempty"`
	DoneEpoch int            `json:"doneEpoch,omitempty"`
}

type persistedSnapshot struct {
	Entries  map[string]persistedEntry `json:"entries"`
	Receipts map[string]string         `json:"receipts"`
}

func ParseStateKey(hexKey string) ([]byte, error) {
	if hexKey == "" {
		return nil, nil
	}
	b, err := hex.DecodeString(hexKey)
	if err != nil || len(b) != 32 {
		return nil, errors.New("state key must be 64 hex characters (32 bytes)")
	}
	return b, nil
}

func (s *Service) saveStateLocked() error {
	if s.cfg.StateFile == "" {
		return nil
	}
	if len(s.cfg.StateKey) != 32 {
		return errors.New("StateFile configured without 32-byte StateKey")
	}
	snap := persistedSnapshot{Entries: make(map[string]persistedEntry, len(s.entries)), Receipts: make(map[string]string, len(s.receipts))}
	for k, e := range s.entries {
		pe := persistedEntry{Intent: e.in, State: e.state, Tx: e.tx, IsRefund: e.isRefund, TNow: e.tNow, DoneEpoch: e.doneEpoch}
		if e.outCommit != nil {
			pe.OutCommit = e.outCommit.String()
		}
		snap.Entries[k] = pe
	}
	for r, c := range s.receipts {
		snap.Receipts[r] = c
	}
	plain, err := json.Marshal(snap)
	if err != nil {
		return err
	}
	block, err := aes.NewCipher(s.cfg.StateKey)
	if err != nil {
		return err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return err
	}
	ciphertext := gcm.Seal(nonce, nonce, plain, nil)
	dir := filepath.Dir(s.cfg.StateFile)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".automator-state-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(ciphertext); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	_ = tmp.Chmod(0o600)
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return os.Rename(tmpName, s.cfg.StateFile)
}

func (s *Service) loadStateLocked() error {
	if s.cfg.StateFile == "" {
		return nil
	}
	if len(s.cfg.StateKey) != 32 {
		return errors.New("StateFile configured without 32-byte StateKey")
	}
	raw, err := os.ReadFile(s.cfg.StateFile)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	block, err := aes.NewCipher(s.cfg.StateKey)
	if err != nil {
		return err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return err
	}
	if len(raw) < gcm.NonceSize() {
		return errors.New("corrupted encrypted state file")
	}
	plain, err := gcm.Open(nil, raw[:gcm.NonceSize()], raw[gcm.NonceSize():], nil)
	if err != nil {
		return fmt.Errorf("decrypt state file: %w", err)
	}
	var snap persistedSnapshot
	if err := json.Unmarshal(plain, &snap); err != nil {
		return err
	}
	for k, pe := range snap.Entries {
		if pe.Intent == nil || pe.Intent.Validate() != nil {
			continue
		}
		e := &entry{in: pe.Intent, state: pe.State, tx: pe.Tx, isRefund: pe.IsRefund, tNow: pe.TNow, doneEpoch: pe.DoneEpoch}
		if pe.OutCommit != "" {
			if v, ok := new(big.Int).SetString(pe.OutCommit, 10); ok {
				e.outCommit = v
			}
		}
		s.entries[k] = e
	}
	for r, c := range snap.Receipts {
		if _, ok := s.entries[c]; ok {
			s.receipts[r] = c
		}
	}
	return nil
}
