package chain

import (
	"encoding/hex"
	"errors"
	"math/big"
	"strings"
)

const (
	transferRelayedSig = "transferNoteRelayed(uint256,address,uint256,(bytes,bytes32,bytes32[2],bytes32[2],bytes[2]))"
	withdrawRelayedSig = "withdrawNoteRelayed(uint256,uint256,address,address,uint256,(bytes,bytes32,bytes32[2],bytes32[2],bytes[2]))"
)

var (
	maxU128   = new(big.Int).Sub(new(big.Int).Lsh(big.NewInt(1), 128), big.NewInt(1))
	ErrBadArg = errors.New("invalid relay calldata argument")
)

type JoinSplit struct {
	Proof          []byte
	Root           [32]byte
	Nullifiers     [2][32]byte
	Commitments    [2][32]byte
	EncryptedNotes [2][]byte
}

func encAddr(a string) ([]byte, error) {
	h := strings.TrimPrefix(strings.TrimSpace(a), "0x")
	if len(h) != 40 {
		return nil, ErrBadArg
	}
	raw, err := hex.DecodeString(h)
	if err != nil {
		return nil, ErrBadArg
	}
	out := make([]byte, 32)
	copy(out[12:], raw)
	return out, nil
}

func encJoinSplit(js *JoinSplit) []byte {
	proof, e0, e1 := encBytes(js.Proof), encBytes(js.EncryptedNotes[0]), encBytes(js.EncryptedNotes[1])
	encArr := append(append(wordU(64), wordU(uint64(64+len(e0)))...), e0...)
	encArr = append(encArr, e1...)
	const head = 7 * 32
	t := append(wordU(head), js.Root[:]...)
	t = append(append(t, js.Nullifiers[0][:]...), js.Nullifiers[1][:]...)
	t = append(append(t, js.Commitments[0][:]...), js.Commitments[1][:]...)
	t = append(t, wordU(uint64(head+len(proof)))...)
	return append(append(t, proof...), encArr...)
}

func okU128(v *big.Int) bool { return v != nil && v.Sign() >= 0 && v.Cmp(maxU128) <= 0 }

func EncodeTransferNoteRelayed(assetID uint64, relayer string, fee *big.Int, js *JoinSplit) ([]byte, error) {
	if assetID > 2 || js == nil || !okU128(fee) {
		return nil, ErrBadArg
	}
	rel, err := encAddr(relayer)
	if err != nil {
		return nil, err
	}
	sel := Selector(transferRelayedSig)
	out := append(append([]byte{}, sel[:]...), wordU(assetID)...)
	out = append(append(out, rel...), word(fee)...)
	return append(append(out, wordU(4*32)...), encJoinSplit(js)...), nil
}

func EncodeWithdrawNoteRelayed(assetID uint64, amount *big.Int, recipient, relayer string, fee *big.Int, js *JoinSplit) ([]byte, error) {
	if assetID > 2 || js == nil || !okU128(amount) || amount.Sign() == 0 || !okU128(fee) || fee.Cmp(amount) > 0 {
		return nil, ErrBadArg
	}
	rec, err := encAddr(recipient)
	if err != nil {
		return nil, err
	}
	rel, err := encAddr(relayer)
	if err != nil {
		return nil, err
	}
	sel := Selector(withdrawRelayedSig)
	out := append(append([]byte{}, sel[:]...), wordU(assetID)...)
	out = append(append(out, word(amount)...), rec...)
	out = append(append(out, rel...), word(fee)...)
	return append(append(out, wordU(6*32)...), encJoinSplit(js)...), nil
}
