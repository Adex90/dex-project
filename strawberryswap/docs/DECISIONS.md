# Decisions

What the founder decided on 23 December 2026, before the audit, the ceremony and the fair launch list. To change one, change
it here in the same pull request as what depends on it.

| # | Decision | Chosen | Where it is | State |
|---|---|---|---|---|
| | **Before the audit and the ceremony** | | | |
| 1 | Who gets what a rebalance harvests | 70 % the LPs, 10 % the Treasury, 20 % the searcher | `DarkPool.EXTRACTION_BPS`, `TREASURY_HARVEST_BPS`; the numbers in `ops/economics/README.md` | Done in the contracts |
| 2 | Quote asset | DAI, knowing that Sky's governance can destroy it on Arbitrum with 48 hours' notice. Not USDC, which can be frozen. And no price while it is more than 2 % away from a dollar | `FAIRLAUNCH_SPEC.md` §4.3; `BAND_BPS` in `oracle/src/sources.rs`; `frontend/src/lib/issuerNote.ts` | The stop is done, the pool gives back whatever is not in DAI (`INVARIANTS.md`, I-EXIT), and the site warns whoever is about to hold it. The checklist passed on 24 December, by little: it is run again 45 days before the launch and on the day, and if a number fails there is no launch. **Needs the name** of who watches Sky's votes |
| 3 | Orders per batch | 4 | `batch_swap`, N = 4 | Done: the ceremony and the deployment scripts take that circuit |
| 4 | Notaries that sign a price | 2 out of 3 | `ZkDecoOracle.threshold`, `DeployMainnet`, `oracle/src/notaries.rs`; `ORACLE.md` | Done in the contracts and in the services. **Needs the names** of who runs the three |
| 5 | BERRY for liquidity providers | 30 %, through a contract of its own that pays all of it from $1M of liquidity on, if that contract is in this audit. Otherwise everything goes to users | `LiquidityRewards.sol`, `DeployMainnet.REWARDS_TARGET`; `FAIRLAUNCH_SPEC.md` §3.1 | Written, to be audited with the rest |
| 6 | Proof-of-innocence circuits | In this audit and in this ceremony | `POI_DESIGN.md`, `MAINNET_DECENTRALIZATION.md` §7 | To freeze with the rest |
| 7 | `OptionsMarket` in the first version | Left out | `DeployMainnet` does not deploy it | Done |
| 8 | People in the ceremony | At least 10, and 7 of them from outside | `MIN_CONTRIBUTORS`; `CEREMONY_C0_RUNBOOK.md` §3 | The tools ask for 10. Who is from outside is for people to check |
| | **Before the fair launch list** | | | |
| 9 | Scoring rules | As written | `FAIRLAUNCH_SPEC.md` §2.2 | Fixed. Nobody outside hears of them before they are published |
| 10 | An entry for the team | None | `FAIRLAUNCH_SPEC.md` §3 | Fixed |
| 11 | Who builds the list a second time | Somebody from outside the project, by name | `FAIRLAUNCH_SPEC.md` §2.3 | **Needs the name** |
| 12 | Lawyer: sanctions, securities, tax | Before the rules are published, 45 days or more ahead of the launch | `FAIRLAUNCH_SPEC.md` §2.5 | **Needs the name** |
| | **Before proofs of innocence go live** | | | |
| 13 | Orders and withdrawals through a relay first | Yes | `MAINNET_DECENTRALIZATION.md` §4 | Wallet, relay and vault to write. The contracts have it |
| 14 | Lists of deposits on the site | None preselected | `POI_DESIGN.md` §8 | For when the wallet has the feature |
| 15 | Smallest crowd the wallet accepts | It refuses to hide somebody among fewer than 10 deposits, and warns under 50. Those that could have paid for the withdrawal count, not the length of the list | `POI_DESIGN.md` §7 | The same |

Two more were taken the same day: a standalone proof of innocence, which leaves the pool alone (option B), and that the
wallet derives its empty notes from the user's key, so that deposits can be proven later (`POI_DESIGN.md` §9). Both are
done. The $1M of row 5 and the 2 % of row 2 were decided on 24 December, and so was DAI itself, once its checklist had shown
what Sky can do.

**Still open**, each in its own document: who watches Sky's votes (`FAIRLAUNCH_SPEC.md` §4.3); the names for the ceremony
and its beacon (`CEREMONY_C0_RUNBOOK.md` §10); the ENS name, the refund from the browser and the other relays
(`MAINNET_DECENTRALIZATION.md` §8); and the first clients (`GTM_FIRST_10.md` §6).
