import { NextResponse } from 'next/server';
import { z } from 'zod';
import { createClient } from '@/lib/supabase/server';
import { gradeAnswer } from '@/lib/grading';
import { ensureProfile } from '@/lib/supabase/profile';
import { loadCredentials, countKeys } from '@/lib/keys';
import { withCredentials } from '@/lib/llm/credentials';
import { jsonRoute } from '@/lib/api';

export const runtime = 'nodejs';
export const maxDuration = 60;

const bodySchema = z.object({
  questionId: z.string().uuid(),
  answer: z.string().max(4000),
});

export const POST = jsonRoute(async (request: Request) => {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: 'Not signed in' }, { status: 401 });
  }

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: 'Bad request' }, { status: 400 });
  }

  // RLS decides visibility here: a question in a book the caller cannot read
  // simply comes back null, so there is no separate authorisation branch.
  const { data: question, error } = await supabase
    .from('questions')
    .select(
      `id, prompt, choices, answer_key,
       exercises!inner (
         instructions, preamble,
         chapters!inner ( id, title, books!inner ( title, language ) )
       )`,
    )
    .eq('id', parsed.data.questionId)
    .maybeSingle();

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
  if (!question) {
    return NextResponse.json({ error: 'Question not found' }, { status: 404 });
  }

  const exercise = question.exercises as unknown as {
    instructions: string;
    preamble: string | null;
    chapters: { id: string; title: string; books: { title: string; language: string | null } };
  };
  const chapter = exercise.chapters;

  const { data: vocab } = await supabase
    .from('vocab_items')
    .select('term, definition')
    .eq('chapter_id', chapter.id)
    .limit(120);

  const credentials = await loadCredentials(user.id);
  if (countKeys(credentials) === 0) {
    return NextResponse.json(
      {
        error:
          'You have no API key yet. Add one under Settings -> API keys to have your answers marked.',
        needsKey: true,
      },
      { status: 402 },
    );
  }

  let grade;
  try {
    grade = await withCredentials(credentials, () =>
      gradeAnswer({
      bookTitle: chapter.books.title,
      language: chapter.books.language,
      chapterTitle: chapter.title,
      instructions: exercise.instructions,
      preamble: exercise.preamble,
      prompt: question.prompt,
      choices: question.choices,
      answerKey: question.answer_key ?? [],
      vocabulary: vocab ?? [],
      learnerAnswer: parsed.data.answer,
      }),
    );
  } catch (err) {
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? `Could not reach the marking model: ${err.message}`
            : 'Marking failed',
      },
      { status: 502 },
    );
  }

  await ensureProfile(supabase, user);

  const { error: saveError } = await supabase.from('attempts').insert({
    user_id: user.id,
    question_id: question.id,
    chapter_id: chapter.id,
    answer: parsed.data.answer,
    verdict: grade.verdict,
    score: grade.score,
    feedback: grade.feedback,
    corrected: grade.corrected,
    graded_by: grade.gradedBy,
  });
  if (saveError) {
    return NextResponse.json({ error: saveError.message }, { status: 500 });
  }

  await recordProgress(supabase, user.id, chapter.id);

  return NextResponse.json({
    verdict: grade.verdict,
    score: grade.score,
    feedback: grade.feedback,
    corrected: grade.corrected,
  });
}, {});

/** Recount how much of the chapter the learner has answered. */
async function recordProgress(
  supabase: Awaited<ReturnType<typeof createClient>>,
  userId: string,
  chapterId: string,
) {
  const [{ count: total }, { data: answered }] = await Promise.all([
    supabase
      .from('questions')
      .select('id, exercises!inner(chapter_id)', { count: 'exact', head: true })
      .eq('exercises.chapter_id', chapterId),
    supabase
      .from('attempts')
      .select('question_id')
      .eq('user_id', userId)
      .eq('chapter_id', chapterId),
  ]);

  const distinct = new Set((answered ?? []).map((a) => a.question_id)).size;

  await supabase.from('chapter_progress').upsert(
    {
      user_id: userId,
      chapter_id: chapterId,
      exercises_done: distinct,
      exercises_total: total ?? 0,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'user_id,chapter_id' },
  );
}
