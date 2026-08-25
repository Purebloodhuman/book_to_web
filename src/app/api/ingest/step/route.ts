import { NextResponse } from 'next/server';
import { z } from 'zod';
import { createClient } from '@/lib/supabase/server';
import { runStep } from '@/lib/ingest/worker';
import { keyPools } from '@/lib/llm';
import { LlmQuotaError } from '@/lib/llm/types';
import { loadCredentials, countKeys } from '@/lib/keys';
import { withCredentials } from '@/lib/llm/credentials';
import { jsonRoute } from '@/lib/api';

export const runtime = 'nodejs';
// Long enough for one batch of chapters; the client polls for the rest.
export const maxDuration = 300;

const bodySchema = z.object({
  bookId: z.string().uuid(),
  /** 'next' advances the cursor; 'retry' re-runs chapters left empty behind it. */
  mode: z.enum(['next', 'retry']).default('next'),
  /** Switches the model used from here on, and remembers it for later steps. */
  model: z.string().min(1).max(120).optional(),
});

/**
 * Advances a book's import by one step and reports progress.
 *
 * The client calls this repeatedly rather than waiting on a single long
 * request, which is what lets a 300-page book finish on a platform that caps
 * function duration.
 */
export const POST = jsonRoute(async (request: Request) => {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 });

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Bad request' }, { status: 400 });

  // The worker runs as the service role, so ownership is checked here first.
  const { data: book } = await supabase
    .from('books')
    .select('id, owner_id')
    .eq('id', parsed.data.bookId)
    .maybeSingle();

  if (!book || book.owner_id !== user.id) {
    return NextResponse.json({ error: 'Book not found' }, { status: 404 });
  }

  // A model chosen in the browser is stored on the job, so later steps and a
  // resumed session keep using it.
  if (parsed.data.model) {
    await supabase
      .from('ingest_jobs')
      .update({ model: parsed.data.model })
      .eq('book_id', parsed.data.bookId);
  }

  // Anything that escapes runStep — a missing environment variable, most
  // often — would otherwise return an empty 500 body, which the browser
  // reports only as "Unexpected end of JSON input". Always answer with JSON
  // so the page can show what actually went wrong.
  // The import runs on the book owner's own allowance, and it is their book,
  // so their keys are the ones that apply.
  const credentials = await loadCredentials(user.id);
  if (countKeys(credentials) === 0) {
    return NextResponse.json(
      {
        status: 'quota',
        cursor: 0,
        total: 0,
        done: false,
        message: 'You have not added an API key yet.',
        quota: { provider: 'none', model: '', keysTried: 0, retryAt: null, pools: [] },
      },
      { status: 200 },
    );
  }

  try {
    const result = await withCredentials(credentials, () =>
      runStep(parsed.data.bookId, parsed.data.mode),
    );
    return NextResponse.json(result, {
      status: result.status === 'failed' ? 500 : 200,
    });
  } catch (err) {
    // Out of allowance is a decision point, not a crash: report it as its own
    // outcome so the page can offer keys or a different model instead of
    // showing a failure the person cannot act on.
    if (err instanceof LlmQuotaError) {
      return NextResponse.json(
        {
          status: 'quota',
          cursor: 0,
          total: 0,
          done: false,
          message: `Out of quota on ${err.provider} (${err.model}).`,
          quota: {
            provider: err.provider,
            model: err.model,
            keysTried: err.keysTried,
            retryAt: err.retryAt,
            pools: keyPools(),
          },
        },
        { status: 200 },
      );
    }

    const message = err instanceof Error ? err.message : String(err);
    console.error('[ingest] unhandled error:', err);
    return NextResponse.json(
      { status: 'failed', cursor: 0, total: 0, done: true, message, error: message },
      { status: 500 },
    );
  }
}, { status: 'failed', cursor: 0, total: 0, done: true, message: 'The import could not continue.' });
