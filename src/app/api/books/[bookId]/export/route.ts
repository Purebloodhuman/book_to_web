import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { exportBook } from '@/lib/backup';
import { jsonRoute } from '@/lib/api';

export const runtime = 'nodejs';
export const maxDuration = 120;

/**
 * Download a converted book as a portable bundle.
 *
 * Reads through the caller's own client, so RLS decides what can be exported:
 * a book you cannot open is a book you cannot export.
 */
export const GET = jsonRoute(
  async (request: NextRequest, context: { params: Promise<{ bookId: string }> }) => {
    const { bookId } = await context.params;

    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 });

    const bundle = await exportBook(supabase, bookId);

    const slug =
      bundle.book.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 60) || 'book';

    return new NextResponse(JSON.stringify(bundle), {
      headers: {
        'content-type': 'application/json',
        'content-disposition': `attachment; filename="${slug}.bookshelf.json"`,
      },
    });
  },
);
