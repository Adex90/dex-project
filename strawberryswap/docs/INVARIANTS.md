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
proofs. A verifier that accepted *every* proof could take the BERRY the pool holds, but no more: `custody2` is reduced
with checked arithmetic, and `_checkBalances` requires the pool's BERRY to cover it.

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

## Other properties and where they are checked

| Property | Mechanism | Test |
|---|---|---|
| A rebalance costs the searcher exactly 80 % of the harvest, PULLED by each pool: 70 % into its reserves, 10 % to the Treasury | `flashRebalance` I3b | `invariant_everyoneIsPaidExactly`, `test_flashRebalance_paysTheLpsAndTheTreasuryExactly`, `test_H1_nestedRebalancesEachPayTheirFullCut` |
| A rebalance costs the LPs 30 % of the harvest, however far it goes. Liquidity added just for it, or cutting it into pieces, does not change that (pieces: under 2 % more for the searcher after a 5 % gap) | the harvest grows with the reserves; the LPs' part is paid with each piece | `test/DarkPoolSplit.t.sol` |
| The fee on net flow: 80 % to the reserves, 20 % to the Treasury, to the wei | `_applyFlows`, `_payFeeShare` | `testFuzz_theFeeIsSplitBetweenTheReservesAndTheTreasury`, `invariant_everyoneIsPaidExactly` |
| No batch with a lone swap; no swap without a fresh oracle price; no flow without a swap | the circuit's floor, `P`, `_batchPrice` | `circuits/test/batch.test.mjs` (floor), `test_swapsNeedAFreshOracle`, `test_withoutAPriceNothingMoves` |
| The price in a proof is the oracle's within 10 bps | `_batchPrice` | `testFuzz_thePriceInTheProofIsTheOraclesWithinTheMargin`, `test_theMarginIsExact` |
| Relayers are paid at most what they spent, within the limits, and a failing Treasury voids nothing | `Treasury.reimburseRelayer`, `try/catch` | `Treasury.t.sol`, `test_aBrokenTreasuryNeverVoidsABatch`; with receipts, `e2e/run.mjs` |
| Rebalance must move toward the oracle, counting the LPs' part, which is token1 and lifts the price a little (4.6 bps after a 5 % gap) | I3a | `test_flashRebalance_movingAwayFromOracleReverts`, `test_theFinalReservesHaveToBeCloserToTheOracle` |
| Pool fully backed (balance ≥ reserve + custody) | `_checkBalances`; in a rebalance, the reserves are the balances and the LPs' part is checked on arrival | `invariant_poolIsFullyBacked`, `test_theLpsPartHasToArrive` |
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
| The pool's price is in its quote asset, and there is none while that is more than 2 % away from a dollar or nobody knows what it is worth | `Instrument::price` in `oracle/src/sources.rs` | `the_price_is_in_dai_and_there_is_none_when_dai_is_not_a_dollar`, `in_dai_it_stops_when_dai_is_not_a_dollar`, and the drill in `live_e2e.rs` |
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

The price in DAI, 28 changes to the endpoint and its sources, all caught: no band, on one side only, wider, narrower or
closed at its edge · the price in dollars, multiplied, or rounded up · sources that disagree, too few, or of another market
· Chainlink not enough to stop it, or any exchange enough · its old answers, another feed or a digit too many · not checking
its feed, or not its name · a client that does not say what it is · the RPC's address in an error.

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

Circuit mutation testing (`circuits/scripts/mutate-batch.sh`, 31 mutations) keeps finding gaps in the tests rather than in
the circuit. In v1 it left two survivors, the two remainder bounds, because no test tried an attacker who shifts the
remainder to keep every equation consistent. In v2 it first left seven: attacks tried on one asset only, or that broke an
equation a real attacker would have fixed up too. Those attacks are now in `circuits/test/batch.test.mjs`, on both assets,
and all 31 mutations are killed.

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
7. **Settlement gas is dominated by Merkle insertions, not the proof** (≈2.6M of 3.13M at N=4; verification 331k).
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
11. **One token's trouble locks the other two (open).** After every withdrawal, `DarkPool._checkBalances` asks for enough of
    all three tokens. If somebody destroyed one wei of the pool's DAI, nobody could withdraw WETH, BERRY or liquidity ever
    again. On Arbitrum One Sky's governance has that power over DAI (`docs/FAIRLAUNCH_SPEC.md` §4.3). To fix before the
    audit: a withdrawal has to depend on the token that it pays, and on no other.
