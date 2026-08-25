'use client';

import { Suspense, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';

export default function LoginPage() {
  return (
    <Suspense fallback={null}>
      <LoginForm />
    </Suspense>
  );
}

function LoginForm() {
  const params = useSearchParams();
  const next = params.get('next') ?? '/library';

  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);

    const supabase = createClient();
    const { error } = await supabase.auth.signInWithOtp({
      email,
      options: {
        emailRedirectTo: `${window.location.origin}/auth/callback?next=${encodeURIComponent(next)}`,
      },
    });

    setBusy(false);
    if (error) setError(error.message);
    else setSent(true);
  };

  return (
    <main className="flex flex-1 items-center justify-center px-6 py-16">
      <div className="w-full max-w-sm">
        <h1 className="font-serif text-2xl font-semibold text-ink">Bookshelf</h1>
        <p className="mt-1 mb-8 text-sm text-muted">
          Sign in to open your books and keep your progress.
        </p>

        {sent ? (
          <div className="rounded-xl border border-ok/30 bg-ok-soft p-5">
            <p className="text-sm font-medium text-ok">Check your email</p>
            <p className="mt-1 text-sm text-ink">
              We sent a sign-in link to <span className="font-medium">{email}</span>. Open
              it on this device.
            </p>
          </div>
        ) : (
          <form onSubmit={send} className="space-y-3">
            <label className="block">
              <span className="mb-1.5 block text-sm font-medium text-ink">Email</span>
              <input
                type="email"
                required
                autoFocus
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
                className="w-full rounded-lg border border-rule bg-surface px-3 py-2 text-sm text-ink placeholder:text-faint focus:border-accent focus:ring-1 focus:ring-accent focus:outline-none"
              />
            </label>

            <button
              type="submit"
              disabled={busy}
              className="w-full rounded-lg bg-ink px-4 py-2.5 text-sm font-medium text-paper transition-opacity disabled:opacity-40"
            >
              {busy ? 'Sending…' : 'Email me a sign-in link'}
            </button>

            {error && (
              <p className="rounded-lg bg-bad-soft px-3 py-2 text-sm text-bad">{error}</p>
            )}

            <p className="pt-2 text-xs leading-relaxed text-faint">
              No password to remember. The link signs you in and expires shortly after.
            </p>
          </form>
        )}
      </div>
    </main>
  );
}
