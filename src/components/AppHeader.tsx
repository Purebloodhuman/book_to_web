import Link from 'next/link';
import { redirect } from 'next/navigation';
import { createClient, getUser } from '@/lib/supabase/server';

interface Crumb {
  label: string;
  href?: string;
}

export async function AppHeader({ crumbs = [] }: { crumbs?: Crumb[] }) {
  const user = await getUser();

  async function signOut() {
    'use server';
    const supabase = await createClient();
    await supabase.auth.signOut();
    redirect('/login');
  }

  return (
    <header className="sticky top-0 z-20 border-b border-rule bg-paper/85 backdrop-blur">
      <div className="mx-auto flex h-14 max-w-6xl items-center gap-2 px-5">
        <Link href="/library" className="font-serif text-base font-semibold text-ink">
          Bookshelf
        </Link>

        <nav className="flex min-w-0 items-center gap-2 text-sm">
          {crumbs.map((crumb) => (
            <span key={crumb.label} className="flex min-w-0 items-center gap-2">
              <span className="text-faint" aria-hidden>
                /
              </span>
              {crumb.href ? (
                <Link
                  href={crumb.href}
                  className="truncate text-muted transition-colors hover:text-ink"
                >
                  {crumb.label}
                </Link>
              ) : (
                <span className="truncate text-ink">{crumb.label}</span>
              )}
            </span>
          ))}
        </nav>

        <div className="ml-auto flex shrink-0 items-center gap-3">
          {user && (
            <>
              <Link
                href="/settings/keys"
                className="text-sm text-muted transition-colors hover:text-ink"
              >
                Keys
              </Link>
              <span className="hidden text-xs text-faint sm:block">{user.email}</span>
              <form action={signOut}>
                <button
                  type="submit"
                  className="text-sm text-muted transition-colors hover:text-ink"
                >
                  Sign out
                </button>
              </form>
            </>
          )}
        </div>
      </div>
    </header>
  );
}
