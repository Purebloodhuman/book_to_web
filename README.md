# Bookshelf

Turns a study-book PDF into an interactive course: chapters, vocabulary shown
beside the prose it annotates, and exercises that mark a learner's answers with
explanations.

Nothing in the pipeline is specific to one title. A book is normalised into

```
book > part (optional) > chapter > section (A/B/C) + exercises > questions
```

and any workbook that fits that shape — vocabulary, grammar, test prep — imports
the same way.

## How an import works

1. **Extract.** `pdfjs-dist` gives glyph positions; `src/lib/pdf/extract.ts`
   rebuilds the page's visual lines from them. Two things the raw text stream
   loses are recovered here, because the whole import depends on them:
   superscript gloss markers are re-attached to the word they annotate, and
   two-column glossaries are kept from interleaving.
2. **Map.** One LLM call turns the bookmarks, printed contents and a per-page
   index into a chapter list with PDF page ranges, plus the answer key's range.
3. **Structure.** One LLM call per chapter produces sections, vocabulary and
   exercises. The matching slice of the printed answer key goes into the *same*
   call, so questions come back with ground-truth answers attached.

The import is resumable: `POST /api/ingest/step` performs one unit of work and
returns, and the browser polls it. A 300-page book therefore never needs a
single long request, which is what makes it work on Vercel.

## Marking

`answerKey + LLM`. An answer that matches the printed key (ignoring case,
punctuation and contraction spelling) is marked correct locally — no model call,
no wait. Everything else goes to the LLM *with* the key, which lets it accept a
valid paraphrase the book did not list while still deferring to the book on what
the exercise wants. Books with no printed key fall back to judging against the
rubric and the chapter's vocabulary.

The browser never receives `answer_key`; it is not selected by any read query.

## Setup

Step-by-step, including Vercel: [`docs/SETUP.md`](docs/SETUP.md). The short
version:

1. **Supabase.** Create a project, then run `db/schema.sql` in the SQL editor.
   It creates the tables, the RLS policies, and the private `books` storage
   bucket.
2. **Env.** `cp .env.example .env.local` and fill in the Supabase keys plus at
   least one of `GEMINI_API_KEY` / `OPENROUTER_API_KEY`.
3. **Auth.** In Supabase → Authentication → URL Configuration, add
   `http://localhost:3000/auth/callback` (and your deployed equivalent) as a
   redirect URL.

```bash
npm run dev
```

Then sign in with a magic link and upload a PDF at `/library/upload`.

## Trying the pipeline without Supabase

The fastest loop for tuning prompts against a new book writes JSON to disk:

```bash
node scripts/ingest-local.ts source_pdfs/evu-advanced.pdf --chapters 1-5
```

It caches the chapter map in `.ingest/outline.json`, so re-runs only redo the
chapters. `--outline-only` stops after the map; `--refresh-outline` rebuilds it.

## LLM providers

`src/lib/llm` fronts Gemini and OpenRouter with one interface. Two roles are
configured separately, because the jobs differ: `ingest` wants a long context and
careful structure-following, `grade` wants to be fast and cheap because it runs
on every answer. `LLM_PRIMARY` / `LLM_FALLBACK` set the order; a rate limit on
one provider falls through to the other rather than failing the request.

## Deploying

Vercel. Set the same environment variables in the project settings. The ingest
route declares `maxDuration = 300`, so on Hobby (60 s cap) lower
`INGEST_BATCH_SIZE` to 1–2.

## Layout

```
db/schema.sql              tables, RLS policies, storage bucket
src/lib/pdf/extract.ts     PDF -> layout-preserving text
src/lib/ingest/            prompts, zod schemas, pipeline, resumable worker
src/lib/llm/               Gemini + OpenRouter behind one interface
src/lib/grading.ts         answer-key fast path, then LLM marking
src/lib/markdown.ts        the Markdown subset section bodies are written in
src/components/            reader, vocabulary column, exercise runner
scripts/ingest-local.ts    PDF -> JSON on disk, no database needed
```
