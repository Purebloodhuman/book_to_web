'use client';

import { useCallback, useEffect, useState } from 'react';

interface KeyRecord {
  id: string;
  provider: 'gemini' | 'openrouter';
  label: string | null;
  hint: string;
  disabled: boolean;
  exhaustedUntil: string | null;
  lastUsedAt: string | null;
  lastError: string | null;
  createdAt: string;
}

const PROVIDERS = [
  {
    id: 'gemini' as const,
    name: 'Google Gemini',
    where: 'aistudio.google.com/apikey',
    href: 'https://aistudio.google.com/apikey',
  },
  {
    id: 'openrouter' as const,
    name: 'OpenRouter',
    where: 'openrouter.ai/keys',
    href: 'https://openrouter.ai/keys',
  },
];

/**
 * Add and remove your own provider keys.
 *
 * A saved key is never shown again — the server has no endpoint that returns
 * one — so the list identifies each by its last four characters.
 */
export function KeyManager() {
  const [keys, setKeys] = useState<KeyRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [provider, setProvider] = useState<'gemini' | 'openrouter'>('gemini');
  const [value, setValue] = useState('');
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [encryptionReady, setEncryptionReady] = useState(true);
  // Cooldowns expire with the clock, so "is this key cooling?" cannot be
  // computed during render. Tick it instead, which also refreshes the badge
  // when a cooldown lapses while the page is open.
  const [now, setNow] = useState(0);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/keys');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? 'Could not load your keys');
      setKeys(data.keys ?? []);
      setEncryptionReady(data.encryptionReady !== false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load your keys');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const id = setTimeout(() => void load(), 0);
    return () => clearTimeout(id);
  }, [load]);

  useEffect(() => {
    // Seeded on a timer rather than synchronously, so the first render stays
    // deterministic and matches what the server produced.
    const seed = setTimeout(() => setNow(Date.now()), 0);
    const tick = setInterval(() => setNow(Date.now()), 30_000);
    return () => {
      clearTimeout(seed);
      clearInterval(tick);
    };
  }, []);

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!value.trim() || busy) return;

    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider, key: value.trim(), label: label.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? 'Could not save the key');

      setValue('');
      setLabel('');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the key');
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    setBusy(true);
    try {
      await fetch(`/api/keys?id=${id}`, { method: 'DELETE' });
      await load();
    } finally {
      setBusy(false);
    }
  };

  const revive = async () => {
    setBusy(true);
    try {
      const res = await fetch('/api/keys', { method: 'PATCH' });
      const data = await res.json();
      if (res.ok) setKeys(data.keys ?? []);
    } finally {
      setBusy(false);
    }
  };

  const cooling = keys.filter(
    (k) => k.exhaustedUntil && new Date(k.exhaustedUntil).getTime() > now,
  );

  return (
    <div className="space-y-6">
      {!encryptionReady && (
        <p className="rounded-lg bg-bad-soft px-4 py-3 text-sm leading-relaxed text-bad">
          This server has no <span className="font-mono">APP_ENCRYPTION_KEY</span>, so
          keys cannot be stored securely. Set one before adding a key.
        </p>
      )}

      <section className="rounded-xl border border-rule bg-surface p-5">
        <h2 className="mb-1 font-serif text-lg font-semibold text-ink">Add a key</h2>
        <p className="mb-4 text-sm leading-relaxed text-muted">
          Your keys are yours: they are encrypted before storage, never shown again,
          and only ever used for your own books and answers. Add several and they are
          pooled — allowances are counted per key, so four keys give four times the
          daily total.
        </p>

        <form onSubmit={add} className="space-y-3">
          <div className="flex flex-wrap gap-2">
            {PROVIDERS.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => setProvider(p.id)}
                className={`rounded-lg border px-3 py-1.5 text-sm transition-colors ${
                  provider === p.id
                    ? 'border-accent bg-accent-soft text-accent'
                    : 'border-rule text-muted hover:border-rule-strong hover:text-ink'
                }`}
              >
                {p.name}
              </button>
            ))}
          </div>

          <label className="block">
            <span className="mb-1.5 block text-sm font-medium text-ink">API key</span>
            <input
              type="password"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              placeholder={provider === 'gemini' ? 'AIza…' : 'sk-or-…'}
              className="w-full rounded-lg border border-rule bg-paper px-3 py-2 font-mono text-sm text-ink placeholder:text-faint focus:border-accent focus:ring-1 focus:ring-accent focus:outline-none"
            />
          </label>

          <label className="block">
            <span className="mb-1.5 block text-sm font-medium text-ink">
              Label <span className="font-normal text-faint">(optional)</span>
            </span>
            <input
              type="text"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="personal, work, spare…"
              className="w-full rounded-lg border border-rule bg-paper px-3 py-2 text-sm text-ink placeholder:text-faint focus:border-accent focus:ring-1 focus:ring-accent focus:outline-none"
            />
          </label>

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="submit"
              disabled={busy || !value.trim() || !encryptionReady}
              className="rounded-lg bg-ink px-4 py-2 text-sm font-medium text-paper transition-opacity disabled:opacity-40"
            >
              {busy ? 'Saving…' : 'Save key'}
            </button>
            <a
              href={PROVIDERS.find((p) => p.id === provider)!.href}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs text-accent underline underline-offset-2"
            >
              Get a key from {PROVIDERS.find((p) => p.id === provider)!.where}
            </a>
          </div>

          {error && (
            <p className="rounded-lg bg-bad-soft px-3 py-2 text-sm text-bad">{error}</p>
          )}
        </form>
      </section>

      <section className="overflow-hidden rounded-xl border border-rule bg-surface">
        <div className="flex items-center justify-between border-b border-rule px-5 py-3">
          <h2 className="font-sans text-xs font-semibold tracking-wider text-faint uppercase">
            Your keys · {keys.length}
          </h2>
          {cooling.length > 0 && (
            <button
              type="button"
              onClick={() => void revive()}
              disabled={busy}
              className="text-xs text-accent underline underline-offset-2 disabled:opacity-40"
            >
              Retry {cooling.length} cooling key{cooling.length > 1 ? 's' : ''}
            </button>
          )}
        </div>

        {loading ? (
          <p className="px-5 py-8 text-center text-sm text-faint">Loading…</p>
        ) : keys.length === 0 ? (
          <p className="px-5 py-8 text-center text-sm leading-relaxed text-faint">
            No keys yet. Without one, books cannot be imported and answers cannot be
            marked.
          </p>
        ) : (
          <ul className="divide-y divide-rule">
            {keys.map((key) => {
              const cool =
                key.exhaustedUntil &&
                new Date(key.exhaustedUntil).getTime() > now;

              return (
                <li key={key.id} className="flex items-center gap-3 px-5 py-3">
                  <div className="min-w-0 flex-1">
                    <p className="flex flex-wrap items-center gap-2 text-sm text-ink">
                      <span className="font-medium">
                        {PROVIDERS.find((p) => p.id === key.provider)?.name ??
                          key.provider}
                      </span>
                      <span className="font-mono text-xs text-faint">
                        ••••{key.hint}
                      </span>
                      {key.label && (
                        <span className="rounded bg-sunken px-1.5 py-0.5 text-[0.68rem] text-muted">
                          {key.label}
                        </span>
                      )}
                      {cool && (
                        <span className="rounded bg-warn-soft px-1.5 py-0.5 text-[0.68rem] font-medium text-warn">
                          out of quota
                        </span>
                      )}
                    </p>
                    {cool && key.exhaustedUntil && (
                      <p className="mt-0.5 text-xs text-faint">
                        Retries after{' '}
                        {new Date(key.exhaustedUntil).toLocaleTimeString()}
                      </p>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => void remove(key.id)}
                    disabled={busy}
                    className="shrink-0 text-xs text-muted underline underline-offset-2 transition-colors hover:text-bad disabled:opacity-40"
                  >
                    Remove
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
