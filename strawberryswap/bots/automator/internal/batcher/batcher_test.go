package batcher

import (
	"math/big"
	"math/rand"
	"testing"

	"strawberryswap/automator/internal/chain"
	"strawberryswap/automator/internal/intent"
)

var e18 = new(big.Int).Exp(big.NewInt(10), big.NewInt(18), nil)

func tok(n int64) *big.Int { return new(big.Int).Mul(big.NewInt(n), e18) }

func mkIntent(i int, dir int, value, minOut *big.Int, deadline uint64) Candidate {
	return Candidate{LeafIndex: i, Intent: &intent.Intent{
		Dir: dir, Value: value, MinOut: minOut, MaxSlipBps: intent.NoOracleBound, Deadline: deadline,
		DestPubKey: big.NewInt(int64(1000 + i)), RefundPubKey: big.NewInt(int64(2000 + i)), DestBlinding: big.NewInt(int64(3000 + i)),
	}}
}

// DarkPool's constants, but for the floor: 1 here, so that a case about one swap is about that swap. The pool's floor
// has its own case.
var rules = chain.Rules{FeeBps: 5, TreasuryShareBps: 2_000, MinSwaps: 1, OracleMarginBps: 10}

// testPool: spot 2.0 with a fresh oracle at the same price.
func testPool() Pool {
	return Pool{X: tok(3_000_000), Y: tok(6_000_000), R0: tok(1_000_000), R1: tok(2_000_000), Price: tok(2), Rules: rules}
}

const now = 1_800_000_000

// K' >= K at the clearing price, for any batch, once the Treasury has its share (the invariant the on-chain K check
// relies on); and the fee is what the circuit asks for: at least F, less than 1 wei per swap above it.
func TestClearingNeverDecreasesK(t *testing.T) {
	rng := rand.New(rand.NewSource(1))
	rnd := func(max int64) *big.Int {
		return new(big.Int).Mul(big.NewInt(rng.Int63n(max)+1), big.NewInt(rng.Int63n(1<<30)+1))
	}
	for it := 0; it < 5000; it++ {
		x, y := new(big.Int).Add(rnd(1<<50), big.NewInt(1_000_000)), new(big.Int).Add(rnd(1<<50), big.NewInt(1_000_000))
		var ints []*intent.Intent
		for k := 0; k < 1+rng.Intn(16); k++ {
			v := new(big.Int).Add(new(big.Int).Mod(rnd(1<<50), new(big.Int).Add(new(big.Int).Div(x, big.NewInt(4)), big.NewInt(1))), big.NewInt(1))
			ints = append(ints, &intent.Intent{Dir: rng.Intn(2), Value: v})
		}
		c := Clear(x, y, ints, rules.FeeBps)
		out := leaves(c.NetOut, c.FeeOut, rules)
		x2 := new(big.Int).Sub(new(big.Int).Add(x, c.NetIn[0]), out[0])
		y2 := new(big.Int).Sub(new(big.Int).Add(y, c.NetIn[1]), out[1])
		if new(big.Int).Mul(x2, y2).Cmp(new(big.Int).Mul(x, y)) < 0 {
			t.Fatalf("K decreased for x=%s y=%s", x, y)
		}
		paid := [2]*big.Int{new(big.Int), new(big.Int)}
		for i, s := range ints {
			if c.Nets[i].Sign() < 0 {
				t.Fatal("a fee larger than the payout")
			}
			paid[1-s.Dir].Add(paid[1-s.Dir], c.Nets[i])
		}
		for k, in := range [2]*big.Int{c.A0, c.A1} {
			over := new(big.Int).Sub(c.FeeOut[k], c.F[k])
			if over.Sign() < 0 || over.Cmp(big.NewInt(int64(len(ints)))) >= 0 {
				t.Fatalf("fee %s, F %s with %d swaps", c.FeeOut[k], c.F[k], len(ints))
			}
			// what came in and what the pool adds is what users are paid and the fee: nothing is lost on the way
			l := new(big.Int).Add(in, new(big.Int).Add(c.NetOut[k], c.FeeOut[k]))
			r := new(big.Int).Add(new(big.Int).Add(paid[k], c.FeeOut[k]), c.NetIn[k])
			if l.Cmp(r) != 0 {
				t.Fatalf("asset %d does not add up", k)
			}
		}
	}
}

func TestEveryUserGetsTheSamePriceAndMeetsMinOut(t *testing.T) {
	cands := []Candidate{
		mkIntent(0, 0, tok(1000), tok(1900), now+100), mkIntent(1, 1, tok(800), tok(390), now+100),
		mkIntent(2, 0, tok(250), big.NewInt(0), now+100),
	}
	p, err := Build(testPool(), cands, now, Config{N: 4, MinSwaps: 1})
	if err != nil {
		t.Fatal(err)
	}
	if p.Swaps != 3 || p.Refunds != 0 {
		t.Fatalf("want 3 swaps, got %d/%d", p.Swaps, p.Refunds)
	}
	for _, s := range p.Slots {
		if s.Net.Cmp(s.Cand.Intent.MinOut) < 0 {
			t.Fatal("minOut violated")
		}
	}
	// token0 sellers: payout == floor(value * pLo / WAD): identical price for all of them
	for _, s := range p.Slots {
		if s.Cand.Intent.Dir == 0 {
			want := new(big.Int).Div(new(big.Int).Mul(s.Cand.Intent.Value, p.PLo), e18)
			if s.Payout.Cmp(want) != 0 {
				t.Fatal("non-uniform price")
			}
		}
	}
}

func TestInfeasibleIntentIsDroppedNotTheBatch(t *testing.T) {
	cands := []Candidate{
		mkIntent(0, 0, tok(1000), tok(1900), now+100),
		mkIntent(1, 0, tok(100), tok(250), now+100), // wants price 2.5; curve gives ~2.0
		mkIntent(2, 1, tok(500), tok(240), now+100),
	}
	p, err := Build(testPool(), cands, now, Config{N: 4, MinSwaps: 1})
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range p.Slots {
		if s.Cand.LeafIndex == 1 {
			t.Fatal("infeasible intent must not be included")
		}
	}
	if p.Swaps != 2 {
		t.Fatalf("want the 2 feasible swaps, got %d", p.Swaps)
	}
}

func TestAnonymityFloor(t *testing.T) {
	one := []Candidate{mkIntent(0, 0, tok(1000), big.NewInt(0), now+100)}
	if _, err := Build(testPool(), one, now, Config{N: 4, MinSwaps: 2}); err != ErrNoBatch {
		t.Fatalf("a single swap below the floor must not settle, got %v", err)
	}
	// nor below the pool's, which is in the proof, whatever the operator configures
	strict := testPool()
	strict.Rules.MinSwaps = 2
	if _, err := Build(strict, one, now, Config{N: 4}); err != ErrNoBatch {
		t.Fatalf("a swap below the pool's floor must not be proven, got %v", err)
	}
	// but an expired intent can always be refunded (it reveals nothing and moves no price)
	exp := append(one, mkIntent(1, 0, tok(5), big.NewInt(0), now-1))
	p, err := Build(testPool(), exp, now, Config{N: 4, MinSwaps: 2})
	if err != nil {
		t.Fatal(err)
	}
	if p.Swaps != 0 || p.Refunds != 1 || p.NetIn0.Sign() != 0 || p.NetOut1.Sign() != 0 || p.P.Sign() != 0 || p.FeeOut[1].Sign() != 0 {
		t.Fatalf("refund-only batch expected, got swaps=%d refunds=%d", p.Swaps, p.Refunds)
	}
}

// Bounds out of the circuit's range: the intent waits for its deadline, holds nobody back, and is refunded.
func TestAnIntentThatCannotBeFilledIsRefunded(t *testing.T) {
	wild := mkIntent(0, 0, tok(10), new(big.Int).Lsh(big.NewInt(1), 112), now+100)
	slip := mkIntent(1, 1, tok(10), big.NewInt(0), now+100)
	slip.Intent.MaxSlipBps = 1 << 40
	cands := []Candidate{wild, slip, mkIntent(2, 0, tok(10), big.NewInt(0), now+100)}
	p, err := Build(testPool(), cands, now, Config{N: 4})
	if err != nil || p.Swaps != 1 || p.Slots[0].Cand.LeafIndex != 2 {
		t.Fatalf("only the third can be filled: %v", err)
	}
	p, err = Build(testPool(), cands, now+101, Config{N: 4})
	if err != nil || p.Swaps != 0 || p.Refunds != 2 {
		t.Fatalf("all three have expired, two refunds fit in a batch: %v", err)
	}
}

func TestPoolCannotPayMoreThanItsRealReserve(t *testing.T) {
	pool := Pool{X: tok(3_000_000), Y: tok(6_000_000), R0: tok(1_000_000), R1: tok(50), Price: tok(2), Rules: rules} // almost no real token1
	cands := []Candidate{mkIntent(0, 0, tok(1000), big.NewInt(0), now+100), mkIntent(1, 0, tok(10), big.NewInt(0), now+100)}
	p, err := Build(pool, cands, now, Config{N: 4, MinSwaps: 1})
	if err != nil {
		t.Fatal(err)
	}
	if p.NetOut1.Cmp(pool.R1) > 0 {
		t.Fatalf("plan pays out %s token1 but the pool only has %s", p.NetOut1, pool.R1)
	}
}

func TestRefundsAreCappedAndNeverMovePrice(t *testing.T) {
	var cands []Candidate
	for i := 0; i < 6; i++ {
		cands = append(cands, mkIntent(i, i%2, tok(10), big.NewInt(0), now-5))
	}
	cands = append(cands, mkIntent(10, 0, tok(100), big.NewInt(0), now+50), mkIntent(11, 1, tok(100), big.NewInt(0), now+50))
	p, err := Build(testPool(), cands, now, Config{N: 4, MinSwaps: 2})
	if err != nil {
		t.Fatal(err)
	}
	if p.Refunds > 2 || p.Swaps != 2 || len(p.Slots) > 4 {
		t.Fatalf("refunds=%d swaps=%d slots=%d: cap violated", p.Refunds, p.Swaps, len(p.Slots))
	}
}

func TestPublicInputsLayout(t *testing.T) {
	cands := []Candidate{mkIntent(0, 0, tok(100), big.NewInt(0), now+100), mkIntent(1, 1, tok(100), big.NewInt(0), now+100)}
	pool := testPool()
	p, _ := Build(pool, cands, now, Config{N: 4, MinSwaps: 1})
	pub := p.PublicInputs(big.NewInt(7), now, pool, 4)
	if len(pub) != 13+3*4 {
		t.Fatalf("want 25 public inputs, got %d", len(pub))
	}
	if pub[8].Cmp(pool.Price) != 0 || pub[9].Int64() != 5 || pub[10].Cmp(p.FeeOut[0]) != 0 || pub[11].Cmp(p.FeeOut[1]) != 0 || pub[12].Int64() != 1 {
		t.Fatal("want P, feeBps, feeOut0, feeOut1, minSwaps at [8..13)")
	}
	outs := p.Outputs()
	for i, o := range outs {
		if pub[13+i].Cmp(o.Nullifier) != 0 || pub[17+i].Cmp(o.Commitment) != 0 || pub[21+i].Cmp(o.Masked) != 0 {
			t.Fatal("nullifiers, commitments and amounts must be at [13..17), [17..21) and [21..25)")
		}
	}
	for _, i := range []int{15, 16, 19, 20, 23, 24} {
		if pub[i].Sign() != 0 {
			t.Fatalf("public input %d of an empty slot is %s", i, pub[i])
		}
	}
}

// The fee is 5 bps of what the pool pays net: orders that offset each other pay nothing, and minOut is what arrives.
func TestTheFeeIsOnTheNetFlowOnly(t *testing.T) {
	alone, err := Build(testPool(), []Candidate{mkIntent(0, 0, tok(1000), big.NewInt(0), now+100)}, now, Config{N: 4})
	if err != nil {
		t.Fatal(err)
	}
	s := alone.Slots[0]
	if want := new(big.Int).Div(new(big.Int).Mul(s.Payout, big.NewInt(5)), big.NewInt(10_000)); s.Fee.Cmp(want) != 0 || alone.FeeOut[1].Cmp(want) != 0 || alone.FeeOut[0].Sign() != 0 {
		t.Fatalf("one order pays 5 bps of its payout: %s, want %s", s.Fee, want)
	}
	// almost all of it offset by an order the other way: the fee falls in the same proportion
	both, err := Build(testPool(), []Candidate{mkIntent(0, 0, tok(1000), big.NewInt(0), now+100), mkIntent(1, 1, tok(1990), big.NewInt(0), now+100)}, now, Config{N: 4})
	if err != nil {
		t.Fatal(err)
	}
	if new(big.Int).Mul(both.FeeOut[1], big.NewInt(150)).Cmp(alone.FeeOut[1]) > 0 || both.FeeOut[1].Sign() == 0 {
		t.Fatalf("fee %s of an almost matched batch, %s alone", both.FeeOut[1], alone.FeeOut[1])
	}
	for _, c := range []struct {
		minOut *big.Int
		swaps  int
	}{{s.Net, 1}, {new(big.Int).Add(s.Net, big.NewInt(1)), 0}, {s.Payout, 0}} {
		p, err := Build(testPool(), []Candidate{mkIntent(0, 0, tok(1000), c.minOut, now+100)}, now, Config{N: 4})
		if (err == nil) != (c.swaps == 1) || (err == nil && p.Swaps != 1) {
			t.Fatalf("minOut %s against %s paid: %v", c.minOut, s.Net, err)
		}
	}
}

// Audit P-9: an order may say how far below the oracle's price it can be paid. It waits while the pool is further away;
// the others settle.
func TestTheOracleBoundHoldsBackOnlyItsOrder(t *testing.T) {
	pool := testPool()
	pool.Price = new(big.Int).Div(tok(202), big.NewInt(100)) // the pool pays token0 1 % below the oracle
	mk := func(i int, slip uint64) Candidate {
		c := mkIntent(i, 0, tok(10), big.NewInt(0), now+100)
		c.Intent.MaxSlipBps = slip
		return c
	}
	p, err := Build(pool, []Candidate{mk(0, 50), mk(1, 200), mk(2, intent.NoOracleBound)}, now, Config{N: 4})
	if err != nil {
		t.Fatal(err)
	}
	if p.Swaps != 2 || p.Slots[0].Cand.LeafIndex == 0 || p.Slots[1].Cand.LeafIndex == 0 {
		t.Fatalf("only the order bounded at 50 bps should wait: %d swaps", p.Swaps)
	}
	// the other side is paid above the oracle, so any bound holds (in a batch where the pool still gains: I5)
	in := mkIntent(3, 1, tok(10), big.NewInt(0), now+100)
	in.Intent.MaxSlipBps = 0
	if p, err := Build(pool, []Candidate{mk(0, 50), mk(1, 200), in}, now, Config{N: 4}); err != nil || p.Swaps != 2 {
		t.Fatalf("a token1 seller paid above the oracle, with a token0 seller: %v", err)
	}
}

// What DarkPool checks when the batch arrives, with the oracle as it is then.
func TestSettlesOnlyNearThePriceItWasProvenAt(t *testing.T) {
	pool := testPool()
	p, err := Build(pool, []Candidate{mkIntent(0, 1, tok(1000), big.NewInt(0), now+100)}, now, Config{N: 4})
	if err != nil {
		t.Fatal(err)
	}
	at := func(num, den int64) error {
		return p.Settles(new(big.Int).Div(new(big.Int).Mul(pool.Price, big.NewInt(num)), big.NewInt(den)), rules)
	}
	if err := at(1, 1); err != nil {
		t.Fatal(err)
	}
	if err := at(9_990, 10_000); err != ErrPriceMoved { // 10 bps of the new, lower price is less than the gap
		t.Fatalf("want ErrPriceMoved, got %v", err)
	}
	if err := at(9_991, 10_000); err != nil {
		t.Fatal(err)
	}
	// token0 up 9 bps: inside the margin, but the pool would sell it below its value
	if err := at(10_009, 10_000); err != ErrValueLeak {
		t.Fatalf("want ErrValueLeak, got %v", err)
	}
	if err := (&Plan{}).Settles(big.NewInt(1), rules); err != nil {
		t.Fatal("refunds never depend on the oracle")
	}
}

// Without a fresh oracle DarkPool only accepts value-free batches: swaps wait, refunds still go out.
func TestStaleOracleMeansRefundsOnly(t *testing.T) {
	pool := testPool()
	pool.Price = nil
	cands := []Candidate{mkIntent(0, 0, tok(100), big.NewInt(0), now+100), mkIntent(1, 1, tok(100), big.NewInt(0), now-1)}
	p, err := Build(pool, cands, now, Config{N: 4, MinSwaps: 1})
	if err != nil {
		t.Fatal(err)
	}
	if p.Swaps != 0 || p.Refunds != 1 || p.NetIn0.Sign()+p.NetIn1.Sign()+p.NetOut0.Sign()+p.NetOut1.Sign() != 0 {
		t.Fatalf("want a value-free refund-only batch, got swaps=%d refunds=%d", p.Swaps, p.Refunds)
	}
}

// DarkPool I5 (audit C-1): a batch may not lower pool value at the oracle price. With the pool at 2.0 and the oracle
// at 1.9, token0 sellers would be paid above the oracle (arbitrage, which must go through flashRebalance); token1
// sellers buy token0 above the oracle, which only adds value. The planner keeps exactly the latter.
func TestValueGuardDropsSellersPaidAboveTheOracle(t *testing.T) {
	pool := testPool()
	pool.Price = new(big.Int).Div(tok(19), big.NewInt(10))
	cands := []Candidate{mkIntent(0, 0, tok(1000), big.NewInt(0), now+100), mkIntent(1, 1, tok(500), big.NewInt(0), now+100)}
	p, err := Build(pool, cands, now, Config{N: 4, MinSwaps: 1})
	if err != nil {
		t.Fatal(err)
	}
	if p.Swaps != 1 || p.Slots[0].Cand.Intent.Dir != 1 {
		t.Fatalf("want only the token1 seller, got %d swaps", p.Swaps)
	}
	if leak, _ := LeaksValue(p.NetIn0, p.NetIn1, p.NetOut0, p.NetOut1, pool.Price); leak {
		t.Fatal("plan would revert on-chain with ValueLeak")
	}
	// the same token0 seller is fine when the oracle agrees with the pool
	if p, err := Build(testPool(), cands[:1], now, Config{N: 4, MinSwaps: 1}); err != nil || p.Swaps != 1 {
		t.Fatalf("a retail trade at the oracle price must settle: %v", err)
	}
}
