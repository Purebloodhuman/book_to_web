/**
 * Provider-agnostic LLM access.
 *
 * Two roles are configured independently, because the two jobs want different
 * models: `ingest` needs a long context and careful structure-following,
 * `grade` needs to be fast and cheap because it runs on every answer a learner
 * submits. Each role resolves to a primary provider with an optional fallback,
 * so a rate limit on one does not take the app down.
 */

import { gemini } from './gemini.ts';
import { openrouter } from './openrouter.ts';
import {
  LlmFormatError,
  LlmQuotaError,
  LlmRequestError,
  type GenerateOptions,
  type JsonOptions,
  type LlmProvider,
  type LlmResult,
  type LlmRole,
} from './types.ts';

export * from './types.ts';

const PROVIDERS: Record<string, LlmProvider> = {
  gemini,
  openrouter,
};

function resolve(name: string | undefined): LlmProvider | null {
  if (!name) return null;
  const provider = PROVIDERS[name.trim().toLowerCase()];
  return provider?.isConfigured() ? provider : null;
}

/** Providers to try, in order, for a role. */
export function providerChain(): LlmProvider[] {
  const primary = resolve(process.env.LLM_PRIMARY) ?? resolve('gemini');
  const fallback = resolve(process.env.LLM_FALLBACK) ?? resolve('openrouter');

  const chain: LlmProvider[] = [];
  for (const p of [primary, fallback]) {
    if (p && !chain.includes(p)) chain.push(p);
  }
  // Nothing explicitly configured: use whatever has a key.
  if (chain.length === 0) {
    for (const p of Object.values(PROVIDERS)) if (p.isConfigured()) chain.push(p);
  }
  return chain;
}

export function isLlmConfigured(): boolean {
  return providerChain().length > 0;
}

/** Key-pool state for every configured provider, for status reporting. */
export function keyPools(role: LlmRole = 'ingest') {
  return providerChain().map((p) => ({
    provider: p.name,
    models: p.modelsFor(role),
    ...p.keyPool(role),
  }));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Attempts per provider, and how long to wait between them.
 *
 * The dominant transient failure is a 503 "model overloaded" from a busy
 * frontier model, and that congestion lasts tens of seconds — far longer than
 * a sub-second backoff rides out. So the schedule stretches to ~2 minutes
 * total, which is cheap next to restarting a book-length import. Jitter keeps
 * a batch of parallel chapter calls from retrying in lockstep and re-creating
 * the spike they are backing off from.
 */
const RETRY_DELAYS_MS = [2_000, 6_000, 15_000, 30_000, 60_000];

function backoff(attempt: number): number {
  const base = RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
  return base + Math.random() * base * 0.3;
}

/** Run one text generation, falling through the provider chain on failure. */
export async function generate(
  role: LlmRole,
  options: GenerateOptions,
): Promise<LlmResult> {
  const chain = providerChain();
  if (chain.length === 0) {
    throw new LlmRequestError(
      'No LLM provider configured. Set GEMINI_API_KEY or OPENROUTER_API_KEY.',
      0,
      'none',
    );
  }

  let lastError: unknown;

  for (const provider of chain) {
    const attempts = RETRY_DELAYS_MS.length + 1;

    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        // The model is left for the provider to choose: it walks that role's
        // chain, and picking one here would collapse the chain to its head.
        return await provider.generate({ ...options, role });
      } catch (err) {
        lastError = err;

        // An exhausted allowance is not congestion: the provider already tried
        // every key it has, and waiting inside this request cannot help. Move
        // to the next provider, or surface it so the caller can ask the person
        // whether to add keys or change model.
        if (err instanceof LlmQuotaError) break;

        const retryable = err instanceof LlmRequestError && err.retryable;
        // A bad key or malformed request will fail identically forever; only
        // congestion and outages are worth waiting on.
        if (!retryable || attempt === attempts - 1) break;
        options.onRetry?.(provider.name, attempt + 1, err);

        // Prefer the provider's own instruction over our schedule — it knows
        // when its quota window actually reopens.
        const asked =
          err instanceof LlmRequestError ? err.retryAfterMs : undefined;
        await sleep(asked ? asked + 500 : backoff(attempt));
      }
    }
  }

  throw lastError;
}

/**
 * Pull a JSON value out of a model response.
 *
 * Models fence their JSON, prefix it with a sentence, or both — even when asked
 * not to. Rather than fail the whole ingest over that, find the outermost
 * bracketed span and parse it.
 */
export function extractJson(raw: string): unknown {
  const text = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');

  const direct = tryParse(text);
  if (direct !== undefined) return direct;

  const starts = [text.indexOf('{'), text.indexOf('[')].filter((i) => i >= 0);
  if (starts.length === 0) throw new LlmFormatError('No JSON found in response', raw);
  const start = Math.min(...starts);
  const closer = text[start] === '{' ? '}' : ']';
  const end = text.lastIndexOf(closer);
  if (end <= start) throw new LlmFormatError('Unterminated JSON in response', raw);

  const span = text.slice(start, end + 1);
  const parsed = tryParse(span) ?? tryParse(stripTrailingCommas(span));
  if (parsed === undefined) {
    throw new LlmFormatError('Response was not valid JSON', raw);
  }
  return parsed;
}

function tryParse(text: string): unknown | undefined {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function stripTrailingCommas(text: string): string {
  return text.replace(/,\s*([}\]])/g, '$1');
}

/**
 * Generate a value matching a Zod schema. On a validation failure the errors
 * are handed back to the model once so it can repair its own output, which is
 * cheaper and more reliable than regenerating from scratch.
 */
export async function generateJson<T>(
  role: LlmRole,
  options: JsonOptions<T>,
): Promise<{ value: T; result: LlmResult }> {
  const { schema, repairAttempts = 1, ...rest } = options;
  let prompt = rest.prompt;
  let lastError = '';

  for (let attempt = 0; attempt <= repairAttempts; attempt++) {
    const result = await generate(role, { ...rest, prompt, json: true });

    try {
      const parsed = schema.safeParse(extractJson(result.text));
      if (parsed.success) return { value: parsed.data, result };
      lastError = parsed.error.issues
        .slice(0, 12)
        .map((i) => `- ${i.path.join('.') || '(root)'}: ${i.message}`)
        .join('\n');
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }

    prompt =
      `${rest.prompt}\n\n` +
      `Your previous reply could not be used. Fix these problems and reply ` +
      `with the corrected JSON only:\n${lastError}\n\n` +
      `Previous reply:\n${result.text.slice(0, 4000)}`;
  }

  throw new LlmFormatError(
    `Model output failed schema validation after ${repairAttempts + 1} attempts:\n${lastError}`,
    '',
  );
}
