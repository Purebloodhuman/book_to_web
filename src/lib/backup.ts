import 'server-only';

import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createAdminClient } from '@/lib/supabase/admin';

/**
 * Book bundles: export a converted book, import it into another account.
 *
 * The expensive part of this app is the conversion, not the reading — a
 * hundred model calls and an hour of waiting. A bundle carries the *result* of
 * that work so it only has to happen once: whoever imports it gets the whole
 * book without spending a single API call or needing the original PDF.
 *
 * The format is deliberately id-free. Every identifier is regenerated on
 * import, so a bundle cannot collide with existing rows, cannot reference
 * another account's data, and cannot be used to overwrite anything.
 */

export const BUNDLE_FORMAT = 'bookshelf.book';
export const BUNDLE_VERSION = 1;

const vocabSchema = z.object({
  idx: z.number().int().min(0),
  marker: z.string().nullable().default(null),
  term: z.string().min(1).max(400),
  definition: z.string().max(2000).default(''),
  partOfSpeech: z.string().nullable().default(null),
  example: z.string().nullable().default(null),
});

const sectionSchema = z.object({
  idx: z.number().int().min(0),
  label: z.string().nullable().default(null),
  title: z.string().nullable().default(null),
  body: z.string().max(200_000).default(''),
  note: z.string().nullable().default(null),
  vocab: z.array(vocabSchema).max(500).default([]),
});

const questionSchema = z.object({
  idx: z.number().int().min(0),
  label: z.string().nullable().default(null),
  prompt: z.string().max(10_000),
  answerKey: z.array(z.string().max(5000)).max(50).default([]),
  explanation: z.string().nullable().default(null),
  choices: z.array(z.string().max(1000)).nullable().default(null),
});

const exerciseSchema = z.object({
  idx: z.number().int().min(0),
  label: z.string().nullable().default(null),
  kind: z.string().default('other'),
  instructions: z.string().max(5000).default(''),
  preamble: z.string().nullable().default(null),
  questions: z.array(questionSchema).max(300).default([]),
});

const chapterSchema = z.object({
  idx: z.number().int().min(0),
  label: z.string().nullable().default(null),
  title: z.string().min(1).max(500),
  summary: z.string().nullable().default(null),
  pageStart: z.number().int().nullable().default(null),
  pageEnd: z.number().int().nullable().default(null),
  partIdx: z.number().int().nullable().default(null),
  sections: z.array(sectionSchema).max(50).default([]),
  exercises: z.array(exerciseSchema).max(100).default([]),
});

export const bundleSchema = z.object({
  format: z.literal(BUNDLE_FORMAT),
  version: z.number().int().min(1).max(BUNDLE_VERSION),
  exportedAt: z.string().optional(),
  book: z.object({
    title: z.string().min(1).max(500),
    author: z.string().nullable().default(null),
    language: z.string().nullable().default(null),
    pageCount: z.number().int().nullable().default(null),
  }),
  parts: z
    .array(z.object({ idx: z.number().int().min(0), title: z.string().max(300) }))
    .max(100)
    .default([]),
  chapters: z.array(chapterSchema).max(2000).default([]),
});

export type Bundle = z.infer<typeof bundleSchema>;

type Db = SupabaseClient;

/** Read a whole converted book into a portable bundle. */
export async function exportBook(db: Db, bookId: string): Promise<Bundle> {
  const { data: book, error } = await db
    .from('books')
    .select('title, author, language, page_count')
    .eq('id', bookId)
    .maybeSingle();

  if (error) throw new Error(`Could not read the book: ${error.message}`);
  if (!book) throw new Error('Book not found.');

  const [{ data: parts }, { data: chapters }] = await Promise.all([
    db.from('parts').select('id, idx, title').eq('book_id', bookId).order('idx'),
    db
      .from('chapters')
      .select('id, idx, label, title, summary, page_start, page_end, part_id')
      .eq('book_id', bookId)
      .order('idx'),
  ]);

  const chapterIds = (chapters ?? []).map((c) => c.id);
  const partIdxById = new Map((parts ?? []).map((p) => [p.id, p.idx]));

  // Fetched in bulk rather than per chapter: a hundred chapters would
  // otherwise be several hundred round trips.
  const [sections, vocab, exercises] = await Promise.all([
    selectAll(db, 'sections', 'id, chapter_id, idx, label, title, body, note', chapterIds),
    selectAll(
      db,
      'vocab_items',
      'section_id, idx, marker, term, definition, part_of_speech, example',
      chapterIds,
      'chapter_id',
    ),
    selectAll(
      db,
      'exercises',
      'id, chapter_id, idx, label, kind, instructions, preamble',
      chapterIds,
    ),
  ]);

  const exerciseIds = exercises.map((e) => e.id as string);
  const questions = await selectAll(
    db,
    'questions',
    'exercise_id, idx, label, prompt, answer_key, explanation, choices',
    exerciseIds,
    'exercise_id',
  );

  const vocabBySection = groupBy(vocab, (v) => v.section_id as string);
  const questionsByExercise = groupBy(questions, (q) => q.exercise_id as string);
  const sectionsByChapter = groupBy(sections, (s) => s.chapter_id as string);
  const exercisesByChapter = groupBy(exercises, (e) => e.chapter_id as string);

  return {
    format: BUNDLE_FORMAT,
    version: BUNDLE_VERSION,
    exportedAt: new Date().toISOString(),
    book: {
      title: book.title,
      author: book.author,
      language: book.language,
      pageCount: book.page_count,
    },
    parts: (parts ?? []).map((p) => ({ idx: p.idx, title: p.title })),
    chapters: (chapters ?? []).map((c) => ({
      idx: c.idx,
      label: c.label,
      title: c.title,
      summary: c.summary,
      pageStart: c.page_start,
      pageEnd: c.page_end,
      partIdx: c.part_id ? (partIdxById.get(c.part_id) ?? null) : null,
      sections: (sectionsByChapter.get(c.id) ?? [])
        .sort((a, b) => (a.idx as number) - (b.idx as number))
        .map((s) => ({
          idx: s.idx as number,
          label: s.label as string | null,
          title: s.title as string | null,
          body: (s.body as string) ?? '',
          note: s.note as string | null,
          vocab: (vocabBySection.get(s.id as string) ?? [])
            .sort((a, b) => (a.idx as number) - (b.idx as number))
            .map((v) => ({
              idx: v.idx as number,
              marker: v.marker as string | null,
              term: v.term as string,
              definition: (v.definition as string) ?? '',
              partOfSpeech: v.part_of_speech as string | null,
              example: v.example as string | null,
            })),
        })),
      exercises: (exercisesByChapter.get(c.id) ?? [])
        .sort((a, b) => (a.idx as number) - (b.idx as number))
        .map((e) => ({
          idx: e.idx as number,
          label: e.label as string | null,
          kind: (e.kind as string) ?? 'other',
          instructions: (e.instructions as string) ?? '',
          preamble: e.preamble as string | null,
          questions: (questionsByExercise.get(e.id as string) ?? [])
            .sort((a, b) => (a.idx as number) - (b.idx as number))
            .map((q) => ({
              idx: q.idx as number,
              label: q.label as string | null,
              prompt: q.prompt as string,
              answerKey: (q.answer_key as string[]) ?? [],
              explanation: q.explanation as string | null,
              choices: (q.choices as string[] | null) ?? null,
            })),
        })),
    })),
  };
}

/**
 * Create a new book in `userId`'s library from a bundle.
 *
 * The importer becomes the owner of a fresh private copy; nothing is shared
 * with, or writable by, whoever exported it.
 */
export async function importBundle(
  userId: string,
  bundle: Bundle,
): Promise<{ bookId: string; chapters: number }> {
  const db = createAdminClient();

  const { data: book, error } = await db
    .from('books')
    .insert({
      owner_id: userId,
      title: bundle.book.title,
      author: bundle.book.author,
      language: bundle.book.language,
      page_count: bundle.book.pageCount,
      visibility: 'private',
      // Already converted: there is nothing left to import.
      status: 'ready',
    })
    .select('id')
    .single();

  if (error) throw new Error(`Could not create the book: ${error.message}`);
  const bookId = book.id as string;

  try {
    const partIds = new Map<number, string>();
    if (bundle.parts.length > 0) {
      const { data, error: partError } = await db
        .from('parts')
        .insert(bundle.parts.map((p) => ({ book_id: bookId, idx: p.idx, title: p.title })))
        .select('id, idx');
      if (partError) throw new Error(`parts: ${partError.message}`);
      for (const p of data ?? []) partIds.set(p.idx, p.id);
    }

    const { data: chapterRows, error: chapterError } = await db
      .from('chapters')
      .insert(
        bundle.chapters.map((c) => ({
          book_id: bookId,
          part_id: c.partIdx === null ? null : (partIds.get(c.partIdx) ?? null),
          idx: c.idx,
          label: c.label,
          title: c.title,
          summary: c.summary,
          page_start: c.pageStart,
          page_end: c.pageEnd,
        })),
      )
      .select('id, idx');
    if (chapterError) throw new Error(`chapters: ${chapterError.message}`);

    const chapterIdByIdx = new Map((chapterRows ?? []).map((c) => [c.idx as number, c.id as string]));

    // Sections and their vocabulary.
    const sectionRows = bundle.chapters.flatMap((c) =>
      c.sections.map((s) => ({
        chapter_id: chapterIdByIdx.get(c.idx)!,
        idx: s.idx,
        label: s.label,
        title: s.title,
        body: s.body,
        note: s.note,
      })),
    );

    if (sectionRows.length > 0) {
      const inserted = await insertAll(db, 'sections', sectionRows, 'id, chapter_id, idx');
      const sectionIdByKey = new Map(
        inserted.map((s) => [`${s.chapter_id}:${s.idx}`, s.id as string]),
      );

      const vocabRows = bundle.chapters.flatMap((c) =>
        c.sections.flatMap((s) =>
          s.vocab.map((v) => ({
            section_id: sectionIdByKey.get(`${chapterIdByIdx.get(c.idx)}:${s.idx}`)!,
            chapter_id: chapterIdByIdx.get(c.idx)!,
            idx: v.idx,
            marker: v.marker,
            term: v.term,
            definition: v.definition,
            part_of_speech: v.partOfSpeech,
            example: v.example,
          })),
        ),
      );
      if (vocabRows.length > 0) await insertAll(db, 'vocab_items', vocabRows);
    }

    // Exercises and their questions.
    const exerciseRows = bundle.chapters.flatMap((c) =>
      c.exercises.map((e) => ({
        chapter_id: chapterIdByIdx.get(c.idx)!,
        idx: e.idx,
        label: e.label,
        kind: e.kind,
        instructions: e.instructions,
        preamble: e.preamble,
      })),
    );

    if (exerciseRows.length > 0) {
      const inserted = await insertAll(db, 'exercises', exerciseRows, 'id, chapter_id, idx');
      const exerciseIdByKey = new Map(
        inserted.map((e) => [`${e.chapter_id}:${e.idx}`, e.id as string]),
      );

      const questionRows = bundle.chapters.flatMap((c) =>
        c.exercises.flatMap((e) =>
          e.questions.map((q) => ({
            exercise_id: exerciseIdByKey.get(`${chapterIdByIdx.get(c.idx)}:${e.idx}`)!,
            idx: q.idx,
            label: q.label,
            prompt: q.prompt,
            answer_key: q.answerKey,
            explanation: q.explanation,
            choices: q.choices,
          })),
        ),
      );
      if (questionRows.length > 0) await insertAll(db, 'questions', questionRows);
    }

    return { bookId, chapters: bundle.chapters.length };
  } catch (err) {
    // A half-imported book is worse than none: it would look readable and be
    // full of holes. Undo it, taking the child rows with it by cascade.
    await db.from('books').delete().eq('id', bookId);
    throw err;
  }
}

/** Select rows whose foreign key is in `ids`, in chunks that fit a URL. */
async function selectAll(
  db: Db,
  table: string,
  columns: string,
  ids: string[],
  column = 'chapter_id',
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];

  for (let i = 0; i < ids.length; i += 40) {
    const slice = ids.slice(i, i + 40);
    if (slice.length === 0) continue;

    // PostgREST caps a page at 1000 rows, so page within each chunk too.
    for (let offset = 0; ; offset += 1000) {
      const { data, error } = await db
        .from(table)
        .select(columns)
        .in(column, slice)
        .range(offset, offset + 999);
      if (error) throw new Error(`${table}: ${error.message}`);
      out.push(...((data ?? []) as unknown as Record<string, unknown>[]));
      if (!data || data.length < 1000) break;
    }
  }

  return out;
}

/** Insert in batches, optionally returning selected columns. */
async function insertAll(
  db: Db,
  table: string,
  rows: Record<string, unknown>[],
  returning?: string,
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];

  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500);
    const query = db.from(table).insert(chunk);
    const { data, error } = returning ? await query.select(returning) : await query;
    if (error) throw new Error(`${table}: ${error.message}`);
    if (data) out.push(...(data as unknown as Record<string, unknown>[]));
  }

  return out;
}

function groupBy<T>(rows: T[], key: (row: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    const list = map.get(k);
    if (list) list.push(row);
    else map.set(k, [row]);
  }
  return map;
}
