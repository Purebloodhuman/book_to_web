import { NextResponse } from 'next/server';
import { getUser } from '@/lib/supabase/server';
import { keyPools, providerChain } from '@/lib/llm';
import { loadCredentials } from '@/lib/keys';
import { withCredentials } from '@/lib/llm/credentials';
import { jsonRoute } from '@/lib/api';

export const runtime = 'nodejs';

/**
 * Models the configured keys can actually use, asked of the provider rather
 * than hardcoded — a baked-in list goes stale, and a model that has been
 * withdrawn or is out of quota looks identical to one that works until it is
 * tried.
 */
export const GET = jsonRoute(async () => {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 });

  const credentials = await loadCredentials(user.id);

  // providerChain and keyPool both read the ambient credentials, so this whole
  // report has to be produced inside the user's own context.
  return withCredentials(credentials, async () => {
  const pools = keyPools();
  const chain = providerChain();

  const gemini = chain.find((p) => p.name === 'gemini');
  let models: string[] = [];

  if (gemini) {
    const key = credentials.gemini[0];
    if (key) {
      try {
        const res = await fetch(
          'https://generativelanguage.googleapis.com/v1beta/models?pageSize=200',
          { headers: { 'x-goog-api-key': key.value } },
        );
        const data = (await res.json()) as {
          models?: { name?: string; supportedGenerationMethods?: string[] }[];
        };

        models = (data.models ?? [])
          .filter((m) => m.supportedGenerationMethods?.includes('generateContent'))
          .map((m) => (m.name ?? '').replace(/^models\//, ''))
          // Text generation only: drop image, audio, TTS and robotics variants.
          .filter(
            (name) =>
              name.startsWith('gemini') &&
              !/(image|tts|audio|robotics|computer-use|embedding|omni)/.test(name),
          )
          .sort();
      } catch {
        models = [];
      }
    }
  }

  return NextResponse.json({
    current: {
      ingest: chain[0]?.modelFor('ingest') ?? null,
      grade: chain[0]?.modelFor('grade') ?? null,
    },
    models,
    pools,
  });
  });
}, { models: [], pools: [] });
