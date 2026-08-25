import { generateJson } from '@/lib/llm';
import { gradePrompt, GRADE_SYSTEM } from '@/lib/ingest/prompts';
import { gradeSchema, type Grade } from '@/lib/ingest/schema';

export interface GradeInput {
  bookTitle: string;
  /** The book's language, so feedback comes back in it rather than English. */
  language: string | null;
  chapterTitle: string;
  instructions: string;
  preamble: string | null;
  prompt: string;
  choices: string[] | null;
  answerKey: string[];
  vocabulary: { term: string; definition: string }[];
  learnerAnswer: string;
}

export interface GradeResult extends Grade {
  gradedBy: string;
}

/**
 * Fold away everything a marker should not care about: case, surrounding
 * punctuation, contraction spelling, and runs of whitespace. Used only for the
 * exact-match fast path — anything less than identical goes to the model.
 */
export function normalise(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .replace(/^[\s"'(\[]+|[\s"'.)\]!?,;:]+$/g, '')
    .trim();
}

/**
 * Grade one answer.
 *
 * An exact match against the printed key is decided locally — that is the
 * common case for gap-fills and there is no reason to pay for a model call or
 * make the learner wait. Everything else goes to the LLM, which judges against
 * the key rather than instead of it.
 */
export async function gradeAnswer(input: GradeInput): Promise<GradeResult> {
  const answer = input.learnerAnswer.trim();

  if (answer === '') {
    return {
      verdict: 'incorrect',
      score: 0,
      feedback: 'You did not write an answer yet.',
      corrected: input.answerKey[0] ?? null,
      gradedBy: 'key',
    };
  }

  const normalised = normalise(answer);
  if (input.answerKey.some((k) => normalise(k) === normalised)) {
    return {
      verdict: 'correct',
      score: 1,
      feedback: "That matches the book's answer exactly.",
      corrected: null,
      gradedBy: 'key',
    };
  }

  const { value, result } = await generateJson('grade', {
    system: GRADE_SYSTEM,
    prompt: gradePrompt({
      bookTitle: input.bookTitle,
      language: input.language,
      chapterTitle: input.chapterTitle,
      instructions: input.instructions,
      preamble: input.preamble,
      prompt: input.prompt,
      choices: input.choices,
      answerKey: input.answerKey,
      vocabulary: input.vocabulary
        .map((v) => `- ${v.term}: ${v.definition}`)
        .join('\n'),
      learnerAnswer: answer,
    }),
    schema: gradeSchema,
    maxTokens: 1024,
    temperature: 0,
  });

  // Keep score and verdict from drifting apart.
  const score =
    value.verdict === 'correct' ? 1 : value.verdict === 'partial' ? 0.5 : 0;

  return {
    ...value,
    score,
    corrected: value.verdict === 'correct' ? null : value.corrected,
    gradedBy: `${result.provider}:${result.model}`,
  };
}
