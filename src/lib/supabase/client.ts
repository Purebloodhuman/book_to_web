'use client';

import { createBrowserClient } from '@supabase/ssr';

/** Supabase client for the browser. Runs as the signed-in user under RLS. */
export function createClient() {
  return createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
  );
}
