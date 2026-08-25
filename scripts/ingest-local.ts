/**
 * Ingest a PDF to JSON on disk, without touching Supabase.
 *
 * This is the fast feedback loop for tuning prompts against a new book: run it
 * over a handful of chapters, read the JSON, adjust, run again.
 *
 *   node scripts/ingest-local.ts source_pdfs/evu-advanced.pdf --chapters 1-5
 *
 * Options:
 *   --chapters A-B   1-based range of chapters to structure (default: all)
 *   --out DIR        output directory (default: .ingest)
 *   --outline-only   stop after the chapter map
 *   --concurrency N  chapters in flight at once (default: 3)
 */

import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { basename } from 'node:path';
import {
  answerKeyText,
  buildOutline,
  extractBook,
  sliceAnswerKey,
  structureChapter,
  validateOutline,
} from '../src/lib/ingest/pipeline.ts';
import { isLlmConfigured, providerChain } from '../src/lib/llm/index.ts';
import { credentialsFromEnv, withCredentials } from '../src/lib/llm/credentials.ts';
import type { BookOutline } from '../src/lib/ingest/schema.ts';

/** Retries are normal on busy frontier models; say so rather than looking hung. */
const reportRetry = (provider: string, attempt: number, error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.log(`  … ${provider} retry ${attempt}: ${message.slice(0, 110)}`);
};

loadEnvFile();

function loadEnvFile() {
  for (const name of ['.env.local', '.env']) {
    if (!existsSync(name)) continue;
    for (const line of readFileSync(name, 'utf8').split('\n')) {
      const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (!match) continue;
      const value = match[2].replace(/^["']|["']$/g, '');
      if (value && !process.env[match[1]]) process.env[match[1]] = value;
    }
  }
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const file = process.argv[2];
if (!file) {
  console.error('usage: node scripts/ingest-local.ts <file.pdf> [--chapters 1-5]');
  process.exit(1);
}

// The web app takes keys from each signed-in user; this CLI has no user, so it
// reads them from the environment and runs everything inside that context.
const credentials = credentialsFromEnv();

await withCredentials(credentials, main);

async function main() {
if (!isLlmConfigured()) {
  console.error(
    'No LLM provider configured. Put GEMINI_API_KEY or OPENROUTER_API_KEY in .env.local',
  );
  process.exit(1);
}

const outDir = arg('out') ?? '.ingest';
const concurrency = Number(arg('concurrency') ?? process.env.INGEST_CONCURRENCY ?? 2);
mkdirSync(outDir, { recursive: true });

console.log(`providers: ${providerChain().map((p) => p.name).join(' -> ')}`);
console.log(`reading ${file} ...`);

const book = await extractBook(new Uint8Array(readFileSync(file)), basename(file));
console.log(`extracted ${book.pageCount} pages`);

const emptyPages = book.pages.filter((p) => p.itemCount === 0).length;
if (emptyPages > book.pageCount * 0.5) {
  console.error(
    `${emptyPages}/${book.pageCount} pages have no text layer — this PDF needs OCR first.`,
  );
  process.exit(1);
}

const outlinePath = join(outDir, 'outline.json');
let outline: BookOutline;

if (existsSync(outlinePath) && !process.argv.includes('--refresh-outline')) {
  outline = JSON.parse(readFileSync(outlinePath, 'utf8'));
  console.log(`reusing cached outline (${outline.chapters.length} chapters)`);
} else {
  console.log('building chapter map ...');
  outline = await buildOutline(book, reportRetry);
  writeFileSync(outlinePath, JSON.stringify(outline, null, 2));
  console.log(`chapter map: ${outline.chapters.length} chapters -> ${outlinePath}`);
}

console.log(`  title: ${outline.title}`);
console.log(
  `  answer key: ${
    outline.answerKeyStart ? `pages ${outline.answerKeyStart}-${outline.answerKeyEnd}` : 'none'
  }`,
);
for (const c of outline.chapters.slice(0, 5)) {
  console.log(`  [${c.label ?? '-'}] ${c.title}  (p${c.pageStart}-${c.pageEnd})  ${c.part ?? ''}`);
}
if (outline.chapters.length > 5) console.log(`  ... +${outline.chapters.length - 5} more`);

if (process.argv.includes('--outline-only')) process.exit(0);

const range = arg('chapters');
const [from, to] = range
  ? range.split('-').map((n) => Number(n))
  : [1, outline.chapters.length];
const selected = outline.chapters.slice(from - 1, to ?? from);

const problems = validateOutline(book, outline);
if (problems.length > 0) {
  console.log(`\n!! chapter map looks wrong in ${problems.length} place(s):`);
  for (const p of problems.slice(0, 10)) console.log('   - ' + p);
  console.log('   A shifted label attaches the WRONG answer key to every chapter');
  console.log('   after it. Re-run with --refresh-outline before trusting this.');
}

const keyText = answerKeyText(book, outline);
const keySlices = sliceAnswerKey(keyText, outline.chapters.map((c) => c.label));
console.log(
  `answer key sliced into ${keySlices.size}/${outline.chapters.length} chapter blocks`,
);
console.log(`structuring ${selected.length} chapters (concurrency ${concurrency}) ...`);

let done = 0;
let failed = 0;
const queue = [...selected.entries()];

async function worker() {
  for (;;) {
    const next = queue.shift();
    if (!next) return;
    const [i, chapter] = next;
    const n = from + i;
    try {
      const content = await structureChapter(
        book,
        outline.title,
        chapter,
        keySlices.get(chapter.label ?? '') ?? null,
        reportRetry,
      );
      const path = join(outDir, `chapter-${String(n).padStart(3, '0')}.json`);
      writeFileSync(path, JSON.stringify({ chapter, content }, null, 2));
      done++;
      const vocab = content.sections.reduce((a, s) => a + s.vocab.length, 0);
      const questions = content.exercises.reduce((a, e) => a + e.questions.length, 0);
      const keyed = content.exercises.reduce(
        (a, e) => a + e.questions.filter((q) => q.answerKey.length > 0).length,
        0,
      );
      console.log(
        `  ok  [${chapter.label ?? n}] ${content.title} — ${content.sections.length} sections, ` +
          `${vocab} vocab, ${questions} questions (${keyed} with answers)`,
      );
    } catch (err) {
      failed++;
      console.error(`  FAIL [${chapter.label ?? n}] ${chapter.title}: ${(err as Error).message}`);
    }
  }
}

await Promise.all(Array.from({ length: concurrency }, worker));
console.log(`\ndone: ${done} ok, ${failed} failed -> ${outDir}/`);
}
