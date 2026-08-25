import { NextResponse } from 'next/server';
import { z } from 'zod';
import { createClient } from '@/lib/supabase/server';
import { reconvertChapter } from '@/lib/ingest/worker';
import { loadCredentials, countKeys } from '@/lib/keys';
import { withCredentials } from '@/lib/llm/credentials';
import { LlmQuotaError } from '@/lib/llm/types';
import { keyPools } from '@/lib/llm';
import { jsonRoute } from '@/lib/api';

export const runtime = 'nodejs';
export const maxDuration = 300;

const bodySchema = z.object({ model: z.string().min(1).max(120).optional() });

/**
 * Convert one chapter again, on the owner's own allowance.
 *
 * Only the owner may do this: it rewrites content that other readers of a
 * shared book are relying on, and it spends the owner's API quota.
 */
export const POST = jsonRoute(
  async (request: Request, context: { params: Promise<{ chapterId: string }> }) => {
    const { chapterId } = await context.params;

    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 });

    const parsed = bodySchema.safeParse(await request.json().catch(() => ({})));
    const model = parsed.success ? parsed.data.model : undefined;

    const { data: chapter } = await supabase
      .from('chapters')
      .select('id, book_id, books!inner ( owner_id )')
      .eq('id', chapterId)
      .maybeSingle();

    const owner = (chapter?.books as unknown as { owner_id: string } | undefined)?.owner_id;
    if (!chapter || owner !== user.id) {
      return NextResponse.json(
        { error: 'Only the owner of a book can convert its chapters again.' },
        { status: 403 },
      );
    }

    const credentials = await loadCredentials(user.id);
    if (countKeys(credentials) === 0) {
      return NextResponse.json(
        { error: 'Add an API key under Settings to convert a chapter again.' },
        { status: 402 },
      );
    }

    try {
      const result = await withCredentials(credentials, () =>
        reconvertChapter(chapter.book_id, chapterId, model),
      );
      return NextResponse.json(result);
    } catch (err) {
      if (err instanceof LlmQuotaError) {
        return NextResponse.json(
          { error: err.message, quota: { pools: keyPools() } },
          { status: 429 },
        );
      }
      throw err;
    }
  },
);
