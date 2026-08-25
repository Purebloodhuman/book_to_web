import Link from 'next/link';
import { notFound } from 'next/navigation';
import { AppHeader } from '@/components/AppHeader';
import { ShareToggle } from '@/components/ShareToggle';
import { getBook, getBookContents, getProgress, type ChapterRow } from '@/lib/data';
import { getUser } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

export default async function BookPage({ params }: PageProps<'/books/[bookId]'>) {
  const { bookId } = await params;

  const book = await getBook(bookId);
  if (!book) notFound();

  const [{ parts, chapters }, progress, user] = await Promise.all([
    getBookContents(bookId),
    getProgress(bookId),
    getUser(),
  ]);
  const isOwner = user?.id === book.owner_id;

  // Chapters with no part fall into one unnamed group so nothing is hidden.
  const grouped = parts.map((part) => ({
    title: part.title,
    chapters: chapters.filter((c) => c.part_id === part.id),
  }));
  const ungrouped = chapters.filter((c) => c.part_id === null);
  if (ungrouped.length > 0) grouped.push({ title: '', chapters: ungrouped });

  const done = Object.values(progress).filter((p) => p.total > 0 && p.done >= p.total).length;
  const importedCount = chapters.filter((c) => c.imported).length;
  const pending = chapters.length - importedCount;

  return (
    <>
      <AppHeader crumbs={[{ label: 'Library', href: '/library' }, { label: book.title }]} />
      <main className="mx-auto w-full max-w-3xl flex-1 px-5 py-10">
        <header className="mb-8">
          <h1 className="font-serif text-3xl font-semibold tracking-tight text-ink">
            {book.title}
          </h1>
          {book.author && <p className="mt-1 text-muted">{book.author}</p>}
          <p className="mt-3 text-sm text-faint">
            {importedCount} of {chapters.length} chapters imported
            {done > 0 && ` · ${done} finished`}
          </p>

          {pending > 0 && isOwner && (
            <div className="mt-4 flex flex-wrap items-center gap-3 rounded-lg border border-warn/30 bg-warn-soft/50 px-4 py-3">
              <p className="text-sm text-ink">
                {pending} chapter{pending > 1 ? 's are' : ' is'} not imported yet.
              </p>
              <Link
                href={`/library/upload?book=${bookId}`}
                className="rounded-lg bg-ink px-3 py-1.5 text-xs font-medium text-paper"
              >
                Import more
              </Link>
            </div>
          )}
          <div className="mt-4 flex flex-wrap items-center gap-4">
            {isOwner && <ShareToggle bookId={bookId} visibility={book.visibility} />}
            {importedCount > 0 && (
              <a
                href={`/api/books/${bookId}/export`}
                className="text-xs text-muted underline underline-offset-2 transition-colors hover:text-ink"
              >
                Download backup
              </a>
            )}
          </div>
        </header>

        {chapters.length === 0 ? (
          <p className="rounded-xl border border-dashed border-rule px-5 py-10 text-center text-sm text-faint">
            This book has no chapters yet.
          </p>
        ) : (
          <div className="space-y-8">
            {grouped
              .filter((g) => g.chapters.length > 0)
              .map((group, i) => (
                <section key={group.title || i}>
                  {group.title && (
                    <h2 className="mb-2.5 font-sans text-xs font-semibold tracking-wider text-faint uppercase">
                      {group.title}
                    </h2>
                  )}
                  <ul className="overflow-hidden rounded-xl border border-rule bg-surface">
                    {group.chapters.map((chapter) => (
                      <ChapterRowItem
                        key={chapter.id}
                        bookId={bookId}
                        chapter={chapter}
                        progress={progress[chapter.id]}
                      />
                    ))}
                  </ul>
                </section>
              ))}
          </div>
        )}
      </main>
    </>
  );
}

function ChapterRowItem({
  bookId,
  chapter,
  progress,
}: {
  bookId: string;
  chapter: ChapterRow;
  progress?: { read: boolean; done: number; total: number };
}) {
  const complete = progress && progress.total > 0 && progress.done >= progress.total;

  // A chapter the outline listed but the import has not reached yet would open
  // an empty reader, so it is shown as pending rather than linked.
  if (!chapter.imported) {
    return (
      <li className="border-b border-rule last:border-b-0">
        <div className="flex items-center gap-3 px-4 py-3 opacity-45">
          <span className="w-7 shrink-0 text-right font-mono text-xs text-faint">
            {chapter.label ?? chapter.idx + 1}
          </span>
          <span className="min-w-0 flex-1 truncate font-serif text-[0.98rem] text-muted">
            {chapter.title}
          </span>
          <span className="shrink-0 text-[0.68rem] text-faint">Not imported</span>
        </div>
      </li>
    );
  }

  return (
    <li className="border-b border-rule last:border-b-0">
      <Link
        href={`/books/${bookId}/chapters/${chapter.id}`}
        className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-sunken"
      >
        <span className="w-7 shrink-0 text-right font-mono text-xs text-faint">
          {chapter.label ?? chapter.idx + 1}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate font-serif text-[0.98rem] text-ink">
            {chapter.title}
          </span>
        </span>
        {progress && progress.total > 0 && (
          <span
            className={`shrink-0 rounded-full px-2 py-0.5 text-[0.68rem] font-medium ${
              complete ? 'bg-ok-soft text-ok' : 'bg-sunken text-muted'
            }`}
          >
            {progress.done}/{progress.total}
          </span>
        )}
      </Link>
    </li>
  );
}
