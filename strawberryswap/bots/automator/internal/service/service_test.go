package service

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"testing"
	"time"

	"strawberryswap/automator/internal/batcher"
	"strawberryswap/automator/internal/chain"
	"strawberryswap/automator/internal/field"
	"strawberryswap/automator/internal/intent"
	"strawberryswap/automator/internal/notetree"
	"strawberryswap/automator/internal/prover"
)

var e18 = new(big.Int).Exp(big.NewInt(10), big.NewInt(18), nil)

func tok(n int64) *big.Int { return new(big.Int).Mul(big.NewInt(n), e18) }

// fakeChain is a deterministic stand-in for DarkPool: a note tree fed by "events", pool reserves, a spent set.
type fakeChain struct {
	tree      *notetree.Tree
	depth     int
	done      []*notetree.Tree // rolled-over trees
	oracle    chain.OraclePrice
	leaves    []chain.Leaf
	block     uint64
	ts        uint64
	pool      chain.PoolState
	rules     chain.Rules
	rulesErr  error // a pool that does not have them (batch v1), or a node that is down
	spent     map[string]bool
	submitted [][]byte
	failNext  bool
	refuse    func(swaps bool) error // what the pool says to a batch, with swaps or without
	tried     int
}

func newFake() *fakeChain { return newFakeDepth(notetree.Depth) }

// newFakeDepth: spot = (R1+V1)/(R0+V0) = 2.0 and a fresh oracle at that price. The pool's floor is 1 so that a case about
// one swap is about that swap; the floor has its own cases.
func newFakeDepth(depth int) *fakeChain {
	return &fakeChain{tree: notetree.New(depth), depth: depth, block: 1, ts: 1_800_000_000, spent: map[string]bool{},
		oracle: chain.OraclePrice{Price: tok(2), UpdatedAt: 1_800_000_000},
		pool:   chain.PoolState{R0: tok(1_000_000), R1: tok(2_000_000), V0: tok(2_000_000), V1: tok(4_000_000), BatchSize: 4},
		rules:  chain.Rules{FeeBps: 5, TreasuryShareBps: 2_000, MinSwaps: 1, OracleMarginBps: 10}}
}

func (f *fakeChain) addLeaf(c *big.Int) {
	if f.tree.Len() == 1<<f.depth { // mirror NoteTree._rollover
		f.done = append(f.done, f.tree)
		f.tree = notetree.New(f.depth)
	}
	idx, _ := f.tree.Insert(c)
	f.block++
	f.leaves = append(f.leaves, chain.Leaf{Index: uint64(idx), Commitment: c, Block: f.block})
}
func (f *fakeChain) Head(context.Context) (chain.Head, error) {
	return chain.Head{Number: f.block, Timestamp: f.ts}, nil
}
func (f *fakeChain) Pool(context.Context) (chain.PoolState, error) {
	p := f.pool
	p.Root = f.tree.Root()
	p.NextLeaf = uint64(f.tree.Len())
	p.TreeID = uint64(len(f.done))
	return p, nil
}
func (f *fakeChain) Rules(context.Context) (chain.Rules, error)        { return f.rules, f.rulesErr }
func (f *fakeChain) Oracle(context.Context) (chain.OraclePrice, error) { return f.oracle, nil }
func (f *fakeChain) Leaves(_ context.Context, from, to uint64) ([]chain.Leaf, error) {
	var out []chain.Leaf
	for _, l := range f.leaves {
		if l.Block >= from && l.Block <= to {
			out = append(out, l)
		}
	}
	return out, nil
}
func (f *fakeChain) Spent(_ context.Context, n *big.Int) (bool, error) {
	return f.spent[n.String()], nil
}

// hasSwaps: its P is not zero, the word after the selector, the tuple's offset and twelve more.
func hasSwaps(settleBatch []byte) bool {
	return new(big.Int).SetBytes(settleBatch[4+13*32:4+14*32]).Sign() != 0
}
func (f *fakeChain) Try(_ context.Context, cd []byte) error {
	f.tried++
	if f.refuse == nil {
		return nil
	}
	return f.refuse(hasSwaps(cd))
}
func (f *fakeChain) Submit(_ context.Context, cd []byte) (string, error) {
	if f.failNext {
		f.failNext = false
		return "", errors.New("signer unavailable")
	}
	f.submitted = append(f.submitted, cd)
	return "0xabc", nil
}

func mkIntent(i int, dir int, value *big.Int, minOut int64) *intent.Intent {
	return &intent.Intent{Dir: dir, Value: value, MinOut: tok(minOut), MaxSlipBps: 100, Deadline: 1_800_003_600,
		DestPubKey: big.NewInt(int64(100 + i)), RefundPubKey: big.NewInt(int64(200 + i)), DestBlinding: big.NewInt(int64(300 + i))}
}

func quiet() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

// captureProver records the witness so the test can "apply" the batch on the fake chain.
type captureProver struct{ w map[string]any }

func (c *captureProver) Prove(_ context.Context, w map[string]any, exp []*big.Int) (*prover.Proof, error) {
	c.w = w
	return &prover.Proof{Bytes: make([]byte, 256), Public: exp}, nil
}

func setup(t *testing.T, minSwaps int) (*Service, *fakeChain, *captureProver, []*intent.Intent) {
	t.Helper()
	fc := newFake()
	ints := []*intent.Intent{mkIntent(0, 0, tok(1000), 1900), mkIntent(1, 1, tok(800), 390), mkIntent(2, 0, tok(250), 0)}
	for _, in := range ints {
		fc.addLeaf(in.Commitment())
	}
	cp := &captureProver{}
	svc := New(Config{N: 4, MinSwaps: minSwaps, Interval: time.Second, MaxPending: 8}, fc, cp, quiet())
	if err := svc.SyncTree(context.Background()); err != nil {
		t.Fatal(err)
	}
	return svc, fc, cp, ints
}

// notesOf reads the notes in a settleBatch call: the sixth field of its tuple.
func notesOf(settleBatch []byte) [][]byte {
	word := func(b []byte) int { return int(new(big.Int).SetBytes(b[:32]).Int64()) }
	tuple := settleBatch[4+32:]
	list := tuple[word(tuple[5*32:]):]
	notes, at := make([][]byte, word(list)), list[32:]
	for i := range notes {
		e := at[word(at[32*i:]):]
		notes[i] = e[32 : 32+word(e)]
	}
	return notes
}

func TestEndToEndEpoch(t *testing.T) {
	svc, fc, cp, ints := setup(t, 2)
	var receipts []string
	for _, in := range ints {
		r, err := svc.Submit(in)
		if err != nil {
			t.Fatal(err)
		}
		receipts = append(receipts, r)
	}
	if err := svc.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(fc.submitted) != 1 {
		t.Fatalf("want 1 batch submitted, got %d", len(fc.submitted))
	}
	cd := fc.submitted[0]
	if sel := chain.Selector("settleBatch((bytes,bytes32,uint64,bytes32[],bytes32[],bytes[],uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256))"); !bytes.Equal(cd[:4], sel[:]) {
		t.Fatal("wrong function selector")
	}
	tuple := cd[4+32:]
	if !bytes.Equal(tuple[32:64], field.Bytes32Slice(fc.tree.Root())) {
		t.Fatal("batch is not bound to the current tree root")
	}
	p, _ := fc.Pool(context.Background())
	if !bytes.Equal(tuple[320:352], field.Bytes32Slice(p.X())) || !bytes.Equal(tuple[352:384], field.Bytes32Slice(p.Y())) {
		t.Fatal("batch does not carry the (X, Y) it was proven against")
	}
	if !bytes.Equal(tuple[384:416], field.Bytes32Slice(tok(2))) || bytes.Equal(tuple[448:480], make([]byte, 32)) || cp.w["feeOut1"] != new(big.Int).SetBytes(tuple[448:480]).String() {
		t.Fatal("batch does not carry the oracle price and the fee it was proven with")
	}
	// What each owner was paid goes with it as the proof says it: nothing in it is up to the relay.
	notes, masked := notesOf(cd), cp.w["masked"].([]string)
	if len(notes) != len(ints) || masked[3] != "0" {
		t.Fatalf("%d notes for %d orders, and %s in the empty slot", len(notes), len(ints), masked[3])
	}
	for i, n := range notes {
		if len(n) != 32 || new(big.Int).SetBytes(n).String() != masked[i] {
			t.Fatalf("note %d is %x, and the proof says %s", i, n, masked[i])
		}
	}
	for _, r := range receipts {
		if st, _ := svc.Status(r); st.State != Inflight {
			t.Fatalf("want inflight, got %s", st.State)
		}
	}
	// the chain mines it: output commitments appear as new leaves
	for _, c := range cp.w["commitment"].([]string) {
		v, _ := new(big.Int).SetString(c, 10)
		if v.Sign() != 0 {
			fc.addLeaf(v)
		}
	}
	if err := svc.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	for _, r := range receipts {
		if st, _ := svc.Status(r); st.State != Settled || st.Tx != "0xabc" {
			t.Fatalf("want settled, got %+v", st)
		}
	}
	if len(fc.submitted) != 1 {
		t.Fatal("settled intents must not be re-batched")
	}
}

func TestSubmitRules(t *testing.T) {
	svc, _, _, ints := setup(t, 1)
	r1, err := svc.Submit(ints[0])
	if err != nil {
		t.Fatal(err)
	}
	if r2, err := svc.Submit(ints[0]); err != nil || r2 != r1 {
		t.Fatal("re-submission must be idempotent and return the same receipt")
	}
	if _, err := svc.Submit(mkIntent(99, 0, tok(5), 0)); !errors.Is(err, ErrUnknownNote) {
		t.Fatalf("a note that is not in the tree must be refused, got %v", err)
	}
	bad := mkIntent(0, 0, tok(1000), 1900)
	bad.Dir = 7
	if _, err := svc.Submit(bad); !errors.Is(err, intent.ErrInvalid) {
		t.Fatal("invalid intent accepted")
	}
	if _, ok := svc.Status("deadbeef"); ok {
		t.Fatal("unknown receipt must not exist")
	}
}

func TestBelowAnonymityFloorNothingIsSubmitted(t *testing.T) {
	svc, fc, _, ints := setup(t, 2)
	if _, err := svc.Submit(ints[0]); err != nil {
		t.Fatal(err)
	}
	if err := svc.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(fc.submitted) != 0 {
		t.Fatal("a single swap must not be settled alone (it would leak its size)")
	}
}

func TestSubmitFailureKeepsIntentsQueued(t *testing.T) {
	svc, fc, _, ints := setup(t, 2)
	var rs []string
	for _, in := range ints {
		r, _ := svc.Submit(in)
		rs = append(rs, r)
	}
	fc.failNext = true
	if err := svc.Tick(context.Background()); err == nil {
		t.Fatal("expected the signer error")
	}
	if st, _ := svc.Status(rs[0]); st.State != Queued {
		t.Fatal("intents must stay queued after a failed submission")
	}
	if err := svc.Tick(context.Background()); err != nil || len(fc.submitted) != 1 {
		t.Fatalf("retry failed: %v", err)
	}
}

// A pool that lost part of one of its tokens refuses every trade and gives every order back. The one whose time is over goes
// back in the same epoch. The others wait, and settle when the pool takes them again.
func TestRefundsDoNotWaitForSwapsThatThePoolRefuses(t *testing.T) {
	svc, fc, _, ints := setup(t, 2)
	late := mkIntent(3, 0, tok(77), 0)
	late.Deadline = fc.ts - 1
	fc.addLeaf(late.Commitment())
	if err := svc.SyncTree(context.Background()); err != nil {
		t.Fatal(err)
	}
	var rs []string
	for _, in := range append(ints, late) {
		r, err := svc.Submit(in)
		if err != nil {
			t.Fatal(err)
		}
		rs = append(rs, r)
	}
	fc.refuse = func(swaps bool) error {
		if swaps {
			return fmt.Errorf("%w: BalanceMismatch", chain.ErrRefused)
		}
		return nil
	}
	if err := svc.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(fc.submitted) != 1 || hasSwaps(fc.submitted[0]) {
		t.Fatalf("want one batch without swaps, got %d", len(fc.submitted))
	}
	for i, want := range []State{Queued, Queued, Queued, Inflight} {
		if st, _ := svc.Status(rs[i]); st.State != want {
			t.Fatalf("order %d is %s, want %s", i, st.State, want)
		}
	}
	fc.refuse = nil
	if err := svc.Tick(context.Background()); err != nil || len(fc.submitted) != 2 || !hasSwaps(fc.submitted[1]) {
		t.Fatalf("the swaps did not settle once the pool took them: %v", err)
	}
}

// What the pool refuses is not sent, and is not proven twice for nothing.
func TestARefusedBatchIsNotSent(t *testing.T) {
	refused := fmt.Errorf("%w: StaleState", chain.ErrRefused)
	down := errors.New("rpc eth_call: -32005 limit exceeded")
	for _, c := range []struct {
		what  string
		late  bool  // the orders are to be refunded
		says  error // what comes of trying the batch
		want  error // of the epoch
		tried int
	}{
		{"swaps, and nothing to refund", false, refused, nil, 1},
		{"refunds", true, refused, chain.ErrRefused, 1},
		{"swaps, and a node that does not know", false, down, down, 1},
	} {
		svc, fc, _, ints := setup(t, 2)
		r := ""
		for _, in := range ints {
			r, _ = svc.Submit(in)
		}
		if c.late {
			fc.ts = ints[0].Deadline + 1
			fc.oracle.UpdatedAt = fc.ts
		}
		fc.refuse = func(bool) error { return c.says }
		if err := svc.Tick(context.Background()); !errors.Is(err, c.want) {
			t.Fatalf("%s: %v", c.what, err)
		}
		if st, _ := svc.Status(r); len(fc.submitted) != 0 || fc.tried != c.tried || st.State != Queued {
			t.Fatalf("%s: sent %d, tried %d, the order is %s", c.what, len(fc.submitted), fc.tried, st.State)
		}
	}
}

func TestIntentConsumedByAnotherAggregatorIsDropped(t *testing.T) {
	svc, fc, _, ints := setup(t, 1)
	r, _ := svc.Submit(ints[0])
	idx, _ := svc.tree.IndexOf(ints[0].Commitment())
	fc.spent[ints[0].Nullifier(idx).String()] = true
	_ = svc.Tick(context.Background())
	if st, _ := svc.Status(r); st.State != Dropped {
		t.Fatalf("want dropped, got %s", st.State)
	}
}

func TestSafetyChecksBeforeProving(t *testing.T) {
	svc, fc, cp, ints := setup(t, 1)
	svc.Submit(ints[0])
	fc.pool.BatchSize = 8 // circuit/pool mismatch
	if err := svc.Tick(context.Background()); err == nil || cp.w != nil {
		t.Fatal("must refuse to prove against a pool with a different batch size")
	}
	fc.pool.BatchSize = 4
	svc.tree = notetree.New(notetree.Depth) // simulate a desynchronised mirror
	svc.scanned = fc.block
	if err := svc.Tick(context.Background()); !errors.Is(err, ErrTreeBehind) {
		t.Fatalf("a desynchronised tree must abort the epoch, got %v", err)
	}
}

func TestCapacityBound(t *testing.T) {
	fc := newFake()
	svc := New(Config{N: 4, MinSwaps: 1, MaxPending: 2}, fc, &prover.Mock{}, quiet())
	var all []*intent.Intent
	for i := 0; i < 3; i++ {
		in := mkIntent(i, 0, tok(10), 0)
		fc.addLeaf(in.Commitment())
		all = append(all, in)
	}
	svc.SyncTree(context.Background())
	svc.Submit(all[0])
	svc.Submit(all[1])
	if _, err := svc.Submit(all[2]); !errors.Is(err, ErrBusy) {
		t.Fatalf("want ErrBusy, got %v", err)
	}
}

func TestSubmitResyncsForFreshNotesButIsRateLimited(t *testing.T) {
	svc, fc, _, _ := setup(t, 1)
	svc.lastSync = time.Now().Add(-time.Minute) // last scan is old enough to allow a resync
	fresh := mkIntent(50, 0, tok(5), 0)
	fc.addLeaf(fresh.Commitment()) // created on-chain AFTER the service's last scan
	if _, err := svc.Submit(fresh); err != nil {
		t.Fatalf("a freshly created note must be found by an on-demand resync: %v", err)
	}
	// a second unknown note immediately afterwards must NOT trigger another chain sync (amplification guard)
	before := fc.block
	junk := mkIntent(51, 0, tok(5), 0)
	fc.addLeaf(junk.Commitment())
	if _, err := svc.Submit(junk); !errors.Is(err, ErrUnknownNote) {
		t.Fatalf("resync must be rate-limited, got %v", err)
	}
	_ = before
}

// A stale oracle means DarkPool would reject any value-moving batch: nothing is submitted, intents stay queued.
func TestStaleOracleHoldsSwaps(t *testing.T) {
	svc, fc, _, ints := setup(t, 1)
	for _, in := range ints {
		if _, err := svc.Submit(in); err != nil {
			t.Fatal(err)
		}
	}
	fc.oracle.UpdatedAt = fc.ts - 61
	if err := svc.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(fc.submitted) != 0 {
		t.Fatal("a swap batch was submitted with a stale oracle")
	}
}

// oracleMover moves the oracle while the proof is being generated.
type oracleMover struct {
	fc *fakeChain
	to *big.Int
}

func (m *oracleMover) Prove(_ context.Context, _ map[string]any, exp []*big.Int) (*prover.Proof, error) {
	m.fc.oracle.Price = m.to
	return &prover.Proof{Bytes: make([]byte, 256), Public: exp}, nil
}

// The batch is re-checked against the oracle right before submission: if it would now trip DarkPool's value guard
// it is held back instead of burning gas on a revert.
func TestOracleMoveDuringProvingHoldsTheBatch(t *testing.T) {
	for _, c := range []struct {
		permille int64 // the new price, in thousandths of the old one
		want     error
	}{{500, batcher.ErrPriceMoved}, {1_002, batcher.ErrPriceMoved}, {1_000, nil}} {
		fc := newFake()
		in := mkIntent(0, 0, tok(1000), 0)
		fc.addLeaf(in.Commitment())
		to := new(big.Int).Div(new(big.Int).Mul(tok(2), big.NewInt(c.permille)), big.NewInt(1_000))
		svc := New(Config{N: 4, MinSwaps: 1, Interval: time.Second, MaxPending: 8}, fc, &oracleMover{fc: fc, to: to}, quiet())
		if _, err := svc.Submit(in); err != nil {
			t.Fatal(err)
		}
		if err := svc.Tick(context.Background()); !errors.Is(err, c.want) {
			t.Fatalf("oracle at %d/1000: want %v, got %v", c.permille, c.want, err)
		}
		if held := len(fc.submitted) == 0; held != (c.want != nil) {
			t.Fatalf("oracle at %d/1000: %d batches submitted", c.permille, len(fc.submitted))
		}
	}
}

// Inside the price margin the pool still refuses to lose value: sellers of token0 paid above the new oracle price.
func TestSmallOracleDropThatLeaksValueHoldsTheBatch(t *testing.T) {
	fc := newFake()
	in := mkIntent(0, 0, tok(10), 0) // hardly moves the price: only the fee is between it and the oracle
	fc.addLeaf(in.Commitment())
	to := new(big.Int).Div(new(big.Int).Mul(tok(2), big.NewInt(9_993)), big.NewInt(10_000))
	svc := New(Config{N: 4, MinSwaps: 1, Interval: time.Second, MaxPending: 8}, fc, &oracleMover{fc: fc, to: to}, quiet())
	if _, err := svc.Submit(in); err != nil {
		t.Fatal(err)
	}
	if err := svc.Tick(context.Background()); !errors.Is(err, batcher.ErrValueLeak) || len(fc.submitted) != 0 {
		t.Fatalf("want ErrValueLeak and nothing submitted, got %v", err)
	}
}

// The floor is the pool's constant: an operator can raise it, not lower it.
func TestThePoolsFloorIsTheLeast(t *testing.T) {
	for _, c := range []struct{ configured, want int }{{0, 2}, {1, 2}, {3, 3}} {
		fc := newFake()
		fc.rules.MinSwaps = 2
		svc := New(Config{N: 4, MinSwaps: c.configured}, fc, &prover.Mock{}, quiet())
		if err := svc.Connect(context.Background()); err != nil {
			t.Fatal(err)
		}
		if i := svc.Info(); i.MinSwaps != c.want || i.Version != 3 {
			t.Fatalf("configured %d: clients are told %d (version %d), want %d", c.configured, i.MinSwaps, i.Version, c.want)
		}
	}
	fc := newFake()
	fc.rules.MinSwaps = 5
	if err := New(Config{N: 4}, fc, &prover.Mock{}, quiet()).Connect(context.Background()); err == nil {
		t.Fatal("a floor above the slots can never be met")
	}
}

// A pool of another batch version is not read as one of this: nothing is proven for it, and the next epoch asks again.
func TestAPoolOfAnotherVersionIsRefused(t *testing.T) {
	svc, fc, cp, ints := setup(t, 1)
	for _, in := range ints {
		if _, err := svc.Submit(in); err != nil {
			t.Fatal(err)
		}
	}
	fc.rulesErr = errors.New("call FEE_BPS() failed")
	if err := svc.Connect(context.Background()); err == nil {
		t.Fatal("connected to a pool without the constants")
	}
	if err := svc.Tick(context.Background()); err == nil || cp.w != nil || len(fc.submitted) != 0 {
		t.Fatalf("proved for a pool of another version: %v", err)
	}
	fc.rulesErr = nil
	if err := svc.Tick(context.Background()); err != nil || len(fc.submitted) != 1 {
		t.Fatalf("the node came back: %v", err)
	}
}

// NoteTree rolls over when full (audit H-3). The mirror follows, and an intent that lives in the completed tree is
// settled against that tree's (permanently valid) final root, before intents in the new tree.
func TestTreeRolloverSettlesOldTreeFirst(t *testing.T) {
	fc := newFakeDepth(2) // 4 leaves per tree
	for i := 0; i < 3; i++ {
		fc.addLeaf(big.NewInt(int64(77 + i)))
	}
	old, fresh := mkIntent(0, 0, tok(100), 0), mkIntent(1, 1, tok(100), 0)
	fc.addLeaf(old.Commitment()) // last slot of tree 0
	oldRoot := fc.tree.Root()
	fc.addLeaf(fresh.Commitment()) // rolls over: leaf 0 of tree 1
	cp := &captureProver{}
	svc := New(Config{N: 4, MinSwaps: 1, Interval: time.Second, MaxPending: 8, TreeDepth: 2}, fc, cp, quiet())
	if err := svc.SyncTree(context.Background()); err != nil {
		t.Fatal(err)
	}
	for _, in := range []*intent.Intent{old, fresh} {
		if _, err := svc.Submit(in); err != nil {
			t.Fatalf("intent not found after rollover: %v", err)
		}
	}
	if err := svc.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(fc.submitted) != 1 || !bytes.Equal(fc.submitted[0][4+32+32:4+32+64], field.Bytes32Slice(oldRoot)) {
		t.Fatal("first batch must settle the completed tree against its final root")
	}
	if err := svc.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(fc.submitted) != 2 || !bytes.Equal(fc.submitted[1][4+32+32:4+32+64], field.Bytes32Slice(fc.tree.Root())) {
		t.Fatal("second batch must settle the current tree")
	}
}
