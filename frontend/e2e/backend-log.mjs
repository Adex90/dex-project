/**
 * What the stack's backend logged (e2e/aml-stack.sh keeps its log in
 * $AML_E2E_DIR/backend.log): some failures never reach a screen or an answer.
 */
import { existsSync, readFileSync } from "node:fs";

/**
 * How many times PostgreSQL warned that a transaction began inside another
 * (sqlx logs the server's warnings). Each one is a request the browser cut
 * short whose connection went back to the pool with its transaction open, for
 * the next request to inherit: backend/src/db.rs must not let that happen.
 * Null when the suite runs against a backend that is not this stack's.
 */
export function inheritedTransactions() {
  const log = `${process.env.AML_E2E_DIR ?? `${process.env.TMPDIR ?? "/tmp"}/sc-aml-e2e`}/backend.log`;
  if (!process.env.AML_E2E_DIR && !existsSync(log)) return null;
  return readFileSync(log, "utf8").split("there is already a transaction in progress").length - 1;
}
