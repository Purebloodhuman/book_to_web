'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

/**
 * Convert one chapter again.
 *
 * Worth doing when the model misread a page it could have read correctly — a
 * dropped vocabulary item, a garbled question. It cannot help when the PDF text
 * itself came out mangled, since the same input yields the same output; editing
 * the content is the repair for that.
 *
 * Answers already submitted for this chapter survive: they are re-attached to
 * the rewritten questions by position.
 */
export function ReconvertButton({ chapterId }: { chapterId: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [model, setModel] = useState('');
  const [models, setModels] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reveal = async () => {
    setOpen(true);
    try {
      const res = await fetch('/api/llm/models');
      const data = await res.json();
      if (res.ok) setModels(data.models ?? []);
    } catch {
      // The picker is optional; the configured chain is used when it is empty.
    }
  };

  const run = async () => {
    setBusy(true);
    setError(null);
    setResult(null);

    try {
      const res = await fetch(`/api/chapters/${chapterId}/reconvert`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(model ? { model } : {}),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? 'Could not convert the chapter again');

      setResult(
        `Rebuilt: ${data.sections} sections, ${data.questions} questions` +
          (data.attemptsKept > 0 ? `, ${data.attemptsKept} of your answers kept` : ''),
      );
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not convert the chapter again');
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => void reveal()}
        className="text-xs text-muted underline underline-offset-2 transition-colors hover:text-ink"
      >
        Convert this chapter again
      </button>
    );
  }

  return (
    <div className="rounded-lg border border-rule bg-surface p-4">
      <p className="text-sm font-medium text-ink">Convert this chapter again</p>
      <p className="mt-1 text-xs leading-relaxed text-muted">
        Re-reads these pages and replaces the chapter&apos;s text, vocabulary and
        exercises. Useful when the model misread a page — not when the extracted
        text itself is wrong, since it would read the same text again. Answers you
        have already submitted are kept.
      </p>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <select
          value={model}
          onChange={(e) => setModel(e.target.value)}
          className="rounded-lg border border-rule bg-paper px-2.5 py-1.5 text-xs text-ink"
        >
          <option value="">Configured model</option>
          {models.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </select>

        <button
          type="button"
          onClick={() => void run()}
          disabled={busy}
          className="rounded-lg bg-ink px-3.5 py-1.5 text-xs font-medium text-paper disabled:opacity-40"
        >
          {busy ? 'Converting…' : 'Convert again'}
        </button>
        <button
          type="button"
          onClick={() => setOpen(false)}
          className="text-xs text-muted hover:text-ink"
        >
          Cancel
        </button>
      </div>

      {result && <p className="mt-2.5 text-xs text-ok">{result}</p>}
      {error && <p className="mt-2.5 text-xs text-bad">{error}</p>}
    </div>
  );
}
