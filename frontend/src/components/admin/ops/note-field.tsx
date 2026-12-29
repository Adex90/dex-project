"use client";

import { useEffect, useState } from "react";

import { ClientTextField } from "@/components/admin/ops/parts";
import { cx } from "@/components/ui/primitives";
import { api } from "@/lib/api/endpoints";
import { checkClientText } from "@/lib/operations";
import type { NotaParaCliente, PlantillaNota } from "@/types/operations";

/** What the operator chose: an approved text, or their own words. */
export interface NoteDraft {
  plantilla: PlantillaNota | null;
  text: string;
}

export const EMPTY_NOTE: NoteDraft = { plantilla: null, text: "" };

/** The note as the API takes it; null while it cannot be sent. */
export function noteBody(note: NoteDraft): NotaParaCliente | null {
  if (note.plantilla) return { plantilla: note.plantilla.codigo };
  return checkClientText(note.text).ok ? { nota: note.text.trim() } : null;
}

export function noteText(note: NoteDraft): string {
  return note.plantilla?.texto ?? note.text.trim();
}

/** The texts compliance approved; empty until they load, or when there is none. */
export function useNoteTemplates(token: string): PlantillaNota[] {
  const [templates, setTemplates] = useState<PlantillaNota[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    // Without them the operator still writes the note, and another one approves it.
    api.opsNoteTemplates(token, controller.signal).then(setTemplates, () => undefined);
    return () => controller.abort();
  }, [token]);
  return templates;
}

/**
 * The note a client reads (migration 0040): a text compliance approved, which
 * goes out at once, or the operator's own words, which another operator
 * approves first.
 */
export function NoteField({
  id,
  templates,
  note,
  onChange,
  suggestions,
  testId,
}: {
  id: string;
  templates: readonly PlantillaNota[];
  note: NoteDraft;
  onChange: (note: NoteDraft) => void;
  suggestions?: readonly { label: string; text: string }[];
  testId: string;
}) {
  const option = (selected: boolean) =>
    cx(
      "block w-full border px-3 py-2 text-left text-xs transition",
      "focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none",
      selected ? "border-accent bg-surface-2 text-ink" : "border-border text-ink-2 hover:border-accent/60",
    );
  return (
    <div className="space-y-3">
      {templates.length > 0 ? (
        <div role="group" aria-label="Texts approved by compliance" className="space-y-1.5">
          <p className="text-xs font-medium text-ink-2">Approved texts</p>
          {templates.map((t) => (
            <button
              key={t.codigo}
              type="button"
              aria-pressed={note.plantilla?.codigo === t.codigo}
              className={option(note.plantilla?.codigo === t.codigo)}
              onClick={() => onChange({ ...note, plantilla: t })}
              data-testid={`${testId}-template`}
            >
              {t.texto}
            </button>
          ))}
          <button
            type="button"
            aria-pressed={note.plantilla === null}
            className={option(note.plantilla === null)}
            onClick={() => onChange({ ...note, plantilla: null })}
          >
            Write another note (a second operator approves it)
          </button>
        </div>
      ) : null}
      {note.plantilla === null ? (
        <>
          <ClientTextField
            id={id}
            label="Note the client reads"
            value={note.text}
            onChange={(text) => onChange({ plantilla: null, text })}
            templates={suggestions}
            placeholder="What you found and what happens next."
            testId={testId}
          />
          <p className="text-xs text-muted">
            Another operator approves your note before the client reads it. Until then this case stays as it is.
          </p>
        </>
      ) : null}
    </div>
  );
}
