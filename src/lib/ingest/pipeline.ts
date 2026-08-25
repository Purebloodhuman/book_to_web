/**
 * Ingestion pipeline: PDF -> chapter map -> structured chapters.
 *
 * Deliberately split into small, resumable steps. A 300-page book cannot be
 * processed inside one serverless invocation, so the caller drives the loop and
 * persists progress between chapters; nothing here holds state of its own.
 */

import { generateJson } from '../llm/index.ts';
import { extractOutline, extractPages, openPdf, tidy, type PageText } from '../pdf/extract.ts';
import {
  bookOutlineSchema,
  chapterContentSchema,
  type BookOutline,
  type ChapterContent,
  type OutlineChapter,
} from './schema.ts';
import { CHAPTER_SYSTEM, OUTLINE_SYSTEM, chapterPrompt, outlinePrompt } from './prompts.ts';

/** Notified when a provider call is being retried, so callers can report it. */
export type RetryReporter = (provider: string, attempt: number, error: unknown) => void;

export interface ExtractedBook {
  fileName: string;
  pageCount: number;
  pages: PageText[];
  bookmarks: string;
}

/** Read every page's text once. Everything downstream works from this. */
export async function extractBook(
  data: Uint8Array,
  fileName: string,
): Promise<ExtractedBook> {
  const doc = await openPdf(data);
  const [pages, outline] = await Promise.all([
    extractPages(doc),
    extractOutline(doc),
  ]);

  const bookmarks = outline
    .map((e) => `${e.page === null ? '?' : e.page + 1}: ${'  '.repeat(e.depth)}${e.title}`)
    .join('\n');

  return { fileName, pageCount: doc.numPages, pages, bookmarks };
}

/** Pages whose text looks like a printed table of contents. */
function findContentsPages(pages: PageText[]): PageText[] {
  const candidates = pages.slice(0, Math.min(24, pages.length));
  const scored = candidates
    .map((p) => {
      const lines = p.text.split('\n');
      // A contents page is mostly "<title> ..... <number>" rows.
      const rows = lines.filter((l) => /\S\s+\d{1,3}\s*$/.test(l)).length;
      const heading = /\bcontents\b/i.test(p.text.slice(0, 400)) ? 6 : 0;
      return { page: p, score: rows + heading };
    })
    .filter((s) => s.score >= 8)
    .sort((a, b) => b.score - a.score);

  return scored.slice(0, 4).map((s) => s.page).sort((a, b) => a.index - b.index);
}

/** One line per page, so the model can align printed numbers to PDF pages. */
function buildPageIndex(pages: PageText[]): string {
  return pages
    .map((p) => {
      const first = p.text
        .split('\n')
        .map((l) => l.replace(/\s+/g, ' ').trim())
        .find((l) => l.length > 0);
      const last = p.text
        .split('\n')
        .map((l) => l.replace(/\s+/g, ' ').trim())
        .filter((l) => l.length > 0)
        .pop();
      return `${p.index + 1}: ${(first ?? '(blank)').slice(0, 90)}${
        last && last !== first ? `   [foot] ${last.slice(0, 50)}` : ''
      }`;
    })
    .join('\n');
}

/** Ask the model for the book's chapter map. One call per book. */
export async function buildOutline(
  book: ExtractedBook,
  onRetry?: RetryReporter,
  model?: string,
): Promise<BookOutline> {
  const contents = findContentsPages(book.pages)
    .map((p) => `--- page ${p.index + 1} ---\n${tidy(p.text)}`)
    .join('\n\n');

  const { value } = await generateJson('ingest', {
    system: OUTLINE_SYSTEM,
    prompt: outlinePrompt({
      fileName: book.fileName,
      pageCount: book.pageCount,
      bookmarks: book.bookmarks,
      contentsPages: contents,
      pageIndex: buildPageIndex(book.pages),
    }),
    schema: bookOutlineSchema,
    maxTokens: 32768,
    onRetry,
    model,
  });

  return normaliseOutline(value, book.pageCount);
}

/** Clamp page ranges and drop chapters the model placed impossibly. */
function normaliseOutline(outline: BookOutline, pageCount: number): BookOutline {
  const chapters = outline.chapters
    .map((c) => ({
      ...c,
      pageStart: Math.min(Math.max(1, c.pageStart), pageCount),
      pageEnd: Math.min(Math.max(1, c.pageEnd), pageCount),
    }))
    .filter((c) => c.pageEnd >= c.pageStart)
    .sort((a, b) => a.pageStart - b.pageStart);

  // Trim any overlap by pulling each chapter's end back to the next one's start.
  for (let i = 0; i < chapters.length - 1; i++) {
    if (chapters[i].pageEnd >= chapters[i + 1].pageStart) {
      chapters[i].pageEnd = chapters[i + 1].pageStart - 1;
    }
  }

  return {
    ...outline,
    chapters: chapters.filter((c) => c.pageEnd >= c.pageStart),
  };
}

/**
 * Cross-check a chapter map against the printed page headers.
 *
 * A dropped unit is the most damaging thing this pipeline can get wrong and
 * the hardest to notice: the chapter list still looks plausible, but every
 * label after the gap is off by one, so each of those chapters is joined to
 * the *next* unit's answer key and marks the learner against the wrong
 * answers. Workbooks print the unit number at the top of its first page, so
 * that is checked here against what the model claimed.
 */
export function validateOutline(
  book: ExtractedBook,
  outline: BookOutline,
): string[] {
  const warnings: string[] = [];
  const numeric = outline.chapters
    .map((c) => ({ chapter: c, n: Number(c.label) }))
    .filter((c) => Number.isInteger(c.n));

  for (let i = 1; i < numeric.length; i++) {
    const gap = numeric[i].n - numeric[i - 1].n;
    if (gap === 1) continue;
    warnings.push(
      gap <= 0
        ? `labels go backwards: ${numeric[i - 1].n} then ${numeric[i].n}`
        : `labels jump ${numeric[i - 1].n} -> ${numeric[i].n} (${gap - 1} unit(s) missing between them)`,
    );
  }

  // The label the model assigned should appear in the header of the page it
  // points at. A mismatch means the whole run is shifted.
  for (const { chapter, n } of numeric) {
    const page = book.pages.find((p) => p.index === chapter.pageStart - 1);
    if (!page) continue;
    const header = page.text.split('\n').slice(0, 2).join(' ');
    const printed = /^\s*(\d{1,3})\b/.exec(header.trim());
    if (printed && Number(printed[1]) !== n) {
      warnings.push(
        `chapter ${n} ("${chapter.title}") points at page ${chapter.pageStart}, whose header reads "${printed[1]}"`,
      );
    }
  }

  return warnings;
}

/**
 * Cut the printed answer key into per-chapter slices.
 *
 * Books head each block differently ("Unit 5", "5", "5.1 ..."), so we try a
 * few shapes in order of specificity and take the first that finds a boundary
 * for most chapters. A book with no key, or an unrecognised layout, simply
 * yields empty slices and grading falls back to judging on the rubric alone.
 */
export function sliceAnswerKey(
  keyText: string,
  labels: (string | null)[],
): Map<string, string> {
  const slices = new Map<string, string>();
  if (!keyText.trim()) return slices;

  const lines = keyText.split('\n');
  const present = labels.filter((l): l is string => Boolean(l && l.trim()));
  if (present.length === 0) return slices;

  const patterns = [
    (l: string) => new RegExp(`^\\s*(?:unit|chapter|lesson|test|part)\\s*${esc(l)}\\b`, 'i'),
    (l: string) => new RegExp(`^\\s*${esc(l)}\\s*[.·]\\s*\\p{Nd}`, 'iu'),
    (l: string) => new RegExp(`^\\s*${esc(l)}\\s*$`),
  ];

  let starts = new Map<string, number>();
  for (const pattern of patterns) {
    const found = new Map<string, number>();
    for (const label of present) {
      const re = pattern(label);
      const at = lines.findIndex((line, i) => re.test(line) && i >= (lastOf(found) ?? -1));
      if (at >= 0) found.set(label, at);
    }
    if (found.size > starts.size) starts = found;
    // A pattern that located nearly every chapter is good enough; stop early.
    if (starts.size >= present.length * 0.9) break;
  }

  const ordered = [...starts.entries()].sort((a, b) => a[1] - b[1]);
  for (let i = 0; i < ordered.length; i++) {
    const [label, from] = ordered[i];
    const to = i + 1 < ordered.length ? ordered[i + 1][1] : lines.length;
    slices.set(label, lines.slice(from, to).join('\n').trim());
  }

  return slices;
}

function esc(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function lastOf(map: Map<string, number>): number | undefined {
  let max: number | undefined;
  for (const v of map.values()) if (max === undefined || v > max) max = v;
  return max;
}

/** Concatenated text of the answer key pages, if the book has any. */
export function answerKeyText(book: ExtractedBook, outline: BookOutline): string {
  if (!outline.answerKeyStart) return '';
  const from = outline.answerKeyStart - 1;
  const to = (outline.answerKeyEnd ?? outline.answerKeyStart) - 1;
  return book.pages
    .filter((p) => p.index >= from && p.index <= to)
    .map((p) => tidy(p.text))
    .join('\n');
}

/** Structure one chapter. One LLM call; safe to run concurrently per chapter. */
export async function structureChapter(
  book: ExtractedBook,
  bookTitle: string,
  chapter: OutlineChapter,
  keySlice: string | null,
  onRetry?: RetryReporter,
  model?: string,
  language?: string | null,
): Promise<ChapterContent> {
  const pageText = book.pages
    .filter((p) => p.index >= chapter.pageStart - 1 && p.index <= chapter.pageEnd - 1)
    .map((p) => `--- page ${p.index + 1} ---\n${tidy(p.text)}`)
    .join('\n\n');

  if (!pageText.trim()) {
    throw new Error(
      `Chapter "${chapter.title}" (pages ${chapter.pageStart}-${chapter.pageEnd}) has no extractable text. The PDF may need OCR.`,
    );
  }

  const { value } = await generateJson('ingest', {
    system: CHAPTER_SYSTEM,
    prompt: chapterPrompt({
      bookTitle,
      language: language ?? null,
      chapterLabel: chapter.label,
      chapterTitle: chapter.title,
      pageText,
      answerKeyText: keySlice,
    }),
    schema: chapterContentSchema,
    maxTokens: 32768,
    onRetry,
    model,
  });

  return repairMarkers(reconcileTitle(value, bookTitle, chapter.title));
}

/**
 * Keep the chapter's own heading as its title.
 *
 * Every page carries the book's title as a running header, and a model reading
 * the page occasionally promotes that instead of the section heading. The
 * outline pass already established the real title, so prefer it whenever what
 * came back is empty or is just the book's name.
 */
function reconcileTitle(
  content: ChapterContent,
  bookTitle: string,
  outlineTitle: string,
): ChapterContent {
  const normalise = (t: string) => t.trim().toLowerCase().replace(/\s+/g, ' ');
  const given = normalise(content.title);

  if (given === '' || given === normalise(bookTitle)) {
    return { ...content, title: outlineTitle };
  }
  return content;
}

/**
 * Reconcile `{{v:N}}` tokens with the vocab list.
 *
 * Models occasionally emit a marker with no matching entry, or a vocab item
 * they forgot to reference. Neither should break the reader, so unmatched
 * tokens are stripped and unreferenced items are kept — the sidebar still shows
 * them, they just are not clickable in the prose.
 */
function repairMarkers(content: ChapterContent): ChapterContent {
  return {
    ...content,
    sections: content.sections.map((section) => {
      const known = new Set(
        section.vocab.map((v) => v.marker).filter((m): m is string => Boolean(m)),
      );
      const body = section.body.replace(/\{\{v:([^}]+)\}\}/g, (match, marker: string) =>
        known.has(marker.trim()) ? match : '',
      );
      return { ...section, body };
    }),
  };
}
