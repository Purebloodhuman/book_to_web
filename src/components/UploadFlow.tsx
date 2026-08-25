'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';

type Phase = 'idle' | 'uploading' | 'working' | 'paused' | 'ready' | 'error' | 'quota';

interface KeyPool {
  provider: string;
  total: number;
  available: number;
  nextAvailableAt: number | null;
}

interface QuotaInfo {
  provider: string;
  model: string;
  keysTried: number;
  retryAt: number | null;
  pools: KeyPool[];
}

interface ImportedChapter {
  id: string;
  label: string | null;
  title: string;
}

interface StepResponse {
  status: string;
  cursor: number;
  total: number;
  message: string;
  done: boolean;
  error?: string;
  imported?: ImportedChapter[];
  skipped?: string[];
  remainingSkipped?: number;
  quota?: QuotaInfo;
}

const MAX_MB = 60;

/**
 * Drives an import from the browser, a batch at a time.
 *
 * A long book is hundreds of model calls, so waiting for the whole thing before
 * showing anything is the wrong trade: the reader is usable as soon as the
 * first few chapters land. The preparation steps (reading the PDF, working out
 * the chapter list) run straight through because there is nothing to look at
 * yet, then each batch of chapters stops and hands control back — read what
 * arrived, import more, or leave and resume later.
 */
export function UploadFlow({ resumeBookId }: { resumeBookId: string | null }) {
  const router = useRouter();

  const [bookId, setBookId] = useState<string | null>(resumeBookId);
  const [phase, setPhase] = useState<Phase>(resumeBookId ? 'working' : 'idle');
  const [status, setStatus] = useState('Picking up where the import left off…');
  const [cursor, setCursor] = useState(0);
  const [total, setTotal] = useState(0);
  const [chapters, setChapters] = useState<ImportedChapter[]>([]);
  const [skipped, setSkipped] = useState<string[]>([]);
  const [missing, setMissing] = useState<ImportedChapter[]>([]);
  const [quota, setQuota] = useState<QuotaInfo | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [chosenModel, setChosenModel] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [elapsed, setElapsed] = useState(0);

  // Guards against a second loop when React re-runs the effect, and lets
  // "import everything" be stopped from the UI.
  const running = useRef(false);
  const stopRequested = useRef(false);

  const loadModels = useCallback(async () => {
    try {
      const res = await fetch('/api/llm/models');
      const data = await res.json();
      if (res.ok) {
        setModels(data.models ?? []);
        setChosenModel((current) => current || data.current?.ingest || '');
      }
    } catch {
      // The picker simply stays empty; adding keys is still an option.
    }
  }, []);

  const runOneStep = useCallback(
    async (id: string, mode: 'next' | 'retry', model?: string): Promise<StepResponse> => {
    const res = await fetch('/api/ingest/step', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bookId: id, mode, ...(model ? { model } : {}) }),
    });

    const data: StepResponse = await res.json().catch(() => ({
      status: 'failed',
      cursor: 0,
      total: 0,
      message: `The server returned ${res.status} with no details.`,
      done: true,
    }));

    if (!res.ok || data.status === 'failed') {
      throw new Error(data.error ?? data.message ?? 'Import failed');
    }
    return data;
    },
    [],
  );

  /**
   * Advance the import. `mode` decides where it stops: after the next batch of
   * chapters, or only when the book is finished.
   */
  const advance = useCallback(
    async (id: string, mode: 'batch' | 'all' | 'retry', model?: string) => {
      if (running.current) return;
      running.current = true;
      stopRequested.current = false;
      setPhase('working');
      setError(null);
      setElapsed(0);
      setQuota(null);

      let first = true;

      try {
        for (;;) {
          // The chosen model only needs sending once; the job remembers it.
          const data = await runOneStep(
            id,
            mode === 'retry' ? 'retry' : 'next',
            first ? model : undefined,
          );
          first = false;

          // Out of allowance: stop and ask rather than burning further calls.
          if (data.status === 'quota' && data.quota) {
            setQuota(data.quota);
            setStatus(data.message);
            setPhase('quota');
            void loadModels();
            return;
          }

          setStatus(data.message);
          setCursor(data.cursor);
          setTotal(data.total);

          // A retry pass reports the definitive remaining failures, so it
          // replaces the list rather than adding to it.
          if (mode === 'retry') {
            setSkipped(data.skipped ?? []);
          } else if (data.skipped?.length) {
            setSkipped((prev) => [...prev, ...data.skipped!]);
          }

          if (data.imported?.length) {
            const recovered = new Set(data.imported.map((c) => c.id));
            setMissing((prev) => prev.filter((c) => !recovered.has(c.id)));
          }

          const arrived = data.imported ?? [];
          if (arrived.length > 0) {
            setChapters((prev) => {
              const seen = new Set(prev.map((c) => c.id));
              return [...prev, ...arrived.filter((c) => !seen.has(c.id))];
            });
          }

          if (data.done) {
            setPhase('ready');
            router.refresh();
            return;
          }

          if (mode === 'retry') {
            setPhase('paused');
            router.refresh();
            return;
          }

          // Preparation steps produce no chapters; there is nothing to review,
          // so keep going without stopping.
          if (arrived.length === 0) continue;

          if (mode === 'batch' || stopRequested.current) {
            setPhase('paused');
            router.refresh();
            return;
          }
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Import failed');
        setPhase('error');
      } finally {
        running.current = false;
      }
    },
    [router, runOneStep, loadModels],
  );

  // Resuming shows where the import stands and waits for a decision. It must
  // not start a batch on its own: a batch can take minutes, and auto-starting
  // one leaves the page looking hung while hiding the chapters already done.
  useEffect(() => {
    if (!resumeBookId) return;
    let cancelled = false;

    const load = async () => {
      try {
        const res = await fetch(`/api/ingest/status?bookId=${resumeBookId}`);
        const data = await res.json();
        if (cancelled) return;
        if (!res.ok) throw new Error(data.error ?? 'Could not read the import status');

        setCursor(data.cursor);
        setTotal(data.total);
        setChapters(data.imported ?? []);
        setSkipped(data.skipped ?? []);
        setMissing(data.missing ?? []);

        const finished = data.status === 'ready';
        setPhase(finished ? 'ready' : 'paused');
        setStatus(
          finished
            ? 'Your book is fully imported.'
            : data.total > 0
              ? `${data.imported?.length ?? 0} of ${data.total} chapters imported so far.`
              : 'This book has not been processed yet.',
        );
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'Could not read the import status');
        setPhase('error');
      }
    };

    const id = setTimeout(() => void load(), 0);
    return () => {
      cancelled = true;
      clearTimeout(id);
    };
  }, [resumeBookId]);

  // One batch is a single request that can run for minutes on a rate-limited
  // free tier. Counting up gives the page a pulse so a slow batch reads as
  // "working" rather than "hung".
  useEffect(() => {
    if (phase !== 'working') return;
    const timer = setInterval(() => setElapsed((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [phase]);

  /** Restore a book someone already converted, rather than converting again. */
  const onBundle = async (file: File) => {
    setPhase('uploading');
    setStatus('Uploading the backup…');

    try {
      const supabase = createClient();
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) throw new Error('Your session expired. Sign in again.');

      const path = `${user.id}/${crypto.randomUUID()}.bookshelf.json`;
      const { error: uploadError } = await supabase.storage
        .from('books')
        .upload(path, file, { contentType: 'application/json', upsert: false });
      if (uploadError) throw new Error(uploadError.message);

      setStatus('Restoring the book…');
      const res = await fetch('/api/books/import', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ storagePath: path }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? 'Could not restore the backup');

      setPhase('ready');
      setStatus(`Restored "${data.title}" — ${data.chapters} chapters, ready to read.`);
      setBookId(data.bookId);
      router.refresh();
      setTimeout(() => router.push(`/books/${data.bookId}`), 900);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not restore the backup');
      setPhase('error');
    }
  };

  const onFile = async (file: File) => {
    setError(null);

    // A backup skips conversion entirely: the work was already paid for.
    if (file.name.toLowerCase().endsWith('.json')) {
      await onBundle(file);
      return;
    }

    if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
      setError('Please choose a PDF, or a .bookshelf.json backup.');
      return;
    }
    if (file.size > MAX_MB * 1024 * 1024) {
      setError(
        `That file is ${(file.size / 1024 / 1024).toFixed(0)} MB — the limit is ${MAX_MB} MB.`,
      );
      return;
    }

    setPhase('uploading');
    setStatus('Uploading…');

    try {
      const supabase = createClient();
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) throw new Error('Your session expired. Sign in again.');

      const path = `${user.id}/${crypto.randomUUID()}.pdf`;
      const { error: uploadError } = await supabase.storage
        .from('books')
        .upload(path, file, { contentType: 'application/pdf', upsert: false });
      if (uploadError) throw new Error(uploadError.message);

      const res = await fetch('/api/books', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: file.name.replace(/\.pdf$/i, ''),
          storagePath: path,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? 'Could not register the book');

      setBookId(data.bookId);
      setStatus('Reading the PDF…');
      await advance(data.bookId, 'batch');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed');
      setPhase('error');
    }
  };

  if (phase === 'idle' || (phase === 'error' && !bookId)) {
    return (
      <div className="space-y-4">
        <DropZone onFile={onFile} />
        {error && <ErrorNote message={error} />}
      </div>
    );
  }

  const remaining = Math.max(total - cursor, 0);
  const pct = total > 0 ? Math.round((cursor / total) * 100) : null;
  const busy = phase === 'working' || phase === 'uploading';

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-rule bg-surface p-6">
        <div className="flex items-center gap-3">
          {busy && (
            <span
              className="size-4 shrink-0 animate-spin rounded-full border-2 border-rule border-t-accent"
              aria-hidden
            />
          )}
          <p className="text-sm font-medium text-ink">
            {phase === 'ready' ? 'Your book is fully imported.' : status}
          </p>
          {phase === 'working' && elapsed > 5 && (
            <span className="ml-auto shrink-0 font-mono text-xs text-faint">
              {Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, '0')}
            </span>
          )}
        </div>

        {phase === 'working' && elapsed > 45 && (
          <p className="mt-3 text-xs leading-relaxed text-muted">
            Still going. A batch waits out the model&apos;s rate limits, so on a free
            tier several minutes is normal — nothing is stuck, and finished
            chapters are saved as they land.
          </p>
        )}

        {pct !== null && (
          <>
            <div className="mt-4 h-1.5 overflow-hidden rounded-full bg-sunken">
              <div
                className="h-full rounded-full bg-accent transition-[width] duration-500"
                style={{ width: `${pct}%` }}
              />
            </div>
            <p className="mt-2 text-xs text-faint">
              {cursor} of {total} chapters
              {remaining > 0 && ` · ${remaining} to go`}
            </p>
          </>
        )}

        {(phase === 'paused' || phase === 'ready' || phase === 'error') && bookId && (
          <div className="mt-5 flex flex-wrap gap-2">
            {chapters.length > 0 && (
              <Link
                href={`/books/${bookId}`}
                className="rounded-lg bg-ink px-4 py-2 text-sm font-medium text-paper"
              >
                Read what&apos;s imported
              </Link>
            )}
            {remaining > 0 && phase !== 'ready' && (
              <>
                <button
                  type="button"
                  onClick={() => void advance(bookId, 'batch')}
                  className="rounded-lg border border-rule px-4 py-2 text-sm font-medium text-ink transition-colors hover:border-rule-strong"
                >
                  Import next batch
                </button>
                <button
                  type="button"
                  onClick={() => void advance(bookId, 'all')}
                  className="rounded-lg border border-rule px-4 py-2 text-sm text-muted transition-colors hover:border-rule-strong hover:text-ink"
                >
                  Import all {remaining} remaining
                </button>
              </>
            )}
          </div>
        )}

        {phase === 'working' && total > 0 && (
          <button
            type="button"
            onClick={() => {
              stopRequested.current = true;
            }}
            className="mt-5 text-xs text-muted underline underline-offset-2 hover:text-ink"
          >
            Pause after this batch
          </button>
        )}

        <p className="mt-4 text-xs leading-relaxed text-faint">
          {phase === 'paused'
            ? 'Nothing is running. You can leave this page — the import resumes from here whenever you come back.'
            : phase === 'ready'
              ? 'Every chapter is in.'
              : 'Keep this tab open while a batch is running.'}
        </p>
      </div>

      {error && <ErrorNote message={error} />}

      {chapters.length > 0 && bookId && (
        <div className="rounded-xl border border-rule bg-surface">
          <h2 className="border-b border-rule px-5 py-3 font-sans text-xs font-semibold tracking-wider text-faint uppercase">
            Ready to read · {chapters.length}
          </h2>
          <ul className="divide-y divide-rule">
            {chapters.map((chapter) => (
              <li key={chapter.id}>
                <Link
                  href={`/books/${bookId}/chapters/${chapter.id}`}
                  className="flex items-center gap-3 px-5 py-2.5 transition-colors hover:bg-sunken"
                >
                  <span className="w-7 shrink-0 text-right font-mono text-xs text-faint">
                    {chapter.label ?? '–'}
                  </span>
                  <span className="truncate font-serif text-[0.95rem] text-ink">
                    {chapter.title}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}

      {phase === 'quota' && quota && bookId && (
        <div className="rounded-xl border border-warn/40 bg-warn-soft/60 p-5">
          <p className="mb-1 text-xs font-semibold tracking-wide text-warn uppercase">
            Out of quota
          </p>
          {quota.keysTried === 0 ? (
            <p className="text-sm leading-relaxed text-ink">
              This book cannot be imported until you add an API key. Bookshelf
              runs on your own provider account.
            </p>
          ) : (
          <p className="text-sm leading-relaxed text-ink">
            All {quota.keysTried} {quota.provider} key
            {quota.keysTried > 1 ? 's have' : ' has'} hit their limit on{' '}
            <span className="font-mono text-[0.85em]">{quota.model}</span>.
            {quota.retryAt && (
              <> Quota should return around {new Date(quota.retryAt).toLocaleTimeString()}.</>
            )}
          </p>
          )}

          {quota.pools.length > 0 && (
            <ul className="mt-3 space-y-0.5 text-xs text-muted">
              {quota.pools.map((pool) => (
                <li key={pool.provider}>
                  {pool.provider}: {pool.available} of {pool.total} key
                  {pool.total > 1 ? 's' : ''} usable
                </li>
              ))}
            </ul>
          )}

          <div className="mt-4 border-t border-warn/25 pt-4">
            <p className="mb-2 text-sm font-medium text-ink">
              Carry on with a different model
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={chosenModel}
                onChange={(e) => setChosenModel(e.target.value)}
                className="rounded-lg border border-rule bg-surface px-3 py-1.5 text-sm text-ink"
              >
                {models.length === 0 && <option value="">Loading models…</option>}
                {models.map((model) => (
                  <option key={model} value={model}>
                    {model}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={!chosenModel}
                onClick={() => void advance(bookId, 'batch', chosenModel)}
                className="rounded-lg bg-ink px-4 py-1.5 text-sm font-medium text-paper disabled:opacity-40"
              >
                Switch and continue
              </button>
            </div>
            <p className="mt-2 text-xs leading-relaxed text-muted">
              Each model has its own allowance, so moving to one you have not
              used today usually keeps the import going. The choice is
              remembered for the rest of this book.
            </p>
          </div>

          <div className="mt-4 border-t border-warn/25 pt-4">
            <p className="mb-1 text-sm font-medium text-ink">Or add more keys</p>
            <p className="text-xs leading-relaxed text-muted">
              Allowances are counted per key, so adding a second or third key
              multiplies your daily total, and the pool moves to the next key
              the moment one is refused.
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <Link
                href="/settings/keys"
                className="rounded-lg border border-rule px-4 py-1.5 text-sm text-ink transition-colors hover:border-rule-strong"
              >
                Manage API keys
              </Link>
              <button
                type="button"
                onClick={() => void advance(bookId, 'batch')}
                className="rounded-lg border border-rule px-4 py-1.5 text-sm text-muted transition-colors hover:border-rule-strong hover:text-ink"
              >
                I&apos;ve added keys — try again
              </button>
            </div>
          </div>
        </div>
      )}

      {(missing.length > 0 || skipped.length > 0) && bookId && (
        <div className="rounded-xl border border-warn/30 bg-warn-soft/50 px-5 py-4">
          <p className="mb-2 text-xs font-semibold tracking-wide text-warn uppercase">
            {missing.length > 0
              ? `${missing.length} chapter${missing.length > 1 ? 's were' : ' was'} skipped`
              : 'Some chapters could not be read'}
          </p>

          {missing.length > 0 && (
            <ul className="mb-3 space-y-0.5">
              {missing.slice(0, 8).map((chapter) => (
                <li key={chapter.id} className="flex gap-2 text-sm text-ink">
                  <span className="w-6 shrink-0 text-right font-mono text-xs text-faint">
                    {chapter.label ?? '–'}
                  </span>
                  <span className="truncate font-serif">{chapter.title}</span>
                </li>
              ))}
              {missing.length > 8 && (
                <li className="pl-8 text-xs text-faint">
                  and {missing.length - 8} more
                </li>
              )}
            </ul>
          )}

          {skipped.length > 0 && (
            <ul className="mb-3 space-y-1 text-xs leading-relaxed text-muted">
              {skipped.slice(0, 5).map((reason, i) => (
                <li key={i}>{reason}</li>
              ))}
            </ul>
          )}

          {missing.length > 0 && (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => void advance(bookId, 'retry')}
                className="rounded-lg bg-ink px-3.5 py-1.5 text-xs font-medium text-paper transition-opacity disabled:opacity-40"
              >
                Retry skipped chapters
              </button>
              <p className="mt-2 text-xs leading-relaxed text-muted">
                Most of these fail for passing reasons — a dropped connection, a
                rate limit that outlasted its retries — and succeed on a second
                run. Retried in batches of the same size, newest failures first.
              </p>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function ErrorNote({ message }: { message: string }) {
  return (
    <p className="rounded-lg bg-bad-soft px-4 py-3 text-sm leading-relaxed text-bad">
      {message}
    </p>
  );
}

function DropZone({ onFile }: { onFile: (file: File) => void }) {
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        const file = e.dataTransfer.files?.[0];
        if (file) onFile(file);
      }}
      className={`rounded-xl border-2 border-dashed px-6 py-12 text-center transition-colors ${
        over ? 'border-accent bg-accent-soft' : 'border-rule bg-surface'
      }`}
    >
      <p className="text-sm text-muted">Drop a PDF or a backup here</p>
      <p className="my-2 text-xs text-faint">or</p>
      <button
        type="button"
        onClick={() => input.current?.click()}
        className="rounded-lg bg-ink px-4 py-2 text-sm font-medium text-paper"
      >
        Choose a file
      </button>
      <input
        ref={input}
        type="file"
        accept="application/pdf,.pdf,application/json,.json"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) onFile(file);
          e.target.value = '';
        }}
      />
      <p className="mt-4 text-xs leading-relaxed text-faint">
        A PDF with selectable text (up to {MAX_MB} MB) to convert, or a
        <span className="font-mono"> .bookshelf.json </span>
        backup to restore instantly without using any API quota.
      </p>
    </div>
  );
}
