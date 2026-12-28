# BERRY, version 2: a bond for relays

A list of relays that nobody curates, on which being there many times costs many times, and a lie that a relay has signed
costs it its bond.

**Status: specification. Nothing of it is built, and version 1 does not wait for it.** The founder decided what it is on 24
December 2026: a bond in BERRY that nobody else holds, and that burns only for faults that cryptography proves, never for
claims of censorship. The amounts and the times are proposals (§8).

## 1. What for

A relay settles orders and sends withdrawals for people who do not want their account on the chain. Today the wallet knows
one. For mainnet there is a list in the site (`MAINNET_DECENTRALIZATION.md` §4.2), and somebody has to answer for each relay
on it: a person decides who gets in.

The registry is a second list, on the chain, that asks nobody. That leaves two problems, and the bond is for them:

* **One person can be a hundred relays**, and see a hundred times as many withdrawals. So each place costs a bond.
* **A relay can tell one person one thing and another person something else.** So what it signs can be held against it.

**What it is not.**

* **A permission.** The pool takes batches and withdrawals from anybody, and never looks at the registry.
* **A vote, an income or a share of anything.** A bond earns nothing.
* **An insurance.** Whoever was lied to gets nothing out of it.
* **A judge.** It does not punish being slow, being away, or choosing.

## 2. Three pieces

Each one is of use without the next. None of them touches `DarkPool`, `batch_swap` v2, the price feed or BERRY itself.

| | What | Where |
|---|---|---|
| **A** | The registry: a bond, a statement, a way out | One contract, `RelayRegistry` |
| **B** | Signed statements and receipts, and the two proofs that burn a bond | The relay, the wallet, and one function of that contract |
| **C** | Taking turns at settling orders | The wallet alone. **Not now** (§4) |

## 3. The registry (A)

No owner, no pause, no upgrade. Three constants: the bond, 21,000 BERRY; the notice, one day; the way out, 14 days.

| Function | Who | What it does |
|---|---|---|
| `join(signer, statement)` | Anybody | Takes the bond from whoever calls, who becomes the entry's owner. Gives the entry a number that is never used again |
| `restate(id, signer, statement)` | The owner | The next statement, one number higher, and who signs from then on. It counts from a day later |
| `leave(id)` | The owner | Off the list, at once |
| `take(id, to)` | The owner | The bond back, 14 days after leaving |
| `burn(id, proof)` | Anybody | §5 |

**Nobody holds it for them.** The bond lies in the contract, and only its owner can take it out. Nobody can keep it back or
move it, the project included. The one other way out is the burn, and that goes to `0x…dEaD`.

**The owner and the signer are two keys.** The signer's is on the relay's machine. Whoever steals it can burn the bond, and
cannot take it.

**A statement is the hash of a small file**: the relay's address, the key that requests are sealed to, the account that
sends its withdrawals, its fee for each asset, and its number. The wallet gets the file from the relay and compares it with
the chain. So everybody sees the same key and the same fees, and a relay cannot give somebody a key of their own to
recognise them by. This is worth having even if no bond ever burns.

**Why an amount of BERRY and not of dollars.** A bond in dollars needs a price for BERRY, and there will be none that is
hard to move (`FAIRLAUNCH_SPEC.md` §3, rule 2). An amount is a part of a supply that cannot grow: 21,000 is a thousandth of
it, so there can never be more than a thousand places. It is also what a contributor to the key ceremony gets in version 1
(`FAIRLAUNCH_SPEC.md` §2.3): those who made the keys can run the first relays.

**What that is worth at the start: next to nothing.** As much as BERRY, that is. So nothing may count on it. The site's own
list stays the one it shows first until a bond costs more than being on the list many times is worth to somebody. That is a
judgement, and it is made in public, with a release of the site.

## 4. What the wallet does with it

**Withdrawals: yes, by lot.** The wallet draws one of the healthy relays on the list that the user chose. With 20 honest
relays there, whoever wants to see half of the withdrawals needs 20 bonds, 2 % of the supply.

What there is to see is what the chain shows a moment later (who receives, how much, of which asset), and where the request
came from. The second is the dangerous half, and a bond does not hide it. **So the wallet has to reach relays through Tor or
through somebody else's proxy first**, and until it does it does not draw from the registry.

**Orders: no.** They need company, so all wallets have to choose the same relay at the same time, and whoever settles an
order reads it. If the registry gave turns, a bond would be the price for reading everybody's orders for a day. Orders stay
with relays that somebody answers for, or that the user chose, until a relay can settle an order without reading it. That is
piece C, and it is not now.

## 5. What burns a bond (B)

**Only a lie that the relay signed itself.** The proof is made of its own signatures, so nobody else can make one up, and
there is no judgement in it about what the relay should have done.

| | Fault | The proof |
|---|---|---|
| 1 | **Two answers to one question**: two statements with the same number, or two lists of orders for the same cutoff | Both, signed, and different. For a statement, a signed one and the one on the chain are enough |
| 2 | **A receipt that its own list denies** | A signed receipt, "your order is the 7th for the cutoff of 12:00"; the signed root of that cutoff's list; and the path to the 7th place, where there is something else, or nothing |

Lists and receipts are for relays that settle orders, those on the site's list included, if they have a bond. They end "we
never got your order": either it is on the list that the relay signed, or its receipt is worth the bond. A relay that gives
no receipt, or signs no list, has not lied. The wallet sees that at once and goes to the next one.

* **The signatures are EIP-712**, for this contract and this chain, so that nothing signed for another purpose counts.
* **All of it burns**, and whoever brings the proof gets nothing. With a reward, a relay that is about to be caught would
  report itself and keep a part.
* **A proof works until the bond is taken**, so leaving in time does not help: that is what the 14 days are for.
* **It can happen to an honest relay by accident**: two copies running with one key, or a machine that signs, crashes and
  forgets. The relay has to write down what it signs before it signs it, and its instructions have to say so.

### What does not burn it, and why

| The claim | Why not |
|---|---|
| "It did not send my withdrawal in time", with a signed promise to do so | That it did not arrive can be proven. Whose fault it was cannot, and others can bring it about (below) |
| "It left my order out" | It may have had to: no second order, or its price |
| "It read my order and traded on it" | That leaves no proof |
| "It is slow", "it is down" | The wallet goes to the next one |
| "It charges too much" | The fee is in its statement, and the user sees it before proving anything |

**A promise with a deadline looks like a good reason, and is not.** Until 24 December the plan was to burn the bond of
whoever broke one (`FAIRLAUNCH_SPEC.md` §3, option B). Three ways to make an honest relay lose it:

* **By the user.** A withdrawal spends two notes. They ask for one, spend the second note some other way, and the relay's
  transaction fails while the first note still looks unspent. (This one a contract could check.)
* **By an event.** Sky votes to destroy DAI on Arbitrum. Before it takes effect, somebody asks every relay for withdrawals
  in DAI. Afterwards none of them can be carried out, and every bond burns.
* **By the chain.** Its sequencer stops for an hour, and all promises are broken at once.

A broken promise is still of use: the wallet remembers it and goes elsewhere, and anybody can publish it. It just moves no
money.

## 6. Who could try what

| Who | What | What happens |
|---|---|---|
| Somebody rich | Many bonds, to see many withdrawals | It works, for as long as they leave the money there, and they get it back. **A bond ties money up; it does not cost it.** What protects the user is Tor or a proxy, and the draw |
| A relay | A key of its own for one user | The file does not match the chain, and the wallet refuses |
| A relay that has lied | Leaves before the proof comes | The bond stays for 14 days more |
| A competitor | Burns somebody's bond | They would need that relay's signature under a lie |
| Whoever steals a signer's key | Burns the bond | They can, and gain nothing |
| Somebody annoying | Fills the list with relays that do not answer | Each costs a bond, and the wallet skips them |
| The project | Keeps somebody off the list | It cannot: `join` asks nobody. It does choose which list the site shows first |

## 7. Before it is built, and with it

**Before:** withdrawals through a relay in the wallet, without which the registry has nothing to offer
(`MAINNET_DECENTRALIZATION.md` §4.4); requests that do not show where they come from; and at least three relays run by
different people. **With it:** an audit of its own, because it holds other people's money.

**Tests it has to pass:**

* nobody but the owner takes a bond out, and nobody at all before its time;
* the bonds of all entries are there at every moment, whatever is done in whatever order;
* every fault of §5 burns exactly one bond, once, up to the last second before it is taken, and never after;
* nothing else does: the same statement twice, one of another number, entry, contract or chain, a receipt that agrees with
  its list, a signature by the owner or by a former signer for a number that was not theirs;
* a change of statement does not count before its day, and nobody can make two with one number on the chain;
* the pool settles batches and pays withdrawals the same with the registry, without it, and with every bond burned.

## 8. To decide

| # | What | Proposal |
|---|---|---|
| 1 | The bond | 21,000 BERRY, fixed for good |
| 2 | Notice of a new statement, and time to get out | One day, and 14 days |
| 3 | A part of the bond in ETH | No. It would be the part that counts, and BERRY the part for show. Better to wait until BERRY is enough |
| 4 | When the site shows this list first | Not by itself, and not on a date: with a release, once the reasons can be written down |
