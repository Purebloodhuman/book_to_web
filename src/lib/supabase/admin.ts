import 'server-only';

import { createClient } from '@supabase/supabase-js';

/**
 * Service-role client. Bypasses RLS, so it is only ever used by the ingest
 * worker — which writes hundreds of rows across a dozen tables on behalf of a
 * user whose ownership has already been checked by the calling route.
 *
 * Never import this into anything that runs in the browser.
 */
export function createAdminClient() {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) {
    throw new Error(
      'SUPABASE_SERVICE_ROLE_KEY is not set. Copy the secret (service_role) key ' +
        'from Supabase -> Settings -> API Keys into .env.local, then restart the ' +
        'dev server so the new value is loaded.',
    );
  }

  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}
