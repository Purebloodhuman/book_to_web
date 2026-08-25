import Link from 'next/link';
import { redirect } from 'next/navigation';
import { getUser } from '@/lib/supabase/server';

export default async function HomePage() {
  const user = await getUser();
  if (user) redirect('/library');

  return (
    <main className="flex flex-1 flex-col items-center justify-center px-6 py-20 text-center">
      <h1 className="font-serif text-4xl font-semibold tracking-tight text-ink">
        Bookshelf
      </h1>
      <p className="mt-4 max-w-md text-[0.98rem] leading-relaxed text-muted">
        Upload a study book and read it as a course: chapters, vocabulary beside the
        text it belongs to, and exercises that mark your answers and tell you why.
      </p>
      <Link
        href="/login"
        className="mt-8 rounded-lg bg-ink px-5 py-2.5 text-sm font-medium text-paper"
      >
        Sign in
      </Link>
    </main>
  );
}
