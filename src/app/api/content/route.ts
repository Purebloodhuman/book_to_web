import { NextResponse } from 'next/server';
import { z } from 'zod';
import { createClient } from '@/lib/supabase/server';
import { jsonRoute } from '@/lib/api';

export const runtime = 'nodejs';

/**
 * Correct converted content by hand.
 *
 * Re-converting a chapter only helps when the model misread a good page; when
 * the extracted text itself was mangled, the same input yields the same
 * mistake. Editing is the repair path for that, and the only one available at
 * all for a book restored from a backup, which carries no PDF to re-read.
 *
 * Writes go through the caller's own client, so the existing row-level policies
 * decide who may edit — the same rule that governs every other write, rather
 * than a second ownership check that could drift away from it.
 */

const patchSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('section'),
    id: z.string().uuid(),
    fields: z.object({
      title: z.string().max(300).nullable().optional(),
      body: z.string().max(200_000).optional(),
      note: z.string().max(5000).nullable().optional(),
    }),
  }),
  z.object({
    type: z.literal('vocab'),
    id: z.string().uuid(),
    fields: z.object({
      term: z.string().min(1).max(400).optional(),
      definition: z.string().max(2000).optional(),
      part_of_speech: z.string().max(60).nullable().optional(),
      example: z.string().max(2000).nullable().optional(),
    }),
  }),
  z.object({
    type: z.literal('exercise'),
    id: z.string().uuid(),
    fields: z.object({
      instructions: z.string().max(5000).optional(),
      preamble: z.string().max(20_000).nullable().optional(),
    }),
  }),
  z.object({
    type: z.literal('question'),
    id: z.string().uuid(),
    fields: z.object({
      prompt: z.string().max(10_000).optional(),
      answer_key: z.array(z.string().max(5000)).max(50).optional(),
      explanation: z.string().max(5000).nullable().optional(),
    }),
  }),
]);

const TABLES = {
  section: 'sections',
  vocab: 'vocab_items',
  exercise: 'exercises',
  question: 'questions',
} as const;

export const PATCH = jsonRoute(async (request: Request) => {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 });

  const parsed = patchSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: `Bad request: ${parsed.error.issues
          .slice(0, 2)
          .map((i) => `${i.path.join('.')} ${i.message}`)
          .join('; ')}`,
      },
      { status: 400 },
    );
  }

  const { type, id, fields } = parsed.data;
  if (Object.keys(fields).length === 0) {
    return NextResponse.json({ error: 'Nothing to change.' }, { status: 400 });
  }

  const { data, error } = await supabase
    .from(TABLES[type])
    .update(fields)
    .eq('id', id)
    .select('id')
    .maybeSingle();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  // No row came back: either it does not exist, or the policies do not let
  // this caller write it. Both are "not yours to edit" from here.
  if (!data) {
    return NextResponse.json(
      { error: 'That content cannot be edited from this account.' },
      { status: 403 },
    );
  }

  return NextResponse.json({ ok: true, id: data.id });
});
