/**
 * Advance a book's import from the command line, using the owner's stored keys.
 *
 * Same code path the web app uses — loadCredentials -> withCredentials ->
 * runStep — so this exercises the real thing rather than a parallel imitation.
 *
 *   node --import ./scripts/node/register.mjs scripts/run-import.ts <bookId> [batches]
 */
import { readFileSync } from 'node:fs';

for (const line of readFileSync('.env.local', 'utf8').split(/\r?\n/)) {
  const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
  if (m && m[2] && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
}

const { createAdminClient } = await import('../src/lib/supabase/admin.ts');
const { loadCredentials, countKeys } = await import('../src/lib/keys.ts');
const { withCredentials } = await import('../src/lib/llm/credentials.ts');
const { runStep } = await import('../src/lib/ingest/worker.ts');

const bookId = process.argv[2];
const batches = Number(process.argv[3] ?? 1);
const mode = (process.argv[4] as 'next' | 'retry') ?? 'next';
const db = createAdminClient();

const { data: book } = await db
  .from('books')
  .select('id, title, owner_id, status')
  .eq('id', bookId)
  .maybeSingle();

if (!book) {
  console.error('No such book:', bookId);
  process.exit(1);
}
console.log(`book: ${book.title} (${book.status})`);

const credentials = await loadCredentials(book.owner_id);
console.log(
  `keys usable: ${countKeys(credentials)} ` +
    `(gemini ${credentials.gemini.length}, openrouter ${credentials.openrouter.length})`,
);
for (const k of credentials.gemini) {
  console.log(`  gemini ••••${k.hint}${k.label ? ` [${k.label}]` : ''} decrypted ok`);
}

if (countKeys(credentials) === 0) {
  console.error('No usable keys for this user — nothing to run.');
  process.exit(1);
}

await withCredentials(credentials, async () => {
  for (let i = 0; i < batches; i++) {
    const started = Date.now();
    const result = await runStep(bookId, mode);
    const secs = ((Date.now() - started) / 1000).toFixed(0);

    console.log(
      `\nbatch ${i + 1}: ${result.status} in ${secs}s — ${result.message}` +
        (result.total ? ` [${result.cursor}/${result.total}]` : ''),
    );
    for (const c of result.imported ?? []) console.log(`   + [${c.label ?? '-'}] ${c.title}`);
    for (const f of result.skipped ?? []) console.log(`   ! ${f}`);

    if (result.done) break;
  }
});
