import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { jsonRoute } from '@/lib/api';

export const runtime = 'nodejs';

/**
 * Where an import currently stands, without doing any work.
 *
 * The step endpoint can block for minutes on a single batch, so the import
 * screen needs a way to answer "what do I already have?" the instant it loads.
 * Everything here goes through the caller's own client, so RLS decides what
 * they can see.
 */
export const GET = jsonRoute(async (request: NextRequest) => {
  const bookId = request.nextUrl.searchParams.get('bookId');
  if (!bookId) {
    return NextResponse.json({ error: 'bookId is required' }, { status: 400 });
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 });

  const { data: book } = await supabase
    .from('books')
    .select('id, title, status, owner_id')
    .eq('id', bookId)
    .maybeSingle();

  if (!book) return NextResponse.json({ error: 'Book not found' }, { status: 404 });

  const [{ data: job }, { data: rows }] = await Promise.all([
    supabase
      .from('ingest_jobs')
      .select('status, cursor, total, chapters_done, error, log')
      .eq('book_id', bookId)
      .maybeSingle(),
    supabase
      .from('chapters')
      .select('id, idx, label, title, sections(count), exercises(count)')
      .eq('book_id', bookId)
      .order('idx'),
  ]);

  const countOf = (rel: unknown) => (rel as { count: number }[] | null)?.[0]?.count ?? 0;
  const hasContent = (c: { sections: unknown; exercises: unknown }) =>
    countOf(c.sections) > 0 || countOf(c.exercises) > 0;

  // A chapter row exists from the outline pass onward; only one with content
  // is actually readable.
  const imported = (rows ?? [])
    .filter(hasContent)
    .map((c) => ({ id: c.id, label: c.label, title: c.title }));

  // Behind the cursor but still empty: an earlier batch gave up on these, and
  // they can be retried.
  const cursor = job?.cursor ?? 0;
  const missing = (rows ?? [])
    .filter((c) => c.idx < cursor && !hasContent(c))
    .map((c) => ({ id: c.id, label: c.label, title: c.title }));

  return NextResponse.json({
    title: book.title,
    bookStatus: book.status,
    status: job?.status ?? 'uploaded',
    cursor: job?.cursor ?? 0,
    total: job?.total ?? 0,
    imported,
    missing,
    skipped: Array.isArray(job?.log) ? (job.log as string[]) : [],
    error: job?.error ?? null,
  });
}, {});
