package service

import (
	"bytes"
	"context"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"testing"
	"time"

	"strawberryswap/automator/internal/chain"
	"strawberryswap/automator/internal/intent"
	"strawberryswap/automator/internal/prover"
)

// inOneBatch submits the orders and has them sent, at fc.ts.
func inOneBatch(t *testing.T, svc *Service, fc *fakeChain, ints []*intent.Intent) (receipts []string, sent uint64) {
	t.Helper()
	for _, in := range ints {
		r, err := svc.Submit(in)
		if err != nil {
			t.Fatal(err)
		}
		receipts = append(receipts, r)
	}
	tick(t, svc)
	if len(fc.submitted) != 1 {
		t.Fatalf("want one batch, got %d", len(fc.submitted))
	}
	states(t, svc, receipts, Inflight)
	return receipts, fc.ts
}

func tick(t *testing.T, svc *Service) {
	t.Helper()
	if err := svc.Tick(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func states(t *testing.T, svc *Service, receipts []string, want State) {
	t.Helper()
	for i, r := range receipts {
		if st, ok := svc.Status(r); !ok || st.State != want {
			t.Fatalf("order %d is %q, want %q", i, st.State, want)
		}
	}
}

// at sets the chain's time, with a price of that moment.
func (f *fakeChain) at(ts uint64) { f.ts, f.oracle.UpdatedAt = ts, ts }

// mine settles the last batch that was proven: its outputs become leaves, and what it spends is spent.
func (f *fakeChain) mine(w map[string]any) {
	for _, c := range w["commitment"].([]string) {
		if v, _ := new(big.Int).SetString(c, 10); v.Sign() != 0 {
			f.addLeaf(v)
		}
	}
	for _, n := range w["nullifier"].([]string) {
		if n != "0" {
			f.spent[n] = true
		}
	}
}

// A batch fails on the chain, because the oracle moved between the try and the block, say: nothing of it is ever seen. While
// its proof is good it may still come, so nothing is done. Then its orders go in the next batch.
func TestTheOrdersOfABatchThatFailsGoInTheNextOne(t *testing.T) {
	svc, fc, cp, ints := setup(t, 2)
	receipts, sent := inOneBatch(t, svc, fc, ints)
	for _, after := range []uint64{15, 299, 300} {
		fc.at(sent + after)
		tick(t, svc)
		states(t, svc, receipts, Inflight)
	}
	if len(fc.submitted) != 1 {
		t.Fatal("sent again while the first one could still settle")
	}
	// Without a price there is no batch for them yet: they wait, and say so.
	fc.ts, fc.oracle.UpdatedAt = sent+301, sent
	tick(t, svc)
	states(t, svc, receipts, Queued)
	if st, _ := svc.Status(receipts[0]); st.Tx != "" {
		t.Fatalf("a queued order still names the transaction that failed: %s", st.Tx)
	}
	fc.at(sent + 360)
	tick(t, svc)
	states(t, svc, receipts, Inflight)
	if len(fc.submitted) != 2 || !hasSwaps(fc.submitted[1]) {
		t.Fatalf("%d batches sent", len(fc.submitted))
	}
	fc.mine(cp.w)
	fc.at(sent + 1_000)
	tick(t, svc)
	states(t, svc, receipts, Settled)
	if len(fc.submitted) != 2 {
		t.Fatal("sent a third time after settling")
	}
}

// One that settles is not repeated, however late the relay reads it.
func TestABatchThatIsReadLateIsNotRepeated(t *testing.T) {
	svc, fc, cp, ints := setup(t, 2)
	receipts, sent := inOneBatch(t, svc, fc, ints)
	fc.mine(cp.w)
	fc.at(sent + 5_000)
	tick(t, svc)
	states(t, svc, receipts, Settled)
	if len(fc.submitted) != 1 {
		t.Fatal("sent again")
	}
}

// Another relay had one of them too, and was first: that is why the batch failed. The others do not go down with it.
func TestTheOthersGoOnWithoutTheOneThatAnotherRelayTook(t *testing.T) {
	svc, fc, cp, ints := setup(t, 2)
	receipts, sent := inOneBatch(t, svc, fc, ints)
	idx, _ := svc.tree.IndexOf(ints[0].Commitment())
	fc.spent[ints[0].Nullifier(idx).String()] = true
	fc.at(sent + 301)
	tick(t, svc)
	states(t, svc, receipts[:1], Dropped)
	states(t, svc, receipts[1:], Inflight)
	fc.mine(cp.w)
	tick(t, svc)
	states(t, svc, receipts[1:], Settled)
	if len(fc.submitted) != 2 {
		t.Fatalf("%d batches sent", len(fc.submitted))
	}
}

// slowProver: something happens while it proves.
type slowProver struct {
	captureProver
	proofs int
	during func(proof int)
}

func (p *slowProver) Prove(ctx context.Context, w map[string]any, exp []*big.Int) (*prover.Proof, error) {
	p.proofs++
	p.during(p.proofs)
	return p.captureProver.Prove(ctx, w, exp)
}

// While the relay proves a batch, the owners of some orders in it take them back (or another relay is faster), and the pool
// refuses it. The others do not lose their turn: they go in the same epoch, without those. But no epoch goes on for ever.
func TestTheOthersKeepTheirTurnWhenAnOrderInTheirBatchIsGone(t *testing.T) {
	const I, Q, D = Inflight, Queued, Dropped
	for _, c := range []struct {
		gone         []int // the order that goes during each proof
		proofs, sent int
		want         [5]State // three swaps, then two orders to refund: a batch takes both of these and two swaps
	}{
		{nil, 1, 1, [5]State{I, I, Q, I, I}},
		{[]int{3}, 2, 1, [5]State{I, I, I, D, I}},
		{[]int{0}, 2, 1, [5]State{D, I, I, I, I}},
		{[]int{3, 4}, 3, 1, [5]State{I, I, I, D, D}},
		{[]int{3, 4, 0}, 3, 0, [5]State{D, Q, Q, D, D}},
		{[]int{3, 0, 1}, 4, 1, [5]State{D, D, Q, D, I}}, // the last try is for the refund alone
	} {
		fc := newFake()
		orders := []*intent.Intent{mkIntent(0, 0, tok(1000), 1900), mkIntent(1, 1, tok(800), 390), mkIntent(2, 0, tok(250), 0), mkIntent(3, 0, tok(77), 0), mkIntent(4, 1, tok(78), 0)}
		p := &slowProver{during: func(proof int) {
			if proof <= len(c.gone) {
				fc.spent[orders[c.gone[proof-1]].Nullifier(c.gone[proof-1]).String()] = true
				fc.addLeaf(big.NewInt(int64(9_000 + proof))) // what it paid
			}
		}}
		fc.refuse = func(bool) error {
			for _, n := range p.w["nullifier"].([]string) {
				if fc.spent[n] {
					return fmt.Errorf("%w: NullifierAlreadySpent", chain.ErrRefused)
				}
			}
			return nil
		}
		for i, in := range orders {
			in.Deadline += uint64(i) // the earliest goes first
			if i > 2 {
				in.Deadline = fc.ts - 10 + uint64(i)
			}
			fc.addLeaf(in.Commitment())
		}
		svc := New(Config{N: 4, MinSwaps: 2, Interval: time.Second, MaxPending: 8}, fc, p, quiet())
		if err := svc.SyncTree(context.Background()); err != nil {
			t.Fatal(err)
		}
		var receipts []string
		for _, in := range orders {
			r, err := svc.Submit(in)
			if err != nil {
				t.Fatal(err)
			}
			receipts = append(receipts, r)
		}
		tick(t, svc)
		var got [5]State
		for i, r := range receipts {
			st, _ := svc.Status(r)
			got[i] = st.State
		}
		if got != c.want || p.proofs != c.proofs || len(fc.submitted) != c.sent {
			t.Fatalf("gone %v: %v after %d proofs, %d sent; want %v, %d, %d", c.gone, got, p.proofs, len(fc.submitted), c.want, c.proofs, c.sent)
		}
	}
}

// If their time is over by then, they are refunded, and a batch of refunds that fails is tried again like any other.
func TestARefundThatFailsIsTriedAgain(t *testing.T) {
	svc, fc, cp, ints := setup(t, 2)
	receipts, _ := inOneBatch(t, svc, fc, ints[:2])
	at := ints[0].Deadline + 1
	for batches := 2; batches <= 4; batches++ { // the second and the third fail
		fc.at(at)
		tick(t, svc)
		states(t, svc, receipts, Inflight)
		if len(fc.submitted) != batches || hasSwaps(fc.submitted[batches-1]) {
			t.Fatalf("want batch %d, of refunds; %d sent", batches, len(fc.submitted))
		}
		at += 301
	}
	fc.mine(cp.w)
	tick(t, svc)
	states(t, svc, receipts, Refunded)
}

// The relay restarts while a batch is on its way. It still waits for as long as the proof is good, and no longer. What an
// older version saved has no clock: whatever it left in flight is long past settling.
func TestARestartDoesNotForgetABatchOnItsWay(t *testing.T) {
	for _, c := range []struct {
		what    string
		clock   bool // the saved state has it
		after   uint64
		price   bool // there is one
		batches int
		want    State
	}{
		{"still on its way", true, 15, true, 1, Inflight},
		{"it did not settle", true, 301, true, 2, Inflight},
		{"it did not settle, and there is no price for another batch", true, 301, false, 1, Queued},
		{"saved by an older version", false, 15, true, 2, Inflight},
	} {
		fc := newFake()
		ints := []*intent.Intent{mkIntent(0, 0, tok(1000), 1900), mkIntent(1, 1, tok(800), 390)}
		for _, in := range ints {
			fc.addLeaf(in.Commitment())
		}
		cfg := Config{N: 4, MinSwaps: 2, StateFile: filepath.Join(t.TempDir(), "state.enc"), StateKey: bytes.Repeat([]byte{7}, 32)}
		s1 := New(cfg, fc, &captureProver{}, quiet())
		receipts, sent := inOneBatch(t, s1, fc, ints)
		if !c.clock {
			for _, e := range s1.entries {
				e.tNow = 0
			}
			if err := s1.saveStateLocked(); err != nil {
				t.Fatal(err)
			}
		}
		if fc.at(sent + c.after); !c.price {
			fc.oracle.UpdatedAt = sent
		}
		tick(t, New(cfg, fc, &captureProver{}, quiet()))
		if len(fc.submitted) != c.batches {
			t.Fatalf("%s: %d batches sent, want %d", c.what, len(fc.submitted), c.batches)
		}
		states(t, New(cfg, fc, nil, quiet()), receipts, c.want) // and this is what it saved
	}
}

// The constants of the pool that the relay does not read from it, and the batch version that it checks.
func TestTheMirroredConstantsAreThePools(t *testing.T) {
	src, err := os.ReadFile("../../../../contracts/src/dex/DarkPool.sol")
	if err != nil {
		t.Fatal(err)
	}
	var cfg Config
	cfg.defaults()
	for name, ours := range map[string]uint64{"MAX_ORACLE_AGE": cfg.MaxOracleAge, "BATCH_CLOCK_WINDOW": cfg.ClockWindow, "BATCH_VERSION": chain.BatchVersion} {
		m := regexp.MustCompile(`uint256 public constant ` + name + ` = (\d+);`).FindSubmatch(src)
		if m == nil || string(m[1]) != strconv.FormatUint(ours, 10) {
			t.Errorf("%s: the relay has %d, the pool %q", name, ours, m)
		}
	}
}
