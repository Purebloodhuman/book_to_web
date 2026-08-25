import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { jsonRoute } from '@/lib/api';

export const runtime = 'nodejs';

/**
 * One question's answer key, for an owner who is about to correct it.
 *
 * Kept off the page payload deliberately: the owner of a book is usually also
 * the person practising it, so shipping keys with the exercises would put the
 * answer above the answer box. Asking for one, one at a time, is a deliberate
 * act rather than a side effect of opening the page.
 */
export const GET = jsonRoute(async (request: NextRequest) => {
  const questionId = request.nextUrl.searchParams.get('questionId');
  if (!questionId) {
    return NextResponse.json({ error: 'questionId is required' }, { status: 400 });
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 });

  const { data } = await supabase
    .from('questions')
    .select('answer_key, exercises!inner ( chapters!inner ( books!inner ( owner_id ) ) )')
    .eq('id', questionId)
    .maybeSingle();

  const owner = (
    data?.exercises as unknown as
      | { chapters: { books: { owner_id: string } } }
      | undefined
  )?.chapters?.books?.owner_id;

  if (!data || owner !== user.id) {
    return NextResponse.json(
      { error: 'Only the owner of a book can see its answer keys.' },
      { status: 403 },
    );
  }

  return NextResponse.json({ answerKey: data.answer_key ?? [] });
});
