/**
 * 联网搜索提供商的统一接口与错误类型。
 *
 * 背景：单端点（阶跃官方搜索）在 Step plan 过期后整个 web_search 不可用
 * （2026-10-12 实测 HTTP 400 "you have no active step plan subscription"）。
 * 多提供商路由（router.ts）按配置顺序尝试，失败降级；各提供商实现只负责
 * 「一次请求 → 统一命中结构」，失败一律抛 SearchProviderError 并归类，
 * 由路由决定冷却与降级策略。
 */

/** 统一命中结构（对齐原阶跃返回的最小字段集）。 */
export interface SearchHit {
  readonly title: string;
  readonly url: string;
  readonly snippet?: string;
  /** 全文内容（有则进 webResultCache 供 web_extract 复用）。 */
  readonly content?: string;
  readonly time?: string;
}

/** 失败归类：驱动冷却时长与是否值得降级。 */
export type FailureKind =
  /** 瞬时速率、QPS 或并发限制：短冷却，立即降级到其他凭据或 provider。 */
  | 'rate_limit'
  /** 明确的使用额度耗尽：长冷却，立即降级。 */
  | 'quota'
  /** Key 无效、权限不足或订阅失效：长冷却，立即降级。 */
  | 'auth'
  /** 上游 HTTP 错误（非配额类 4xx/5xx）：中冷却，可降级。 */
  | 'http'
  /** 网络层失败（DNS/连接/超时/中断）：短冷却，可降级。 */
  | 'network'
  /** 返回解析失败（HTML 改版等）：中冷却，可降级。 */
  | 'parse'
  /** 本地配置缺失或账号未开通服务：长冷却；缺 key 时仍在组链阶段直接跳过。 */
  | 'config'
  /** 不该降级的失败（451 内容审核是查询词本身被拦，换一家等于绕过平台审核边界）：
   *  路由遇到直接上抛，不记冷却、不尝试下一家。 */
  | 'fatal';

export interface SearchProviderErrorOptions {
  /** 上游业务错误码（如 10406、700429、rate_limited）。 */
  readonly code?: string;
  /** 覆盖该次失败的冷却时长；rate_limit 仍受短冷却上限约束。 */
  readonly cooldownMs?: number;
  /** 实际请求端点，供 Plan/API 等通道诊断；持久化前去 query。 */
  readonly endpoint?: string;
}

export class SearchProviderError extends Error {
  readonly kind: FailureKind;
  readonly status?: number;
  readonly code?: string;
  readonly cooldownMs?: number;
  readonly endpoint?: string;
  constructor(kind: FailureKind, message: string, status?: number, options: SearchProviderErrorOptions = {}) {
    super(message);
    this.name = 'SearchProviderError';
    this.kind = kind;
    this.status = status;
    this.code = options.code;
    this.cooldownMs = options.cooldownMs;
    this.endpoint = options.endpoint;
  }
}

/** 把未知异常归类为 FailureKind（fetch/undici 的网络错误形态）。 */
export function classifyError(e: unknown): FailureKind {
  if (e instanceof SearchProviderError) return e.kind;
  const msg = e instanceof Error ? e.message : String(e);
  if (/abort/i.test(msg)) return 'network';
  return 'network';
}

export interface ProviderSearchArgs {
  readonly query: string;
  readonly n: number;
  /** 提供商 key（[search.<name>] key 或对应环境变量）。 */
  readonly key?: string;
  /** 自定义端点覆盖（[search.<name>] url）。 */
  readonly baseUrl?: string;
  readonly signal?: AbortSignal;
}

export interface SearchProvider {
  readonly name: string;
  /** 无 key 时是否不可用（true → 未配置 key 即跳过）。 */
  readonly needsKey: boolean;
  /** 对应环境变量名（config 未给 key 时的兜底来源）。 */
  readonly keyEnv?: string;
  search(args: ProviderSearchArgs): Promise<SearchHit[]>;
}

