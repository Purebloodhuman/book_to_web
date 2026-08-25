import Link from 'next/link';
import { notFound } from 'next/navigation';
import { AppHeader } from '@/components/AppHeader';
import { ChapterReader } from '@/components/ChapterReader';
import { ReconvertButton } from '@/components/ReconvertButton';
import { getBook, getChapter } from '@/lib/data';

export const dynamic = 'force-dynamic';

export default async function ChapterPage({
  params,
}: PageProps<'/books/[bookId]/chapters/[chapterId]'>) {
  const { bookId, chapterId } = await params;

  const [book, data] = await Promise.all([getBook(bookId), getChapter(chapterId)]);
  if (!book || !data) notFound();

  const { chapter, sections, prev, next, isOwner } = data;
  const vocabCount = sections.reduce((sum, s) => sum + s.vocab.length, 0);

  return (
    <>
      <AppHeader
        crumbs={[
          { label: 'Library', href: '/library' },
          { label: book.title, href: `/books/${bookId}` },
          { label: chapter.label ? `Ch ${chapter.label}` : chapter.title },
        ]}
      />

      <main className="mx-auto w-full max-w-5xl flex-1 px-5 py-10">
        <header className="mb-10">
          <p className="mb-1 font-mono text-xs tracking-wide text-faint">
            Chapter {chapter.label ?? chapter.idx + 1}
          </p>
          <h1 className="font-serif text-3xl font-semibold tracking-tight text-ink">
            {chapter.title}
          </h1>
          {chapter.summary && (
            <p className="mt-2 max-w-2xl text-[0.95rem] leading-relaxed text-muted">
              {chapter.summary}
            </p>
          )}
          {vocabCount > 0 && (
            <p className="mt-3 text-sm text-faint">{vocabCount} words to learn</p>
          )}
          {isOwner && (
            <div className="mt-4">
              <ReconvertButton chapterId={chapterId} />
            </div>
          )}
        </header>

        <ChapterReader sections={sections} isOwner={isOwner} />

        <div className="mt-14 border-t border-rule pt-6">
          <Link
            href={`/books/${bookId}/chapters/${chapterId}/practice`}
            className="inline-flex items-center gap-2 rounded-lg bg-ink px-5 py-2.5 text-sm font-medium text-paper"
          >
            Practise this chapter
            <span aria-hidden>→</span>
          </Link>

          <nav className="mt-6 flex justify-between gap-4 text-sm">
            {prev ? (
              <Link
                href={`/books/${bookId}/chapters/${prev.id}`}
                className="min-w-0 text-muted transition-colors hover:text-ink"
              >
                <span className="block text-xs text-faint">Previous</span>
                <span className="block truncate">{prev.title}</span>
              </Link>
            ) : (
              <span />
            )}
            {next && (
              <Link
                href={`/books/${bookId}/chapters/${next.id}`}
                className="min-w-0 text-right text-muted transition-colors hover:text-ink"
              >
                <span className="block text-xs text-faint">Next</span>
                <span className="block truncate">{next.title}</span>
              </Link>
            )}
          </nav>
        </div>
      </main>
    </>
  );
}
