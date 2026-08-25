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

const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models';

interface GeminiPart {
  text?: string;
}

interface GeminiResponse {
  candidates?: {
    content?: { parts?: GeminiPart[] };
    finishReason?: string;
  }[];
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
  };
  error?: {
    message?: string;
    details?: { '@type'?: string; retryDelay?: string }[];
  };
}

/**
 * Google answers a quota rejection with the exact wait it wants, either as a
 * RetryInfo detail ("34.5s") or inside the prose message. Reading it back is
 * far better than guessing: on the free tier the window is often longer than
 * any backoff we would pick, and shorter than a conservative one.
 */
function retryAfterFrom(payload: GeminiResponse): number | undefined {
  const detail = payload.error?.details?.find((d) =>
    d['@type']?.includes('RetryInfo'),
  );
  const fromDetail = /^([\d.]+)s$/.exec(detail?.retryDelay ?? '');
  if (fromDetail) return Math.ceil(Number(fromDetail[1]) * 1000);

  const fromMessage = /retry in ([\d.]+)\s*s/i.exec(payload.error?.message ?? '');
  if (fromMessage) return Math.ceil(Number(fromMessage[1]) * 1000);

  return undefined;
}

/** Every key configured for Gemini, single or pooled. */
function geminiKeys(): PooledKey[] {
  return readKeys('gemini');
}

export const gemini: LlmProvider = {
  name: 'gemini',

  isConfigured() {
    return geminiKeys().length > 0;
  },

  keyPool(role: LlmRole = 'ingest') {
    return poolStatus(geminiKeys(), this.modelsFor(role));
  },

  modelFor(role: LlmRole) {
    return this.modelsFor(role)[0];
  },

  modelsFor(role: LlmRole) {
    const list = role === 'ingest'
      ? process.env.GEMINI_INGEST_MODELS
      : process.env.GEMINI_GRADE_MODELS;

    const fromList = (list ?? '')
      .split(/[,;\n]/)
      .map((m) => m.trim())
      .filter(Boolean);
    if (fromList.length > 0) return fromList;

    const single = role === 'ingest'
      ? process.env.GEMINI_INGEST_MODEL
      : process.env.GEMINI_GRADE_MODEL;

    return [single || (role === 'ingest' ? 'gemini-3.5-flash' : 'gemini-3.5-flash-lite')];
  },

  async generate(options: GenerateOptions): Promise<LlmResult> {
    const all = geminiKeys();
    if (all.length === 0) {
      throw new LlmRequestError(NO_KEYS, 0, 'gemini');
    }

    // An explicit override wins; otherwise walk the role's chain. Each model
    // carries its own allowance per key, so a chain of N models over M keys
    // gives N x M places to look before anyone has to wait.
    const models = options.model
      ? [options.model]
      : this.modelsFor(options.role ?? 'grade');

    let lastError: LlmRequestError | null = null;

    for (const model of models) {
      const usable = availableKeys(all, model);
      if (usable.length === 0) continue;

      for (const key of usable) {
        try {
          const result = await callGemini(key, options, model);
          markSucceeded(key, model);
          return result;
        } catch (err) {
          if (!(err instanceof LlmRequestError)) throw err;

          const quota =
            err.status === 429 && /quota|exceeded|rate limit/i.test(err.message);
          const overloaded = err.status === 503 || /overload|high demand/i.test(err.message);

          // Quota is specific to this key and model: try the next key, and if
          // they are all spent, the next model. Overload is a property of the
          // model itself, so move straight on to the next one.
          if (quota) {
            lastError = err;
            markExhausted(key, model, err.retryAfterMs ?? 60_000, err.message);
            options.onRetry?.(`gemini ${model} key ${key.hint} exhausted`, 0, err);
            continue;
          }

          if (overloaded) {
            lastError = err;
            options.onRetry?.(`gemini ${model} busy`, 0, err);
            break;
          }

          throw err;
        }
      }
    }

    throw new LlmQuotaError(
      `No Gemini model has allowance left: tried ${models.length} model` +
        `${models.length > 1 ? 's' : ''} across ${all.length} key` +
        `${all.length > 1 ? 's' : ''}. ${lastError?.message ?? ''}`,
      'gemini',
      models.join(', '),
      all.length,
      nextAvailableAt(all, models),
    );
  },
};

/** One request against one key. */
async function callGemini(
  key: PooledKey,
  options: GenerateOptions,
  model: string,
): Promise<LlmResult> {
  {
    const body: Record<string, unknown> = {
      contents: [{ role: 'user', parts: [{ text: options.prompt }] }],
      generationConfig: {
        temperature: options.temperature ?? 0,
        maxOutputTokens: options.maxTokens ?? 8192,
        ...(options.json ? { responseMimeType: 'application/json' } : {}),
      },
    };
    if (options.system) {
      body.systemInstruction = { parts: [{ text: options.system }] };
    }

    const res = await fetch(`${ENDPOINT}/${model}:generateContent`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': key.value,
      },
      body: JSON.stringify(body),
      signal: options.signal,
    }).catch((err: Error) => {
      throw new LlmRequestError(err.message, 0, 'gemini');
    });

    const payload = (await res.json().catch(() => ({}))) as GeminiResponse;

    if (!res.ok) {
      throw new LlmRequestError(
        payload.error?.message || `Gemini returned ${res.status}`,
        res.status,
        'gemini',
        retryAfterFrom(payload),
      );
    }

    const candidate = payload.candidates?.[0];
    const text = (candidate?.content?.parts ?? [])
      .map((p) => p.text ?? '')
      .join('');

    if (!text) {
      throw new LlmRequestError(
        `Gemini returned no text (finishReason: ${candidate?.finishReason ?? 'unknown'})`,
        res.status,
        'gemini',
      );
    }

    return {
      text,
      model,
      provider: 'gemini',
      usage: {
        inputTokens: payload.usageMetadata?.promptTokenCount,
        outputTokens: payload.usageMetadata?.candidatesTokenCount,
      },
    };
  }
}
