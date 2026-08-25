import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Request-scoped API credentials.
 *
 * Keys belong to whoever is acting — the learner submitting an answer, or the
 * owner of the book being imported — so they cannot come from the environment
 * and cannot be module state. Threading them through every function down to
 * each provider would touch the whole pipeline and, worse, would silently fall
 * back to "no key" anywhere a call site was missed.
 *
 * AsyncLocalStorage scopes them to the async call tree instead: a route
 * establishes the context once, and any provider invoked underneath resolves
 * the right keys. Nothing outside a context can reach a key at all.
 */

export interface ProviderKey {
  /** Row id, so cooldowns and errors can be written back to the right key. */
  id: string;
  value: string;
  /** Last four characters — safe to log or show. */
  hint: string;
  label: string | null;
}

export interface LlmCredentials {
  gemini: ProviderKey[];
  openrouter: ProviderKey[];
  /**
   * Called when a provider refuses a key for quota, so the caller can persist
   * the cooldown. Optional: the CLI has nowhere to write it.
   */
  onKeyExhausted?: (keyId: string, until: Date, reason: string) => void;
}

const EMPTY: LlmCredentials = { gemini: [], openrouter: [] };

const storage = new AsyncLocalStorage<LlmCredentials>();

/** Run `fn` with these credentials available to every provider call inside it. */
export function withCredentials<T>(
  credentials: LlmCredentials,
  fn: () => Promise<T>,
): Promise<T> {
  return storage.run(credentials, fn);
}

/** Credentials for the current call tree, or empty outside a context. */
export function currentCredentials(): LlmCredentials {
  return storage.getStore() ?? EMPTY;
}

export function keysFor(provider: 'gemini' | 'openrouter'): ProviderKey[] {
  return currentCredentials()[provider] ?? [];
}

/**
 * Build credentials from environment variables.
 *
 * Only for the local ingest CLI, which has no signed-in user. The web app never
 * calls this — there, keys always come from the acting user's own records.
 */
export function credentialsFromEnv(): LlmCredentials {
  const parse = (...names: string[]): ProviderKey[] => {
    const seen = new Set<string>();
    const out: ProviderKey[] = [];
    for (const name of names) {
      for (const part of (process.env[name] ?? '').split(/[,;\n]/)) {
        const value = part.trim();
        if (!value || seen.has(value)) continue;
        seen.add(value);
        out.push({
          id: `env:${name}:${out.length}`,
          value,
          hint: value.slice(-4),
          label: name,
        });
      }
    }
    return out;
  };

  return {
    gemini: parse('GEMINI_API_KEY', 'GEMINI_API_KEYS'),
    openrouter: parse('OPENROUTER_API_KEY', 'OPENROUTER_API_KEYS'),
  };
}
