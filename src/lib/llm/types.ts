import type { ZodType } from 'zod';

export type LlmRole = 'ingest' | 'grade';

export interface GenerateOptions {
  system?: string;
  prompt: string;
  /** Ask the provider for JSON rather than prose. */
  json?: boolean;
  temperature?: number;
  maxTokens?: number;
  /** Override the model the role would otherwise select. */
  model?: string;
  signal?: AbortSignal;
  /** Called before each retry, so long imports can report why they are waiting. */
  onRetry?: (provider: string, attempt: number, error: unknown) => void;
  /** Which job this is, so the provider can pick that role's model chain. */
  role?: LlmRole;
}

export interface LlmUsage {
  inputTokens?: number;
  outputTokens?: number;
}

export interface LlmResult {
  text: string;
  model: string;
  provider: string;
  usage?: LlmUsage;
}

export interface KeyPoolStatus {
  total: number;
  available: number;
  /** Epoch ms when the earliest cooled-down key returns. */
  nextAvailableAt: number | null;
}

export interface LlmProvider {
  readonly name: string;
  /** Model this provider uses for a given role, from env config. */
  modelFor(role: LlmRole): string;
  /**
   * Models to try in order for a role. Each has its own allowance, so falling
   * through the list is what keeps work going once one runs out.
   */
  modelsFor(role: LlmRole): string[];
  isConfigured(): boolean;
  /** How many keys are configured, and how many are usable right now. */
  keyPool(role?: LlmRole): KeyPoolStatus;
  generate(options: GenerateOptions): Promise<LlmResult>;
}

export interface JsonOptions<T> extends GenerateOptions {
  schema: ZodType<T>;
  /** How many times to send validation errors back for repair. Default 1. */
  repairAttempts?: number;
}

// Fields are declared and assigned explicitly rather than as constructor
// parameter properties: the CLI scripts run these modules through Node's
// type-stripping loader, which rejects that syntax.

/** Thrown when a provider responds but the payload is unusable. */
export class LlmFormatError extends Error {
  readonly raw: string;

  constructor(message: string, raw: string) {
    super(message);
    this.name = 'LlmFormatError';
    this.raw = raw;
  }
}

/** Thrown when the HTTP call itself failed. Retryable statuses are flagged. */
export class LlmRequestError extends Error {
  readonly status: number;
  readonly provider: string;
  /**
   * How long the provider asked us to wait, in ms, when it said so. Honouring
   * this is what keeps a rate-limited import from burning its retries early
   * and failing while the quota window is still closed.
   */
  readonly retryAfterMs?: number;

  constructor(
    message: string,
    status: number,
    provider: string,
    retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'LlmRequestError';
    this.status = status;
    this.provider = provider;
    this.retryAfterMs = retryAfterMs;
  }

  get retryable(): boolean {
    return this.status === 429 || this.status >= 500 || this.status === 0;
  }
}

/**
 * Every configured key for a provider has spent its allowance.
 *
 * Distinct from a retryable error on purpose: no amount of waiting inside one
 * request will fix it. The caller should stop and ask the person what to do —
 * add more keys, or move to a model with allowance left.
 */
export class LlmQuotaError extends Error {
  readonly provider: string;
  readonly model: string;
  readonly keysTried: number;
  /** Epoch ms when the earliest key returns, if the provider said. */
  readonly retryAt: number | null;

  constructor(
    message: string,
    provider: string,
    model: string,
    keysTried: number,
    retryAt: number | null,
  ) {
    super(message);
    this.name = 'LlmQuotaError';
    this.provider = provider;
    this.model = model;
    this.keysTried = keysTried;
    this.retryAt = retryAt;
  }
}

/** Does this error mean an allowance is spent, rather than a transient fault? */
export function isQuotaError(error: unknown): boolean {
  if (error instanceof LlmQuotaError) return true;
  if (!(error instanceof LlmRequestError)) return false;
  return error.status === 429 && /quota|exceeded|rate limit/i.test(error.message);
}
