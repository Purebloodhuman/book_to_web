import 'server-only';

import { createAdminClient } from '@/lib/supabase/admin';
import { decryptSecret, encryptSecret, keyHint } from '@/lib/crypto';
import type { LlmCredentials, ProviderKey } from '@/lib/llm/credentials';

export type Provider = 'gemini' | 'openrouter';

/**
 * Turn a Supabase error into something a person can act on.
 *
 * A missing table means the schema was never applied — a setup step, not a
 * fault — and saying so beats surfacing PostgREST's internal wording.
 */
function describe(error: { code?: string; message: string }, action: string): Error {
  if (error.code === 'PGRST205' || /Could not find the table/i.test(error.message)) {
    return new Error(
      'The API keys table does not exist yet. Run db/schema.sql in the Supabase ' +
        'SQL editor to finish setting this project up.',
    );
  }
  return new Error(`${action}: ${error.message}`);
}

export interface KeyRecord {
  id: string;
  provider: Provider;
  label: string | null;
  hint: string;
  disabled: boolean;
  exhaustedUntil: string | null;
  lastUsedAt: string | null;
  lastError: string | null;
  createdAt: string;
}

/**
 * Access to users' own provider keys.
 *
 * Everything here runs as the service role, because the table has RLS enabled
 * with no client-facing policy: a key must never be reachable from the browser,
 * not even its ciphertext. Ownership is therefore checked in this module by
 * always filtering on `user_id`.
 */

/** Keys a user can see, without any secret material. */
export async function listKeys(userId: string): Promise<KeyRecord[]> {
  const db = createAdminClient();
  const { data, error } = await db
    .from('user_api_keys')
    .select(
      'id, provider, label, hint, disabled, exhausted_until, last_used_at, last_error, created_at',
    )
    .eq('user_id', userId)
    .order('created_at');

  if (error) throw describe(error, 'Could not read your keys');

  return (data ?? []).map((row) => ({
    id: row.id,
    provider: row.provider as Provider,
    label: row.label,
    hint: row.hint,
    disabled: row.disabled,
    exhaustedUntil: row.exhausted_until,
    lastUsedAt: row.last_used_at,
    lastError: row.last_error,
    createdAt: row.created_at,
  }));
}

export async function addKey(
  userId: string,
  provider: Provider,
  value: string,
  label: string | null,
): Promise<KeyRecord> {
  const trimmed = value.trim();
  if (trimmed.length < 12) throw new Error('That does not look like an API key.');

  const db = createAdminClient();
  const { data, error } = await db
    .from('user_api_keys')
    .insert({
      user_id: userId,
      provider,
      label,
      secret: encryptSecret(trimmed),
      hint: keyHint(trimmed),
    })
    .select('id, provider, label, hint, disabled, exhausted_until, last_used_at, last_error, created_at')
    .single();

  if (error) throw describe(error, 'Could not save the key');

  return {
    id: data.id,
    provider: data.provider as Provider,
    label: data.label,
    hint: data.hint,
    disabled: data.disabled,
    exhaustedUntil: data.exhausted_until,
    lastUsedAt: data.last_used_at,
    lastError: data.last_error,
    createdAt: data.created_at,
  };
}

export async function deleteKey(userId: string, keyId: string): Promise<void> {
  const db = createAdminClient();
  const { error } = await db
    .from('user_api_keys')
    .delete()
    .eq('id', keyId)
    .eq('user_id', userId); // ownership, enforced here since RLS is bypassed

  if (error) throw describe(error, 'Could not remove the key');
}

/** Clear a cooldown so a key is retried immediately. */
export async function reviveKeys(userId: string): Promise<void> {
  const db = createAdminClient();
  await db
    .from('user_api_keys')
    .update({ exhausted_until: null, last_error: null })
    .eq('user_id', userId);
}

/**
 * Load a user's keys, decrypted, ready to be put into a credentials context.
 *
 * Keys that are disabled or still cooling down are left out, so the provider
 * never spends a call rediscovering that they are unavailable.
 */
export async function loadCredentials(userId: string): Promise<LlmCredentials> {
  const db = createAdminClient();
  const { data, error } = await db
    .from('user_api_keys')
    .select('id, provider, label, hint, secret, exhausted_until')
    .eq('user_id', userId)
    .eq('disabled', false)
    .order('created_at');

  if (error) throw describe(error, 'Could not read your keys');

  const now = Date.now();
  const credentials: LlmCredentials = {
    gemini: [],
    openrouter: [],
    onKeyExhausted: (keyId, until, reason) => {
      // Fire and forget: a failure to record the cooldown must not fail the
      // request that discovered it. The in-memory cooldown still applies.
      void db
        .from('user_api_keys')
        .update({ exhausted_until: until.toISOString(), last_error: reason.slice(0, 500) })
        .eq('id', keyId)
        .then(undefined, () => {});
    },
  };

  for (const row of data ?? []) {
    if (row.exhausted_until && new Date(row.exhausted_until).getTime() > now) continue;

    let value: string;
    try {
      value = decryptSecret(row.secret);
    } catch {
      // A key encrypted under a different APP_ENCRYPTION_KEY cannot be used;
      // skip it rather than failing every request.
      continue;
    }

    const key: ProviderKey = { id: row.id, value, hint: row.hint, label: row.label };
    if (row.provider === 'gemini') credentials.gemini.push(key);
    else if (row.provider === 'openrouter') credentials.openrouter.push(key);
  }

  return credentials;
}

/** Total usable keys, for telling a user why nothing is working. */
export function countKeys(credentials: LlmCredentials): number {
  return credentials.gemini.length + credentials.openrouter.length;
}
