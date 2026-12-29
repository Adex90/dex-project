# Security invariants — statements, proofs, and how each is tested

Fuzzing and invariant campaigns give strong **evidence**; they are not proofs. For the two headline
invariants a short algebraic proof exists, so both are given here, and the Foundry suites then check that the
*code* matches the proof (and, via mutation testing, that the tests fail when it does not).

## I-SUPPLY  (Berrycoin)

> At every point in time: `Σ balanceOf[a] == MAX_SUPPLY == totalSupply`, and `MAX_SUPPLY` is constant.

**Proof (induction over state transitions).**
*Base:* the constructor sets `balanceOf[fairLaunch] = MAX_SUPPLY` and writes no other balance.
*Step:* the only other code that writes a balance is `_transfer(from, to, x)`, shared by `transfer` and `transferFrom`. It
requires `balanceOf[from] >= x`, then takes `x` from one balance and adds it to another (or to the same one): Σ is
unchanged. The addition is unchecked, but no balance can exceed Σ = 2.1·10²⁵ < 2²⁵⁶. There is no `mint`, no `burn`, no
owner and no shielded domain (`test_noMintBurnOwnerUpgradeOrShieldedEntrypointsExist`). ∎

**Consequence: no proof can create BERRY.** Private BERRY is a note in `DarkPool` (asset 2), and the token knows nothing of
proofs. A verifier that accepted *every* proof could take the BERRY the pool holds, but no more: nobody takes out more than
`custody2` (`_takeOut`), and the pool's BERRY has to cover it with every deposit (`_requireWhole`).

Tested by `BerrycoinInvariantTest` (random transfers, claims, forged claims, returns, burns and time jumps),
`testFuzz_transfersConserveSupply` and `testFuzz_transferFromHonoursAllowance`.

## I-LAUNCH  (FairLaunch)

> Each allocation of the deployed list is paid at most once, only to the account it names, and only before
> `claimDeadline`. From `claimDeadline` on, everything left can only go to `0x…dEaD`.

**Proof.** `token`, `merkleRoot` and `claimDeadline` are immutable, there is no owner, and two functions move tokens.
1. `claim` pays `amount` to `account` only if the leaf of `(index, account, amount)` proves against the root. A leaf is
   the hash of a 32-byte hash and an inner node the hash of 64 bytes, so neither can pass for the other: under keccak256's
   collision resistance, only the list's own entries prove. Bit `index` must be clear, and is set before the transfer, so
   an entry is paid once.
2. `burnUnclaimed` sends the whole balance to `BURN_ADDRESS`, a constant.

`claim` requires `block.timestamp < claimDeadline` and `burnUnclaimed` the opposite, and timestamps never decrease: once a
burn is possible, no claim is. ∎

**Assumption.** The list gives each index and each account once, and its total is at most `MAX_SUPPLY`. Otherwise some
claims could not be paid, though nothing could be minted. `frontend/scripts/fairlaunch.ts` refuses such a list, and
`FairLaunchList.t.sol` claims every entry of the committed one on chain and then burns the rest.

## I-K  (DarkPool)

> For every accepted swap batch and every accepted `flashRebalance`: `K' = (R0'+v0)(R1'+v1) >= K = (R0+v0)(R1+v1)`.

**Proof for the quote.** Let `x, y` be effective reserves, `d` the amount in, and
`out = ⌊ y·d / (x+d) ⌋` (integer division = floor). Then `out <= y·d/(x+d)`, so
`y − out >= y − y·d/(x+d) = x·y/(x+d)`, hence `(x+d)(y−out) >= x·y`. The quote then takes the fee off `out`, so less
leaves. ∎
Rounding is therefore always in the pool's favour; the trader's fractional remainder stays in the pool.

**For `settleBatch` / `flashRebalance`.** The contract does not trust the proposed amounts: it recomputes
`K'` from the new reserves and reverts if `K' < K` (`InvariantBroken`). So I-K holds for *any* aggregator or
searcher behaviour, with no assumption on the circuit. ∎

**Corollary (no slow extraction).** Any round trip `A→B→A` returns at most the starting amount, so rounding
cannot be farmed by repetition. Tested by `testFuzz_roundTripNeverProfits` and
`testFuzz_manyRoundTripsNeverExtractValue` (20 consecutive round trips per run).

**Scope.** `K` *does* legitimately change when liquidity is added or removed. For those operations the
invariant is *reserves-per-share never decreases* (`r'·ts >= r·ts'`, proved by the floor argument above and
checked as `invariant_noLiquidityDilution`), and since the virtual reserves scale with `totalShares`
(`v = v_ref·S/S_ref`), a proportional deposit or withdrawal scales `x` and `y` by the same factor and leaves the price
unchanged (`test_C2_proportionalLiquidityNeverMovesThePrice`). With immutable virtual reserves it did not, which made
liquidity a price-manipulation tool (Phase-8 audit C-2).

## I5 — no value leaves the pool through a batch  (DarkPool.settleBatch)

> For every accepted batch with non-zero flows, at the fresh oracle price `P`:
> `in0·P + in1·WAD >= (out0 + cut0)·P + (out1 + cut1)·WAD`, where `cut` is the Treasury's fifth of the fee.

Moving the pool toward the oracle lowers `V_P = x·P + y` (on the curve `xy = K`, `V_P` is convex with its minimum at spot =
`P`), so every arbitrage batch is rejected and arbitrage must use `flashRebalance`, which pays the Treasury. Conversely,
when spot = `P` every curve trade has `ΔV_P >= 0` (the tangent of slope `−P` lies below the convex curve), so retail is not
blocked, and the 80 % of the fee that stays adds to it. Refund-only batches move no value and never read the oracle. Tested:
`test_C1_batchArbitrageTowardTheOracleReverts`, `test_C1_retailTradeAtTheOraclePriceSettles`, the K-monotonicity fuzzer
(accepted ⇔ `K' >= K ∧ I5`) and, with real proofs, `test_C1_real_*`. Residual (documented): a move the oracle has not seen
yet can still be traded with, inside `MAX_ORACLE_AGE`.

## I-EXIT — a token's failure stays in that token  (DarkPool)

For each token, let `B` be what the pool holds of it, `C` its custody (the notes, and what LPs are `owed`) and `R` its
reserve. Normally `B >= R + C`. Only the token itself can change that: its issuer destroys some of the pool's, or its code
fails.

> 1. A note of `a` is paid `a` if `B >= C`, and `a·B/C` if not. It does not matter what happens to the other two tokens.
> 2. An LP with a fraction `s` of the shares gets `s·min(R, max(B − C, 0))` of each of the two that trade, sent or owed. It
>    does not matter what happens to the other one.
> 3. The order in which they leave changes none of this.

**Proof.**
1. The three functions that pay notes, and `collect`, call no token but the note's own, and `_takeOut` is that formula.
2. `_payLp` is that formula, once for each token. Neither of its two calls to the token can revert the transaction: a
   failure is an answer, and then the amount moves from the reserve to custody, in the LP's name. A token that burns all the
   gas it gets leaves 1/64 of it, which is enough to go on if the LP sends the transaction with 32 million (tested).
3. When a note leaves with `B < C`, `(B − a·B/C) / (C − a) = B/C`. With `B >= C`, `B` and `C` lose the same, so `B − C`
   stays as it was. When an LP leaves, `R` and what is above the notes both shrink by `1 − s`, and `min(B, C)` does not
   change. ∎

Each payment is rounded down, so a wei or two stay behind each time, for those who are left. A note that would be paid
nothing is refused and not spent.

**On the way in it is the other way round.** A deposit, new liquidity, a batch with swaps and a rebalance need all of the
tokens that they use to be there (`BalanceMismatch`), so nobody pays for a loss that was there before. A batch without swaps
moves nothing and needs none: orders are refunded. A small loss ends by itself, with the next rebalance: its reserves are
the balances and `K` may not fall, so whoever makes it brings what is missing. A large one ends the pool, and everybody
leaves with what is theirs.

**What it does not cover.** A token that is only frozen is all there, so batches go on, and its notes can be traded for the
other token at the LPs' expense (`test_LIMITATION_aFrozenTokenStillTrades`). DAI cannot be frozen. With a token that can, a
batch would have to check first that it still moves. And `OptionsMarket`, which the first version leaves out, pays a writer
both tokens in one go: a frozen one would hold the other there, a destroyed one would not.

## Other properties and where they are checked

| Property | Mechanism | Test |
|---|---|---|
| A rebalance costs the searcher exactly 80 % of the harvest, PULLED by each pool: 70 % into its reserves, 10 % to the Treasury | `flashRebalance` I3b | `invariant_everyoneIsPaidExactly`, `test_flashRebalance_paysTheLpsAndTheTreasuryExactly`, `test_H1_nestedRebalancesEachPayTheirFullCut` |
| A rebalance costs the LPs 30 % of the harvest, however far it goes. Liquidity added just for it, or cutting it into pieces, does not change that (pieces: under 2 % more for the searcher after a 5 % gap) | the harvest grows with the reserves; the LPs' part is paid with each piece | `test/DarkPoolSplit.t.sol` |
| The fee on net flow: 80 % to the reserves, 20 % to the Treasury, to the wei | `_applyFlows`, `_payFeeShare` | `testFuzz_theFeeIsSplitBetweenTheReservesAndTheTreasury`, `invariant_everyoneIsPaidExactly` |
| No batch with a lone swap; no swap without a fresh oracle price; no flow without a swap | the circuit's floor, `P`, `_batchPrice` | `circuits/test/batch.test.mjs` (floor), `test_swapsNeedAFreshOracle`, `test_withoutAPriceNothingMoves` |
| The price in a proof is the oracle's within 10 bps | `_batchPrice` | `testFuzz_thePriceInTheProofIsTheOraclesWithinTheMargin`, `test_theMarginIsExact` |
| An order whose batch did not settle goes in the next one, or is refunded if its time is over; one that settled is never sent again; and a restart changes neither | `reconcileLocked` in the relay: every block that could take the batch has been read | `bots/automator/internal/service/retry_test.go`; with a transaction that fails on the chain, `e2e/run.mjs` |
| The other orders of a batch keep their turn when somebody else closes one of them while it is proven: another relay, or its owner | `Tick` in the relay makes the batch again at once without that one, twice at most | `TestTheOthersKeepTheirTurnWhenAnOrderInTheirBatchIsGone` |
| An expired order comes back whole, to its owner, without a relay, a price or anybody else | the pool takes a batch with refunds only from anyone and asks for nothing more; the wallet proves it with the relay's own circuit | `frontend/zk-tests/refund.test.ts`, `proving.test.ts` (real proofs), `ui-tests/refund.test.tsx`; with the relay killed and no price, `e2e/run.mjs` |
| Every owner can read what they were paid from the chain, whatever the relay does, and nobody else can | the amount is a public input of the proof, masked with Poseidon(destBlinding, commitment) (`docs/BATCH_V3.md`) | `test_everyOwnerReadsTheirPayoutFromTheChain`, `test_aggregatorCannotHideWhatAnOwnerWasPaid` (real proofs); `circuits/test/batch.test.mjs`, mutations M35–M41; `frontend/zk-tests/golden.test.ts` |
| No relay can make an open order look closed for less than its minimum | the circuit never pays a swap less than `minOut`, so the wallet takes nothing less for its result | `frontend/zk-tests/refund.test.ts` |
| A pool, its verifier, its relay and its site are of the same batch version | `BATCH_VERSION`; the deployment scripts share one definition of the circuit's public inputs and check the verifier against it; the manifest says the version | `test_theBatchVerifierMustBeOfThisCircuit`, `test_the_manifest_is_checked_back`, `TestAPoolSaysWhichBatchesItSettles`, `env-from-manifest.test.mjs` |
| Relayers are paid at most what they spent, within the limits, and a failing Treasury voids nothing | `Treasury.reimburseRelayer`, `try/catch` | `Treasury.t.sol`, `test_aBrokenTreasuryNeverVoidsABatch`; with receipts, `e2e/run.mjs` |
| Rebalance must move toward the oracle, counting the LPs' part, which is token1 and lifts the price a little (4.6 bps after a 5 % gap) | I3a | `test_flashRebalance_movingAwayFromOracleReverts`, `test_theFinalReservesHaveToBeCloserToTheOracle` |
| Pool fully backed (balance ≥ reserve + custody) | `_requireWhole`, for each token that enters or trades; in a rebalance, the reserves are the balances and the LPs' part is checked on arrival | `invariant_poolIsFullyBacked`, `test_theLpsPartHasToArrive`, `test_whatEntersOrTradesNeedsItsOwnTokensWhole` |
| Whatever happens to one token, what is in the others gets out: notes, private payments, refunds and the LPs' part | I-EXIT | `test_noTokenKeepsAnotherOneIn`: each of three tokens failing in eight ways, against every way out |
| A token's loss is borne by the LPs first and then by its notes, each in proportion and in any order | I-EXIT | `testFuzz_aLossIsSharedInAnyOrder`, `invariant_aFailingTokenHurtsOnlyWhoHasIt`; with real proofs, `test_real_aTokensLossStaysInIt` |
| Orders are refunded while the pool refuses to trade | a batch without swaps asks nothing of the tokens; the relay tries each batch before it sends it, and sends the refunds alone if the swaps are refused | `test_noTokenKeepsAnotherOneIn`, `TestRefundsDoNotWaitForSwapsThatThePoolRefuses`, `e2e/run.mjs` |
| A greedy batch (1 wei more than K allows) is never accepted | I-K | `invariant_greedyBatchNeverAccepted` |
| Proofs bound to caller / recipient / amount / asset / ciphertext, and relayed ones to relayer, fee, pool and chain | `extDataHash` | `JoinSplitIntegrationTest.test_*Bound*`, `test_directAndRelayedWithdrawalsAreNotInterchangeable`, `test_tamperedContentsRejected` (real proofs, on `DarkPool`) |
| A forged proof cannot be replayed | nullifier set | `test_replayedProofReverts` |
| A proof in flight survives 1023 later transactions | one root per transaction, `ROOT_HISTORY = 1024` | `test_H2_rootWindowIsExactly1024Transactions` |
| No note is ever frozen by tree capacity | rollover; completed roots stay valid | `test_H3_fullTreeRollsOverAndOldNotesStaySpendable` |
| A batch proof stays valid while the state changes within 64 blocks | recent-state window (K and I5 on the current state) | `test_H5_*` |
| Demand and HOLD exits never freeze on a token-side loss | pro-rata pay-out `amount·balance/total` | `testFuzz_demand_shortfallIsSharedProRataInAnyOrder`, `test_time_holdShortfallIsSharedProRata` |
| A ROUTED settlement is credited only with its own adapter's money | pull-measured settle | `test_H6_*` |
| A token-side shortfall never freezes an options series | pro-rata pay-out; solvency required on inflows | `test_M2_*` |
| A price needs the signatures of `threshold` different notaries of the provider over the same body: two out of three on mainnet | `ZkDecoOracle._signed`, `DeployMainnet` | `test/ZkDecoThreshold.t.sol`, `test_twoOfThreeNotaries` |
| With one notary of three lost, hung or stolen, the prices go on and are the provider's; with two there are none | the endpoint has one body a second; the relayer takes `threshold` signatures over the same one | `oracle/tests/notaries.rs`, `one_notary_of_three_can_be_lost_and_two_cannot` |
| A push that fails, or a node or a KMS that does not answer, costs that price at most and none of the next ones | the nonce is the chain's, asked for each push; every request has a limit, the vault's to KMS too, and after 3 minutes in vain the relayer starts afresh | `a_push_that_fails_does_not_stop_the_next_ones` (with the real vault), `a_node_that_does_not_answer_is_not_waited_for`, `it_leaves_after_trying_in_vain_for_long_enough`; in the vault, `a_kms_that_does_not_answer_is_not_waited_for` |
| The pool's price is in its quote asset, and there is none while that is more than 2 % away from a dollar or nobody knows what it is worth | `Instrument::price` in `oracle/src/sources.rs` | `the_price_is_in_dai_and_there_is_none_when_dai_is_not_a_dollar`, `in_dai_it_stops_when_dai_is_not_a_dollar`, and the drill in `live_e2e.rs` |
| The contract that the pool reads sees to that by itself, whatever the price service and its notaries say, and nothing stays in because of it | `ZkPriceFeed.quoteOk`: Chainlink's feed on the chain, asked whenever the price is | `test/ZkPriceFeedQuote.t.sol`, `testFuzz_theRule`, `test_tradingStopsAtOnceAndEverythingGetsOut`; with every service running, `live_e2e.rs` |
| The LPs' BERRY: everybody can always be paid what they have earned, all of them together never more than there is for the time gone by, and what nobody earned burns to the last few wei | `LiquidityRewards._sinceUpdate` rounds down; what is owed is added up exactly | `test/LiquidityRewards.invariant.t.sol`, `testFuzz_everybodyEarnsWhatTheFormulaSays` |
| Whoever provided liquidity can take it out, whatever happens to BERRY | `LiquidityRewards.withdraw` does not call it | `test_withdrawingDoesNotNeedBerry`, `invariant_theSharesAreThere` |
| Nobody can make the pool's first deposit before the project does | `PoolLauncher.launch` creates the pool and deposits in one transaction | `test/PoolLauncher.t.sol` |
| Malformed proof cannot burn unbounded gas | verifier gas cap | `testFuzz_malformedProofCannotBurnMoreThanGasCap` |

## Mutation testing (do the tests actually fail when the code is wrong?)

Each of these single-line mutations makes the suite fail (run and recorded during development):
M1 delete the `amount > shieldedSupply` check (in Berrycoin's shielded domain, since removed) · M2 round swap quotes
**up** · M3 delete the `K' < K` check · M4 lower `EXTRACTION_BPS` to 40 % · M5 remove the verifier gas cap.

FairLaunch and Berrycoin, one line each, all 12 caught: allow a second claim · skip the proof · leave the index out of the
leaf · keep every claimed bit in one word · pay the sender instead of the account · claim at the deadline · burn one
second early · burn one second late · burn to the caller · a 91-day window · mint to the deployer · transfer one wei more
than was sent.

The split of a rebalance, 15 changes to `flashRebalance`, its constants and its quote, all caught: another share for the
Treasury, the searcher or the LPs · the LPs' part left out of the reserves, not pulled, or sent to the Treasury · no check
that it arrived, that it fits, or that the pool ends closer to the oracle with it · `K` allowed to fall, or counted with
that part · the event, the Treasury's record or the quote with another number. The ceiling of the reserves had no test
until this run.

The notaries, 20 changes to `ZkDecoOracle`, 19 caught: one signature less or more · the same notary twice · another order ·
outsiders · only the first or the last one checked · high `s` · none checked · the digest of another body · every rule of
the constructor. The one left, not looking at `v`, changes nothing: the precompile refuses the same values. On the side of
the services, 26 changes to the endpoint and the relayer, all caught: signatures over different bodies added up · one that
is enough · a stranger's, or one notary's twice · another order · waiting for one that hangs · never asking again, or before
there is anything new · asking when a second is about to end · more than one body in a second, or always the same · not
saying that one is lost, or saying it in every cycle · every check at start.

The relayer in trouble, 9 changes, all caught: counting its own pushes, sent or not · no limit for the node · never leaving,
or without an error, or without saying so · the time between two good prices counted as trying · in the vault, no limit for
KMS, none for each attempt, or none for all of them.

The price in DAI, 28 changes to the endpoint and its sources, all caught: no band, on one side only, wider, narrower or
closed at its edge · the price in dollars, multiplied, or rounded up · sources that disagree, too few, or of another market
· Chainlink not enough to stop it, or any exchange enough · its old answers, another feed or a digit too many · not checking
its feed, or not its name · a client that does not say what it is · the RPC's address in an error.

The dollar in the contract, 33 changes to `ZkPriceFeed`, all caught: always a price · a band that is wider, one-sided or
without its edges · any age, a second less, or another time of the round · the future · an answer cut short, a failed one, a
typed call, or all of it copied · another dollar, other decimals · settings that cannot work, or half of them · a coin that is
off the dollar on the day it is deployed · a price without a time · what was pushed hidden with it, or refused. And 7 changes
to the deployment scripts, 4 to the relayer and 8 to the site's rule, all caught. One of the relayer's, not asking the feed,
only by the drill.

The way out, 43 changes to `DarkPool` and `SafeTransfer`, all caught, five of them only once the tests had been completed:
letting somebody in on a loss, for each door and token · asking for tokens that are not used, or for all of them in a refund
· LPs before the notes, or paid in full · the first ones paid in full, a note spent for nothing, a wei too much, more than
the notes · the relayer's fee left out of the loss · a failed transfer that stops the LP, is forgotten, or counts as sent ·
what is owed not kept in custody, owed to another account, paid twice, or to anybody · no minimums · events with another
number. On the side of the relay, 8 changes, all caught: refunds that wait for the swaps · the same batch again · any
trouble of the node taken for a refusal, or a refusal not recognised · sending without knowing. And to what it does when a
batch does not settle, 12 changes, all caught, one of them only once the tests had been completed: orders never queued
again, at once, a second early or much later · the clock not kept, not saved or not loaded · not knowing up to when it has
read · an order that another relay took, or that settled, sent again · naming the transaction that failed · not saving it.

An order taken back without a relay, 64 changes to the wallet and its page, all caught, six of them only once the tests had
been completed: a second too early, or by another clock · another leaf, tree, key or amount · swaps or empty slots passed off
as refunds · the pool's reserves, fee or minimum left out or swapped · an order of an older pool, or one that is closed · not
asking the pool before sending, giving up the others because of one, one batch and no more, not saying what is lost · a refund
known only by its seal, any note taken for an order's result · the button too soon, or while something else runs. And 6 to the
relay, all caught: the others never again, once, or three times · only the first order looked at · refunds that no longer go
alone.

What each owner was paid (batch v3), 50 changes outside the circuit, all caught, one of them only once the tests had been
completed: the mask without the output or without the secret, the amount in the clear, before the fee, of another order, or
outside the field · any number taken for an amount, or for one coin only · the leaf not checked · older pools forgotten · notes
of any length, left out of the proof, in another place, or not what the event says · the relay sending something else, or
nothing · orders for another version, or for any pool or relay · a site built for them · two public numbers for each order
instead of three, and a deployment that does not look.

The LPs' contract, 32 changes to `LiquidityRewards`, 31 caught: a small deposit that takes everything · the same for each
share beyond the target · after the end, or for half a year · rounded up · not worked out before a deposit or a withdrawal ·
claims that repeat, stay owed or go to whoever asks · burning what is owed, or too early · shares or their sum not kept · no
minimums · everything it was offered instead of the proportion · deployed without its BERRY, or with a part of it. The one
left showed a rounding that was not needed, and it is gone. The launcher, 8 changes to `PoolLauncher`, all caught.

## I-BATCH  (DarkPool.settleBatch + circuits/batch_swap)

> For a batch accepted by the verifier, every user receives ⌊value·price⌋ less their share of the fee on the net flow, at >
least their `minOut` and at most `maxSlipBps` below the oracle price `P`, at the single curve price >
`pLo = ⌊WAD·(Y+A1)/(X+A0)⌋` (`pHi = pLo+1` for token1 sellers); there is no swap or at least two; the public net flow and >
fee equal gross-in − gross-out; and `K' >= K`. Proof of the last claim and the full threat table: `docs/BATCH_SETTLEMENT.md`
§2, §4. The contract still > re-checks `K' >= K` and full backing independently, so these hold even if the circuit were
unsound.

Circuit mutation testing (`circuits/scripts/mutate-batch.sh`, 41 mutations) keeps finding gaps in the tests rather than in
the circuit. In v1 it left two survivors, the two remainder bounds, because no test tried an attacker who shifts the
remainder to keep every equation consistent. In v2 it first left seven: attacks tried on one asset only, or that broke an
equation a real attacker would have fixed up too. In v3 it left one, which was in v2 as well: a remainder of the fee below
zero, which pays no fee, and which only its own range stops when the orders are of a thousandth of a token. Those attacks are
now in `circuits/test/batch.test.mjs`, on both assets, and all 41 mutations are killed.

## Findings made while testing (kept, not hidden)

1. **Unbounded gas burn on malformed proofs** — real, fixed: a failed EC precompile consumes all forwarded
   gas (≈1e9 in the fuzz run). Verifier calls now forward a fixed budget (`gasCap`).
2. **Donations lower what a rebalance pays.** `harvest` is measured on post-call reserves, which absorb any
   donated surplus. Not exploitable (a donor gives up the full value to save 80 % of it —
   `test_donationLowersThePayment…`), but what the LPs and the Treasury get is net of donations.
3. **Quotes vs real reserves.** `getAmountOut` prices against effective (real + virtual) reserves, so on a thin
   pool it can quote more than the *real* reserve; `settleBatch` then reverts. A liveness limit for
   aggregators, not a safety issue.
4. **Prover timeout did not stop the process tree (Go Automator, fixed).** Killing only the direct child left an
   orphaned grandchild holding the stderr pipe; the proof call hung until it exited. The prover now runs in its own
   process group, is killed as a group, and has a bounded pipe wait (`TestTimeoutKillsTheProver`).
5. **Relative circuit paths broke the prover (fixed).** The prover runs inside a private scratch directory; relative
   `wasm`/`zkey` paths no longer resolved. Found by the end-to-end fixture run, not by a unit test — hence the E2E.
6. **IPv6 scrubbing gap (fixed).** A regex cannot recognise compressed IPv6 (`2001:db8::1`); the log scrubber now
   validates candidate tokens with `net.ParseIP`, without redacting times (`12:30:45`) or MAC addresses.
7. **Settlement gas is dominated by Merkle insertions, not the proof** (≈2.6M of 3.17M at N=4; verification 358k).
8. **Phase-8 adversarial audit** (`docs/AUDIT_PHASE8.md`): every confirmed exploit is now a regression test
   (`test/security/`, `SovereignBank.t.sol`, `OptionsMarket.t.sol`, circuit suites) that passes only while the attack
   stays blocked.
9. **The first deposit decides how the pool works, and the mainnet script left it to whoever came first (fixed).** The
   virtual reserves scale with the shares, from the first deposit on (`refShares`). Virtual reserves of a million dollars
   and a stranger's dollar make them nearly a million times the real ones for good, and a few wei make `K` overflow, so
   that no batch or rebalance ever succeeds (`test_whatAStrangersFirstDepositWouldDo`). `PoolLauncher` now creates the pool
   and makes that deposit in one transaction. The testnet's script still uses two, a few blocks apart.
10. **The LPs' contract took whatever BERRY it found (fixed while writing it).** Its address is public before it exists and
    anyone can deploy it there. A stranger with one wei of BERRY could have done so before its entry of the list was
    claimed: it would have paid out that wei over a year, and burned the other 6,300,000. The amount is now part of the
    contract, and nobody can deploy it with less (`test_nobodyCanDeployItBeforeItsBerryIsThere`).
11. **One token's trouble locked the other two (fixed: I-EXIT).** After every withdrawal, `DarkPool` asked for enough of all
    three tokens. If part of its DAI were destroyed, nobody could withdraw WETH, BERRY or liquidity until somebody sent the
    missing DAI back, which nobody does for a large amount. And an LP was sent both tokens in one go, so a frozen one held
    the other. With each token failing in each of eight ways, 126 of 192 ways out were locked. On Arbitrum One Sky's
    governance has that power over DAI (`docs/FAIRLAUNCH_SPEC.md` §4.3).
12. **The relay sent its batches without trying them (fixed).** While the pool refuses to trade, a batch with two swaps and
    a refund in it would have failed again and again, and the refund with it. The relay now asks the node first, and the
    refunds go alone if the swaps are refused.
13. **An order stayed "in flight" in the relay for good if its batch failed on the chain (fixed).** The relay marked the
    orders when it sent the batch, and from then on only looked for their notes. Trying it first leaves a second or two in
    which that can happen, when the oracle moves or another relay is faster, say. Now a batch has as long as its proof is
    good for, five minutes from its clock (`BATCH_CLOCK_WINDOW`): once the relay has read every block up to then and the
    notes are not there, no block can take it any more, and its orders go in the next one.
14. **The wallet found a refund only through what the relay had sealed with it (fixed).** Nothing proves that part of a
    batch. A relay that sealed anything else, by mistake or on purpose, gave the money back without its owner ever seeing
    it; and one that sent a note of 1 wei, sealed as the order's result, made an open order look closed. The wallet now
    works a refund's commitment out by itself, and takes nothing under the order's minimum for its result.
15. **A relay could lock what a swap paid (fixed: batch v3).** The same message was the only place where an owner could learn the
    exact amount, and nobody can spend a note without it. The amount is now in the proof, masked for its owner, and nothing is
    sealed any more (`docs/BATCH_V3.md`).
