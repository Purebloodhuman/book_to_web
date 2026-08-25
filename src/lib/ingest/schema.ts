import { z } from 'zod';

/**
 * The shape every book is normalised into. Nothing here is specific to a
 * particular title: a chapter has lettered sections of prose with glossed
 * vocabulary, and a set of exercises whose questions may or may not have a
 * printed answer.
 */

export const vocabItemSchema = z.object({
  /** The footnote number as printed, when the book uses one. */
  marker: z.string().nullable().default(null),
  term: z.string().min(1),
  definition: z.string().min(1),
  partOfSpeech: z.string().nullable().default(null),
  example: z.string().nullable().default(null),
});

export const sectionSchema = z.object({
  label: z.string().nullable().default(null),
  title: z.string().nullable().default(null),
  /**
   * Markdown prose. Each glossed term is followed immediately by a `{{v:N}}`
   * token whose N matches a vocab item's marker.
   */
  body: z.string(),
  note: z.string().nullable().default(null),
  vocab: z.array(vocabItemSchema).default([]),
});

export const exerciseKindSchema = z.enum([
  'fill_blank',
  'correct_error',
  'rewrite',
  'match',
  'multiple_choice',
  'short_answer',
  'other',
]);

export const questionSchema = z.object({
  label: z.string().nullable().default(null),
  prompt: z.string().min(1),
  /** Accepted answers, canonical first. Empty when the book prints none. */
  answerKey: z.array(z.string()).default([]),
  explanation: z.string().nullable().default(null),
  choices: z.array(z.string()).nullable().default(null),
});

export const exerciseSchema = z.object({
  label: z.string().nullable().default(null),
  kind: exerciseKindSchema.default('other'),
  instructions: z.string().min(1),
  preamble: z.string().nullable().default(null),
  questions: z.array(questionSchema).default([]),
});

export const chapterContentSchema = z.object({
  title: z.string().min(1),
  summary: z.string().nullable().default(null),
  sections: z.array(sectionSchema).default([]),
  exercises: z.array(exerciseSchema).default([]),
});

export const outlineChapterSchema = z.object({
  label: z.string().nullable().default(null),
  title: z.string().min(1),
  part: z.string().nullable().default(null),
  /** 1-based page numbers as the reader sees them in a PDF viewer. */
  pageStart: z.number().int().positive(),
  pageEnd: z.number().int().positive(),
});

export const bookOutlineSchema = z.object({
  title: z.string().min(1),
  author: z.string().nullable().default(null),
  language: z.string().nullable().default(null),
  /** 1-based page range holding the answer key, when the book has one. */
  answerKeyStart: z.number().int().positive().nullable().default(null),
  answerKeyEnd: z.number().int().positive().nullable().default(null),
  chapters: z.array(outlineChapterSchema).min(1),
});

export const gradeSchema = z.object({
  verdict: z.enum(['correct', 'partial', 'incorrect']),
  score: z.number().min(0).max(1),
  /** Short, second-person explanation aimed at the learner. */
  feedback: z.string().min(1),
  /** A model answer to show alongside the feedback. */
  corrected: z.string().nullable().default(null),
});

export type VocabItem = z.infer<typeof vocabItemSchema>;
export type Section = z.infer<typeof sectionSchema>;
export type Question = z.infer<typeof questionSchema>;
export type Exercise = z.infer<typeof exerciseSchema>;
export type ChapterContent = z.infer<typeof chapterContentSchema>;
export type OutlineChapter = z.infer<typeof outlineChapterSchema>;
export type BookOutline = z.infer<typeof bookOutlineSchema>;
export type Grade = z.infer<typeof gradeSchema>;
