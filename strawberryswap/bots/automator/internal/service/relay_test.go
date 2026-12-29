package service

import (
	"bytes"
	"context"
	"errors"
	"math/big"
	"strings"
	"testing"

	"strawberryswap/automator/internal/chain"
)

type relayChain struct {
	spent     map[string]bool
	submitted [][]byte
}

func (r *relayChain) Head(context.Context) (chain.Head, error)      { return chain.Head{}, nil }
func (r *relayChain) Pool(context.Context) (chain.PoolState, error) { return chain.PoolState{}, nil }
func (r *relayChain) Rules(context.Context) (chain.Rules, error)    { return chain.Rules{}, nil }
func (r *relayChain) Oracle(context.Context) (chain.OraclePrice, error) {
	return chain.OraclePrice{}, nil
}
func (r *relayChain) Leaves(context.Context, uint64, uint64) ([]chain.Leaf, error) { return nil, nil }
func (r *relayChain) Spent(_ context.Context, n *big.Int) (bool, error) {
	return r.spent[n.String()], nil
}
func (r *relayChain) Try(context.Context, []byte) error { return nil }
func (r *relayChain) Submit(_ context.Context, d []byte) (string, error) {
	r.submitted = append(r.submitted, d)
	return "0xdeadbeef", nil
}

func sampleRelay(kind string) *RelayRequest {
	z := strings.Repeat("00", 31)
	return &RelayRequest{
		Kind: kind, AssetID: 2, Amount: "1000", RelayerFee: "100",
		Recipient: "0x0000000000000000000000000000000000000b0b",
		JoinSplit: RelayJoinSplit{
			Proof: "0x1234", Root: "0x" + z + "05",
			Nullifiers:     [2]string{"0x" + z + "01", "0x" + z + "02"},
			Commitments:    [2]string{"0x" + z + "03", "0x" + z + "04"},
			EncryptedNotes: [2]string{"0xaa", "0xbbcc"},
		},
	}
}

func TestRelayService(t *testing.T) {
	ctx, rc := context.Background(), &relayChain{spent: map[string]bool{}}
	off := New(Config{TreeDepth: 4}, rc, nil, nil)
	if _, err := off.Relay(ctx, sampleRelay("transfer")); !errors.Is(err, ErrRelayDisabled) {
		t.Fatalf("want disabled: %v", err)
	}
	rel := "0x0000000000000000000000000000000000000ee1"
	s := New(Config{TreeDepth: 4, RelayerAddress: rel, MinRelayFee: big.NewInt(50)}, rc, nil, nil)
	if info := s.Info(); info.RelayerAddress != rel || len(info.Assets) != 3 || info.Assets[2] != 2 {
		t.Fatalf("bad info: %+v", info)
	}
	if tx, err := s.Relay(ctx, sampleRelay("transfer")); err != nil || tx != "0xdeadbeef" {
		t.Fatalf("transfer: %s %v", tx, err)
	}
	tSel := chain.Selector("transferNoteRelayed(uint256,address,uint256,(bytes,bytes32,bytes32[2],bytes32[2],bytes[2]))")
	if !bytes.Equal(rc.submitted[0][:4], tSel[:]) {
		t.Fatal("bad transfer selector")
	}
	if rc.submitted[0][4+62] != 0x0e || rc.submitted[0][4+63] != 0xe1 {
		t.Fatal("relayer mismatch")
	}
	if _, err := s.Relay(ctx, sampleRelay("withdraw")); err != nil {
		t.Fatal(err)
	}
	wSel := chain.Selector("withdrawNoteRelayed(uint256,uint256,address,address,uint256,(bytes,bytes32,bytes32[2],bytes32[2],bytes[2]))")
	if !bytes.Equal(rc.submitted[1][:4], wSel[:]) {
		t.Fatal("bad withdraw selector")
	}
	bad := sampleRelay("transfer")
	bad.JoinSplit.Nullifiers[1] = bad.JoinSplit.Nullifiers[0]
	if _, err := s.Relay(ctx, bad); !errors.Is(err, ErrBadRelay) {
		t.Fatalf("dup nullifier: %v", err)
	}
	bad = sampleRelay("transfer")
	bad.RelayerFee = "49"
	if _, err := s.Relay(ctx, bad); !errors.Is(err, ErrBadRelay) {
		t.Fatalf("low fee: %v", err)
	}
	bad = sampleRelay("transfer")
	bad.AssetID = 3
	if _, err := s.Relay(ctx, bad); !errors.Is(err, ErrBadRelay) {
		t.Fatalf("asset 3: %v", err)
	}
	bad = sampleRelay("withdraw")
	bad.Recipient = "0x" + strings.Repeat("00", 20)
	if _, err := s.Relay(ctx, bad); !errors.Is(err, ErrBadRelay) {
		t.Fatalf("zero recipient: %v", err)
	}
	rc.spent["1"] = true
	if _, err := s.Relay(ctx, sampleRelay("transfer")); !errors.Is(err, ErrNullifierSpent) {
		t.Fatalf("spent: %v", err)
	}
}
