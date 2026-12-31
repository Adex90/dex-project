"use client";

import { HexCode } from "@/components/ui/grouped";
import type { ReactNode } from "react";
import { GitBranch, ShieldCheck, ShieldX } from "lucide-react";

import { HashText, Money } from "@/components/ui/data";
import { Button, cx } from "@/components/ui/primitives";
import type { VerificationResult } from "@/lib/merkle-verifier";
import { formatUnits } from "@/lib/solvency";
import { t } from "@/lib/i18n";
import { tx } from "@/lib/i18n/rich";

/** One tree's path, as the browser recomputed it. */
export interface Trace {
  /** "cash", the asset's ticker, the currency (0030), or "gold" (0036). */
  key: string;
  label: string;
  kind: "cash" | "position" | "currency" | "gold";
  result: VerificationResult;
  /** The root Synthetic Capital published for this tree, from its public copy when it could be fetched. */
  publishedRoot: string | null;
  /** The computed root is the public one and every check on this tree passed. */
  match: boolean;
}

/**
 * The hash chain from the customer's leaf to the published root, one level at
 * a time: at each level the two children (in hashing order, with their sums)
 * and the node their SHA-256 produces. It ends on the cryptographic seal: the
 * root computed here against the root Synthetic Capital published.
 */
export function ProofTrace({
  traces,
  selected,
  onSelect,
  revealed,
  onShowResult,
}: {
  traces: Trace[];
  selected: string;
  onSelect: (key: string) => void;
  /** Nodes of the selected trace shown so far (leaf, levels, root), for the reveal. */
  revealed: number;
  /** Shows the whole path at once, skipping the reveal. */
  onShowResult: () => void;
}) {
  const trace = traces.find((t) => t.key === selected) ?? traces[0] ?? null;
  return (
    <section aria-labelledby="trace-title" className="min-w-0 bg-surface" data-testid="proof-trace">
      <div className="space-y-5 p-5 sm:p-7">
        <div className="space-y-1">
          <p className="text-sm font-semibold text-ink">
            {t("reserve.step_by_step_proof_trace")}
          </p>
          <h3 id="trace-title" className="text-lg font-semibold text-ink">
            {t("reserve.from_your_leaf_to_the_published")}
          </h3>
        </div>

        {trace === null ? (
          <div
            className="space-y-3 border border-dashed border-border-strong p-5 text-sm text-ink-2"
            data-testid="trace-idle"
          >
            <GitBranch className="size-5 text-synthetic-yellow" aria-hidden />
            <p>
              {tx("reserve.press_your_browser_hashes_your_leaf", { mark: <span className="font-semibold text-ink">{t("reserve.verify_my_inclusion")}</span> })}
            </p>
            <p className="text-xs text-muted">
              {t("reserve.each_parent_commits_to_both_children")}
            </p>
          </div>
        ) : (
          <>
            {traces.length > 1 ? <Tabs traces={traces} selected={trace.key} onSelect={onSelect} /> : null}
            {revealed < trace.result.steps.length + 2 ? (
              <Button type="button" variant="secondary" size="sm" onClick={onShowResult} data-testid="trace-skip">
                {t("reserve.see_result")}
              </Button>
            ) : null}
            <Chain trace={trace} revealed={revealed} />
          </>
        )}
      </div>
    </section>
  );
}

function Tabs({ traces, selected, onSelect }: { traces: Trace[]; selected: string; onSelect: (key: string) => void }) {
  return (
    <div role="tablist" aria-label={t("reserve.trees")} className="flex flex-wrap gap-px border border-border bg-border">
      {traces.map((t) => (
        <button
          key={t.key}
          type="button"
          role="tab"
          aria-selected={t.key === selected}
          aria-controls="trace-chain"
          onClick={() => onSelect(t.key)}
          className={cx(
            "flex flex-1 items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold tracking-[0.14em] uppercase transition-colors",
            "focus-visible:ring-2 focus-visible:ring-synthetic-yellow focus-visible:outline-none focus-visible:ring-inset",
            t.key === selected ? "bg-synthetic-yellow text-black" : "bg-surface text-ink-2 hover:bg-surface-2",
          )}
          data-testid="trace-tab"
          data-key={t.key}
        >
          {t.match ? <ShieldCheck className="size-3.5" aria-hidden /> : <ShieldX className="size-3.5" aria-hidden />}
          {t.label}
        </button>
      ))}
    </div>
  );
}

function Amount({ kind, value }: { kind: Trace["kind"]; value: string }) {
  if (kind === "cash" || kind === "currency") return <Money value={value} />;
  return (
    <span className="font-mono tabular-nums">
      {formatUnits(value)}
      {kind === "gold" ? " mg" : ""}
    </span>
  );
}

/**
 * The path as a pedigree in square hairlines: your leaf beside its sibling,
 * the two joined into their parent, that parent beside the next sibling, and
 * so on up to the root that is compared with the published one.
 */
function Chain({ trace, revealed }: { trace: Trace; revealed: number }) {
  const { result, kind } = trace;
  const steps = result.steps;
  return (
    <div id="trace-chain" role="tabpanel" aria-label={t("reserve.path", { label: trace.label })} className="space-y-0">
      <ol
        aria-label={t("reserve.hash_chain_from_your_leaf_to", { choice: kind === "cash" || kind === "gold" ? kind : trace.label })}
      >
        <Node visible={revealed >= 1} last={false}>
          <div className="border border-ink p-3" data-testid="trace-leaf">
            <NodeHeader
              title={
                kind === "cash"
                  ? t("reserve.leaf_your_cash")
                  : kind === "gold"
                    ? t("reserve.leaf_your_gold")
                    : t("reserve.leaf_your", { label: trace.label })
              }
            >
              Σ <Amount kind={kind} value={result.leafSum} />
            </NodeHeader>
            <p className="mt-1 text-[11px] leading-relaxed text-ink">
              <HexCode value={result.leafHash} />
            </p>
            <p className="mt-1 text-[11px] text-muted">
              {tx("reserve.sha_256_of_your_account_id", { choice: kind === "cash"
                ? "“SC-POR-v1:hoja”"
                : kind === "currency"
                  ? t("reserve.sc_por_v1_divisa_and_the")
                  : kind === "gold"
                    ? "“SC-POR-v1:oro”"
                    : t("reserve.sc_por_v1_posicion_and_the") })}
            </p>
          </div>
        </Node>
        {steps.map((step, i) => {
          const ownIsLeft = step.side === "DERECHA";
          return (
            <Node key={step.level} visible={revealed >= i + 2} last={false}>
              <div data-testid="trace-level">
                {/* The pair that is hashed together, in hashing order. */}
                <dl className="grid grid-cols-2 gap-3">
                  <Child label={t("reserve.left")} own={ownIsLeft} hash={step.leftHash} sum={step.leftSum} kind={kind} />
                  <Child label={t("reserve.right")} own={!ownIsLeft} hash={step.rightHash} sum={step.rightSum} kind={kind} />
                </dl>
                {/* Two lines down, one across, one down to the parent. */}
                <div aria-hidden className="mx-[25%] h-4 border-x border-b border-control" />
                <div aria-hidden className="mx-auto h-4 w-px bg-control" />
                <div className="border border-control p-3">
                  <NodeHeader title={t("reserve.level", { level: step.level })}>
                    Σ <Amount kind={kind} value={step.nodeSum} />
                  </NodeHeader>
                  <p className="mt-1 text-[11px] text-ink">
                    <HexCode value={step.nodeHash} />
                  </p>
                  <p className="mt-1 text-[11px] break-words text-muted">SHA-256(“SC-POR-v1:nodo” ‖ left ‖ Σ ‖ right ‖ Σ)</p>
                </div>
              </div>
            </Node>
          );
        })}
        <Node visible={revealed >= steps.length + 2} last>
          <Seal trace={trace} />
        </Node>
      </ol>
    </div>
  );
}

function Node({ visible, last, children }: { visible: boolean; last: boolean; children: ReactNode }) {
  if (!visible) {
    return <li className="mb-4 h-16 border border-dashed border-rule" aria-hidden />;
  }
  return (
    <li className="animate-reveal">
      {children}
      {!last ? <div aria-hidden className="mx-auto h-4 w-px bg-control" /> : null}
    </li>
  );
}

function NodeHeader({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
      <span className="text-xs font-semibold text-ink">{title}</span>
      <span className="text-xs text-ink-2 tabular-nums">{children}</span>
    </div>
  );
}

/** One of the two children: your branch in an ink frame, its sibling in a hairline. */
function Child({
  label,
  own,
  hash,
  sum,
  kind,
}: {
  label: string;
  own: boolean;
  hash: string;
  sum: string;
  kind: Trace["kind"];
}) {
  return (
    <div className={cx("min-w-0 border p-2.5 text-[11px]", own ? "border-ink" : "border-rule bg-surface-2")}>
      <dt className="flex flex-wrap items-baseline justify-between gap-x-2">
        <span className="font-semibold text-ink">{label}</span>
        <span className="text-muted">{own ? t("reserve.from_below") : t("reserve.sibling")}</span>
      </dt>
      <dd className="mt-1 min-w-0 text-ink-2">
        <HashText value={hash} head={6} tail={4} label={t("reserve.child_hash", { toLowerCase: label.toLowerCase() })} />
      </dd>
      <dd className="mt-1 text-ink-2">
        Σ <Amount kind={kind} value={sum} />
      </dd>
    </div>
  );
}

function Seal({ trace }: { trace: Trace }) {
  const { result, match } = trace;
  return (
    <div className="space-y-3" data-testid="trace-root">
      <div className={cx("border-2 p-3", match ? "border-synthetic-yellow" : "border-danger")}>
        <NodeHeader title={t("reserve.computed_root")}>
          Σ <Amount kind={trace.kind} value={result.rootSum} />
        </NodeHeader>
        <p className="mt-1 text-[11px] text-ink">
          <HexCode value={result.rootHash} testId="computed-root" />
        </p>
        <p className="mt-2 text-xs text-muted">{t("reserve.published_root")}</p>
        <p className="mt-1 text-[11px] text-ink-2">
          {trace.publishedRoot ? (
            <HexCode value={trace.publishedRoot} testId="published-root" />
          ) : (
            <span data-testid="published-root">{t("reserve.none_published_for_this_tree")}</span>
          )}
        </p>
      </div>
      <div
        className={cx(
          "flex items-center gap-4 border-2 p-4",
          match ? "border-synthetic-yellow bg-surface-2" : "border-danger bg-danger-soft",
        )}
        data-testid="match-seal"
        data-status={match ? "match" : "mismatch"}
        role="status"
      >
        <span
          className={cx(
            "grid size-12 shrink-0 place-items-center",
            match ? "bg-action text-action-ink" : "bg-danger-solid text-danger-solid-ink",
          )}
          aria-hidden
        >
          {match ? <ShieldCheck className="size-6" /> : <ShieldX className="size-6" />}
        </span>
        <div className="min-w-0">
          <p
            className={cx(
              "text-[11px] font-bold tracking-[0.22em] uppercase",
              match ? "text-synthetic-yellow" : "text-danger",
            )}
          >
            {match ? t("reserve.cryptographic_match") : t("reserve.no_match")}
          </p>
          <p className="text-sm font-semibold text-ink">
            {match ? t("reserve.computed_root_published_root") : t("reserve.the_computed_root_is_not_the")}
          </p>
          <p className="text-xs text-muted">
            {tx("reserve.no_server_answer_was_trusted", { choice: result.steps.length === 0
              ? t("reserve.this_tree_has_a_single_leaf")
              : t("reserve.hashed_in_your_browser_2", { length: result.steps.length, choice: result.steps.length === 1 ? t("reserve.level_word") : t("reserve.levels_word"), choice2: result.shapeMatches ? t("reserve.along_the_exact_path_your_leaf") : "" }) })}
          </p>
        </div>
      </div>
    </div>
  );
}
