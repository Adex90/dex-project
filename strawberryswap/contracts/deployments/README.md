# Deployment manifests

`script/DeployTestnet.s.sol` writes one manifest per chain here: `<chainId>.json`, with every contract's address, the
block to read its events from, the git commit it was deployed from and the inputs it was built from. `421614.json` is
the Arbitrum Sepolia testnet's, committed after each deployment; the frontend's configuration
(`frontend/scripts/env-from-manifest.mjs`), the services' and the IPFS release record are derived from it. The
published site takes nothing else: "Deploy Frontend to S3 & CloudFront" builds from this file, and leaves the site as
it is while there is none. `batchVersion` says which batches the pool settles: the site is not built for a pool whose
version is not its own. Manifests of local runs (`31337.json`) are not committed.

Addresses are deterministic (CREATE2): they depend on the release name and on each contract's code and arguments, not on
who deploys or when. The same inputs give the same manifest, but for its block.

`script/DeployTestnet.s.sol`'s `CheckTestnet` re-checks a deployment from its manifest at any time, read-only.

`contracts.tsv` lists the deployed contracts with their sources: `script/verify-testnet.sh` source-verifies each on the
explorer from a manifest, and `ops/release/publish-ipfs.sh` publishes each one's compiler artifact with the release.
