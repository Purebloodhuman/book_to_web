/**
 * A rotating pool of API keys for one provider.
 *
 * Free tiers are metered per key, so N keys give N times the daily allowance.
 * The value of pooling is not just having spares: when a key is refused for
 * quota, the request can move to another key *immediately* rather than sleeping
 * out the provider's suggested wait. Backoff is the right response to
 * congestion; it is the wrong response to an exhausted allowance, because the
 * allowance will not have returned when the sleep ends.
 *
 * Cooldowns are held in module memory. That is per server instance, so a
 * serverless deployment rediscovers exhausted keys after a cold start — at the
 * cost of one wasted request per key, which is cheaper than any shared store.
 */

import { keysFor, currentCredentials, type ProviderKey } from './credentials.ts';

export type PooledKey = ProviderKey;

/**
 * When each key becomes usable again, as epoch milliseconds.
 *
 * Keyed by key *and* model, because that is how providers meter: a key with no
 * allowance left on one model still has a full allowance on another. Cooling a
 * key globally would throw away most of a pool's capacity the moment one model
 * ran out.
 */
const cooldownUntil = new Map<string, number>();

/** Consecutive quota refusals, to escalate a cooldown that is not working. */
const refusals = new Map<string, number>();

const slot = (keyId: string, model: string) => `${keyId}::${model}`;

/**
 * Escalating cooldowns for repeated quota refusals.
 *
 * Providers report a per-minute-shaped delay ("retry in 56s") even when the
 * limit that was hit is a daily one, so obeying it literally means retrying
 * into a closed window every minute for the rest of the day. Each successive
 * refusal of the same key therefore backs off harder, on the reasoning that a
 * limit which did not clear after several honest waits is not a per-minute
 * limit at all.
 */
const ESCALATION_MS = [60_000, 5 * 60_000, 30 * 60_000, 3 * 60 * 60_000];

/** Round-robin offset, so successive requests do not all hammer key one. */
let rotation = 0;

/** The acting user's keys for a provider, from the ambient credentials. */
export function readKeys(provider: 'gemini' | 'openrouter'): PooledKey[] {
  return keysFor(provider);
}

/** Keys not currently in cooldown, ordered so load spreads across them. */
export function availableKeys(keys: PooledKey[], model: string): PooledKey[] {
  const now = Date.now();
  const usable = keys.filter((k) => (cooldownUntil.get(slot(k.id, model)) ?? 0) <= now);
  if (usable.length <= 1) return usable;

  const offset = rotation++ % usable.length;
  return [...usable.slice(offset), ...usable.slice(0, offset)];
}

/** Take a key out of rotation until its allowance is expected back. */
export function markExhausted(
  key: PooledKey,
  model: string,
  forMs: number,
  reason = '',
): void {
  const id = slot(key.id, model);
  const strikes = (refusals.get(id) ?? 0) + 1;
  refusals.set(id, strikes);

  // Honour the provider's own figure the first time; escalate past it once it
  // has demonstrably not been long enough.
  const escalated = ESCALATION_MS[Math.min(strikes - 1, ESCALATION_MS.length - 1)];
  const wait = strikes === 1 ? Math.max(forMs, 1000) : Math.max(forMs, escalated);

  const until = Date.now() + wait;
  const current = cooldownUntil.get(id) ?? 0;
  // Never shorten an existing cooldown.
  if (until > current) {
    cooldownUntil.set(id, until);
    // Persisting it means a restart, or another server instance, still knows
    // this key is spent instead of rediscovering it one wasted call at a time.
    currentCredentials().onKeyExhausted?.(key.id, new Date(until), reason);
  }
}

/** A key worked, so its refusal streak is over. */
export function markSucceeded(key: PooledKey, model: string): void {
  refusals.delete(slot(key.id, model));
}

/** Earliest moment any key comes back, or null if none are cooling down. */
export function nextAvailableAt(keys: PooledKey[], models: string[]): number | null {
  const times: number[] = [];
  for (const k of keys) {
    for (const m of models) {
      const t = cooldownUntil.get(slot(k.id, m)) ?? 0;
      if (t > Date.now()) times.push(t);
    }
  }
  return times.length > 0 ? Math.min(...times) : null;
}

/** How many keys are configured and how many are usable right now. */
export function poolStatus(
  keys: PooledKey[],
  models: string[],
): { total: number; available: number; nextAvailableAt: number | null } {
  // A key counts as available while any model in the chain can still use it.
  const usable = keys.filter((k) =>
    models.some((m) => (cooldownUntil.get(slot(k.id, m)) ?? 0) <= Date.now()),
  );

  return {
    total: keys.length,
    available: usable.length,
    nextAvailableAt: nextAvailableAt(keys, models),
  };
}

/** Clears every cooldown. Used when the caller says new keys were added. */
export function resetCooldowns(): void {
  cooldownUntil.clear();
  refusals.clear();
}
