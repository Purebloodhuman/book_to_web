'use client';

import { useState, type ReactNode } from 'react';

export type ContentType = 'section' | 'vocab' | 'exercise' | 'question';

/** Send one field change and report whether it stuck. */
async function patchContent(
  type: ContentType,
  id: string,
  fields: Record<string, unknown>,
): Promise<void> {
  const res = await fetch('/api/content', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type, id, fields }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? 'Could not save the change');
}

interface FieldProps {
  type: ContentType;
  id: string;
  field: string;
  value: string;
  /** What to show when not editing. Defaults to the raw value. */
  display?: ReactNode;
  multiline?: boolean;
  canEdit: boolean;
  label?: string;
  className?: string;
}

/**
 * One correctable piece of converted text.
 *
 * Converted content is a model's reading of a page, so some of it will be
 * wrong in ways no amount of re-running fixes — a mangled column, a definition
 * attached to the wrong word. Rather than a separate admin surface, each piece
 * is editable where it is read, so a mistake can be corrected at the moment it
 * is noticed.
 */
export function EditableField({
  type,
  id,
  field,
  value,
  display,
  multiline = false,
  canEdit,
  label,
  className,
}: FieldProps) {
  const [current, setCurrent] = useState(value);
  const [draft, setDraft] = useState(value);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!canEdit) return <>{display ?? current}</>;

  const save = async () => {
    if (draft === current) {
      setEditing(false);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await patchContent(type, id, { [field]: draft });
      setCurrent(draft);
      setEditing(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save');
    } finally {
      setSaving(false);
    }
  };

  if (!editing) {
    return (
      <span className={`group/edit relative ${className ?? ''}`}>
        {display ?? current}
        <button
          type="button"
          onClick={() => {
            setDraft(current);
            setEditing(true);
          }}
          title={label ? `Edit ${label}` : 'Edit'}
          className="ml-1 align-middle text-[0.7em] text-faint opacity-0 transition-opacity group-hover/edit:opacity-100 focus:opacity-100"
        >
          ✎
        </button>
      </span>
    );
  }

  const Input = multiline ? 'textarea' : 'input';

  return (
    <span className="block">
      <Input
        autoFocus
        value={draft}
        onChange={(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
          setDraft(e.target.value)
        }
        rows={multiline ? Math.min(draft.split('\n').length + 2, 20) : undefined}
        onKeyDown={(e: React.KeyboardEvent) => {
          if (e.key === 'Escape') setEditing(false);
          // Enter saves a one-liner; long text needs the button so line breaks
          // remain possible.
          if (e.key === 'Enter' && !multiline) {
            e.preventDefault();
            void save();
          }
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void save();
          }
        }}
        className="w-full rounded-lg border border-accent bg-paper px-2 py-1.5 font-sans text-sm text-ink focus:outline-none"
      />
      <span className="mt-1.5 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => void save()}
          disabled={saving}
          className="rounded bg-ink px-2.5 py-1 text-xs font-medium text-paper disabled:opacity-40"
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
        <button
          type="button"
          onClick={() => setEditing(false)}
          className="text-xs text-muted hover:text-ink"
        >
          Cancel
        </button>
        {error && <span className="text-xs text-bad">{error}</span>}
      </span>
    </span>
  );
}

/**
 * The list of answers a question accepts.
 *
 * Held as a list rather than free text because grading treats the first entry
 * as canonical and the rest as equally acceptable, so the boundaries between
 * them carry meaning that a comma-separated string would lose.
 */
export function AnswerKeyEditor({
  questionId,
  value,
  canEdit,
}: {
  questionId: string;
  value: string[];
  canEdit: boolean;
}) {
  const [keys, setKeys] = useState<string[]>(value);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value.join('\n'));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!canEdit) return null;

  const save = async () => {
    setSaving(true);
    setError(null);
    const next = draft
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);

    try {
      await patchContent('question', questionId, { answer_key: next });
      setKeys(next);
      setEditing(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save');
    } finally {
      setSaving(false);
    }
  };

  if (!editing) {
    return (
      <p className="mt-1.5 text-xs text-faint">
        <span className="font-medium">Answer key: </span>
        {keys.length > 0 ? keys.join(' · ') : <em>none</em>}
        <button
          type="button"
          onClick={() => {
            setDraft(keys.join('\n'));
            setEditing(true);
          }}
          className="ml-1.5 underline underline-offset-2 hover:text-ink"
        >
          edit
        </button>
      </p>
    );
  }

  return (
    <div className="mt-2">
      <textarea
        autoFocus
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        rows={Math.min(draft.split('\n').length + 1, 8)}
        className="w-full rounded-lg border border-accent bg-paper px-2 py-1.5 font-serif text-sm text-ink focus:outline-none"
      />
      <p className="mt-1 text-xs text-faint">
        One accepted answer per line. The first is the model answer shown to the
        learner.
      </p>
      <div className="mt-1.5 flex items-center gap-2">
        <button
          type="button"
          onClick={() => void save()}
          disabled={saving}
          className="rounded bg-ink px-2.5 py-1 text-xs font-medium text-paper disabled:opacity-40"
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
        <button
          type="button"
          onClick={() => setEditing(false)}
          className="text-xs text-muted hover:text-ink"
        >
          Cancel
        </button>
        {error && <span className="text-xs text-bad">{error}</span>}
      </div>
    </div>
  );
}
