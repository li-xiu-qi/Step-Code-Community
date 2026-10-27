import { SearchProviderError } from './types.js';

const MAX_BODY = 4096;
const MAX_MESSAGE = 200;
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60_000;
const MAX_RATE_LIMIT_COOLDOWN_MS = 5 * 60_000;
const SERVER_COOLDOWN_MS = 5 * 60_000;

export async function readSearchErrorBody(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, MAX_BODY);
  } catch {
    return '';
  }
}

/** 从常见错误 JSON 中取短摘要，不把整份上游响应放进错误或健康文件。 */
export function searchErrorSummary(bodyText: string): string {
  const trimmed = bodyText.trim();
  if (trimmed === '') return '';
  try {
    const data = JSON.parse(trimmed) as {
      error?: { message?: string; type?: string } | string;
      message?: string;
      error_code?: string;
      code?: string | number;
    };
    const nested = typeof data.error === 'object' && data.error !== null ? data.error : undefined;
    const message = nested?.message ?? (typeof data.error === 'string' ? data.error : undefined) ?? data.message;
    const code = nested?.type ?? data.error_code ?? data.code;
    const text = [code, message].filter((v) => v !== undefined && String(v) !== '').join(' ') || trimmed;
    return text.slice(0, MAX_MESSAGE);
  } catch {
    return trimmed.slice(0, MAX_MESSAGE);
  }
}

export function parseRetryAfterMs(value: string | null, now = Date.now()): number | undefined {
  if (value === null || value.trim() === '') return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

export interface SearchHttpFailureInput {
  readonly status: number;
  readonly bodyText: string;
  readonly retryAfter?: string | null;
  readonly endpoint?: string;
  readonly now?: number;
}

/** 共享 HTTP 默认分类。provider 的业务码应先于本函数处理。 */
export function classifySearchHttpFailure(input: SearchHttpFailureInput): SearchProviderError {
  const { status, bodyText, endpoint } = input;
  const lower = bodyText.toLowerCase();
  const summary = searchErrorSummary(bodyText);
  const message = `HTTP ${status}${summary === '' ? '' : `：${summary}`}`;
  const options = { endpoint } as const;
  const explicitRateLimit = /rate[_ -]?limit|qps|concurr|request frequency|too many requests/.test(lower);
  const explicitQuota = /quota|insufficient|balance|payment|free quota|余额|额度/.test(lower) && !explicitRateLimit;

  if (status === 401 || status === 403 || lower.includes('subscription') || lower.includes('access_terminated')) {
    return new SearchProviderError('auth', message, status, options);
  }
  if (status === 429 && !explicitQuota) {
    const retryMs = parseRetryAfterMs(input.retryAfter ?? null, input.now);
    const cooldownMs = Math.min(MAX_RATE_LIMIT_COOLDOWN_MS, Math.max(1000, retryMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS));
    return new SearchProviderError('rate_limit', message, status, { ...options, cooldownMs, code: 'rate_limited' });
  }
  if (explicitQuota || (status === 402 && /payment|balance|insufficient/.test(lower))) {
    return new SearchProviderError('quota', message, status, options);
  }
  if (status >= 500) return new SearchProviderError('http', message, status, { ...options, cooldownMs: SERVER_COOLDOWN_MS });
  return new SearchProviderError('http', message, status, options);
}
