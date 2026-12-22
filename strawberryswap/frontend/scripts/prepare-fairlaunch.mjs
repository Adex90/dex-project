// Copies BERRY's fair-launch claim lists (contracts/fairlaunch/<network>.json, built by scripts/fairlaunch.ts) into
// public/fairlaunch/, where the Portfolio's claim fetches the whole list: the site learns nothing about who looks
// themselves up, and the browser checks each proof against the deployed FairLaunch's root before it offers a claim.
// Runs before `next build` and `next dev`; the copies are not committed.
import { copyFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "../contracts/fairlaunch");
const out = join(root, "public/fairlaunch");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const lists = readdirSync(src).filter((f) => /^[a-z0-9-]+\.json$/.test(f) && !f.startsWith("allocations."));
for (const f of lists) copyFileSync(join(src, f), join(out, f));
console.log(`prepare-fairlaunch: ${lists.length ? lists.join(", ") : "no claim lists"} -> public/fairlaunch/`);
