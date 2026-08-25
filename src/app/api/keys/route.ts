import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getUser } from '@/lib/supabase/server';
import { addKey, deleteKey, listKeys, reviveKeys } from '@/lib/keys';
import { isEncryptionConfigured } from '@/lib/crypto';
import { jsonRoute } from '@/lib/api';

export const runtime = 'nodejs';

/**
 * A user's own provider keys.
 *
 * Responses never contain key material — only the last four characters, so a
 * person can tell their keys apart. There is deliberately no endpoint that
 * returns a stored key: once saved, a key can be used or deleted, never read
 * back.
 */

const addSchema = z.object({
  provider: z.enum(['gemini', 'openrouter']),
  key: z.string().min(12).max(500),
  label: z.string().max(60).optional(),
});

export const GET = jsonRoute(async () => {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 });

  return NextResponse.json({
    keys: await listKeys(user.id),
    encryptionReady: isEncryptionConfigured(),
  });
}, { keys: [] });

export const POST = jsonRoute(async (request: Request) => {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 });

  if (!isEncryptionConfigured()) {
    return NextResponse.json(
      { error: 'This server cannot store keys yet: APP_ENCRYPTION_KEY is not set.' },
      { status: 503 },
    );
  }

  const parsed = addSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Provide a provider and a key of at least 12 characters.' },
      { status: 400 },
    );
  }

  try {
    const key = await addKey(
      user.id,
      parsed.data.provider,
      parsed.data.key,
      parsed.data.label?.trim() || null,
    );
    return NextResponse.json({ key });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Could not save the key' },
      { status: 500 },
    );
  }
});

export const DELETE = jsonRoute(async (request: Request) => {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 });

  const id = new URL(request.url).searchParams.get('id');
  if (!id) return NextResponse.json({ error: 'id is required' }, { status: 400 });

  try {
    await deleteKey(user.id, id);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Could not remove the key' },
      { status: 500 },
    );
  }
});

/** Clears cooldowns, for when a user believes their allowance has reset. */
export const PATCH = jsonRoute(async () => {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 });

  await reviveKeys(user.id);
  return NextResponse.json({ keys: await listKeys(user.id) });
}, { keys: [] });
