import Link from 'next/link';
import { AppHeader } from '@/components/AppHeader';
import { listBooks, type BookSummary } from '@/lib/data';

export const dynamic = 'force-dynamic';

export default async function LibraryPage() {
  const { mine, shared } = await listBooks();

  return (
    <>
      <AppHeader />
      <main className="mx-auto w-full max-w-6xl flex-1 px-5 py-10">
        <div className="mb-8 flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="font-serif text-2xl font-semibold text-ink">Library</h1>
            <p className="mt-1 text-sm text-muted">
              Books you have added, plus everything shared with everyone.
            </p>
          </div>
          <Link
            href="/library/upload"
            className="rounded-lg bg-ink px-4 py-2 text-sm font-medium text-paper"
          >
            Add a book
          </Link>
        </div>

        <Shelf title="Your books" books={mine} emptyHint="Upload a PDF to get started." />
        {shared.length > 0 && <Shelf title="Shared library" books={shared} />}
      </main>
    </>
  );
}

function Shelf({
  title,
  books,
  emptyHint,
}: {
  title: string;
  books: BookSummary[];
  emptyHint?: string;
}) {
  return (
    <section className="mb-10">
      <h2 className="mb-3 font-sans text-xs font-semibold tracking-wider text-faint uppercase">
        {title}
      </h2>

      {books.length === 0 ? (
        <p className="rounded-xl border border-dashed border-rule px-5 py-8 text-center text-sm text-faint">
          {emptyHint ?? 'Nothing here yet.'}
        </p>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {books.map((book) => (
            <li key={book.id}>
              <BookCard book={book} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function BookCard({ book }: { book: BookSummary }) {
  const ready = book.status === 'ready';
  const failed = book.status === 'failed';

  const card = (
    <div
      className={`h-full rounded-xl border bg-surface p-4 transition-colors ${
        ready ? 'border-rule hover:border-rule-strong' : 'border-dashed border-rule'
      }`}
    >
      <p className="font-serif text-[1.05rem] leading-snug font-semibold text-ink">
        {book.title}
      </p>
      {book.author && <p className="mt-0.5 text-sm text-muted">{book.author}</p>}

      <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
        {book.chapterCount > 0 && (
          <span className="text-faint">{book.chapterCount} chapters</span>
        )}
        {failed ? (
          <span className="rounded bg-bad-soft px-1.5 py-0.5 font-medium text-bad">
            Import failed
          </span>
        ) : (
          !ready && (
            <span className="rounded bg-warn-soft px-1.5 py-0.5 font-medium text-warn">
              Partly imported
            </span>
          )
        )}
        {book.visibility === 'public' && (
          <span className="rounded bg-sunken px-1.5 py-0.5 text-faint">Shared</span>
        )}
      </div>
    </div>
  );

  // A part-imported book is worth opening as soon as it has any chapters; only
  // one with nothing in it yet goes to the import screen instead.
  return (
    <Link
      href={
        book.chapterCount > 0
          ? `/books/${book.id}`
          : `/library/upload?book=${book.id}`
      }
    >
      {card}
    </Link>
  );
}
