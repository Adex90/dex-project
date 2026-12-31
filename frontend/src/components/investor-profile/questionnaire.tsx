"use client";

import { Check } from "lucide-react";

import { cx } from "@/components/ui/primitives";
import { QUESTIONS, type DraftAnswers, type QuestionKey } from "@/lib/investor-profile";

/*
 * The five questions, one fieldset each, as a numbered terminal sheet:
 * "01 · Time horizon", the question, and its four answers as square tiles.
 * The tiles are native radio inputs (arrow keys move within a question, one
 * Tab stop per question); the chosen one turns gold. No points are shown:
 * the result panel previews the profile they add up to.
 */

export function Questionnaire({
  draft,
  disabled,
  onAnswer,
}: {
  draft: DraftAnswers;
  disabled: boolean;
  onAnswer: (key: QuestionKey, value: string) => void;
}) {
  return (
    <ol className="divide-y divide-border">
      {QUESTIONS.map((q, index) => {
        const number = String(index + 1).padStart(2, "0");
        const chosen = draft[q.key];
        return (
          <li key={q.key} className="px-4 py-5 sm:px-5">
            <fieldset data-testid="profile-question" data-key={q.key} disabled={disabled} className="min-w-0">
              <legend className="w-full">
                <span className="flex items-baseline gap-2">
                  <span className="font-mono text-xs font-semibold text-synthetic-yellow tabular-nums">{number}</span>
                  <span className="text-[11px] font-semibold tracking-[0.2em] text-muted uppercase">{q.title}</span>
                  {chosen !== undefined ? (
                    <Check className="ml-auto size-4 text-synthetic-yellow" aria-label="Answered" />
                  ) : null}
                </span>
                <span className="mt-1.5 block text-sm font-semibold text-ink">{q.prompt}</span>
              </legend>
              <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
                {q.options.map((o) => {
                  const selected = chosen === o.value;
                  return (
                    <label
                      key={o.value}
                      className={cx(
                        "group relative flex min-h-11 cursor-pointer items-center gap-3 border px-3 py-2.5 text-sm transition-colors",
                        "has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-synthetic-yellow",
                        "has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60",
                        selected
                          ? "border-synthetic-yellow bg-synthetic-yellow/10 text-ink"
                          : "border-border bg-bg text-ink-2 hover:border-border-strong hover:text-ink",
                      )}
                    >
                      <input
                        type="radio"
                        name={`profile-${q.key}`}
                        value={o.value}
                        checked={selected}
                        onChange={() => onAnswer(q.key, o.value)}
                        className="peer sr-only"
                        data-testid="profile-option"
                      />
                      {/* A square marker: empty, or filled gold when chosen. */}
                      <span
                        aria-hidden
                        className={cx(
                          "grid size-4 shrink-0 place-items-center border",
                          selected ? "border-synthetic-yellow bg-synthetic-yellow" : "border-border-strong",
                        )}
                      >
                        {selected ? <span className="size-1.5 bg-action-ink" /> : null}
                      </span>
                      <span className={cx("min-w-0", selected ? "font-semibold" : "font-medium")}>{o.label}</span>
                    </label>
                  );
                })}
              </div>
            </fieldset>
          </li>
        );
      })}
    </ol>
  );
}
