# Deploying the Automator with network-metadata privacy

## What the architecture guarantees
| # | guarantee | enforced by |
|---|---|---|
| G1 | The node has **no clearnet listener**; the intent API exists only as a Tor v3 onion service over a Unix socket | `privacy.Listen` refuses non-loopback addresses; `torrc`: `HiddenServicePort 80 unix:…`; no TCP port in `ss -ltn` |
| G2 | The process **never sees a client address**; even if it did, handlers cannot read it or identifying headers | peer is always Tor; `privacy.Middleware` redacts `RemoteAddr` and strips `X-Forwarded-For`, `User-Agent`, … |
| G3 | **Logs cannot leak** IPs / onion names / intent data, and timestamps are coarse | `privacy.NewLogger` (banned keys, pattern scrub, 15-min time truncation); `net/http` error log routed through it |
| G4 | **Outbound** chain-RPC and signer traffic goes through Tor with per-destination circuits; no fallback path | `privacy.TorTransport` (`socks5h`, isolation ids); startup `CheckSOCKS`; systemd `IPAddressDeny=any` except loopback |
| G5 | Intents live **in RAM only**; no core dumps / ptrace; witness scratch files on tmpfs and deleted | `privacy.Harden`, `LimitCORE=0`, prover `os.RemoveAll` |
| G6 | What stands in front of the node (a reverse proxy, a CDN) **cannot read** a request or an answer, nor tell an order from a status poll by its size | `internal/ohttp`: Oblivious HTTP (RFC 9458), 1 KiB blocks, no clear-text route; wallets carry the public key in their build |

Each is a tested property, not a recommendation (`go test ./internal/privacy/ ./internal/ohttp/ ./internal/server/`).

## Install (Debian/Ubuntu sketch)
```bash
useradd --system --home /nonexistent --shell /usr/sbin/nologin automator
usermod -aG automator debian-tor                       # lets Tor connect to the 0660 unix socket
install -m0755 automator /usr/local/bin/automator
install -d -m0750 -o root -g automator /etc/automator && cp config.example.json /etc/automator/config.json
install -m0600 /dev/null /etc/automator/secrets.env    # AUTOMATOR_SIGNER_TOKEN=…
echo "AUTOMATOR_OHTTP_KEY=$(openssl rand -hex 32)" >> /etc/automator/secrets.env   # what wallets seal their requests to
cp deploy/tor/torrc /etc/tor/torrc && cp deploy/systemd/automator.service /etc/systemd/system/
systemctl restart tor && systemctl enable --now automator
cat /var/lib/tor/automator/hostname                    # publish this .onion address to wallets
(set -a; . /etc/automator/secrets.env; automator pubkey)   # the public key: build the site with it
```
The site is built with that address and that public key (`frontend/scripts/env-from-manifest.mjs --automator-url …
--automator-pubkey …`, or `NEXT_PUBLIC_AUTOMATOR_URL` and `NEXT_PUBLIC_AUTOMATOR_PUBKEY`). To change the key, change it on
the node, restart, and rebuild the site: until it carries the new one, its orders stop before anything is spent.

The signing key is NOT on this host. Either of two signers holds it:

* **The automator vault (the testnet's).** `vaultSocket` points at `vaults/threshold-signer --role automator`. It runs
  as its own user next to the Automator and holds the automator's key in AWS KMS: the Automator holds neither the key
  nor any KMS permission. It signs `DarkPool.settleBatch` only: 1 to `batchSize` notes, within its nonce rule and its
  per-window caps (see its README).
  * The Automator takes the pending nonce and capped fees (`maxFeeWei`, `maxPriorityFeeWei`) from the RPC, through
    Tor as before. It has the vault sign over the vault's Unix socket, and broadcasts.
  * At start it refuses a vault of another role, chain or pool, or one whose caps are below its own.
  * The socket is AF_UNIX, so `IPAddressDeny` does not apply. Its directory must be shared with the `automator` group
    (the vault's `RuntimeDirectoryMode=0750`, `--allow-uid` the automator's uid).
* **`signerUrl`, an MPC/TSS gateway** (ideally broadcasting through a private relay, so batches do not appear in the
  public mempool before inclusion). It is exclusive with `vaultSocket`.

## Update a node that systemd runs
`sudo bash deploy/update.sh [https://PUBLIC_RELAY_URL]` brings a running node to the commit the script names. It builds in
a temporary directory with its own Go, so the host needs no compiler. It takes 360 MB of disk
and 320 MB of memory; with a nearly full disk it builds in memory (580 MB), and with little memory it uses a temporary
swap file (1000 MB of disk). After enlarging the cloud volume, `--grow-disk` as second argument gives the root file
system the new space, without a restart. It creates `AUTOMATOR_OHTTP_KEY` in
`/etc/automator/ohttp.env` unless that file exists, restarts the service and prints the public key. If the new relay does
not answer, the previous binary goes back. A restart forgets the orders held in memory (unless `stateFile` is set): their
owners can send them again.

## Update the relay behind the public site, and publish
Run from AWS CloudShell in the account that holds the site. `ops/aws/inventory.sh` only reads: it says which account that
is, which machine runs the relay, whether Systems Manager reaches it and who can reach port 22.

1. **Relay.** `deploy/update-from-cloudshell.sh` finds the machine, runs `update.sh` on it, adds 10 GB to its disk if there
   is no room, and checks the result from outside. It ends with the public key. From here until step 3 the published site
   refuses private orders before anything is spent.
2. **Key.** Set the repository **variable** `AUTOMATOR_PUBKEY` (GitHub: Settings, Secrets and variables, Actions, Variables)
   to that public key. "Deploy Frontend to S3 & CloudFront" stops while it is empty. It is not a secret; the private half,
   `AUTOMATOR_OHTTP_KEY`, never leaves `/etc/automator/ohttp.env` on the machine.
3. **Site.** Run that workflow.
4. **Proof.** From `frontend/`: `npx tsx ../ops/release/verify-live.mts https://SITE PUBLIC_KEY`. It sends a real check and
   an order for a note that does not exist, looks at them from the wire, and times the Options page.

## Behind a CDN or a reverse proxy
A relay that ordinary browsers reach needs a public HTTPS name, and whoever terminates that TLS sees every connection.
Forward `POST /v1/ohttp` (with its `Content-Type`) and `GET /healthz`, cache nothing, and that is all it handles:

* it sees 1,112 bytes in and 1,056 out for every request a wallet makes, and can read neither;
* it cannot swap the relay's key, because the site carries it. If the same CDN also serves the site, whoever controls that
  account can change the site itself: use a copy from elsewhere (IPFS, a local build) if that matters;
* it does see the browser's address, when it asks and how often. An order follows its `transferNote`, which the user's
  account sends in public, by seconds: that timing can tie an address to an account. Tor Browser hides the address.

To check which relay is up: `POST /v1/ohttp` with `Content-Type: message/ohttp-req` and any body gives 400 here (not sealed
to this key), 404 on a relay older than this protocol.

## Verify it yourself
```bash
ss -ltnp | grep automator          # → nothing (no TCP listener); only the unix socket exists
curl --socks5-hostname 127.0.0.1:9050 http://<hostname>.onion/healthz   # reachable via Tor
journalctl -u automator | grep -E '([0-9]{1,3}\.){3}[0-9]{1,3}|\.onion'   # → nothing
sudo -u automator curl -m 5 https://example.com                          # → fails (IPAddressDeny)
```

## What this does NOT protect (read this)
* A user's **own ISP** can see that they use Tor (use bridges if that matters).
* A **global passive adversary** correlating timing between a user's Tor traffic and on-chain batches could narrow an
  anonymity set: keep `intervalSeconds`/`jitterSeconds` large and `minSwaps` ≥ the anonymity set you promise (the pool
  itself never settles fewer than 2 swaps together).
* The Automator **sees intent contents** (it must, to prove them). Choose an operator accordingly, or run your own.
* The relay's key is long-lived: whoever obtains it can open the requests they recorded before. Changing it (above) limits
  how far back that goes.
* On-chain privacy leaks by arithmetic exist regardless of the network layer: the NET flow per asset is public, so
  whoever knows the other orders of a batch can work out the last one.
* The deposit and withdrawal edges (`depositNote`/`withdrawNote`) reveal their amounts and the calling address.
* Operator mistakes (e.g. `devAllowDirectEgress`, `devAllowClearnetListen`) are privacy downgrades by design; they
  print a warning and exist only for local development.
