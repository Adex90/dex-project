package intent

import (
	"encoding/json"
	"math/big"
	"strings"
	"testing"

	"strawberryswap/automator/internal/field"
)

func valid() Intent {
	return Intent{Dir: 0, Value: big.NewInt(1000), DestPubKey: big.NewInt(11), RefundPubKey: big.NewInt(22), DestBlinding: big.NewInt(33), MinOut: big.NewInt(5), MaxSlipBps: 100, Deadline: 1_800_000_000}
}

func TestValidateRejectsMalformed(t *testing.T) {
	mut := []func(*Intent){
		func(i *Intent) { i.Dir = 2 }, func(i *Intent) { i.Value = big.NewInt(0) },
		func(i *Intent) { i.Value = new(big.Int).Lsh(big.NewInt(1), 112) }, func(i *Intent) { i.MinOut = new(big.Int).Lsh(big.NewInt(1), 255) },
		func(i *Intent) { i.DestPubKey = big.NewInt(0) }, func(i *Intent) { i.RefundPubKey = nil },
		func(i *Intent) { i.Deadline = 0 }, func(i *Intent) { i.DestBlinding = new(big.Int).Lsh(big.NewInt(1), 255) },
	}
	for k, m := range mut {
		in := valid()
		m(&in)
		if in.Validate() == nil {
			t.Fatalf("mutation %d accepted", k)
		}
	}
	ok := valid()
	if err := ok.Validate(); err != nil || !ok.Fillable() {
		t.Fatal(err)
	}
	// Bounds the circuit cannot take make an intent impossible to fill, not to refund.
	for k, m := range []func(*Intent){func(i *Intent) { i.MinOut = new(big.Int).Lsh(big.NewInt(1), 112) }, func(i *Intent) { i.MaxSlipBps = NoOracleBound + 1 }} {
		in := valid()
		m(&in)
		if err := in.Validate(); err != nil || in.Fillable() {
			t.Fatalf("bound %d: valid %v, fillable %v", k, err, in.Fillable())
		}
	}
}

func TestJSONRejectsNumbersUnknownFieldsAndNegatives(t *testing.T) {
	good := `{"dir":1,"value":"1000","destPubKey":"0x0b","refundPubKey":"22","destBlinding":"33","minOut":"5","maxSlipBps":100,"deadline":1800000000}`
	var in Intent
	if err := json.Unmarshal([]byte(good), &in); err != nil || in.DestPubKey.Int64() != 11 || in.MaxSlipBps != 100 {
		t.Fatalf("good intent: %v", err)
	}
	for _, bad := range []string{
		strings.Replace(good, `"1000"`, `1000`, 1),                    // JSON number (precision loss)
		strings.Replace(good, `"dir":1,`, `"dir":1,"extra":true,`, 1), // unknown field
		strings.Replace(good, `"1000"`, `"-5"`, 1),                    // negative
		strings.Replace(good, `"1000"`, `"12abc"`, 1),
		strings.Replace(good, `"maxSlipBps":100,`, ``, 1), // an order of batch v1
		strings.Replace(good, `"maxSlipBps":100`, `"maxSlipBps":-1`, 1),
	} {
		if err := json.Unmarshal([]byte(bad), &in); err == nil {
			t.Fatalf("accepted malformed intent: %s", bad)
		}
	}
}

func TestCommitmentBindsEveryTerm(t *testing.T) {
	base := valid()
	c0 := base.Commitment()
	for name, m := range map[string]func(*Intent){
		"dir": func(i *Intent) { i.Dir = 1 }, "value": func(i *Intent) { i.Value = big.NewInt(1001) },
		"dest": func(i *Intent) { i.DestPubKey = big.NewInt(12) }, "refund": func(i *Intent) { i.RefundPubKey = big.NewInt(23) },
		"blind": func(i *Intent) { i.DestBlinding = big.NewInt(34) }, "minOut": func(i *Intent) { i.MinOut = big.NewInt(4) },
		"maxSlip": func(i *Intent) { i.MaxSlipBps = 101 }, "deadline": func(i *Intent) { i.Deadline++ },
	} {
		x := valid()
		m(&x)
		if x.Commitment().Cmp(c0) == 0 {
			t.Fatalf("changing %s does not change the commitment: the term is not bound", name)
		}
	}
	if base.Nullifier(3).Cmp(base.Nullifier(4)) == 0 {
		t.Fatal("nullifier must depend on the leaf index")
	}
}

// The amount is there for who knows the order's secret, and for nobody else. Another amount has another mask, so an order that
// is tried twice at different prices does not give away the difference.
func TestOnlyTheOwnerReadsWhatTheyWerePaid(t *testing.T) {
	in := valid()
	read := func(blinding, commitment, masked *big.Int) *big.Int {
		v := new(big.Int).Sub(masked, field.MustHash(blinding, commitment))
		return v.Mod(v, field.Prime)
	}
	paid, less := big.NewInt(1_234_567), big.NewInt(1_234_566)
	c, m := in.SwapOutputCommitment(paid), in.Mask(in.SwapOutputCommitment(paid), paid)
	if !field.InField(m) || read(in.DestBlinding, c, m).Cmp(paid) != 0 {
		t.Fatalf("the owner reads %s", read(in.DestBlinding, c, m))
	}
	if read(big.NewInt(99), c, m).BitLen() < 112 {
		t.Fatal("somebody else reads an amount")
	}
	m2 := in.Mask(in.SwapOutputCommitment(less), less)
	if d := new(big.Int).Sub(m, m2); d.Abs(d).BitLen() < 112 {
		t.Fatalf("two attempts at the same order differ by %s: the masks are the same", d)
	}
	// where the sum passes the end of the field, it starts again: a number outside it would be refused
	if last := new(big.Int).Sub(field.Prime, big.NewInt(1)); !field.InField(in.Mask(c, last)) || read(in.DestBlinding, c, in.Mask(c, last)).Cmp(last) != 0 {
		t.Fatal("the mask leaves the field")
	}
	r := in.RefundOutputCommitment()
	if read(in.DestBlinding, r, in.Mask(r, in.Value)).Cmp(in.Value) != 0 {
		t.Fatal("a refund does not say its amount")
	}
}
