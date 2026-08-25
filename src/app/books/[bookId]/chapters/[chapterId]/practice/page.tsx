import Link from 'next/link';
import { notFound } from 'next/navigation';
import { AppHeader } from '@/components/AppHeader';
import { ExerciseRunner } from '@/components/ExerciseRunner';
import { getBook, getChapter, getChapterExercises } from '@/lib/data';

export const dynamic = 'force-dynamic';

export default async function PracticePage({
  params,
}: PageProps<'/books/[bookId]/chapters/[chapterId]/practice'>) {
  const { bookId, chapterId } = await params;

  const [book, chapterData, { exercises, attempts, isOwner }] = await Promise.all([
    getBook(bookId),
    getChapter(chapterId),
    getChapterExercises(chapterId),
  ]);
  if (!book || !chapterData) notFound();

  const { chapter, next } = chapterData;
  const questionCount = exercises.reduce((sum, e) => sum + e.questions.length, 0);
  const answered = Object.keys(attempts).length;

  return (
    <>
      <AppHeader
        crumbs={[
          { label: 'Library', href: '/library' },
          { label: book.title, href: `/books/${bookId}` },
          { label: chapter.label ? `Ch ${chapter.label}` : chapter.title, href: `/books/${bookId}/chapters/${chapterId}` },
          { label: 'Practice' },
        ]}
      />

      <main className="mx-auto w-full max-w-3xl flex-1 px-5 py-10">
        <header className="mb-8">
          <p className="mb-1 font-mono text-xs tracking-wide text-faint">
            Chapter {chapter.label ?? chapter.idx + 1} · Practice
          </p>
          <h1 className="font-serif text-2xl font-semibold tracking-tight text-ink">
            {chapter.title}
          </h1>
          <p className="mt-2 text-sm text-faint">
            {answered} of {questionCount} answered ·{' '}
            <Link
              href={`/books/${bookId}/chapters/${chapterId}`}
              className="text-accent underline underline-offset-2"
            >
              back to the chapter
            </Link>
          </p>
        </header>

        <ExerciseRunner exercises={exercises} attempts={attempts} canEdit={isOwner} />

        {next && (
          <div className="mt-12 border-t border-rule pt-6">
            <Link
              href={`/books/${bookId}/chapters/${next.id}`}
              className="inline-flex items-center gap-2 text-sm text-muted transition-colors hover:text-ink"
            >
              Next chapter: {next.title}
              <span aria-hidden>→</span>
            </Link>
          </div>
        )}
      </main>
    </>
  );
}
