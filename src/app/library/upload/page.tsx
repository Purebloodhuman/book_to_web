import { AppHeader } from '@/components/AppHeader';
import { UploadFlow } from '@/components/UploadFlow';

export default async function UploadPage({ searchParams }: PageProps<'/library/upload'>) {
  const params = await searchParams;
  const resume = typeof params.book === 'string' ? params.book : null;

  return (
    <>
      <AppHeader crumbs={[{ label: 'Library', href: '/library' }, { label: 'Add a book' }]} />
      <main className="mx-auto w-full max-w-xl flex-1 px-5 py-10">
        <h1 className="font-serif text-2xl font-semibold text-ink">Add a book</h1>
        <p className="mt-1 mb-8 text-sm leading-relaxed text-muted">
          Upload a PDF with selectable text. It is split into chapters, its vocabulary
          and exercises are pulled out, and its answer key — if it has one — becomes the
          ground truth for marking.
        </p>
        <UploadFlow resumeBookId={resume} />
      </main>
    </>
  );
}
