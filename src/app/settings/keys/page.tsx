import { AppHeader } from '@/components/AppHeader';
import { KeyManager } from '@/components/KeyManager';

export const dynamic = 'force-dynamic';

export default function KeysPage() {
  return (
    <>
      <AppHeader crumbs={[{ label: 'Settings' }, { label: 'API keys' }]} />
      <main className="mx-auto w-full max-w-2xl flex-1 px-5 py-10">
        <h1 className="font-serif text-2xl font-semibold text-ink">API keys</h1>
        <p className="mt-1 mb-8 text-sm leading-relaxed text-muted">
          Bookshelf uses your own provider account to read books and mark answers,
          so nothing is charged to anyone else and your allowance is yours alone.
        </p>
        <KeyManager />
      </main>
    </>
  );
}
