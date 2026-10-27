/**
 * Kimi（Moonshot）搜索：POST {baseUrl}/search，Bearer key。
 * 默认 baseUrl 是 Coding Plan 的 https://api.kimi.com/coding/v1，请求体只含 text_query。
 * 开放平台 Basic 搜索使用 https://api.moonshot.cn/v1/tools，额外支持 limit 与 include_content，
 * 正文由 text 返回。两种响应统一为 search_results。
 */
import { classifySearchHttpFailure, readSearchErrorBody } from './httpError.js';
import { SearchProviderError, type SearchHit, type SearchProvider, type ProviderSearchArgs } from './types.js';

interface KimiSearchResult {
  site_name?: string;
  title?: string;
  url?: string;
  snippet?: string;
  content?: string;
  text?: string;
  date?: string;
}

export const kimiProvider: SearchProvider = {
  name: 'kimi',
  needsKey: true,
  keyEnv: 'KIMI_API_KEY',
  async search({ query, n, key, baseUrl, signal }: ProviderSearchArgs): Promise<SearchHit[]> {
    if (key === undefined || key === '') throw new SearchProviderError('config', '未配置 Kimi key（[search.kimi] key 或 KIMI_API_KEY）');
    const base = (baseUrl ?? 'https://api.kimi.com/coding/v1').replace(/\/+$/, '');
    const endpoint = `${base}/search`;
    const body: Record<string, unknown> = { text_query: query };
    if (/\/v1\/tools$/.test(base)) {
      body['limit'] = n;
      body['include_content'] = true;
    }
    let res: Response;
    try {
      res = await fetch(endpoint, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: signal ?? null,
      });
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new SearchProviderError('network', `请求失败：${(e as Error).message}`, undefined, { endpoint });
    }
    if (!res.ok) {
      throw classifySearchHttpFailure({
        status: res.status,
        bodyText: await readSearchErrorBody(res),
        retryAfter: res.headers?.get?.('retry-after') ?? null,
        endpoint,
      });
    }
    let data: { search_results?: KimiSearchResult[] };
    try {
      data = (await res.json()) as { search_results?: KimiSearchResult[] };
    } catch {
      throw new SearchProviderError('parse', '返回 JSON 无法解析', res.status, { endpoint });
    }
    return (data.search_results ?? [])
      .filter((r) => typeof r.url === 'string' && typeof r.title === 'string')
      .slice(0, n)
      .map((r) => ({
        title: r.title!,
        url: r.url!,
        snippet: r.snippet ?? r.content ?? r.text,
        content: r.text || r.content || r.snippet,
        time: r.date,
      }));
  },
};
