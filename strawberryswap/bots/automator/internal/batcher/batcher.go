// Package batcher turns a pool of pending intents into ONE batch the circuit can prove: it chooses which intents
// to include, computes the single uniform clearing price, every user's payout and the NET flow, and emits the
// circuit witness. The arithmetic is a line-for-line mirror of circuits/batch_swap and circuits/test/batch.lib.mjs
// (cross-checked by golden vectors in testdata/).
package batcher

import (
	"errors"
	"fmt"
	"math/big"
	"sort"

	"strawberryswap/automator/internal/chain"
	"strawberryswap/automator/internal/field"
	"strawberryswap/automator/internal/intent"
	"strawberryswap/automator/internal/notetree"
)

type Mode int

const (
	Swap   Mode = 1
	Refund Mode = 2
)

var (
	ErrNoBatch    = errors.New("nothing to settle")
	ErrPriceMoved = errors.New("the oracle moved beyond the margin of the price in the proof")
	ErrValueLeak  = errors.New("the batch would lower the pool's value at the oracle's price")
	big0          = big.NewInt(0)
	bps           = big.NewInt(10_000)
	two112        = new(big.Int).Lsh(big.NewInt(1), 112)
	// DarkPool.MAX_RESERVE = 2^104 - 1: post-batch reserves must stay below it or settleBatch reverts.
	maxReserve = new(big.Int).Sub(new(big.Int).Lsh(big.NewInt(1), 104), big.NewInt(1))
)

// Pool is the on-chain AMM state the proof is bound to. X, Y are EFFECTIVE reserves (real + virtual) — the public
// inputs; R0, R1 are the REAL reserves, which bound what the pool can actually pay out. Price is the fresh zk-oracle
// price (1e18-scaled token1 per token0), or nil when the oracle is stale: settleBatch then accepts refunds only.
// Rules are the pool's constants; the fee and the floor are public inputs too.
type Pool struct {
	X, Y, R0, R1, Price *big.Int
	Rules               chain.Rules
}

// Candidate is a pending intent whose note is already in the tree.
type Candidate struct {
	Intent    *intent.Intent
	LeafIndex int
}

type Slot struct {
	Cand        Candidate
	Mode        Mode
	Payout      *big.Int // swap: output value before the fee; refund: the full value
	Rem         *big.Int
	Fee, FeeRem *big.Int // this swap's share of the fee
	Net         *big.Int // what the owner receives
}

type Plan struct {
	Slots                            []Slot // active slots only, swaps first then refunds
	PLo, PRem                        *big.Int
	A0, A1, O0, O1                   *big.Int    // gross (private)
	NetIn0, NetIn1, NetOut0, NetOut1 *big.Int    // net, after the fee (public)
	P                                *big.Int    // oracle price (public); 0 without swaps
	FeeOut                           [2]*big.Int // fee withheld per asset (public)
	F, FRem                          [2]*big.Int // the fee before rounding each share up
	Swaps, Refunds                   int
}

type Config struct {
	N        int // circuit slot count
	MinSwaps int // the operator's floor of swaps per batch, on top of the pool's own; refunds are exempt
	// ValueMarginBps: DarkPool.settleBatch rejects any batch that lowers the pool's value at the oracle price (I5).
	// The plan must also pass with the oracle moved this far against it, so a price update while the proof is being
	// generated does not void the batch.
	ValueMarginBps int64
}

// Settles reports whether DarkPool would still accept the plan's price and value at oracle price p.
func (p *Plan) Settles(price *big.Int, r chain.Rules) error {
	if p.Swaps == 0 {
		return nil
	}
	gap := new(big.Int).Sub(p.P, price)
	if gap.Abs(gap).Mul(gap, bps).Cmp(new(big.Int).Mul(price, new(big.Int).SetUint64(r.OracleMarginBps))) > 0 {
		return ErrPriceMoved
	}
	out := leaves([2]*big.Int{p.NetOut0, p.NetOut1}, p.FeeOut, r)
	if leak, _ := LeaksValue(p.NetIn0, p.NetIn1, out[0], out[1], price); leak {
		return ErrValueLeak
	}
	return nil
}

// LeaksValue reports whether net flows would lower the pool's value at oracle price p (DarkPool I5:
// in0·p + in1·WAD < out0·p + out1·WAD), and which asset's sellers cause it (the asset the pool receives net).
// The outflows include the Treasury's share of the fee.
func LeaksValue(in0, in1, out0, out1, p *big.Int) (bool, int) {
	gain := new(big.Int).Add(new(big.Int).Mul(in0, p), new(big.Int).Mul(in1, field.WAD))
	loss := new(big.Int).Add(new(big.Int).Mul(out0, p), new(big.Int).Mul(out1, field.WAD))
	if gain.Cmp(loss) >= 0 {
		return false, -1
	}
	if in0.Sign() > 0 {
		return true, 0
	}
	return true, 1
}

// adversePrice moves p by marginBps in the direction that hurts a batch whose pool receives token0 net (lower p) or
// token1 net (higher p): the value change (in0−out0)·p + (in1−out1)·WAD is linear in p.
func adversePrice(p, in0 *big.Int, marginBps int64) *big.Int {
	f := 10_000 - marginBps
	if in0.Sign() == 0 {
		f = 10_000 + marginBps
	}
	return new(big.Int).Div(new(big.Int).Mul(p, big.NewInt(f)), big.NewInt(10_000))
}

// Cleared is the result of pricing a set of swaps.
type Cleared struct {
	PLo, PRem, PHi *big.Int
	Payouts, Rems  []*big.Int // before the fee
	A0, A1, O0, O1 *big.Int

	NetIn, NetOut [2]*big.Int // per asset, after the fee
	F, FRem       [2]*big.Int // F = ⌊feeBps·Z/10⁴⌋ of the net amount Z the pool pays
	FeeOut        [2]*big.Int // Σ shares, F <= FeeOut < F + N
	Fees, FeeRems []*big.Int  // each swap's share, ⌈F·payout/gross⌉
	Nets          []*big.Int  // what each swap is paid
}

// Clear prices a set of swaps at the closed-form uniform price pLo = ⌊WAD·(Y+A1)/(X+A0)⌋ (token0 sellers) and
// pHi = pLo+1 (token1 sellers); both round against the user so K' >= K holds (proved in the circuit header). The fee is
// charged on what the pool pays net: what the orders exchange with each other is free.
func Clear(x, y *big.Int, swaps []*intent.Intent, feeBps uint64) Cleared {
	a0, a1 := new(big.Int), new(big.Int)
	for _, s := range swaps {
		if s.Dir == 0 {
			a0.Add(a0, s.Value)
		} else {
			a1.Add(a1, s.Value)
		}
	}
	d := new(big.Int).Add(x, a0)
	nn := new(big.Int).Add(y, a1)
	num := new(big.Int).Mul(field.WAD, nn)
	pLo, pRem := new(big.Int).DivMod(num, d, new(big.Int))
	pHi := new(big.Int).Add(pLo, big.NewInt(1))
	c := Cleared{PLo: pLo, PRem: pRem, PHi: pHi, A0: a0, A1: a1, O0: new(big.Int), O1: new(big.Int)}
	for _, s := range swaps {
		n, den := pLo, field.WAD
		if s.Dir == 1 {
			n, den = field.WAD, pHi
		}
		o, r := new(big.Int).DivMod(new(big.Int).Mul(s.Value, n), den, new(big.Int))
		c.Payouts = append(c.Payouts, o)
		c.Rems = append(c.Rems, r)
		if s.Dir == 0 {
			c.O1.Add(c.O1, o)
		} else {
			c.O0.Add(c.O0, o)
		}
	}

	gross := [2]*big.Int{c.O0, c.O1}
	for k, d := range [2]*big.Int{new(big.Int).Sub(c.A0, c.O0), new(big.Int).Sub(c.A1, c.O1)} {
		c.NetIn[k], c.NetOut[k] = split(d)
		c.F[k], c.FRem[k] = new(big.Int).DivMod(new(big.Int).Mul(new(big.Int).SetUint64(feeBps), c.NetOut[k]), bps, new(big.Int))
		c.FeeOut[k] = new(big.Int)
	}
	for i, s := range swaps {
		k := 1 - s.Dir // the asset this swap is paid in
		fee, rem := new(big.Int), new(big.Int)
		if gross[k].Sign() > 0 {
			part := new(big.Int).Mul(c.F[k], c.Payouts[i])
			fee.Sub(new(big.Int).Add(part, gross[k]), big.NewInt(1)).Div(fee, gross[k])
			rem.Sub(new(big.Int).Mul(fee, gross[k]), part)
		}
		c.Fees, c.FeeRems = append(c.Fees, fee), append(c.FeeRems, rem)
		c.Nets = append(c.Nets, new(big.Int).Sub(c.Payouts[i], fee))
		c.FeeOut[k].Add(c.FeeOut[k], fee)
	}
	for k := range c.NetOut {
		c.NetOut[k].Sub(c.NetOut[k], c.FeeOut[k])
	}
	return c
}

// leaves is what a batch takes out of the reserves per asset: the net payouts and the Treasury's share of the fee.
func leaves(netOut, feeOut [2]*big.Int, r chain.Rules) (out [2]*big.Int) {
	for k := range out {
		cut := new(big.Int).Div(new(big.Int).Mul(feeOut[k], new(big.Int).SetUint64(r.TreasuryShareBps)), bps)
		out[k] = cut.Add(cut, netOut[k])
	}
	return out
}

func split(d *big.Int) (in, out *big.Int) {
	switch d.Sign() {
	case 1:
		return new(big.Int).Set(d), new(big.Int)
	case -1:
		return new(big.Int), new(big.Int).Neg(d)
	}
	return new(big.Int), new(big.Int)
}

// Build selects the largest feasible batch from the candidates and prices it.
func Build(pool Pool, cands []Candidate, tNow uint64, cfg Config) (*Plan, error) {
	if cfg.N < 1 {
		return nil, errors.New("batcher: N must be >= 1")
	}
	var swaps, refunds []Candidate
	for _, c := range cands {
		if c.Intent.Deadline < tNow {
			refunds = append(refunds, c) // expired: the funds can only come back to the owner
		} else if c.Intent.Fillable() {
			swaps = append(swaps, c)
		}
	}
	order := func(s []Candidate) {
		sort.SliceStable(s, func(i, j int) bool { // earliest deadline first; commitment as a deterministic tie-break
			if s[i].Intent.Deadline != s[j].Intent.Deadline {
				return s[i].Intent.Deadline < s[j].Intent.Deadline
			}
			return s[i].Intent.Commitment().Cmp(s[j].Intent.Commitment()) < 0
		})
	}
	order(swaps)
	order(refunds)
	maxRefunds := cfg.N / 2 // refunds never move the price; cap them so they cannot crowd out swaps
	if maxRefunds < 1 {
		maxRefunds = 1
	}
	if len(refunds) > maxRefunds {
		refunds = refunds[:maxRefunds]
	}
	if room := cfg.N - len(refunds); len(swaps) > room {
		swaps = swaps[:room]
	}

	if pool.Price == nil || pool.Price.Sign() == 0 {
		swaps = nil // no fresh oracle: settleBatch accepts value-free (refund-only) batches only
	}
	// Shrink until every included swap is satisfiable and the pool can actually settle it.
	for len(swaps) > 0 {
		ints := make([]*intent.Intent, len(swaps))
		for i, c := range swaps {
			ints[i] = c.Intent
		}
		cl := Clear(pool.X, pool.Y, ints, pool.Rules.FeeBps)
		if k := violator(swaps, cl, pool.Price); k >= 0 {
			swaps = append(swaps[:k:k], swaps[k+1:]...)
			continue
		}
		out := leaves(cl.NetOut, cl.FeeOut, pool.Rules)
		in0, in1, out0, out1 := cl.NetIn[0], cl.NetIn[1], out[0], out[1]
		// the pool pays only from REAL reserves, and must stay under the contract's reserve cap
		if out1.Cmp(pool.R1) > 0 || new(big.Int).Sub(new(big.Int).Add(pool.R1, in1), out1).Cmp(maxReserve) > 0 {
			if k := largest(swaps, 0); k >= 0 { // token0 sellers draw token1 out
				swaps = append(swaps[:k:k], swaps[k+1:]...)
				continue
			}
			if k := largest(swaps, 1); k >= 0 {
				swaps = append(swaps[:k:k], swaps[k+1:]...)
				continue
			}
		}
		if out0.Cmp(pool.R0) > 0 || new(big.Int).Sub(new(big.Int).Add(pool.R0, in0), out0).Cmp(maxReserve) > 0 {
			if k := largest(swaps, 1); k >= 0 {
				swaps = append(swaps[:k:k], swaps[k+1:]...)
				continue
			}
			if k := largest(swaps, 0); k >= 0 {
				swaps = append(swaps[:k:k], swaps[k+1:]...)
				continue
			}
		}
		// I5: the batch may not lower the pool's value at the oracle price (with a margin for oracle updates).
		// Only sellers of the asset the pool receives net can cause that: they are being paid above the oracle.
		if leak, dir := LeaksValue(in0, in1, out0, out1, adversePrice(pool.Price, in0, cfg.ValueMarginBps)); leak {
			k := largest(swaps, dir)
			if k < 0 {
				swaps = nil
				break
			}
			swaps = append(swaps[:k:k], swaps[k+1:]...)
			continue
		}
		break
	}
	// Anonymity floor: a thin batch would leak individual sizes by arithmetic. The pool's own is in the proof.
	if len(swaps) < cfg.MinSwaps || uint64(len(swaps)) < pool.Rules.MinSwaps {
		swaps = nil
	}
	if len(swaps) == 0 && len(refunds) == 0 {
		return nil, ErrNoBatch
	}

	ints := make([]*intent.Intent, len(swaps))
	for i, c := range swaps {
		ints[i] = c.Intent
	}
	cl := Clear(pool.X, pool.Y, ints, pool.Rules.FeeBps)
	p := &Plan{PLo: cl.PLo, PRem: cl.PRem, A0: cl.A0, A1: cl.A1, O0: cl.O0, O1: cl.O1, Swaps: len(swaps), Refunds: len(refunds),
		NetIn0: cl.NetIn[0], NetIn1: cl.NetIn[1], NetOut0: cl.NetOut[0], NetOut1: cl.NetOut[1],
		P: new(big.Int), F: cl.F, FRem: cl.FRem, FeeOut: cl.FeeOut}
	if len(swaps) > 0 {
		p.P.Set(pool.Price)
	}
	for i, c := range swaps {
		p.Slots = append(p.Slots, Slot{Cand: c, Mode: Swap, Payout: cl.Payouts[i], Rem: cl.Rems[i], Fee: cl.Fees[i], FeeRem: cl.FeeRems[i], Net: cl.Nets[i]})
	}
	for _, c := range refunds {
		p.Slots = append(p.Slots, Slot{Cand: c, Mode: Refund, Payout: new(big.Int).Set(c.Intent.Value), Rem: new(big.Int), Fee: new(big.Int), FeeRem: new(big.Int), Net: new(big.Int).Set(c.Intent.Value)})
	}

	// Defence in depth: re-verify K' >= K in exact integers. A failure here is a bug, never a market condition.
	out := leaves(cl.NetOut, cl.FeeOut, pool.Rules)
	x2 := new(big.Int).Sub(new(big.Int).Add(pool.X, p.NetIn0), out[0])
	y2 := new(big.Int).Sub(new(big.Int).Add(pool.Y, p.NetIn1), out[1])
	if new(big.Int).Mul(x2, y2).Cmp(new(big.Int).Mul(pool.X, pool.Y)) < 0 {
		return nil, fmt.Errorf("batcher: internal error: K would decrease (X'=%s Y'=%s)", x2, y2)
	}
	return p, nil
}

// AtLeast is the least payout an intent's bound against the oracle allows at price p, as a fraction: the circuit accepts
// `net` when net·den >= num [audit P-9].
func AtLeast(in *intent.Intent, p *big.Int) (num, den *big.Int) {
	sell, buy := p, field.WAD // token0 sellers: value·P against net·WAD
	if in.Dir == 1 {
		sell, buy = field.WAD, p
	}
	num = new(big.Int).Mul(new(big.Int).Mul(in.Value, sell), new(big.Int).SetUint64(intent.NoOracleBound-in.MaxSlipBps))
	return num, new(big.Int).Mul(buy, bps)
}

// violator returns the index of the swap whose bounds are violated worst, or -1.
func violator(swaps []Candidate, cl Cleared, p *big.Int) int {
	worst, wn, wd := -1, (*big.Int)(nil), (*big.Int)(nil) // worst shortfall, as the fraction wn/wd of what was due
	for i, c := range swaps {
		short, den := new(big.Int), big.NewInt(1)
		consider := func(have, need *big.Int) {
			if have.Cmp(need) >= 0 {
				return
			}
			if s := new(big.Int).Sub(need, have); new(big.Int).Mul(s, den).Cmp(new(big.Int).Mul(short, need)) > 0 {
				short, den = s, need
			}
		}
		net := cl.Nets[i]
		consider(net, c.Intent.MinOut)
		num, d := AtLeast(c.Intent, p)
		consider(new(big.Int).Mul(net, d), num)
		if cl.Payouts[i].Cmp(two112) >= 0 || net.Sign() == 0 { // not payable whatever the bounds: remove first
			short, den = big.NewInt(1), big.NewInt(1)
		}
		if short.Sign() == 0 {
			continue
		}
		if worst < 0 || new(big.Int).Mul(short, wd).Cmp(new(big.Int).Mul(wn, den)) > 0 {
			worst, wn, wd = i, short, den
		}
	}
	return worst
}

func largest(swaps []Candidate, dir int) int {
	best := -1
	for i, c := range swaps {
		if c.Intent.Dir == dir && (best < 0 || c.Intent.Value.Cmp(swaps[best].Intent.Value) > 0) {
			best = i
		}
	}
	return best
}

// ---------------------------------------------------------------- outputs

// Output is the per-slot data that goes on-chain (opaque), and what it stands for.
type Output struct {
	Nullifier, Commitment *big.Int
	Masked                *big.Int // ValueOut, for its owner
	AssetOut              int
	ValueOut              *big.Int
}

func (p *Plan) Outputs() []Output {
	outs := make([]Output, len(p.Slots))
	for i, s := range p.Slots {
		in := s.Cand.Intent
		o := Output{Nullifier: in.Nullifier(s.Cand.LeafIndex)}
		if s.Mode == Swap {
			o.AssetOut, o.ValueOut, o.Commitment = 1-in.Dir, s.Net, in.SwapOutputCommitment(s.Net)
		} else {
			o.AssetOut, o.ValueOut, o.Commitment = in.Dir, in.Value, in.RefundOutputCommitment()
		}
		o.Masked = in.Mask(o.Commitment, o.ValueOut)
		outs[i] = o
	}
	return outs
}

// publicHead is the number of public inputs before the nullifiers.
const publicHead = 13

// PublicInputs is the exact vector DarkPool.settleBatch passes to the batch verifier: [root, tNow, X, Y, in0, in1, out0,
// out1, P, feeBps, feeOut0, feeOut1, minSwaps, nullifier[0..N), commitment[0..N), masked[0..N)] with zero padding.
func (p *Plan) PublicInputs(root *big.Int, tNow uint64, pool Pool, n int) []*big.Int {
	pub := []*big.Int{root, new(big.Int).SetUint64(tNow), pool.X, pool.Y, p.NetIn0, p.NetIn1, p.NetOut0, p.NetOut1,
		p.P, new(big.Int).SetUint64(pool.Rules.FeeBps), p.FeeOut[0], p.FeeOut[1], new(big.Int).SetUint64(pool.Rules.MinSwaps)}
	perSlot := make([]*big.Int, 3*n)
	for i := range perSlot {
		perSlot[i] = new(big.Int)
	}
	for i, o := range p.Outputs() {
		perSlot[i], perSlot[n+i], perSlot[2*n+i] = o.Nullifier, o.Commitment, o.Masked
	}
	return append(pub, perSlot...)
}

// Witness builds the snarkjs input for circuits/batch_swap (decimal strings, as snarkjs expects).
func (p *Plan) Witness(tree *notetree.Tree, tNow uint64, pool Pool, n int) (map[string]any, error) {
	pub := p.PublicInputs(tree.Root(), tNow, pool, n)
	w := map[string]any{
		"root": field.Dec(pub[0]), "tNow": field.Dec(pub[1]), "X": field.Dec(pub[2]), "Y": field.Dec(pub[3]),
		"netIn0": field.Dec(pub[4]), "netIn1": field.Dec(pub[5]), "netOut0": field.Dec(pub[6]), "netOut1": field.Dec(pub[7]),
		"P": field.Dec(pub[8]), "feeBps": field.Dec(pub[9]), "feeOut0": field.Dec(pub[10]), "feeOut1": field.Dec(pub[11]), "minSwaps": field.Dec(pub[12]),
		"pLo": field.Dec(p.PLo), "pRem": field.Dec(p.PRem),
		"F0": field.Dec(p.F[0]), "F1": field.Dec(p.F[1]), "F0rem": field.Dec(p.FRem[0]), "F1rem": field.Dec(p.FRem[1]),
	}
	strs := func(v []*big.Int) []string {
		o := make([]string, len(v))
		for i := range v {
			o[i] = field.Dec(v[i])
		}
		return o
	}
	slots := pub[publicHead:]
	w["nullifier"], w["commitment"], w["masked"] = strs(slots[:n]), strs(slots[n:2*n]), strs(slots[2*n:])

	cols := map[string][]string{}
	add := func(k string, v *big.Int) { cols[k] = append(cols[k], field.Dec(v)) }
	pathE := make([][]string, 0, n)
	pathI := make([][]string, 0, n)
	zeroPath := make([]string, notetree.Depth)
	for i := range zeroPath {
		zeroPath[i] = "0"
	}
	for i := 0; i < n; i++ {
		if i >= len(p.Slots) {
			for _, k := range []string{"isSwap", "isRefund", "dir", "value", "outValue", "rem", "fee", "feeRem", "destPubKey", "refundPubKey", "destBlinding", "minOut", "maxSlipBps", "deadline"} {
				add(k, big0)
			}
			pathE, pathI = append(pathE, zeroPath), append(pathI, zeroPath)
			continue
		}
		s := p.Slots[i]
		in := s.Cand.Intent
		b := func(c bool) *big.Int {
			if c {
				return big.NewInt(1)
			}
			return big.NewInt(0)
		}
		add("isSwap", b(s.Mode == Swap))
		add("isRefund", b(s.Mode == Refund))
		add("dir", big.NewInt(int64(in.Dir)))
		add("value", in.Value)
		if s.Mode == Swap {
			add("outValue", s.Payout)
		} else {
			add("outValue", big0)
		}
		add("rem", s.Rem)
		add("fee", s.Fee)
		add("feeRem", s.FeeRem)
		add("destPubKey", in.DestPubKey)
		add("refundPubKey", in.RefundPubKey)
		add("destBlinding", in.DestBlinding)
		add("minOut", in.MinOut)
		add("maxSlipBps", new(big.Int).SetUint64(in.MaxSlipBps))
		add("deadline", new(big.Int).SetUint64(in.Deadline))
		el, bits, err := tree.Path(s.Cand.LeafIndex)
		if err != nil {
			return nil, err
		}
		pathE = append(pathE, strs(el))
		bs := make([]string, len(bits))
		for j, bit := range bits {
			bs[j] = fmt.Sprint(bit)
		}
		pathI = append(pathI, bs)
	}
	for k, v := range cols {
		w[k] = v
	}
	w["pathElements"], w["pathIndices"] = pathE, pathI
	return w, nil
}
