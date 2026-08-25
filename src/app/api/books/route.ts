import { NextResponse } from 'next/server';
import { z } from 'zod';
import { createClient } from '@/lib/supabase/server';
import { ensureProfile } from '@/lib/supabase/profile';
import { jsonRoute } from '@/lib/api';

export const runtime = 'nodejs';

const bodySchema = z.object({
  title: z.string().min(1).max(300),
  /** Object key inside the `books` bucket, written by the browser upload. */
  storagePath: z.string().min(1).max(500),
});

/**
 * Registers a freshly uploaded PDF and queues it for import. The file itself
 * goes straight from the browser to Supabase Storage, so it never passes
 * through a serverless function's request body limit.
 */
export const POST = jsonRoute(async (request: Request) => {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 });

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Bad request' }, { status: 400 });

  // The storage policy already restricts writes to the caller's own folder;
  // this check stops a book row from pointing anywhere else.
  if (!parsed.data.storagePath.startsWith(`${user.id}/`)) {
    return NextResponse.json({ error: 'Invalid upload path' }, { status: 403 });
  }

  try {
    await ensureProfile(supabase, user);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Profile setup failed' },
      { status: 500 },
    );
  }

  const { data: book, error } = await supabase
    .from('books')
    .insert({
      owner_id: user.id,
      title: parsed.data.title,
      storage_path: parsed.data.storagePath,
      visibility: 'private',
      status: 'uploaded',
    })
    .select('id')
    .single();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const { error: jobError } = await supabase
    .from('ingest_jobs')
    .insert({ book_id: book.id, status: 'uploaded' });

  if (jobError) return NextResponse.json({ error: jobError.message }, { status: 500 });

  return NextResponse.json({ bookId: book.id });
}, {});
