import { describe, expect, it } from 'vitest';
import { classifySearchHttpFailure, parseRetryAfterMs } from '../../src/tools/search/providers/httpError.js';

describe('搜索 HTTP 错误分类', () => {
  it('Retry-After 支持秒数与 HTTP 日期', () => {
    const now = Date.parse('2026-10-25T00:00:00Z');
    expect(parseRetryAfterMs('2', now)).toBe(2000);
    expect(parseRetryAfterMs('Sun, 25 Oct 2026 00:00:05 GMT', now)).toBe(5000);
    expect(parseRetryAfterMs('invalid', now)).toBeUndefined();
  });

  it('429 使用 Retry-After 短冷却，明确额度正文仍归 quota', () => {
    const transient = classifySearchHttpFailure({ status: 429, bodyText: 'rate limited', retryAfter: '2' });
    expect(transient).toMatchObject({ kind: 'rate_limit', cooldownMs: 2000 });
    const quota = classifySearchHttpFailure({ status: 429, bodyText: 'free quota has been exhausted' });
    expect(quota).toMatchObject({ kind: 'quota' });
  });

  it('5xx 使用 5 分钟冷却覆盖', () => {
    expect(classifySearchHttpFailure({ status: 503, bodyText: 'upstream unavailable' })).toMatchObject({ kind: 'http', cooldownMs: 300_000 });
  });
});
