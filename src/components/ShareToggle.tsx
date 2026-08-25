import { revalidatePath } from 'next/cache';
import { createClient } from '@/lib/supabase/server';

/**
 * Moves a book between the owner's private shelf and the shared library.
 * Only rendered for the owner; RLS enforces the same rule server-side.
 */
export function ShareToggle({
  bookId,
  visibility,
}: {
  bookId: string;
  visibility: 'public' | 'private';
}) {
  const isPublic = visibility === 'public';

  async function toggle() {
    'use server';
    const supabase = await createClient();
    await supabase
      .from('books')
      .update({ visibility: isPublic ? 'private' : 'public' })
      .eq('id', bookId);
    revalidatePath(`/books/${bookId}`);
    revalidatePath('/library');
  }

  return (
    <form action={toggle} className="flex items-center gap-2">
      <button
        type="submit"
        className="rounded-lg border border-rule px-3 py-1.5 text-xs font-medium text-muted transition-colors hover:border-rule-strong hover:text-ink"
      >
        {isPublic ? 'Make private' : 'Share with everyone'}
      </button>
      <span className="text-xs text-faint">
        {isPublic ? 'In the shared library' : 'Only you can see this'}
      </span>
    </form>
  );
}
