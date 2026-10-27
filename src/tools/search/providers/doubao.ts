/**
 * 豆包搜索（火山引擎联网搜索 API，key 制）。Bearer key，免费额度每账号每月 500 次、
 * 默认 1 QPS，放链尾保护额度。核心差异化能力是权威分级（AuthInfoDes），命中摘要
 * 带来源权威度标签前缀。接口形态见官方文档
 * https://www.volcengine.com/docs/87772/2272953。
 */
import { classifySearchHttpFailure } from './httpError.js';
import { SearchProviderError, type SearchHit, type SearchProvider, type ProviderSearchArgs } from './types.js';

interface DoubaoWebItem {
  Title?: string;
  Url?: string;
  Summary?: string;
  Snippet?: string;
  SiteName?: string;
  PublishTime?: string;
  AuthInfoDes?: string;
}

interface DoubaoResponse {
  ResponseMetadata?: { Error?: { CodeN?: number; Code?: string; Message?: string } };
  Result?: { WebResults?: DoubaoWebItem[] };
}

export const doubaoProvider: SearchProvider = {
  name: 'doubao',
  needsKey: true,
  keyEnv: 'DOUBAO_SEARCH_API_KEY',
  async search({ query, n, key, baseUrl, signal }: ProviderSearchArgs): Promise<SearchHit[]> {
    if (key === undefined || key === '') throw new SearchProviderError('config', '未配置豆包搜索 key（[search.doubao] key 或 DOUBAO_SEARCH_API_KEY）');
    const endpoint = baseUrl ?? 'https://open.feedcoopapi.com/search_api/web_search';
    let res: Response;
    try {
      res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({
          Query: query,
          SearchType: 'web',
          Count: n,
          Filter: { NeedContent: true, NeedUrl: true },
          QueryControl: { QueryRewrite: true },
        }),
        signal: signal ?? null,
      });
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new SearchProviderError('network', `请求失败：${(e as Error).message}`, undefined, { endpoint });
    }
    let data: DoubaoResponse;
    let raw = '';
    try {
      raw = await res.text();
      data = JSON.parse(raw) as DoubaoResponse;
    } catch {
      if (!res.ok) {
        throw classifySearchHttpFailure({ status: res.status, bodyText: raw, retryAfter: res.headers?.get?.('retry-after') ?? null, endpoint });
      }
      throw new SearchProviderError('parse', '返回 JSON 无法解析', res.status, { endpoint });
    }
    // 业务错误码在 ResponseMetadata.Error（HTTP 200 也会带）
    const err = data.ResponseMetadata?.Error;
    if (err) {
      const code = String(err.CodeN ?? err.Code ?? '');
      const msg = err.Message ?? '';
      if (code === '10406') throw new SearchProviderError('quota', `免费额度已用尽（每月 500 次）[${code}] ${msg}`, res.status, { code, endpoint });
      if (code === '10403') throw new SearchProviderError('config', `账号未开通豆包搜索服务 [${code}] ${msg}`, res.status, { code, endpoint });
      if (code === '700429') throw new SearchProviderError('rate_limit', `请求频率超限 [${code}] ${msg}`, res.status, { code, endpoint, cooldownMs: 60_000 });
      if (!res.ok) throw classifySearchHttpFailure({ status: res.status, bodyText: raw, retryAfter: res.headers?.get?.('retry-after') ?? null, endpoint });
      throw new SearchProviderError('http', `[${code}] ${msg}`, res.status, { code, endpoint });
    }
    if (!res.ok) {
      throw classifySearchHttpFailure({ status: res.status, bodyText: raw, retryAfter: res.headers?.get?.('retry-after') ?? null, endpoint });
    }
    return (data.Result?.WebResults ?? [])
      .filter((r) => typeof r.Url === 'string' && typeof r.Title === 'string')
      .map((r) => {
        const text = r.Summary ?? r.Snippet;
        const label = r.AuthInfoDes ? `[${r.AuthInfoDes}] ` : '';
        return { title: r.Title!, url: r.Url!, content: text, snippet: text !== undefined ? label + text.slice(0, 300) : undefined, time: r.PublishTime };
      });
  },
};
