/**
 * 阶跃官方搜索提供商：现有单端点逻辑的提供商化封装。
 * endpoint 解析复用 searchBase.ts（[search.web]/[search]/主会话渠道三级）。
 */
import { resolveSearchToolEndpoint, type ResolvedSearchEndpoint } from '../../searchBase.js';
import { searchHttpError } from '../../searchError.js';
import { classifySearchHttpFailure, readSearchErrorBody } from './httpError.js';
import { SearchProviderError, type SearchHit, type SearchProvider, type ProviderSearchArgs } from './types.js';

interface StepfunResult {
  url: string;
  position: number;
  title: string;
  time?: string;
  snippet?: string;
  content?: string;
}

export interface StepfunSession {
  readonly apiKey?: string;
  readonly baseUrl?: string;
}

export interface StepfunProviderOptions {
  /** 显式通道覆盖；缺省沿用 [search.web] → [search] → 主会话的解析结果。 */
  readonly endpoint?: ResolvedSearchEndpoint;
  /** 兼容默认 stepfun，也可显示为 stepfun-api / stepfun-plan。 */
  readonly name?: string;
}

/** 创建阶跃提供商实例（需要主会话渠道与 [search] 配置参与 endpoint 解析）。 */
export function createStepfunProvider(
  searchCfg: Parameters<typeof resolveSearchToolEndpoint>[0],
  session: StepfunSession,
  category?: 'programming' | 'research' | 'gov' | 'business',
  options: StepfunProviderOptions = {},
): SearchProvider {
  const endpoint = options.endpoint ?? resolveSearchToolEndpoint(searchCfg, 'web', session, '/search');
  return {
    name: options.name ?? 'stepfun',
    needsKey: true,
    async search({ query, n, signal }: ProviderSearchArgs): Promise<SearchHit[]> {
      if (endpoint.key === undefined || endpoint.key === '') {
        throw new SearchProviderError('config', '未配置 StepFun API key');
      }
      const body: Record<string, unknown> = { query, n };
      if (category !== undefined) body['category'] = category;
      let res: Response;
      try {
        res = await fetch(endpoint.url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${endpoint.key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: signal ?? null,
        });
      } catch (e) {
        if (signal?.aborted) throw e;
        throw new SearchProviderError('network', `请求失败：${(e as Error).message}`, undefined, { endpoint: endpoint.url });
      }
      if (!res.ok) {
        const text = await readSearchErrorBody(res);
        // 451 内容审核不降级：换引擎等于绕过平台审核边界。
        if (res.status === 451) {
          throw new SearchProviderError('fatal', searchHttpError('搜索', res.status, text), res.status, { endpoint: endpoint.url });
        }
        throw classifySearchHttpFailure({ status: res.status, bodyText: text, retryAfter: res.headers?.get?.('retry-after') ?? null, endpoint: endpoint.url });
      }
      let data: { results?: StepfunResult[] };
      try {
        data = (await res.json()) as { results?: StepfunResult[] };
      } catch {
        throw new SearchProviderError('parse', '返回 JSON 无法解析', res.status, { endpoint: endpoint.url });
      }
      return (data.results ?? []).map((r) => ({
        title: r.title,
        url: r.url,
        snippet: r.snippet,
        content: r.content,
        time: r.time,
      }));
    },
  };
}
