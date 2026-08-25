import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import { createAdminClient } from '@/lib/supabase/admin';
import { extractPages, openPdf, tidy } from '@/lib/pdf/extract';
import {
  answerKeyText,
  buildOutline,
  sliceAnswerKey,
  structureChapter,
  validateOutline,
  type ExtractedBook,
} from './pipeline';
import { bookOutlineSchema, type BookOutline, type ChapterContent } from './schema';
import { LlmQuotaError } from '@/lib/llm/types';

/**
 * Resumable ingest.
 *
 * `runStep` performs exactly one unit of work and returns — extract the pages,
 * or build the chapter map, or structure the next few chapters. The caller
 * polls it until `done`, which keeps every invocation comfortably inside a
 * serverless function's time limit however long the book is.
 */

export interface ImportedChapter {
  id: string;
  label: string | null;
  title: string;
}

export interface StepResult {
  status: 'extracting' | 'structuring' | 'ready' | 'failed';
  cursor: number;
  total: number;
  message: string;
  done: boolean;
  error?: string;
  /**
   * Chapters this call finished, so the caller can offer them for reading
   * straight away rather than waiting for the whole book.
   */
  imported?: ImportedChapter[];
  /** Chapters this call could not structure, as human-readable reasons. */
  skipped?: string[];
  /** Chapters left behind by earlier batches that could still be retried. */
  remainingSkipped?: number;
}

/** How the caller wants the import advanced. */
export type StepMode = 'next' | 'retry';

type Db = SupabaseClient;

const BATCH = Number(process.env.INGEST_BATCH_SIZE ?? 3);
const CONCURRENCY = Number(process.env.INGEST_CONCURRENCY ?? 3);

/**
 * Chapters the import has already passed but left without content.
 *
 * Derived from the data rather than the failure log: a chapter is missing if
 * the cursor is past it and it has neither sections nor exercises. That stays
 * accurate however the chapter failed, and cannot drift out of sync with what
 * is actually readable.
 */
export async function findMissingChapters(
  db: Db,
  bookId: string,
  cursor: number,
): Promise<{ id: string; idx: number; label: string | null; title: string }[]> {
  if (cursor <= 0) return [];

  const { data } = await db
    .from('chapters')
    .select('id, idx, label, title, sections(count), exercises(count)')
    .eq('book_id', bookId)
    .lt('idx', cursor)
    .order('idx');

  const countOf = (rel: unknown) => (rel as { count: number }[] | null)?.[0]?.count ?? 0;

  return (data ?? [])
    .filter((c) => countOf(c.sections) === 0 && countOf(c.exercises) === 0)
    .map((c) => ({ id: c.id, idx: c.idx, label: c.label, title: c.title }));
}

export async function runStep(
  bookId: string,
  mode: StepMode = 'next',
): Promise<StepResult> {
  const db = createAdminClient();

  const { data: job } = await db
    .from('ingest_jobs')
    .select('*')
    .eq('book_id', bookId)
    .maybeSingle();

  if (!job) {
    return fail(db, bookId, 'No import job exists for this book.');
  }
  if (mode === 'retry') {
    try {
      return await stepRetry(db, bookId, job);
    } catch (err) {
      return {
        status: 'structuring',
        cursor: job.cursor,
        total: job.total,
        message: err instanceof Error ? err.message : String(err),
        done: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  if (job.status === 'ready') {
    return { status: 'ready', cursor: job.cursor, total: job.total, message: 'Done.', done: true };
  }
  if (job.status === 'failed') {
    return {
      status: 'failed',
      cursor: job.cursor,
      total: job.total,
      message: job.error ?? 'Import failed.',
      done: true,
      error: job.error ?? undefined,
    };
  }

  try {
    if (job.status === 'uploaded') return await stepExtract(db, bookId);
    if (!job.outline) return await stepOutline(db, bookId, job.model ?? undefined);
    return await stepChapters(db, bookId, job);
  } catch (err) {
    // An exhausted allowance leaves the job perfectly resumable, so it must not
    // be recorded as a failure — that would strand the book.
    if (err instanceof LlmQuotaError) throw err;
    return fail(db, bookId, err instanceof Error ? err.message : String(err));
  }
}

async function fail(db: Db, bookId: string, message: string): Promise<StepResult> {
  await db
    .from('ingest_jobs')
    .update({ status: 'failed', error: message, updated_at: new Date().toISOString() })
    .eq('book_id', bookId);
  await db.from('books').update({ status: 'failed' }).eq('id', bookId);
  return { status: 'failed', cursor: 0, total: 0, message, done: true, error: message };
}

/** Pass 1: PDF -> page text, cached in the database. */
async function stepExtract(db: Db, bookId: string): Promise<StepResult> {
  const { data: book } = await db
    .from('books')
    .select('storage_path, title')
    .eq('id', bookId)
    .maybeSingle();

  if (!book?.storage_path) throw new Error('The uploaded file is missing.');

  const { data: file, error } = await db.storage.from('books').download(book.storage_path);
  if (error || !file) throw new Error(`Could not read the uploaded file: ${error?.message}`);

  const doc = await openPdf(new Uint8Array(await file.arrayBuffer()));
  const pages = await extractPages(doc);

  const withText = pages.filter((p) => p.itemCount > 0).length;
  if (withText < pages.length * 0.4) {
    throw new Error(
      `Only ${withText} of ${pages.length} pages contain selectable text. ` +
        'This looks like a scanned PDF — run it through OCR before uploading.',
    );
  }

  // Chunked so a long book does not exceed the request size limit.
  for (let i = 0; i < pages.length; i += 100) {
    const rows = pages.slice(i, i + 100).map((p) => ({
      book_id: bookId,
      idx: p.index,
      content: tidy(p.text),
    }));
    const { error: insertError } = await db.from('book_pages').upsert(rows);
    if (insertError) throw new Error(`Could not cache page text: ${insertError.message}`);
  }

  await db.from('books').update({ page_count: pages.length, status: 'structuring' }).eq('id', bookId);
  await db
    .from('ingest_jobs')
    .update({ status: 'structuring', updated_at: new Date().toISOString() })
    .eq('book_id', bookId);

  return {
    status: 'structuring',
    cursor: 0,
    total: 0,
    message: `Read ${pages.length} pages. Working out the chapters…`,
    done: false,
  };
}

/** Pass 2: page text -> chapter map, written as parts and empty chapters. */
async function stepOutline(
  db: Db,
  bookId: string,
  modelOverride?: string,
): Promise<StepResult> {
  const book = await loadExtractedBook(db, bookId);
  const outline = await buildOutline(book, undefined, modelOverride);

  // Parts first, so chapters can point at them.
  const partTitles = [...new Set(outline.chapters.map((c) => c.part).filter(Boolean))] as string[];
  const partIds = new Map<string, string>();

  if (partTitles.length > 0) {
    const { data: parts, error } = await db
      .from('parts')
      .insert(partTitles.map((title, idx) => ({ book_id: bookId, idx, title })))
      .select('id, title');
    if (error) throw new Error(`Could not save parts: ${error.message}`);
    for (const p of parts ?? []) partIds.set(p.title, p.id);
  }

  const { error: chapterError } = await db.from('chapters').insert(
    outline.chapters.map((c, idx) => ({
      book_id: bookId,
      part_id: c.part ? (partIds.get(c.part) ?? null) : null,
      idx,
      label: c.label,
      title: c.title,
      page_start: c.pageStart,
      page_end: c.pageEnd,
    })),
  );
  if (chapterError) throw new Error(`Could not save chapters: ${chapterError.message}`);

  await db
    .from('books')
    .update({ title: outline.title, author: outline.author, language: outline.language })
    .eq('id', bookId);

  // Recorded rather than fatal: a shifted label misattributes answer keys, but
  // the chapters themselves are still readable, so the import continues and
  // the problem is surfaced instead of silently accepted.
  const problems = validateOutline(book, outline);

  await db
    .from('ingest_jobs')
    .update({
      outline,
      total: outline.chapters.length,
      cursor: 0,
      updated_at: new Date().toISOString(),
      ...(problems.length > 0 ? { log: problems } : {}),
    })
    .eq('book_id', bookId);

  return {
    status: 'structuring',
    cursor: 0,
    total: outline.chapters.length,
    message: `Found ${outline.chapters.length} chapters. Reading them now…`,
    done: false,
  };
}

/** Pass 3: structure the next batch of chapters. */
async function stepChapters(
  db: Db,
  bookId: string,
  job: { cursor: number; total: number; outline: unknown; log?: unknown; model?: string | null },
): Promise<StepResult> {
  const outline = bookOutlineSchema.parse(job.outline);
  const slice = outline.chapters.slice(job.cursor, job.cursor + BATCH);

  if (slice.length === 0) return await finish(db, bookId, outline.chapters.length);

  const book = await loadExtractedBook(db, bookId);
  const keys = sliceAnswerKey(answerKeyText(book, outline), outline.chapters.map((c) => c.label));

  const { data: chapterRows } = await db
    .from('chapters')
    .select('id, idx')
    .eq('book_id', bookId)
    .gte('idx', job.cursor)
    .lt('idx', job.cursor + slice.length);

  const idToIdx = new Map((chapterRows ?? []).map((c) => [c.idx, c.id]));

  const queue = slice.map((chapter, i) => ({ chapter, idx: job.cursor + i }));
  const failures: string[] = [];
  const imported: ImportedChapter[] = [];

  const worker = async () => {
    for (;;) {
      const item = queue.shift();
      if (!item) return;
      const chapterId = idToIdx.get(item.idx);
      if (!chapterId) continue;

      try {
        const content = await structureChapter(
          book,
          outline.title,
          item.chapter,
          keys.get(item.chapter.label ?? '') ?? null,
          undefined,
          job.model ?? undefined,
          outline.language,
        );
        await writeChapter(db, chapterId, content);
        imported.push({
          id: chapterId,
          label: item.chapter.label,
          title: content.title,
        });
      } catch (err) {
        // One bad chapter must not sink the import; record it and carry on.
        failures.push(
          `${item.chapter.label ?? item.idx + 1}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, slice.length) }, worker));

  const cursor = job.cursor + slice.length;

  // Append rather than replace: each batch only knows its own failures, and
  // overwriting loses every reason recorded by the batches before it.
  const previous = Array.isArray(job.log) ? (job.log as string[]) : [];
  const log = [...previous, ...failures].slice(-100);

  await db
    .from('ingest_jobs')
    .update({
      cursor,
      chapters_done: cursor - log.length,
      updated_at: new Date().toISOString(),
      log,
    })
    .eq('book_id', bookId);

  // Keep the reader's order stable regardless of which worker finished first.
  imported.sort((a, b) => (a.label ?? '').localeCompare(b.label ?? '', undefined, { numeric: true }));

  if (cursor >= outline.chapters.length) {
    // Reaching the end is not the same as being complete: chapters that failed
    // were skipped, and marking the book ready would both misreport it and
    // discard the page cache that retrying them depends on.
    const stillMissing = await findMissingChapters(db, bookId, cursor);
    if (stillMissing.length === 0) {
      const done = await finish(db, bookId, outline.chapters.length);
      return { ...done, imported, skipped: failures };
    }

    return {
      status: 'structuring',
      cursor,
      total: outline.chapters.length,
      message:
        `Reached the last chapter. ${stillMissing.length} could not be read ` +
        `and can be retried.`,
      done: false,
      imported,
      skipped: log,
      remainingSkipped: stillMissing.length,
    };
  }

  return {
    status: 'structuring',
    cursor,
    total: outline.chapters.length,
    message: `Imported ${cursor} of ${outline.chapters.length} chapters.`,
    done: false,
    imported,
    skipped: failures,
  };
}

/**
 * Re-run the chapters an earlier pass left empty.
 *
 * Failures during a batch are deliberately not fatal — one bad chapter must not
 * sink a hundred good ones — but the cursor moves past them, so without this
 * they would stay missing forever. Most are transient (a dropped connection, a
 * rate limit that outlasted its retries) and simply succeed on a second run.
 */
async function stepRetry(
  db: Db,
  bookId: string,
  job: { cursor: number; total: number; outline: unknown; model?: string | null },
): Promise<StepResult> {
  if (!job.outline) {
    throw new Error('This book has no chapter map yet, so there is nothing to retry.');
  }

  const outline = bookOutlineSchema.parse(job.outline);
  const missing = await findMissingChapters(db, bookId, job.cursor);

  if (missing.length === 0) {
    return {
      status: job.cursor >= outline.chapters.length ? 'ready' : 'structuring',
      cursor: job.cursor,
      total: outline.chapters.length,
      message: 'Every chapter behind the cursor already has content.',
      done: job.cursor >= outline.chapters.length,
      remainingSkipped: 0,
    };
  }

  const slice = missing.slice(0, BATCH);
  const book = await loadExtractedBook(db, bookId);
  const keys = sliceAnswerKey(answerKeyText(book, outline), outline.chapters.map((c) => c.label));

  const queue = [...slice];
  const imported: ImportedChapter[] = [];
  const failures: string[] = [];

  const worker = async () => {
    for (;;) {
      const row = queue.shift();
      if (!row) return;

      const chapter = outline.chapters[row.idx];
      if (!chapter) {
        failures.push(`${row.label ?? row.idx + 1}: no longer in the chapter map`);
        continue;
      }

      try {
        const content = await structureChapter(
          book,
          outline.title,
          chapter,
          keys.get(chapter.label ?? '') ?? null,
          undefined,
          job.model ?? undefined,
          outline.language,
        );
        await writeChapter(db, row.id, content);
        imported.push({ id: row.id, label: chapter.label, title: content.title });
      } catch (err) {
        failures.push(
          `${chapter.label ?? row.idx + 1}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, slice.length) }, worker));

  imported.sort((a, b) =>
    (a.label ?? '').localeCompare(b.label ?? '', undefined, { numeric: true }),
  );

  const stillMissing = missing.length - imported.length;

  await db
    .from('ingest_jobs')
    .update({
      chapters_done: job.cursor - stillMissing,
      log: failures,
      updated_at: new Date().toISOString(),
    })
    .eq('book_id', bookId);

  // The book only counts as finished once the cursor is at the end *and*
  // nothing was left behind.
  const complete = job.cursor >= outline.chapters.length && stillMissing === 0;
  if (complete) return { ...(await finish(db, bookId, outline.chapters.length)), imported };

  return {
    status: 'structuring',
    cursor: job.cursor,
    total: outline.chapters.length,
    message:
      imported.length > 0
        ? `Recovered ${imported.length} chapter${imported.length > 1 ? 's' : ''}.`
        : 'None of the missing chapters could be read this time.',
    done: false,
    imported,
    skipped: failures,
    remainingSkipped: stillMissing,
  };
}

async function finish(db: Db, bookId: string, total: number): Promise<StepResult> {
  // The cached page text has served its purpose; the PDF itself stays in
  // storage so a book can be re-imported after a prompt change.
  await db.from('book_pages').delete().eq('book_id', bookId);
  await db.from('books').update({ status: 'ready' }).eq('id', bookId);
  await db
    .from('ingest_jobs')
    .update({ status: 'ready', updated_at: new Date().toISOString() })
    .eq('book_id', bookId);

  return {
    status: 'ready',
    cursor: total,
    total,
    message: 'Your book is ready.',
    done: true,
  };
}

/** Rebuild the in-memory book from cached page text. */
async function loadExtractedBook(db: Db, bookId: string): Promise<ExtractedBook> {
  const { data: book } = await db
    .from('books')
    .select('title, page_count')
    .eq('id', bookId)
    .maybeSingle();

  const pages: ExtractedBook['pages'] = [];
  // Supabase caps a single select; page through so long books load fully.
  for (let offset = 0; ; offset += 500) {
    const { data, error } = await db
      .from('book_pages')
      .select('idx, content')
      .eq('book_id', bookId)
      .order('idx')
      .range(offset, offset + 499);
    if (error) throw new Error(`Could not load cached pages: ${error.message}`);
    for (const row of data ?? []) {
      pages.push({ index: row.idx, width: 0, height: 0, text: row.content, itemCount: 1 });
    }
    if (!data || data.length < 500) break;
  }

  if (pages.length === 0) {
    // The cache is dropped when a book completes, and a book can be completed
    // before every chapter succeeded. Rebuild it from the stored PDF rather
    // than making the user upload the file again.
    return await recacheFromStorage(db, bookId);
  }

  return {
    fileName: book?.title ?? 'book.pdf',
    pageCount: book?.page_count ?? pages.length,
    pages,
    bookmarks: '',
  };
}

/**
 * Convert one chapter again, keeping the learner's answers.
 *
 * Used when a chapter came out wrong: the model dropped a vocabulary item,
 * garbled a question, rushed a page. Re-running is only worth it for a model
 * error — if the PDF text itself was mangled, the same bad input produces the
 * same bad output, and the fix is to edit the content instead.
 *
 * Rewriting a chapter deletes its exercises, and `attempts` cascades from
 * `questions`, so a naive re-run would silently erase the learner's history.
 * Attempts are therefore snapshotted first and re-attached afterwards by
 * position — exercise index and question index are stable across runs even
 * when the wording changes.
 */
export async function reconvertChapter(
  bookId: string,
  chapterId: string,
  model?: string,
): Promise<{ title: string; sections: number; questions: number; attemptsKept: number }> {
  const db = createAdminClient();

  const { data: chapterRow } = await db
    .from('chapters')
    .select('id, idx, label, title, page_start, page_end')
    .eq('id', chapterId)
    .eq('book_id', bookId)
    .maybeSingle();

  if (!chapterRow) throw new Error('That chapter is not part of this book.');

  const { data: job } = await db
    .from('ingest_jobs')
    .select('outline, model')
    .eq('book_id', bookId)
    .maybeSingle();

  if (!job?.outline) {
    throw new Error(
      'This book has no chapter map, so it cannot be converted again. Books ' +
        'restored from a backup carry no PDF — edit the text directly instead.',
    );
  }

  const outline = bookOutlineSchema.parse(job.outline);
  const entry = outline.chapters[chapterRow.idx] ?? {
    label: chapterRow.label,
    title: chapterRow.title,
    part: null,
    pageStart: chapterRow.page_start ?? 1,
    pageEnd: chapterRow.page_end ?? 1,
  };

  const book = await loadExtractedBook(db, bookId);
  const keys = sliceAnswerKey(answerKeyText(book, outline), outline.chapters.map((c) => c.label));

  const content = await structureChapter(
    book,
    outline.title,
    entry,
    keys.get(entry.label ?? '') ?? null,
    undefined,
    model ?? job.model ?? undefined,
    outline.language,
  );

  const saved = await snapshotAttempts(db, chapterId);
  await writeChapter(db, chapterId, content);
  const attemptsKept = await restoreAttempts(db, chapterId, saved);

  return {
    title: content.title,
    sections: content.sections.length,
    questions: content.exercises.reduce((sum, e) => sum + e.questions.length, 0),
    attemptsKept,
  };
}

interface SavedAttempt {
  exerciseIdx: number;
  questionIdx: number;
  row: Record<string, unknown>;
}

/** Record every attempt in a chapter against its question's position. */
async function snapshotAttempts(db: Db, chapterId: string): Promise<SavedAttempt[]> {
  const { data } = await db
    .from('attempts')
    .select(
      'user_id, answer, verdict, score, feedback, corrected, graded_by, created_at, ' +
        'questions!inner ( idx, exercises!inner ( idx, chapter_id ) )',
    )
    .eq('chapter_id', chapterId);

  return (data ?? []).map((row) => {
    const a = row as unknown as Record<string, unknown> & {
      questions: { idx: number; exercises: { idx: number } };
    };
    const { questions, ...rest } = a;
    return { exerciseIdx: questions.exercises.idx, questionIdx: questions.idx, row: rest };
  });
}

/** Re-attach snapshotted attempts to the rewritten questions. */
async function restoreAttempts(
  db: Db,
  chapterId: string,
  saved: SavedAttempt[],
): Promise<number> {
  if (saved.length === 0) return 0;

  const { data: questions } = await db
    .from('questions')
    .select('id, idx, exercises!inner ( idx, chapter_id )')
    .eq('exercises.chapter_id', chapterId);

  const idByPosition = new Map<string, string>();
  for (const row of questions ?? []) {
    const q = row as unknown as { id: string; idx: number; exercises: { idx: number } };
    idByPosition.set(`${q.exercises.idx}:${q.idx}`, q.id);
  }

  const rows: Record<string, unknown>[] = [];
  for (const a of saved) {
    const id = idByPosition.get(`${a.exerciseIdx}:${a.questionIdx}`);
    // A question that no longer exists at that position has nowhere to go.
    if (id) rows.push({ ...a.row, question_id: id, chapter_id: chapterId });
  }

  if (rows.length === 0) return 0;

  const { error } = await db.from('attempts').insert(rows);
  if (error) throw new Error(`Could not restore your answers: ${error.message}`);
  return rows.length;
}

/** Re-extract a book's pages from the PDF still held in storage. */
async function recacheFromStorage(db: Db, bookId: string): Promise<ExtractedBook> {
  const { data: book } = await db
    .from('books')
    .select('title, storage_path, page_count')
    .eq('id', bookId)
    .maybeSingle();

  if (!book?.storage_path) {
    throw new Error(
      'The page text cache is gone and the original PDF is no longer in storage. ' +
        'Re-upload the book to import the rest of it.',
    );
  }

  const { data: file, error } = await db.storage.from('books').download(book.storage_path);
  if (error || !file) {
    throw new Error(`Could not re-read the uploaded file: ${error?.message}`);
  }

  const doc = await openPdf(new Uint8Array(await file.arrayBuffer()));
  const extracted = await extractPages(doc);

  for (let i = 0; i < extracted.length; i += 100) {
    await db.from('book_pages').upsert(
      extracted.slice(i, i + 100).map((p) => ({
        book_id: bookId,
        idx: p.index,
        content: tidy(p.text),
      })),
    );
  }

  return {
    fileName: book.title ?? 'book.pdf',
    pageCount: book.page_count ?? extracted.length,
    pages: extracted.map((p) => ({ ...p, text: tidy(p.text) })),
    bookmarks: '',
  };
}

/** Write one structured chapter's sections, vocabulary and exercises. */
async function writeChapter(db: Db, chapterId: string, content: ChapterContent) {
  await db.from('chapters').update({ title: content.title, summary: content.summary }).eq('id', chapterId);

  // Re-importing a chapter replaces it rather than duplicating it.
  await db.from('sections').delete().eq('chapter_id', chapterId);
  await db.from('exercises').delete().eq('chapter_id', chapterId);

  if (content.sections.length > 0) {
    const { data: sections, error } = await db
      .from('sections')
      .insert(
        content.sections.map((s, idx) => ({
          chapter_id: chapterId,
          idx,
          label: s.label,
          title: s.title,
          body: s.body,
          note: s.note,
        })),
      )
      .select('id, idx');
    if (error) throw new Error(`sections: ${error.message}`);

    const sectionIds = new Map((sections ?? []).map((s) => [s.idx, s.id]));
    const vocab = content.sections.flatMap((s, sIdx) =>
      s.vocab.map((v, idx) => ({
        section_id: sectionIds.get(sIdx)!,
        chapter_id: chapterId,
        idx,
        marker: v.marker,
        term: v.term,
        definition: v.definition,
        part_of_speech: v.partOfSpeech,
        example: v.example,
      })),
    );

    if (vocab.length > 0) {
      const { error: vocabError } = await db.from('vocab_items').insert(vocab);
      if (vocabError) throw new Error(`vocabulary: ${vocabError.message}`);
    }
  }

  if (content.exercises.length > 0) {
    const { data: exercises, error } = await db
      .from('exercises')
      .insert(
        content.exercises.map((e, idx) => ({
          chapter_id: chapterId,
          idx,
          label: e.label,
          kind: e.kind,
          instructions: e.instructions,
          preamble: e.preamble,
        })),
      )
      .select('id, idx');
    if (error) throw new Error(`exercises: ${error.message}`);

    const exerciseIds = new Map((exercises ?? []).map((e) => [e.idx, e.id]));
    const questions = content.exercises.flatMap((e, eIdx) =>
      e.questions.map((q, idx) => ({
        exercise_id: exerciseIds.get(eIdx)!,
        idx,
        label: q.label,
        prompt: q.prompt,
        answer_key: q.answerKey,
        explanation: q.explanation,
        choices: q.choices,
      })),
    );

    if (questions.length > 0) {
      const { error: questionError } = await db.from('questions').insert(questions);
      if (questionError) throw new Error(`questions: ${questionError.message}`);
    }
  }
}

export type { BookOutline };
