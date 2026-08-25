/**
 * Prompts for the two structuring passes.
 *
 * Both are written against the *shape* of a workbook rather than any one
 * title — "a numbered teaching unit with lettered blocks and a facing set of
 * exercises" describes the Cambridge *In Use* series, but equally most
 * grammar, vocabulary, and test-prep books. Where a book does not have a
 * feature (no glossary, no answer key), the corresponding field comes back
 * empty rather than invented.
 */

export const OUTLINE_SYSTEM = `You map the table of contents of a study book onto a chapter list.
You reply with JSON only — no prose, no code fences.
You never invent chapters that the evidence does not support.`;

export interface OutlinePromptInput {
  fileName: string;
  pageCount: number;
  /** Flattened PDF bookmarks, one per line: "<page>: <title>". */
  bookmarks: string;
  /** Text of the pages most likely to hold the printed contents. */
  contentsPages: string;
  /** First line of every page in the book: "<page>: <first line>". */
  pageIndex: string;
}

export function outlinePrompt(input: OutlinePromptInput): string {
  return `A study book has been uploaded and needs to be split into chapters.

FILE: ${input.fileName}
PAGES: ${input.pageCount} (numbered 1..${input.pageCount} as a PDF viewer shows them)

--- PDF BOOKMARKS ---
${input.bookmarks || '(none)'}

--- PRINTED CONTENTS PAGES ---
${input.contentsPages || '(not found)'}

--- FIRST LINE OF EVERY PAGE ---
${input.pageIndex}

TASK
Produce the book's chapter list. A "chapter" is the smallest self-contained
teaching unit the book repeats — in most workbooks that is a numbered unit of
one or two pages, not the broad thematic part it sits under.

RULES
1. Use PDF page numbers (1-based), not the numbers printed on the page. The
   "first line of every page" list gives you both, so use it to work out the
   offset between them and convert.
2. pageStart is the page the chapter's teaching content begins on. pageEnd is
   the last page belonging to it, inclusive — usually the facing exercises page.
   Chapters must not overlap and must be in ascending page order.
3. "part" is the thematic group the chapter belongs to (e.g. a section heading
   in the contents that spans many chapters). Use null when the book has none.
4. "label" is the chapter number exactly as printed ("1", "12", "3a"). Use null
   if chapters are unnumbered.
5. Exclude front matter, introductions, answer keys, indexes, appendices and
   acknowledgements from the chapter list.
6. If the book has an answer key, set answerKeyStart/answerKeyEnd to its PDF
   page range. Otherwise set both to null.

Reply with JSON exactly in this shape:
{
  "title": string,
  "author": string | null,
  "language": string | null,
  "answerKeyStart": number | null,
  "answerKeyEnd": number | null,
  "chapters": [
    { "label": string | null, "title": string, "part": string | null,
      "pageStart": number, "pageEnd": number }
  ]
}`;
}

export const CHAPTER_SYSTEM = `You convert one chapter of a study book into structured JSON for a web reader.
You reply with JSON only — no prose, no code fences.
You transcribe faithfully: you never rewrite the author's wording, never invent
vocabulary, and never invent answers that the source does not give you.`;

export interface ChapterPromptInput {
  bookTitle: string;
  /** The book's own language, so generated text matches it. */
  language: string | null;
  chapterLabel: string | null;
  chapterTitle: string;
  /** Layout-preserving text of the chapter's pages. */
  pageText: string;
  /** The matching slice of the printed answer key, if the book has one. */
  answerKeyText: string | null;
}

export function chapterPrompt(input: ChapterPromptInput): string {
  const label = input.chapterLabel ? `Chapter ${input.chapterLabel}` : 'This chapter';

  return `Book: ${input.bookTitle}
${label}: ${input.chapterTitle}
${input.language ? `Language: ${input.language}` : ''}

The text below was extracted from the PDF with layout preserved:
- \`^{7}\` is a superscript footnote marker as printed on the page.
- A tab character marks a column break, so a line may hold text from two
  separate columns. Reunite columns that were split this way.
- Words may be hyphenated across a line break; rejoin them.
- Every page repeats the book's title and page number as a running header or
  footer. That is page furniture, not content: ignore it entirely. In
  particular it is never the chapter title and never part of a section body.

--- CHAPTER PAGES ---
${input.pageText}
--- END CHAPTER PAGES ---
${
  input.answerKeyText
    ? `\n--- PRINTED ANSWER KEY FOR THIS CHAPTER ---\n${input.answerKeyText}\n--- END ANSWER KEY ---\n`
    : '\n(This book prints no answer key for this chapter.)\n'
}
TASK
Split the chapter into (a) its teaching sections and (b) its exercises.

SECTIONS
Each lettered block on the teaching page ("A", "B", "C") is one section. For each:
- "label": the letter as printed, or null.
- "title": the block's heading, or null.
- "body": the block's prose as Markdown. Keep the author's words verbatim.
  Preserve paragraph breaks, lists, and tables (as Markdown tables).
- "note": the contents of any tip box ("Language help", "Common mistake",
  "Tip"), or null. Do not repeat that text in "body".
- "vocab": every word or phrase the book glosses in this section.

VOCABULARY — this is the important part
The book glosses target words in two ways, and BOTH become vocab entries:
  1. A superscript number after a word, defined in a numbered list below the
     block. Example: \`equality of opportunity^{1}\` with "1 when everyone has
     the same chances" underneath.
  2. A definition in square brackets immediately after the word or sentence.
     Example: \`stand out [be better than others]\`.

For every glossed item emit { marker, term, definition, partOfSpeech, example }:
- "term" is the word or phrase being defined, in the form it would be looked up
  (drop a leading article, keep multi-word phrases intact).
- "definition" is the book's own gloss, cleaned of brackets and markers.
- "marker" is the printed superscript number as a string ("7"). For a
  bracketed gloss there is no printed number, so assign the next unused number
  in this section and use that.
- "partOfSpeech" only when the book states it; otherwise null.
- "example" is the sentence from the body that the term appears in, or null.

Then, in "body", place the token \`{{v:N}}\` immediately after each glossed
term, where N is that item's marker. Remove the \`^{N}\` markers and the
inline \`[...]\` gloss text from the body — the reader shows them from the
vocab list instead. The numbered definition list at the foot of a block must
NOT appear in "body"; it becomes the vocab array.
Every \`{{v:N}}\` in a body must have a matching vocab item, and every vocab
item must be referenced exactly once from its section's body.

EXERCISES
Each numbered exercise becomes one entry:
- "label": as printed ("2.1"), or null.
- "instructions": the rubric sentence, verbatim.
- "preamble": any shared text, dialogue, table or word bank the questions draw
  on. Null if there is none. Never duplicate it into every question.
- "kind": one of fill_blank, correct_error, rewrite, match, multiple_choice,
  short_answer, other — whichever best describes the task.
- "questions": one entry per numbered item.

For each question:
- "prompt": the item's text, verbatim. Write a gap as four underscores (____).
  Where the page underlines words the learner must act on, wrap exactly those
  words in <u>...</u>; the reader renders it as an underline. Use no other
  HTML anywhere — everything else is Markdown.
- "choices": the options for a multiple-choice item, else null.
- "answerKey": every acceptable answer, canonical first, taken from the printed
  answer key above. Give the full answer the learner should produce: for a
  rewrite task that is the whole rewritten sentence, not a fragment. If the key
  offers alternatives ("antisocial / irregular"), list each separately. If the
  key marks them as suggestions ("Possible answers"), still list them. If this
  chapter has no printed key, or the key does not cover this item, use [].
- "explanation": one sentence on why the answer is right, when you can give one
  from the chapter's own content. Otherwise null.

LANGUAGE
Everything you transcribe — section bodies, exercise instructions, questions,
the book's own glosses — stays exactly as the book prints it, in the book's
language. Where you write something yourself rather than copying it, namely
"summary" and each question's "explanation", write it in the book's language
too${input.language ? ` (${input.language})` : ''}, not in English. A book
teaching one language through another keeps whichever language the page uses
for that piece of text.

In the JSON, "title" is this chapter's own heading — the one given at the top
of this message — not the book's title.

Reply with JSON exactly in this shape:
{
  "title": string,
  "summary": string | null,
  "sections": [
    { "label": string|null, "title": string|null, "body": string,
      "note": string|null,
      "vocab": [ { "marker": string|null, "term": string, "definition": string,
                   "partOfSpeech": string|null, "example": string|null } ] }
  ],
  "exercises": [
    { "label": string|null, "kind": string, "instructions": string,
      "preamble": string|null,
      "questions": [ { "label": string|null, "prompt": string,
                       "answerKey": string[], "explanation": string|null,
                       "choices": string[]|null } ] }
  ]
}`;
}

export const GRADE_SYSTEM = `You are a patient, exacting language tutor marking one exercise answer.
You reply with JSON only — no prose, no code fences.
You address the learner as "you", stay under 60 words, and never invent a rule
the source material does not support.`;

export interface GradePromptInput {
  bookTitle: string;
  /** The book's language: the learner is working in it, so feedback matches. */
  language: string | null;
  chapterTitle: string;
  instructions: string;
  preamble: string | null;
  prompt: string;
  choices: string[] | null;
  answerKey: string[];
  /** Target vocabulary from the chapter, so feedback can point back at it. */
  vocabulary: string;
  learnerAnswer: string;
}

export function gradePrompt(input: GradePromptInput): string {
  const key = input.answerKey.length
    ? input.answerKey.map((a, i) => `${i + 1}. ${a}`).join('\n')
    : null;

  return `Book: ${input.bookTitle}
Chapter: ${input.chapterTitle}
${input.language ? `Language: ${input.language}` : ''}

EXERCISE INSTRUCTIONS
${input.instructions}
${input.preamble ? `\nSHARED MATERIAL\n${input.preamble}\n` : ''}
QUESTION
${input.prompt}
${input.choices ? `\nOPTIONS\n${input.choices.map((c) => `- ${c}`).join('\n')}\n` : ''}
CHAPTER VOCABULARY
${input.vocabulary || '(none supplied)'}

${
  key
    ? `THE BOOK'S ANSWER KEY (authoritative)\n${key}\n`
    : `The book prints no answer for this question. Judge it on the exercise instructions and the chapter vocabulary alone.\n`
}
THE LEARNER WROTE
${input.learnerAnswer}

TASK
Mark the answer.
${
  key
    ? `- The key is authoritative on what the exercise wants. But it is a list of
  examples, not the only wording that can be right: an answer that uses the
  same target vocabulary correctly and means the same thing is "correct" even
  if it is worded differently.
- Ignore differences of capitalisation, punctuation and contraction.
- A spelling slip in a word that is NOT the target vocabulary is "partial",
  not "incorrect" — say what to fix.
- Wrong target word, or right word used ungrammatically, is "incorrect".`
    : `- Judge whether the answer does what the instructions ask, using the chapter's
  vocabulary correctly and grammatically.`
}
- "score" is 1 for correct, 0.5 for partial, 0 for incorrect.
- "feedback" speaks to the learner. If they are right, say briefly what makes
  it right. If not, name the specific problem and nudge toward the fix without
  simply restating the answer.
- "corrected" is the answer they should have given${key ? ' (use the key wording)' : ''}, or null when they were correct.
${
  input.language
    ? `- Write "feedback" in ${input.language}, the language this book is written
  in and the one the learner is working in. Keep "corrected" in the language
  the answer itself should be in.`
    : '- Write "feedback" in the language the question is written in.'
}

Reply with JSON exactly in this shape:
{ "verdict": "correct" | "partial" | "incorrect",
  "score": number,
  "feedback": string,
  "corrected": string | null }`;
}
