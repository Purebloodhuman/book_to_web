/**
 * Drive a book's import to completion, retrying the chapters that failed.
 *
 * Runs the same code path as the web app, so anything it recovers is recovered
 * for real. Quota refusals are waited out rather than treated as failures,
 * because on a free tier they are the normal state of affairs rather than an
 * error — the allowance simply returns later.
 *
 *   node --import ./scripts/node/register.mjs scripts/finish-import.ts <bookId>
 */
import { readFileSync } from 'node:fs';

for (const line of readFileSync('.env.local', 'utf8').split(/\r?\n/)) {
  const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
  if (m && m[2] && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
}

const { createAdminClient } = await import('../src/lib/supabase/admin.ts');
const { loadCredentials, countKeys } = await import('../src/lib/keys.ts');
const { withCredentials } = await import('../src/lib/llm/credentials.ts');
const { runStep, findMissingChapters } = await import('../src/lib/ingest/worker.ts');
const { LlmQuotaError } = await import('../src/lib/llm/types.ts');

const bookId = process.argv[2];
/** Give up after this long rather than looping forever. */
const deadline = Date.now() + Number(process.argv[3] ?? 6) * 60 * 60 * 1000;

const db = createAdminClient();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toLocaleTimeString();

const { data: book } = await db
  .from('books')
  .select('id, title, owner_id')
  .eq('id', bookId)
  .maybeSingle();

if (!book) {
  console.error('No such book:', bookId);
  process.exit(1);
}

console.log(`${stamp()} finishing "${book.title}"`);

let round = 0;
let recovered = 0;
let quotaWaits = 0;

for (;;) {
  if (Date.now() > deadline) {
    console.log(`${stamp()} stopping: time limit reached.`);
    break;
  }

  // Reloaded each round so cooldowns recorded by the last round are respected,
  // and any key added in the meantime is picked up.
  const credentials = await loadCredentials(book.owner_id);
  const { data: job } = await db
    .from('ingest_jobs')
    .select('cursor')
    .eq('book_id', bookId)
    .maybeSingle();

  const missing = await findMissingChapters(db, bookId, job?.cursor ?? 0);

  if (missing.length === 0) {
    console.log(`${stamp()} every chapter has content. Done.`);
    break;
  }

  if (countKeys(credentials) === 0) {
    // All keys are cooling down. Wait for the earliest to return.
    const { data: keys } = await db
      .from('user_api_keys')
      .select('exhausted_until')
      .eq('user_id', book.owner_id)
      .eq('disabled', false);

    const soonest = (keys ?? [])
      .map((k) => (k.exhausted_until ? new Date(k.exhausted_until).getTime() : 0))
      .filter((t) => t > Date.now())
      .sort((a, b) => a - b)[0];

    const waitMs = soonest ? Math.min(soonest - Date.now() + 2000, 15 * 60_000) : 60_000;
    quotaWaits++;
    console.log(
      `${stamp()} no usable keys (${missing.length} chapters left) — waiting ${Math.round(waitMs / 1000)}s`,
    );
    await sleep(waitMs);
    continue;
  }

  round++;
  try {
    const result = await withCredentials(credentials, () => runStep(bookId, 'retry'));
    const got = result.imported?.length ?? 0;
    recovered += got;

    console.log(
      `${stamp()} round ${round}: +${got} recovered, ${missing.length - got} left` +
        (result.skipped?.length ? ` (${result.skipped.length} failed again)` : ''),
    );
    for (const c of result.imported ?? []) {
      console.log(`         + [${c.label ?? '-'}] ${c.title}`);
    }

    // Nothing recovered and nothing to wait for means the failures are not
    // transient; stop rather than spinning on them.
    if (got === 0 && (result.skipped?.length ?? 0) > 0) {
      console.log(`${stamp()} a whole round failed without a quota block:`);
      for (const f of result.skipped ?? []) console.log(`         ! ${f}`);
      await sleep(30_000);
    }
  } catch (err) {
    if (err instanceof LlmQuotaError) {
      const waitMs = err.retryAt
        ? Math.min(Math.max(err.retryAt - Date.now(), 5_000), 15 * 60_000)
        : 60_000;
      quotaWaits++;
      console.log(`${stamp()} out of quota — waiting ${Math.round(waitMs / 1000)}s`);
      await sleep(waitMs);
      continue;
    }
    console.error(`${stamp()} round ${round} error:`, err instanceof Error ? err.message : err);
    await sleep(15_000);
  }
}

const { data: job } = await db
  .from('ingest_jobs')
  .select('cursor')
  .eq('book_id', bookId)
  .maybeSingle();
const left = await findMissingChapters(db, bookId, job?.cursor ?? 0);

console.log(
  `\n${stamp()} finished: ${recovered} chapters recovered over ${round} rounds ` +
    `(${quotaWaits} quota waits). ${left.length} still missing.`,
);
if (left.length > 0) {
  console.log('missing:', left.map((c) => c.label ?? c.idx).join(', '));
}
