import {
  LlmQuotaError,
  LlmRequestError,
  type GenerateOptions,
  type LlmProvider,
  type LlmResult,
  type LlmRole,
} from './types.ts';
import {
  availableKeys,
  markExhausted,
  markSucceeded,
  nextAvailableAt,
  poolStatus,
  readKeys,
  type PooledKey,
} from './keyPool.ts';

const NO_KEYS =
  'No API key. Add one under Settings -> API keys.';

const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';

interface OpenRouterResponse {
  choices?: { message?: { content?: string }; finish_reason?: string }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  error?: { message?: string };
}

function openrouterKeys(): PooledKey[] {
  return readKeys('openrouter');
}

export const openrouter: LlmProvider = {
  name: 'openrouter',

  isConfigured() {
    return openrouterKeys().length > 0;
  },

  keyPool(role: LlmRole = 'ingest') {
    return poolStatus(openrouterKeys(), this.modelsFor(role));
  },

  modelFor(role: LlmRole) {
    return this.modelsFor(role)[0];
  },

  modelsFor(role: LlmRole) {
    const list = role === 'ingest'
      ? process.env.OPENROUTER_INGEST_MODELS
      : process.env.OPENROUTER_GRADE_MODELS;

    const fromList = (list ?? '')
      .split(/[,;\n]/)
      .map((m) => m.trim())
      .filter(Boolean);
    if (fromList.length > 0) return fromList;

    const single = role === 'ingest'
      ? process.env.OPENROUTER_INGEST_MODEL
      : process.env.OPENROUTER_GRADE_MODEL;
    return [single || 'google/gemini-3.5-flash'];
  },

  async generate(options: GenerateOptions): Promise<LlmResult> {
    const all = openrouterKeys();
    if (all.length === 0) {
      throw new LlmRequestError(NO_KEYS, 0, 'openrouter');
    }

    const models = options.model
      ? [options.model]
      : this.modelsFor(options.role ?? 'grade');

    let lastError: LlmRequestError | null = null;

    for (const model of models) {
      const usable = availableKeys(all, model);
      if (usable.length === 0) continue;

      for (const key of usable) {
        try {
          const result = await callOpenRouter(key, options, model);
          markSucceeded(key, model);
          return result;
        } catch (err) {
          if (!(err instanceof LlmRequestError)) throw err;

          const quota =
            err.status === 429 && /quota|exceeded|rate limit|credit/i.test(err.message);
          const overloaded = err.status === 503 || /overload|high demand/i.test(err.message);

          if (quota) {
            lastError = err;
            markExhausted(key, model, err.retryAfterMs ?? 60_000, err.message);
            options.onRetry?.(`openrouter ${model} key ${key.hint} exhausted`, 0, err);
            continue;
          }

          if (overloaded) {
            lastError = err;
            options.onRetry?.(`openrouter ${model} busy`, 0, err);
            break;
          }

          throw err;
        }
      }
    }

    throw new LlmQuotaError(
      `No OpenRouter model has allowance left: tried ${models.length} across ` +
        `${all.length} key${all.length > 1 ? 's' : ''}. ${lastError?.message ?? ''}`,
      'openrouter',
      models.join(', '),
      all.length,
      nextAvailableAt(all, models),
    );
  },
};

async function callOpenRouter(
  key: PooledKey,
  options: GenerateOptions,
  model: string,
): Promise<LlmResult> {
  {
    const messages: { role: string; content: string }[] = [];
    if (options.system) messages.push({ role: 'system', content: options.system });
    messages.push({ role: 'user', content: options.prompt });

    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key.value}`,
        // OpenRouter attributes traffic with these; both are optional.
        ...(process.env.OPENROUTER_SITE_URL
          ? { 'HTTP-Referer': process.env.OPENROUTER_SITE_URL }
          : {}),
        ...(process.env.OPENROUTER_APP_NAME
          ? { 'X-Title': process.env.OPENROUTER_APP_NAME }
          : {}),
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: options.temperature ?? 0,
        max_tokens: options.maxTokens ?? 8192,
        ...(options.json ? { response_format: { type: 'json_object' } } : {}),
      }),
      signal: options.signal,
    }).catch((err: Error) => {
      throw new LlmRequestError(err.message, 0, 'openrouter');
    });

    const payload = (await res.json().catch(() => ({}))) as OpenRouterResponse;

    if (!res.ok) {
      // Standard HTTP hint; seconds, or an HTTP date we ignore as too coarse.
      const header = Number(res.headers.get('retry-after'));
      throw new LlmRequestError(
        payload.error?.message || `OpenRouter returned ${res.status}`,
        res.status,
        'openrouter',
        Number.isFinite(header) && header > 0 ? header * 1000 : undefined,
      );
    }

    const choice = payload.choices?.[0];
    const text = choice?.message?.content ?? '';
    if (!text) {
      throw new LlmRequestError(
        `OpenRouter returned no text (finish_reason: ${choice?.finish_reason ?? 'unknown'})`,
        res.status,
        'openrouter',
      );
    }

    return {
      text,
      model,
      provider: 'openrouter',
      usage: {
        inputTokens: payload.usage?.prompt_tokens,
        outputTokens: payload.usage?.completion_tokens,
      },
    };
  }
}
