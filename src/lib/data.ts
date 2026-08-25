import { createClient } from '@/lib/supabase/server';

/**
 * Read-side queries. Everything goes through the user-scoped client, so RLS —
 * not code in here — is what keeps one learner's private books private.
 */

export interface BookSummary {
  id: string;
  title: string;
  author: string | null;
  visibility: 'public' | 'private';
  status: 'uploaded' | 'extracting' | 'structuring' | 'ready' | 'failed';
  owner_id: string | null;
  page_count: number | null;
  chapterCount: number;
}

export interface ChapterRow {
  id: string;
  idx: number;
  label: string | null;
  title: string;
  summary: string | null;
  part_id: string | null;
  /**
   * False while the chapter is only a placeholder from the outline pass. The
   * chapter list is written in full before any content is structured, so this
   * is what separates a chapter you can read from one still queued.
   */
  imported: boolean;
}

export interface PartRow {
  id: string;
  idx: number;
  title: string;
}

export interface VocabRow {
  id: string;
  idx: number;
  marker: string | null;
  term: string;
  definition: string;
  part_of_speech: string | null;
  example: string | null;
}

export interface SectionRow {
  id: string;
  idx: number;
  label: string | null;
  title: string | null;
  body: string;
  note: string | null;
  vocab: VocabRow[];
}

export interface QuestionRow {
  id: string;
  idx: number;
  label: string | null;
  prompt: string;
  choices: string[] | null;
  /** Whether the book prints an answer. */
  hasKey: boolean;
  /**
   * The accepted answers — present only for the book's owner, who can edit and
   * export them anyway. A learner's copy of this object never carries them.
   */
  answerKey?: string[];
}

export interface ExerciseRow {
  id: string;
  idx: number;
  label: string | null;
  kind: string;
  instructions: string;
  preamble: string | null;
  questions: QuestionRow[];
}

export interface AttemptRow {
  question_id: string;
  answer: string;
  verdict: 'correct' | 'partial' | 'incorrect';
  score: number;
  feedback: string | null;
  corrected: string | null;
  created_at: string;
}

export async function listBooks(): Promise<{ mine: BookSummary[]; shared: BookSummary[] }> {
  const supabase = await createClient();
  const { data: user } = await supabase.auth.getUser();

  const { data, error } = await supabase
    .from('books')
    .select('id, title, author, visibility, status, owner_id, page_count, chapters(count)')
    .order('created_at', { ascending: false });

  if (error) throw error;

  const books: BookSummary[] = (data ?? []).map((b) => ({
    id: b.id,
    title: b.title,
    author: b.author,
    visibility: b.visibility,
    status: b.status,
    owner_id: b.owner_id,
    page_count: b.page_count,
    chapterCount: (b.chapters as unknown as { count: number }[])?.[0]?.count ?? 0,
  }));

  const uid = user.user?.id;
  return {
    mine: books.filter((b) => b.owner_id === uid),
    shared: books.filter((b) => b.owner_id !== uid),
  };
}

export async function getBook(bookId: string) {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from('books')
    .select('id, title, author, visibility, status, owner_id, page_count')
    .eq('id', bookId)
    .maybeSingle();
  if (error) throw error;
  return data;
}

export async function getBookContents(bookId: string) {
  const supabase = await createClient();

  const [{ data: parts }, { data: chapters }] = await Promise.all([
    supabase.from('parts').select('id, idx, title').eq('book_id', bookId).order('idx'),
    supabase
      .from('chapters')
      .select('id, idx, label, title, summary, part_id, sections(count), exercises(count)')
      .eq('book_id', bookId)
      .order('idx'),
  ]);

  const countOf = (rel: unknown) =>
    (rel as { count: number }[] | null)?.[0]?.count ?? 0;

  return {
    parts: (parts ?? []) as PartRow[],
    chapters: (chapters ?? []).map((c) => ({
      id: c.id,
      idx: c.idx,
      label: c.label,
      title: c.title,
      summary: c.summary,
      part_id: c.part_id,
      imported: countOf(c.sections) > 0 || countOf(c.exercises) > 0,
    })) as ChapterRow[],
  };
}

/** Everything the reader page needs for one chapter. */
export async function getChapter(chapterId: string) {
  const supabase = await createClient();

  const { data: chapter, error } = await supabase
    .from('chapters')
    .select('id, book_id, idx, label, title, summary, books!inner ( owner_id )')
    .eq('id', chapterId)
    .maybeSingle();
  if (error) throw error;
  if (!chapter) return null;

  const { data: viewer } = await supabase.auth.getUser();
  const ownerId = (chapter.books as unknown as { owner_id: string } | undefined)?.owner_id;
  const isOwner = Boolean(viewer.user && ownerId === viewer.user.id);

  const [{ data: sections }, { data: vocab }, { data: siblings }] = await Promise.all([
    supabase
      .from('sections')
      .select('id, idx, label, title, body, note')
      .eq('chapter_id', chapterId)
      .order('idx'),
    supabase
      .from('vocab_items')
      .select('id, section_id, idx, marker, term, definition, part_of_speech, example')
      .eq('chapter_id', chapterId)
      .order('idx'),
    supabase
      .from('chapters')
      .select('id, idx, label, title')
      .eq('book_id', chapter.book_id)
      .order('idx'),
  ]);

  const bySection = new Map<string, VocabRow[]>();
  for (const v of vocab ?? []) {
    const list = bySection.get(v.section_id) ?? [];
    list.push(v as VocabRow);
    bySection.set(v.section_id, list);
  }

  const all = siblings ?? [];
  const here = all.findIndex((c) => c.id === chapterId);

  return {
    chapter,
    isOwner,
    sections: (sections ?? []).map((s) => ({
      ...s,
      vocab: bySection.get(s.id) ?? [],
    })) as SectionRow[],
    prev: here > 0 ? all[here - 1] : null,
    next: here >= 0 && here < all.length - 1 ? all[here + 1] : null,
  };
}

/**
 * Exercises for a chapter, plus the learner's latest attempt at each question.
 *
 * Answer keys reach the browser only for the book's owner, so they can correct
 * them; for everyone else the answers stay on the server and the only route to
 * them is submitting an attempt.
 */
export async function getChapterExercises(chapterId: string) {
  const supabase = await createClient();
  const { data: user } = await supabase.auth.getUser();

  const { data: ownerRow } = await supabase
    .from('chapters')
    .select('books!inner ( owner_id )')
    .eq('id', chapterId)
    .maybeSingle();

  const ownerId = (ownerRow?.books as unknown as { owner_id: string } | undefined)?.owner_id;
  const isOwner = Boolean(user.user && ownerId === user.user.id);

  const { data: exercises, error } = await supabase
    .from('exercises')
    .select(
      'id, idx, label, kind, instructions, preamble, questions(id, idx, label, prompt, choices, answer_key)',
    )
    .eq('chapter_id', chapterId)
    .order('idx');
  if (error) throw error;

  const shaped: ExerciseRow[] = (exercises ?? []).map((e) => ({
    id: e.id,
    idx: e.idx,
    label: e.label,
    kind: e.kind,
    instructions: e.instructions,
    preamble: e.preamble,
    questions: ((e.questions ?? []) as {
      id: string;
      idx: number;
      label: string | null;
      prompt: string;
      choices: string[] | null;
      answer_key: string[] | null;
    }[])
      .sort((a, b) => a.idx - b.idx)
      .map((q) => ({
        id: q.id,
        idx: q.idx,
        label: q.label,
        prompt: q.prompt,
        choices: q.choices,
        hasKey: (q.answer_key ?? []).length > 0,
        ...(isOwner ? { answerKey: q.answer_key ?? [] } : {}),
      })),
  }));

  let attempts: AttemptRow[] = [];
  if (user.user) {
    const { data } = await supabase
      .from('attempts')
      .select('question_id, answer, verdict, score, feedback, corrected, created_at')
      .eq('chapter_id', chapterId)
      .eq('user_id', user.user.id)
      .order('created_at', { ascending: false });
    attempts = (data ?? []) as AttemptRow[];
  }

  // Keep only the most recent attempt per question.
  const latest = new Map<string, AttemptRow>();
  for (const a of attempts) if (!latest.has(a.question_id)) latest.set(a.question_id, a);

  return { exercises: shaped, attempts: Object.fromEntries(latest), isOwner };
}

export async function getProgress(bookId: string) {
  const supabase = await createClient();
  const { data: user } = await supabase.auth.getUser();
  if (!user.user) return {};

  const { data } = await supabase
    .from('chapter_progress')
    .select('chapter_id, read_at, exercises_done, exercises_total')
    .eq('user_id', user.user.id);

  const { data: chapterIds } = await supabase
    .from('chapters')
    .select('id')
    .eq('book_id', bookId);

  const inBook = new Set((chapterIds ?? []).map((c) => c.id));
  const out: Record<
    string,
    { read: boolean; done: number; total: number }
  > = {};
  for (const row of data ?? []) {
    if (!inBook.has(row.chapter_id)) continue;
    out[row.chapter_id] = {
      read: Boolean(row.read_at),
      done: row.exercises_done,
      total: row.exercises_total,
    };
  }
  return out;
}
