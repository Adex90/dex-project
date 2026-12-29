# Decisions

What the founder decided on 23 and 24 December 2026, before the audit, the ceremony and the fair launch list. To change one,
change it here in the same pull request as what depends on it.

**Three things are not decided** (28 December 2026), and nothing here or in the code may take them for granted: **the chain,
the quote asset, and who the three notaries are.** Where a document says *Arbitrum One* or *DAI*, it is the provisional answer,
the one that everything was tried with. What has to be verified before choosing is in `FAIRLAUNCH_SPEC.md` §4.5.

| # | Decision | Chosen | Where it is | State |
|---|---|---|---|---|
| | **Before the audit and the ceremony** | | | |
| 1 | Who gets what a rebalance harvests | 70 % the LPs, 10 % the Treasury, 20 % the searcher | `DarkPool.EXTRACTION_BPS`, `TREASURY_HARVEST_BPS`; the numbers in `ops/economics/README.md` | Done in the contracts |
| 2 | Chain and quote asset | **Open. Provisional: Arbitrum One with DAI**, to be compared with Ethereum and WETH/BOLD or WETH/LUSD. What is decided is the rule: a dollar that nobody can freeze, LUSD or an equivalent first; not USDC; and no price while it is more than 2 % away from a dollar, by the service and by `ZkPriceFeed` itself. On Arbitrum none but DAI passed the checklist, for lack of a market, and Sky's governance can destroy DAI there with 48 hours' notice | `FAIRLAUNCH_SPEC.md` §4; `BAND_BPS` in `oracle/src/sources.rs`; `ZkPriceFeed.quoteOk`, `DeployMainnet.QUOTE_BAND_BPS`; `frontend/src/lib/issuerNote.ts` | **To verify and choose: `FAIRLAUNCH_SPEC.md` §4.5.** `DeployMainnet` takes the chain (Ethereum or Arbitrum One), the coin and its feed from its settings. The service stops and so does the contract, the pool gives back whatever is not in the quote asset (`INVARIANTS.md`, I-EXIT), and the site warns whoever is about to hold DAI. The checklist is run again 45 days before the launch and on the day, beginning with LUSD, and if a number fails there is no launch. With DAI, **it needs the name** of who watches Sky's votes |
| 3 | Orders per batch | 4 | `batch_swap`, N = 4 (`BATCH_V3.md`) | Done: the ceremony and the deployment scripts take that circuit |
| 4 | Notaries that sign a price | 2 out of 3 | `ZkDecoOracle.threshold`, `DeployMainnet`, `oracle/src/notaries.rs`; `ORACLE.md` | Done in the contracts and in the services. **Open: who runs the three**, independent of each other and of the project (`FAIRLAUNCH_SPEC.md` §4.5) |
| 5 | BERRY for liquidity providers | 30 %, through a contract of its own that pays all of it from $1M of liquidity on, if that contract is in this audit | `LiquidityRewards.sol`, `DeployMainnet.REWARDS_TARGET`; `FAIRLAUNCH_SPEC.md` §3.1 | Written, to be audited with the rest |
| 6 | Proof-of-innocence circuits | In this audit and in this ceremony | `POI_DESIGN.md`, `MAINNET_DECENTRALIZATION.md` §7 | To freeze with the rest |
| 7 | `OptionsMarket` in the first version | Left out | `DeployMainnet` does not deploy it | Done |
| 8 | People in the ceremony | At least 10, and 7 of them from outside | `MIN_CONTRIBUTORS`; `CEREMONY_C0_RUNBOOK.md` §3 | The tools ask for 10. Who is from outside is for people to check |
| | **Before the fair launch list** | | | |
| 9 | Who gets BERRY | 30 % genesis LPs (row 5), 5 % contributors to the ceremony (C-0), 21,000 for each of the first 50 from outside, and up to 5 % reviewers, by what they found. Nobody else: the other 60 %, and whatever of this is not earned, burns. This replaces the scoring rules of the day before, for whoever had traded on Arbitrum | `FAIRLAUNCH_SPEC.md` §2; `checkSplit` in `frontend/src/lib/fairlaunch.ts` | Fixed. The tool that builds the mainnet list refuses another split |
| 10 | An entry for the team | None, not even for their part in the ceremony | `FAIRLAUNCH_SPEC.md` §2.2 | Fixed |
| 11 | Who checks the list a second time | Somebody from outside the project, by name | `FAIRLAUNCH_SPEC.md` §2.4 | **Needs the name** |
| 12 | Lawyer: paying for work in a token, sanctions, securities, tax | Before the rules are published, 45 days or more ahead of the launch | `FAIRLAUNCH_SPEC.md` §2.6 | **Needs the name** |
| | **Before proofs of innocence go live** | | | |
| 13 | Orders and withdrawals through a relay first | Yes | `MAINNET_DECENTRALIZATION.md` §4 | Wallet, relay and vault to write. The contracts have it |
| 14 | Lists of deposits on the site | None preselected | `POI_DESIGN.md` §8 | For when the wallet has the feature |
| 15 | Smallest crowd the wallet accepts | It refuses to hide somebody among fewer than 10 deposits, and warns under 50. Those that could have paid for the withdrawal count, not the length of the list | `POI_DESIGN.md` §7 | The same |
| | **For later versions** | | | |
| 16 | A pool in USDC | Only as another pool, apart from this one, and with Circle's power to freeze said before anybody holds it | `FAIRLAUNCH_SPEC.md` §4.4 | Not planned |
| 17 | What BERRY may be used for | No governance, ever. No collateral that a price feed can liquidate, as long as it has no deep market outside. No change to `batch_swap` for it | `FAIRLAUNCH_SPEC.md` §3 | Fixed |
| 18 | BERRY, version 2 | A bond for relays that nobody else holds, against one person being many. It burns only for a lie that the relay's own signatures prove, never for a claim of censorship | `BERRY_V2_BOND.md` | Specified. The amounts are proposals |

Two more were taken the same day: a standalone proof of innocence, which leaves the pool alone (option B), and that the
wallet derives its empty notes from the user's key, so that deposits can be proven later (`POI_DESIGN.md` §9). Both are
done. On 24 December came the $1M of row 5, the rule of row 2 and rows 9, 16, 17 and 18.

On 28 December: that the wallet refunds an expired order without a relay (`MAINNET_DECENTRALIZATION.md` §4.5), and that the
one way a relay had to lock what a swap paid is closed before the audit, with a new version of the batch circuit
(`BATCH_V3.md`). Both are done.

**Still open**, each in its own document: the chain, the quote asset and the three notaries (`FAIRLAUNCH_SPEC.md` §4.5);
with DAI, who watches Sky's votes (§4.3 there); the names for the ceremony and its beacon (`CEREMONY_C0_RUNBOOK.md`
§10); the ENS name and the other relays (`MAINNET_DECENTRALIZATION.md` §8); and the first clients (`GTM_FIRST_10.md`
§6).
