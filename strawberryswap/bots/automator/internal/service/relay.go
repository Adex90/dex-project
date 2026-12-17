package service

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"math/big"
	"strings"

	"strawberryswap/automator/internal/chain"
)

var (
	ErrRelayDisabled  = errors.New("relayer is not configured")
	ErrBadRelay       = errors.New("invalid relay request")
	ErrNullifierSpent = errors.New("nullifier already spent")
)

type RelayJoinSplit struct {
	Proof          string    `json:"proof"`
	Root           string    `json:"root"`
	Nullifiers     [2]string `json:"nullifiers"`
	Commitments    [2]string `json:"commitments"`
	EncryptedNotes [2]string `json:"encryptedNotes"`
}

type RelayRequest struct {
	Kind       string         `json:"kind"`
	AssetID    uint64         `json:"assetId"`
	Amount     string         `json:"amount,omitempty"`
	Recipient  string         `json:"recipient,omitempty"`
	RelayerFee string         `json:"relayerFee"`
	JoinSplit  RelayJoinSplit `json:"joinSplit"`
}

func parseHex(s string, max int) ([]byte, error) {
	s = strings.TrimPrefix(strings.TrimPrefix(strings.TrimSpace(s), "0x"), "0X")
	if len(s)%2 != 0 || len(s)/2 > max {
		return nil, ErrBadRelay
	}
	b, err := hex.DecodeString(s)
	if err != nil {
		return nil, ErrBadRelay
	}
	return b, nil
}
func parseB32(s string) ([32]byte, error) {
	var out [32]byte
	b, err := parseHex(s, 32)
	if err != nil || len(b) != 32 {
		return out, ErrBadRelay
	}
	copy(out[:], b)
	return out, nil
}
func parseU(s string) (*big.Int, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return nil, ErrBadRelay
	}
	if strings.HasPrefix(s, "0x") || strings.HasPrefix(s, "0X") {
		if len(s) == 2 {
			return nil, ErrBadRelay
		}
		v, ok := new(big.Int).SetString(s[2:], 16)
		if !ok || v.Sign() < 0 {
			return nil, ErrBadRelay
		}
		return v, nil
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return nil, ErrBadRelay
		}
	}
	v, ok := new(big.Int).SetString(s, 10)
	if !ok || v.Sign() < 0 {
		return nil, ErrBadRelay
	}
	return v, nil
}

func (s *Service) Relay(ctx context.Context, req *RelayRequest) (string, error) {
	if s.cfg.RelayerAddress == "" {
		return "", ErrRelayDisabled
	}
	if req == nil || req.AssetID > 2 {
		return "", ErrBadRelay
	}
	fee, err := parseU(req.RelayerFee)
	if err != nil {
		return "", err
	}
	if s.cfg.MinRelayFee != nil && fee.Cmp(s.cfg.MinRelayFee) < 0 {
		return "", ErrBadRelay
	}
	proof, err := parseHex(req.JoinSplit.Proof, 4096)
	if err != nil || len(proof) == 0 {
		return "", ErrBadRelay
	}
	root, err := parseB32(req.JoinSplit.Root)
	if err != nil {
		return "", err
	}
	js := &chain.JoinSplit{Proof: proof, Root: root}
	for i := 0; i < 2; i++ {
		if js.Nullifiers[i], err = parseB32(req.JoinSplit.Nullifiers[i]); err != nil {
			return "", err
		}
		if js.Commitments[i], err = parseB32(req.JoinSplit.Commitments[i]); err != nil {
			return "", err
		}
		if js.EncryptedNotes[i], err = parseHex(req.JoinSplit.EncryptedNotes[i], 2048); err != nil {
			return "", err
		}
	}
	if js.Nullifiers[0] == js.Nullifiers[1] {
		return "", ErrBadRelay
	}
	var calldata []byte
	switch req.Kind {
	case "transfer":
		calldata, err = chain.EncodeTransferNoteRelayed(req.AssetID, s.cfg.RelayerAddress, fee, js)
	case "withdraw":
		amt, e := parseU(req.Amount)
		if e != nil || amt.Sign() == 0 {
			return "", ErrBadRelay
		}
		rb, e := parseHex(req.Recipient, 20)
		if e != nil || len(rb) != 20 {
			return "", ErrBadRelay
		}
		var z byte
		for _, x := range rb {
			z |= x
		}
		if z == 0 {
			return "", ErrBadRelay
		}
		calldata, err = chain.EncodeWithdrawNoteRelayed(req.AssetID, amt, "0x"+hex.EncodeToString(rb), s.cfg.RelayerAddress, fee, js)
	default:
		return "", ErrBadRelay
	}
	if err != nil {
		return "", fmt.Errorf("%w: %v", ErrBadRelay, err)
	}
	for _, n := range js.Nullifiers {
		spent, e := s.ch.Spent(ctx, new(big.Int).SetBytes(n[:]))
		if e != nil {
			return "", e
		}
		if spent {
			return "", ErrNullifierSpent
		}
	}
	return s.ch.Submit(ctx, calldata)
}
