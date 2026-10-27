/**
 * 联网搜索路由器：多提供商、多凭据链 + 失败降级 + 分 scope 冷却。
 * 同一 provider 可配置 key + keys，主 key 优先，备用 keys 按顺序尝试并去重。
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { diagDir } from '../../lifecycle.js';
import type { SearchConfig, SearchProviderConfig } from '../../config/config.js';
import { resolveSearchBaseUrl, resolveSearchToolEndpoint } from '../searchBase.js';
import { anysearchProvider } from './providers/anysearch.js';
import { doubaoProvider } from './providers/doubao.js';
import { kimiProvider } from './providers/kimi.js';
import { createStepfunProvider, type StepfunSession } from './providers/stepfun.js';
import { tavilyProvider } from './providers/tavily.js';
import { SearchProviderError, type SearchHit, type SearchProvider } from './providers/types.js';
import { SearchHealth, sanitizeMessage, type SearchFailureRecord } from './health.js';

export const DEFAULT_PROVIDER_ORDER = ['stepfun', 'kimi', 'tavily', 'anysearch', 'doubao'] as const;

const STATIC_PROVIDERS: Record<string, SearchProvider> = {
  kimi: kimiProvider,
  tavily: tavilyProvider,
  anysearch: anysearchProvider,
  doubao: doubaoProvider,
};

const PER_PROVIDER_TIMEOUT_MS = 12_000;

export interface RoutedSearchArgs {
  readonly query: string;
  readonly n: number;
  readonly category?: 'programming' | 'research' | 'gov' | 'business';
  readonly searchCfg: SearchConfig | undefined;
  readonly session: StepfunSession;
  readonly signal?: AbortSignal;
  readonly healthPath?: string;
}

export interface SearchAttempt {
  readonly provider: string;
  readonly credential?: number;
  readonly error: string;
}

export interface RoutedSearchOutcome {
  readonly hits: SearchHit[];
  readonly provider: string;
  readonly attempts: readonly SearchAttempt[];
}

interface SearchChainEntry {
  readonly provider: SearchProvider;
  readonly key?: string;
  readonly baseUrl?: string;
  readonly healthKey: string;
  readonly credential?: number;
}

function scope(name: string, baseUrl: string | undefined, key: string | undefined): string {
  const hash = createHash('sha256').update(`${name}\0${baseUrl ?? ''}\0${key ?? ''}`).digest('hex').slice(0, 16);
  return `${name}@${hash}`;
}

function origin(url: string | undefined): string | undefined {
  if (url === undefined || url === '') return undefined;
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

function sessionKeyForEndpoint(endpointUrl: string, session: StepfunSession): string | undefined {
  const sessionOrigin = origin(resolveSearchBaseUrl(session.baseUrl));
  return sessionOrigin !== undefined && sessionOrigin === origin(endpointUrl) ? session.apiKey : undefined;
}

function credentialKeys(entry: SearchProviderConfig | undefined, envKey: string | undefined): string[] {
  const configured = [entry?.key, ...(entry?.keys ?? [])].filter((key): key is string => typeof key === 'string' && key !== '');
  const candidates = configured.length > 0 ? configured : envKey !== undefined && envKey !== '' ? [envKey] : [];
  return [...new Set(candidates)];
}

/** 组装本次调用的提供商与凭据链（纯逻辑，导出以便单测）。 */
export function buildChain(
  searchCfg: SearchConfig | undefined,
  session: StepfunSession,
  category?: 'programming' | 'research' | 'gov' | 'business',
): SearchChainEntry[] {
  const order = searchCfg?.providers ?? [...DEFAULT_PROVIDER_ORDER];
  const disabled = new Set(searchCfg?.disabledProviders ?? []);
  const chain: SearchChainEntry[] = [];
  for (const name of order) {
    if (disabled.has(name)) continue;
    const entry = name === 'stepfun-api'
      ? searchCfg?.stepfunApi
      : name === 'stepfun-plan'
        ? searchCfg?.stepfunPlan
        : name === 'stepfun'
          ? searchCfg?.stepfun
          : searchCfg?.[name as keyof SearchConfig] as SearchProviderConfig | undefined;
    if (entry?.enabled === false) continue;
    if (name === 'stepfun') {
      const endpoint = resolveSearchToolEndpoint(searchCfg, 'web', session, '/search');
      chain.push({
        provider: createStepfunProvider(searchCfg, session, category),
        key: endpoint.key,
        baseUrl: entry?.url,
        healthKey: scope(name, endpoint.url, endpoint.key),
      });
      continue;
    }
    if (name === 'stepfun-api' || name === 'stepfun-plan') {
      const url = name === 'stepfun-api'
        ? `${(entry?.url ?? searchCfg?.web?.url ?? 'https://api.stepfun.com/v1').replace(/\/+$/, '')}/search`
        : `${(entry?.url ?? searchCfg?.url ?? 'https://api.stepfun.com/step_plan/v1').replace(/\/+$/, '')}/search`;
      const configuredKey = name === 'stepfun-api'
        ? entry?.key ?? searchCfg?.web?.key ?? searchCfg?.key
        : entry?.key ?? searchCfg?.key;
      const key = configuredKey ?? sessionKeyForEndpoint(url, session);
      if (key === undefined || key === '') continue;
      const endpoint = { url, key };
      chain.push({
        provider: createStepfunProvider(searchCfg, session, category, { endpoint, name }),
        key,
        baseUrl: url,
        healthKey: scope(name, url, key),
      });
      continue;
    }
    const provider = STATIC_PROVIDERS[name];
    if (provider === undefined) continue;
    if (provider.needsKey) {
      const keys = credentialKeys(entry, provider.keyEnv !== undefined ? process.env[provider.keyEnv] : undefined);
      keys.forEach((key, index) => {
        chain.push({
          provider,
          key,
          baseUrl: entry?.url,
          healthKey: scope(name, entry?.url, key),
          credential: keys.length > 1 ? index + 1 : undefined,
        });
      });
    } else {
      chain.push({ provider, baseUrl: entry?.url, healthKey: name });
    }
  }
  return chain;
}

function cooldownError(last: SearchFailureRecord | undefined, cooldownUntil: number, now: number): string {
  if (last === undefined) return '冷却中（近期连续失败，已跳过）';
  const seconds = Math.max(1, Math.ceil((cooldownUntil - now) / 1000));
  const status = last.status === undefined || last.message.startsWith(`HTTP ${last.status}`) ? '' : ` / HTTP ${last.status}`;
  const code = last.code === undefined || last.message.includes(last.code) ? '' : ` / ${last.code}`;
  const endpoint = last.endpoint === undefined ? '' : `；${last.endpoint}`;
  return `冷却中（最近失败：${last.kind}${status}${code} ${last.message}${endpoint}；约 ${seconds} 秒后重试）`.slice(0, 500);
}

function attemptLabel(provider: string, credential: number | undefined): string {
  return credential === undefined ? provider : `${provider}#${credential}`;
}

/** 执行路由搜索。全部失败时抛 SearchProviderError('http', 聚合原因)。 */
export async function routedWebSearch(args: RoutedSearchArgs): Promise<RoutedSearchOutcome> {
  const chain = buildChain(args.searchCfg, args.session, args.category);
  if (chain.length === 0) {
    throw new SearchProviderError(
      'config',
      '搜索提供商链为空：未配置任何可用渠道。请在 [search] 配置 providers，并为对应 [search.<name>] 提供 key 或 keys。',
    );
  }
  const health = new SearchHealth(args.healthPath ?? join(diagDir(), 'search-health-v2.json'));
  const attempts: SearchAttempt[] = [];
  for (const { provider, key, baseUrl, healthKey, credential } of chain) {
    if (health.isCooledDown(healthKey)) {
      attempts.push({ provider: provider.name, credential, error: cooldownError(health.lastFailure(healthKey), health.cooldownUntil(healthKey), Date.now()) });
      continue;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PER_PROVIDER_TIMEOUT_MS);
    const onParentAbort = (): void => controller.abort();
    args.signal?.addEventListener('abort', onParentAbort, { once: true });
    try {
      const hits = await provider.search({ query: args.query, n: args.n, key, baseUrl, signal: controller.signal });
      health.recordSuccess(healthKey);
      return { hits, provider: provider.name, attempts };
    } catch (e) {
      if (args.signal?.aborted) throw e;
      if (e instanceof SearchProviderError && e.kind === 'fatal') throw e;
      const err = e instanceof SearchProviderError ? e : new SearchProviderError('network', (e as Error).message);
      health.recordFailure(healthKey, err, Date.now(), [args.query, key]);
      const message = sanitizeMessage(err.message, [args.query, key]);
      attempts.push({ provider: provider.name, credential, error: `[${err.kind}] ${message}`.slice(0, 300) });
    } finally {
      clearTimeout(timer);
      args.signal?.removeEventListener('abort', onParentAbort);
    }
  }
  const detail = attempts.map((a) => `${attemptLabel(a.provider, a.credential)}: ${a.error}`).join('；');
  const providerCount = new Set(attempts.map((a) => a.provider)).size;
  throw new SearchProviderError('http', `全部搜索提供商失败（${providerCount} 家，${attempts.length} 次尝试）：${detail}`);
}
