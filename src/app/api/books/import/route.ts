import { NextResponse } from 'next/server';
import { z } from 'zod';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { ensureProfile } from '@/lib/supabase/profile';
import { bundleSchema, importBundle } from '@/lib/backup';
import { jsonRoute } from '@/lib/api';

export const runtime = 'nodejs';
export const maxDuration = 300;

/**
 * Restore a book from a bundle the browser has already uploaded to storage.
 *
 * The file arrives via storage rather than in the request body because a
 * hundred-chapter book is several megabytes — comfortably past a serverless
 * request limit, and the same reason PDFs take that route.
 */
const bodySchema = z.object({ storagePath: z.string().min(1).max(500) });

/** Guard against a decompression-style memory blow-up on a hostile file. */
const MAX_BUNDLE_BYTES = 40 * 1024 * 1024;

export const POST = jsonRoute(async (request: Request) => {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 });

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: 'Bad request' }, { status: 400 });
  }
  if (!parsed.data.storagePath.startsWith(`${user.id}/`)) {
    return NextResponse.json({ error: 'Invalid upload path' }, { status: 403 });
  }

  await ensureProfile(supabase, user);

  const db = createAdminClient();
  const { data: file, error } = await db.storage.from('books').download(parsed.data.storagePath);
  if (error || !file) {
    return NextResponse.json(
      { error: `Could not read the uploaded file: ${error?.message}` },
      { status: 400 },
    );
  }

  if (file.size > MAX_BUNDLE_BYTES) {
    return NextResponse.json({ error: 'That backup is too large.' }, { status: 413 });
  }

  let payload: unknown;
  try {
    payload = JSON.parse(await file.text());
  } catch {
    return NextResponse.json(
      { error: 'That file is not valid JSON. Choose a .bookshelf.json backup.' },
      { status: 400 },
    );
  }

  const bundle = bundleSchema.safeParse(payload);
  if (!bundle.success) {
    return NextResponse.json(
      {
        error:
          'That file is not a Bookshelf backup, or was made by a newer version: ' +
          bundle.error.issues
            .slice(0, 3)
            .map((i) => `${i.path.join('.') || '(root)'} ${i.message}`)
            .join('; '),
      },
      { status: 400 },
    );
  }

  const result = await importBundle(user.id, bundle.data);

  // The uploaded copy has served its purpose.
  await db.storage.from('books').remove([parsed.data.storagePath]);

  return NextResponse.json({
    bookId: result.bookId,
    chapters: result.chapters,
    title: bundle.data.book.title,
  });
});
