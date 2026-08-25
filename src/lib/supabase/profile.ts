import type { SupabaseClient } from '@supabase/supabase-js';
import type { User } from '@supabase/supabase-js';

/**
 * Make sure the signed-in user has a `profiles` row.
 *
 * `books.owner_id` and `attempts.user_id` both reference `profiles`, so a user
 * without one cannot write anything — the insert fails on a foreign key. A
 * database trigger creates the row at signup, but that only covers accounts
 * created *after* the schema was installed: anyone who signed in while the
 * project was still being set up has an `auth.users` row and no profile.
 *
 * Rather than depend on that trigger having fired, every write path calls this
 * first. It is a no-op after the first time, and RLS still restricts the caller
 * to their own row.
 */
export async function ensureProfile(
  supabase: SupabaseClient,
  user: User,
): Promise<void> {
  const { error } = await supabase.from('profiles').upsert(
    {
      id: user.id,
      email: user.email,
      display_name: user.email?.split('@')[0] ?? null,
    },
    { onConflict: 'id', ignoreDuplicates: true },
  );

  if (error) {
    throw new Error(`Could not prepare your profile: ${error.message}`);
  }
}
