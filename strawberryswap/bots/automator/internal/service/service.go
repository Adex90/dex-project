// Package service is the Automator's brain: it holds pending intents in MEMORY ONLY, mirrors the note tree from
// chain events, and each epoch builds, proves and submits one batch.
package service

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"math/big"
	"sync"
	"time"

	"strawberryswap/automator/internal/batcher"
	"strawberryswap/automator/internal/chain"
	"strawberryswap/automator/internal/field"
	"strawberryswap/automator/internal/intent"
	"strawberryswap/automator/internal/notetree"
	"strawberryswap/automator/internal/prover"
)

var (
	ErrBusy        = errors.New("automator is at capacity")
	ErrUnknownNote = errors.New("intent note is not in the note tree: create it on-chain first")
	ErrTreeBehind  = errors.New("local note tree is not in sync with the chain")
	ErrStaleOracle = errors.New("oracle price went stale while proving; batch held back")

	errSwapsRefused = errors.New("batch with swaps held back")
	errOrderGone    = errors.New("somebody else closed an order in it")
)

// maxAgain: how often in an epoch a batch is proven again because an order in it was gone. Each one costs a proof.
const maxAgain = 2

type State string

const (
	Queued   State = "queued"
	Inflight State = "inflight"
	Settled  State = "settled"
	Refunded State = "refunded"
	Dropped  State = "dropped" // consumed by another aggregator (its nullifier is spent)
)

type Config struct {
	N            int           // circuit slots (must equal DarkPool.batchSize)
	MinSwaps     int           // the operator's anonymity floor; never below the pool's own
	Interval     time.Duration // epoch length
	Jitter       time.Duration // ± random offset so batch times don't track request arrivals
	MaxPending   int           // memory / DoS bound
	DeployBlock  uint64        // first block to scan for NoteInserted
	LogChunk     uint64        // blocks per eth_getLogs
	RetainEpochs int           // how long finished intents stay queryable (in epochs, not wall time)
	// MaxOracleAge mirrors DarkPool.MAX_ORACLE_AGE: an older price cannot back a value-moving batch.
	MaxOracleAge uint64
	// ClockWindow mirrors DarkPool.BATCH_CLOCK_WINDOW: no block later than this after the clock in a batch's proof takes it.
	ClockWindow uint64
	// ValueMarginBps (default 0): plan batches so they still pass DarkPool's value guard if the oracle moves this
	// far. Every batch is re-checked against the oracle right before submission either way, so the margin only
	// trades fewer wasted proofs for fewer settled intents.
	ValueMarginBps int64
	// TreeDepth of the local note-tree mirror; must equal NoteTree.DEPTH (tests use smaller trees).
	TreeDepth      int
	RelayerAddress string
	MinRelayFee    *big.Int
	StateFile      string
	StateKey       []byte
}

func (c *Config) defaults() {
	if c.LogChunk == 0 {
		c.LogChunk = 2000
	}
	if c.MaxOracleAge == 0 {
		c.MaxOracleAge = 60
	}
	if c.ClockWindow == 0 {
		c.ClockWindow = 300
	}
	if c.TreeDepth == 0 {
		c.TreeDepth = notetree.Depth
	}
	if c.MaxPending == 0 {
		c.MaxPending = 4096
	}
	if c.RetainEpochs == 0 {
		c.RetainEpochs = 100
	}
}

type entry struct {
	in        *intent.Intent
	state     State
	tx        string
	outCommit *big.Int // expected output note, to detect settlement from chain events
	isRefund  bool
	tNow      uint64 // the clock in the proof of the batch it went in
	doneEpoch int
}

type Status struct {
	State State  `json:"state"`
	Tx    string `json:"txHash,omitempty"`
}

type Service struct {
	cfg Config
	ch  chain.Chain
	prv prover.Prover
	log *slog.Logger

	mu       sync.Mutex
	tree     *notetree.Tree    // the current on-chain tree
	trees    []*notetree.Tree  // completed (rolled-over) trees, oldest first; their roots stay valid on-chain forever
	rules    *chain.Rules      // the pool's constants, read once
	scanned  uint64            // last block fully scanned
	readTo   uint64            // its time: no block that is still to be read is older
	entries  map[string]*entry // by intent commitment (decimal)
	receipts map[string]string // receipt -> commitment
	epoch    int
	lastSync time.Time // rate-limits on-demand resyncs triggered by unknown-note submissions
}

// minResync bounds how often an unknown note may trigger a chain sync: otherwise submitting junk would be an
// RPC-amplification vector against the operator's node.
const minResync = 15 * time.Second

func New(cfg Config, ch chain.Chain, prv prover.Prover, log *slog.Logger) *Service {
	cfg.defaults()
	s := &Service{cfg: cfg, ch: ch, prv: prv, log: log, tree: notetree.New(cfg.TreeDepth),
		scanned: cfg.DeployBlock - boolU(cfg.DeployBlock > 0), entries: map[string]*entry{}, receipts: map[string]string{}}
	if err := s.loadStateLocked(); err != nil && log != nil {
		log.Warn("could not restore state", "err", err.Error())
	}
	return s
}

func boolU(b bool) uint64 {
	if b {
		return 1
	}
	return 0
}

// Connect reads the pool's constants, once. The node serves batch v2 pools only: another one would revert every proof.
func (s *Service) Connect(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.connectLocked(ctx)
}

func (s *Service) connectLocked(ctx context.Context) error {
	if s.rules != nil {
		return nil
	}
	r, err := s.ch.Rules(ctx)
	if err != nil {
		return err
	}
	if r.MinSwaps > uint64(s.cfg.N) {
		return fmt.Errorf("the pool's floor of %d swaps does not fit in %d slots", r.MinSwaps, s.cfg.N)
	}
	if s.cfg.MinSwaps < int(r.MinSwaps) {
		if s.log != nil && s.cfg.MinSwaps > 0 {
			s.log.Warn("minSwaps raised to the pool's floor", "configured", s.cfg.MinSwaps, "pool", r.MinSwaps)
		}
		s.cfg.MinSwaps = int(r.MinSwaps)
	}
	s.rules = &r
	return nil
}

// ProtocolVersion is the batch format wallets must build their intents for: 2 commits each order to its bound against the
// oracle. A wallet of another version stops before it moves funds.
const ProtocolVersion = 2

// Info is public, non-identifying configuration clients need to build intent notes.
type Info struct {
	Version        int    `json:"version"`
	BatchSize      int    `json:"batchSize"`
	MinSwaps       int    `json:"minSwaps"`
	EpochSeconds   int    `json:"epochSeconds"`
	BatchPubKey    string `json:"batchPubKey"`
	RelayerAddress string `json:"relayerAddress,omitempty"`
	Assets         []int  `json:"assets,omitempty"`
}

func (s *Service) Info() Info {
	s.mu.Lock()
	defer s.mu.Unlock()
	return Info{Version: ProtocolVersion, BatchSize: s.cfg.N, MinSwaps: s.cfg.MinSwaps, EpochSeconds: int(s.cfg.Interval.Seconds()), BatchPubKey: intent.BatchPubKey.String(), RelayerAddress: s.cfg.RelayerAddress, Assets: []int{0, 1, 2}}
}

// Submit validates an intent and queues it. It is idempotent: re-submitting the same intent returns the same
// receipt. The note must already exist on-chain — which doubles as the anti-spam rule (you cannot flood the node
// without first creating funded notes), since per-IP rate limiting is impossible by design.
func (s *Service) Submit(in *intent.Intent) (string, error) {
	if err := in.Validate(); err != nil {
		return "", err
	}
	key := in.Commitment().String()
	s.mu.Lock()
	defer s.mu.Unlock()
	if e, ok := s.entries[key]; ok {
		for r, c := range s.receipts {
			if c == key {
				_ = e
				return r, nil
			}
		}
	}
	if len(s.entries) >= s.cfg.MaxPending {
		return "", ErrBusy
	}
	if _, _, ok := s.locateLocked(in.Commitment()); !ok {
		// the note may have been created after our last scan (a user submits right after their transferNote)
		if time.Since(s.lastSync) > minResync {
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			_ = s.syncLocked(ctx)
			cancel()
		}
		if _, _, ok := s.locateLocked(in.Commitment()); !ok {
			return "", ErrUnknownNote
		}
	}
	var rb [16]byte
	if _, err := rand.Read(rb[:]); err != nil {
		return "", err
	}
	receipt := hex.EncodeToString(rb[:])
	s.entries[key] = &entry{in: in, state: Queued}
	s.receipts[receipt] = key
	if err := s.saveStateLocked(); err != nil && s.log != nil {
		s.log.Warn("could not persist state", "err", err.Error())
	}
	return receipt, nil
}

func (s *Service) Status(receipt string) (Status, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	key, ok := s.receipts[receipt]
	if !ok {
		return Status{}, false
	}
	e := s.entries[key]
	return Status{State: e.state, Tx: e.tx}, true
}

// SyncTree scans NoteInserted events and appends them to the local mirror. Leaves MUST arrive in index order.
func (s *Service) SyncTree(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.syncLocked(ctx)
}

func (s *Service) syncLocked(ctx context.Context) error {
	s.lastSync = time.Now()
	head, err := s.ch.Head(ctx)
	if err != nil {
		return err
	}
	for from := s.scanned + 1; from <= head.Number; from += s.cfg.LogChunk {
		to := from + s.cfg.LogChunk - 1
		if to > head.Number {
			to = head.Number
		}
		leaves, err := s.ch.Leaves(ctx, from, to)
		if err != nil {
			return err
		}
		for _, l := range leaves {
			if s.tree.Len() == 1<<s.cfg.TreeDepth && l.Index == 0 {
				// NoteTree rolled over: the full tree is final (its root stays valid), indices restart at 0
				s.trees = append(s.trees, s.tree)
				s.tree = notetree.New(s.cfg.TreeDepth)
			}
			switch {
			case l.Index < uint64(s.tree.Len()):
				continue // already have it (overlapping scan)
			case l.Index > uint64(s.tree.Len()):
				return fmt.Errorf("%w: gap at leaf %d", ErrTreeBehind, s.tree.Len())
			}
			if _, err := s.tree.Insert(l.Commitment); err != nil {
				return err
			}
		}
		s.scanned = to
	}
	s.readTo = head.Timestamp
	return nil
}

// Tick runs one epoch. While a batch is proven somebody else may close an order in it: another relay, or its owner, who can
// take it back once it has expired. The others then go again at once without it, a few times at most.
//
// If the pool does not take the swaps, the refunds go without them: a pool that lost part of one of its tokens refuses every
// trade, but gives every order back, and those orders must not wait for the trades.
func (s *Service) Tick(ctx context.Context) error {
	s.mu.Lock()
	s.epoch++
	epoch := s.epoch
	s.mu.Unlock()
	err := s.settle(ctx, epoch, true)
	for again := 0; again < maxAgain && errors.Is(err, errOrderGone); again++ {
		err = s.settle(ctx, epoch, true)
	}
	if errors.Is(err, errSwapsRefused) {
		s.log.Warn("refunds only this epoch", "err", err.Error())
		err = s.settle(ctx, epoch, false)
	}
	return err
}

// settle makes one batch, with swaps or only of refunds: sync → select → prove → submit. It never blocks intent intake for
// longer than the bookkeeping sections (proving happens without the lock).
func (s *Service) settle(ctx context.Context, epoch int, swaps bool) error {
	s.mu.Lock()
	if err := s.syncLocked(ctx); err != nil {
		s.mu.Unlock()
		return err
	}
	if err := s.connectLocked(ctx); err != nil {
		s.mu.Unlock()
		return err
	}
	pool, err := s.ch.Pool(ctx)
	if err != nil {
		s.mu.Unlock()
		return err
	}
	if int(pool.BatchSize) != s.cfg.N {
		s.mu.Unlock()
		return fmt.Errorf("configured batch size %d differs from the pool's %d", s.cfg.N, pool.BatchSize)
	}
	if pool.TreeID != uint64(len(s.trees)) || pool.Root.Cmp(s.tree.Root()) != 0 {
		s.mu.Unlock()
		return ErrTreeBehind // the chain moved between our scan and the pool read; retry next epoch
	}
	s.reconcileLocked(ctx)
	head, err := s.ch.Head(ctx)
	if err != nil {
		s.mu.Unlock()
		return err
	}
	// One batch proves membership under ONE root: settle the oldest tree that has pending intents first (a
	// completed tree's final root stays valid on-chain forever).
	byTree := map[int][]batcher.Candidate{}
	first := -1
	for _, e := range s.entries {
		if e.state != Queued {
			continue
		}
		if e.in.NotBefore > 0 && head.Timestamp < e.in.NotBefore {
			continue
		}
		t, idx, ok := s.locateLocked(e.in.Commitment())
		if !ok {
			continue
		}
		byTree[t] = append(byTree[t], batcher.Candidate{Intent: e.in, LeafIndex: idx})
		if first < 0 || t < first {
			first = t
		}
	}
	if first < 0 {
		s.mu.Unlock()
		return nil
	}
	cands, tree, rules := byTree[first], s.treeAtLocked(first), *s.rules
	s.mu.Unlock()

	orc, err := s.ch.Oracle(ctx)
	if err != nil {
		return err
	}
	bp := batcher.Pool{X: pool.X(), Y: pool.Y(), R0: pool.R0, R1: pool.R1, Rules: rules}
	if swaps {
		if bp.Price = s.freshPrice(orc, head.Timestamp); bp.Price == nil {
			s.log.Warn("oracle stale: refunds only this epoch")
		}
	}
	plan, err := batcher.Build(bp, cands, head.Timestamp, batcher.Config{N: s.cfg.N, MinSwaps: s.cfg.MinSwaps, ValueMarginBps: s.cfg.ValueMarginBps})
	if errors.Is(err, batcher.ErrNoBatch) {
		return nil
	}
	if err != nil {
		return err
	}
	witness, err := plan.Witness(tree, head.Timestamp, bp, s.cfg.N)
	if err != nil {
		return err
	}
	pub := plan.PublicInputs(tree.Root(), head.Timestamp, bp, s.cfg.N)
	proof, err := s.prv.Prove(ctx, witness, pub)
	if err != nil {
		return err
	}

	// Proving took a while: re-check DarkPool's price margin and value guard against the oracle as it is NOW. A batch
	// that would revert is not worth its gas; its intents stay queued for the next epoch.
	if plan.Swaps > 0 {
		now, err := s.ch.Head(ctx)
		if err != nil {
			return err
		}
		o2, err := s.ch.Oracle(ctx)
		if err != nil {
			return err
		}
		p2 := s.freshPrice(o2, now.Timestamp)
		if p2 == nil {
			return ErrStaleOracle
		}
		if err := plan.Settles(p2, rules); err != nil {
			return fmt.Errorf("held back after proving: %w", err)
		}
	}

	outs := plan.Outputs()
	b := &chain.Batch{Proof: proof.Bytes, TNow: head.Timestamp, In0: plan.NetIn0, In1: plan.NetIn1, Out0: plan.NetOut0, Out1: plan.NetOut1,
		X: bp.X, Y: bp.Y, P: plan.P, FeeOut0: plan.FeeOut[0], FeeOut1: plan.FeeOut[1]}
	b.Root = field.Bytes32(tree.Root())
	for i, o := range outs {
		sealed, err := plan.Slots[i].Cand.Intent.Seal(o.AssetOut, o.ValueOut)
		if err != nil {
			return err
		}
		b.Nullifiers = append(b.Nullifiers, field.Bytes32(o.Nullifier))
		b.Commitments = append(b.Commitments, field.Bytes32(o.Commitment))
		b.EncryptedNotes = append(b.EncryptedNotes, sealed)
	}
	calldata := chain.EncodeSettleBatch(b)
	// A batch that fails on the chain costs its gas and settles nothing.
	if err := s.ch.Try(ctx, calldata); err != nil {
		if errors.Is(err, chain.ErrRefused) {
			for _, o := range outs {
				if spent, e := s.ch.Spent(ctx, o.Nullifier); e == nil && spent {
					err = fmt.Errorf("%w: %w", errOrderGone, err)
					break
				}
			}
			if plan.Swaps > 0 {
				err = fmt.Errorf("%w: %w", errSwapsRefused, err)
			}
		}
		return err
	}
	tx, err := s.ch.Submit(ctx, calldata)
	if err != nil {
		return err // intents stay queued; nothing was lost
	}
	s.mu.Lock()
	for i, sl := range plan.Slots {
		if e := s.entries[sl.Cand.Intent.Commitment().String()]; e != nil {
			e.state, e.tx, e.outCommit, e.isRefund, e.tNow = Inflight, tx, outs[i].Commitment, sl.Mode == batcher.Refund, b.TNow
		}
	}
	if err := s.saveStateLocked(); err != nil && s.log != nil {
		s.log.Warn("could not persist state", "err", err.Error())
	}
	s.mu.Unlock()
	// counters only: no sizes, no identifiers (privacy.bannedKeys would drop them anyway)
	s.log.Info("batch submitted", "epoch", epoch, "swaps", plan.Swaps, "refunds", plan.Refunds)
	return nil
}

// reconcileLocked moves inflight intents to settled/refunded once their output note appears in the tree, puts those whose
// batch can no longer settle back in the queue, marks intents consumed by someone else as dropped, and prunes old finished
// entries.
func (s *Service) reconcileLocked(ctx context.Context) {
	changed, again := false, 0
	for k, e := range s.entries {
		if e.state == Inflight {
			if _, _, ok := s.locateLocked(e.outCommit); ok {
				e.state, e.doneEpoch = Settled, s.epoch
				if e.isRefund {
					e.state = Refunded
				}
				changed = true
			} else if s.readTo > e.tNow+s.cfg.ClockWindow {
				// Every block that could take its batch has been read, and none did: the transaction failed, or got lost.
				e.state, e.tx, e.outCommit, e.isRefund, e.tNow = Queued, "", nil, false, 0
				changed = true
				again++
			}
		}
		switch e.state {
		case Queued:
			if _, idx, ok := s.locateLocked(e.in.Commitment()); ok {
				if spent, err := s.ch.Spent(ctx, e.in.Nullifier(idx)); err == nil && spent {
					e.state, e.doneEpoch = Dropped, s.epoch
					changed = true
				}
			}
		case Settled, Refunded, Dropped:
			if s.epoch-e.doneEpoch > s.cfg.RetainEpochs {
				delete(s.entries, k)
				for r, c := range s.receipts {
					if c == k {
						delete(s.receipts, r)
					}
				}
				changed = true
			}
		}
	}
	if again > 0 && s.log != nil {
		s.log.Warn("a batch did not settle: its orders are queued again", "orders", again)
	}
	if changed {
		if err := s.saveStateLocked(); err != nil && s.log != nil {
			s.log.Warn("could not persist state", "err", err.Error())
		}
	}
}

// locateLocked finds a commitment in the completed trees (oldest first) or the current one: (tree ordinal, leaf, ok).
func (s *Service) locateLocked(c *big.Int) (int, int, bool) {
	for t, tr := range s.trees {
		if i, ok := tr.IndexOf(c); ok {
			return t, i, true
		}
	}
	if i, ok := s.tree.IndexOf(c); ok {
		return len(s.trees), i, true
	}
	return 0, 0, false
}

func (s *Service) treeAtLocked(t int) *notetree.Tree {
	if t < len(s.trees) {
		return s.trees[t]
	}
	return s.tree
}

// freshPrice returns the oracle price if DarkPool would accept it at time now, else nil.
func (s *Service) freshPrice(o chain.OraclePrice, now uint64) *big.Int {
	if o.Price == nil || o.Price.Sign() == 0 || o.UpdatedAt > now || now-o.UpdatedAt > s.cfg.MaxOracleAge {
		return nil
	}
	return o.Price
}

// Run is the epoch loop. Epoch boundaries are jittered with crypto/rand and are independent of request arrival.
func (s *Service) Run(ctx context.Context) {
	for {
		d := s.cfg.Interval
		if s.cfg.Jitter > 0 {
			var b [8]byte
			if _, err := rand.Read(b[:]); err == nil {
				j := int64(binary.BigEndian.Uint64(b[:]) % uint64(2*s.cfg.Jitter))
				d += time.Duration(j) - s.cfg.Jitter
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(d):
		}
		if err := s.Tick(ctx); err != nil {
			s.log.Warn("epoch failed", "err", err.Error())
		}
	}
}
