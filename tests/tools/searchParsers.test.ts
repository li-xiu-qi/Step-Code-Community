/**
 * AnySearch 响应解析测试：钉住 data.results / 顶层 results 两种包装与失败归类。
 * （bing/duckduckgo 的 HTML 解析器随抓取类提供商一并移除，2026-10-13。）
 */
import { describe, expect, it } from 'vitest';
import { anysearchProvider } from '../../src/tools/search/providers/anysearch.js';
import { doubaoProvider } from '../../src/tools/search/providers/doubao.js';

describe('anysearchProvider', () => {
  it('data.results 包装解析', async () => {
    const payload = { data: { results: [{ title: '甲', url: 'https://a.com', snippet: '摘', content: '正文', date: '2026-01-01' }] } };
    const original = globalThis.fetch;
    globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => payload }) as Response) as typeof fetch;
    try {
      const hits = await anysearchProvider.search({ query: 'q', n: 5, key: 'k' });
      expect(hits).toHaveLength(1);
      expect(hits[0]).toMatchObject({ title: '甲', url: 'https://a.com', snippet: '摘', content: '正文', time: '2026-01-01' });
    } finally {
      globalThis.fetch = original;
    }
  });

  it('顶层 results 包装兜底', async () => {
    const payload = { results: [{ title: '乙', url: 'https://b.com', content: '正文乙' }] };
    const original = globalThis.fetch;
    globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => payload }) as Response) as typeof fetch;
    try {
      const hits = await anysearchProvider.search({ query: 'q', n: 5, key: 'k' });
      expect(hits).toHaveLength(1);
      expect(hits[0]!.title).toBe('乙');
    } finally {
      globalThis.fetch = original;
    }
  });

  it('429 默认归类为 rate_limit（驱动短冷却）', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response('rate limited', { status: 429 })) as typeof fetch;
    try {
      await expect(anysearchProvider.search({ query: 'q', n: 5, key: 'k' })).rejects.toMatchObject({ kind: 'rate_limit', cooldownMs: 60_000 });
    } finally {
      globalThis.fetch = original;
    }
  });

  it('402 当日免费额度耗尽归类为 quota', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({ message: 'You reached your API key total free quota for today' }), { status: 402 })) as typeof fetch;
    try {
      await expect(anysearchProvider.search({ query: 'q', n: 5, key: 'k' })).rejects.toMatchObject({ kind: 'quota', status: 402 });
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe('doubaoProvider HTTP 错误', () => {
  it('非 JSON 429 保留 HTTP 分类与 Retry-After', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response('<html>Too Many Requests</html>', {
      status: 429,
      headers: { 'retry-after': '2' },
    })) as typeof fetch;
    try {
      await expect(doubaoProvider.search({ query: 'q', n: 5, key: 'k' })).rejects.toMatchObject({
        kind: 'rate_limit',
        status: 429,
        cooldownMs: 2000,
      });
    } finally {
      globalThis.fetch = original;
    }
  });

  it('成功响应的坏 JSON 仍归为 parse', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response('<html>not json</html>', { status: 200 })) as typeof fetch;
    try {
      await expect(doubaoProvider.search({ query: 'q', n: 5, key: 'k' })).rejects.toMatchObject({
        kind: 'parse',
        status: 200,
      });
    } finally {
      globalThis.fetch = original;
    }
  });
});
