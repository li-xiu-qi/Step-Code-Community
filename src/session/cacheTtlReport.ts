/**
 * 按模型聚合缓存 TTL 观测（`/cache` 命令的数据层）。
 *
 * 数据源是 `model.usage` 事件上的 `cacheMissReason` / `cacheGapSeconds` /
 * `cacheRetentionRatio` 三个字段（由 `cacheObserve.ts` 判定、loop 落盘）。
 *
 * ## 为什么报曲线而不是一个数
 *
 * 客户端只能观测到「间隔 G 之后缓存还在」和「间隔 G' 之后缓存没了」，
 * 真实过期时刻落在两者之间——这是典型的区间删失。硬报一个平均值会掩盖
 * 一个关键事实：**各家缓存存活时间相差 12 倍，且不是平滑衰减而是有陡崖**。
 * 实测（约 20 万样本）：step-5-preview 隔 2 小时仍有 50% 覆盖，
 * doubao-seed-evolving 隔 1 小时 92%，而 kimi-1021 隔 5-10 分钟就掉到 53%、
 * 隔 10-30 分钟只剩 23%。所以报「各档存活率 + 半衰点」。
 *
 * ## 存活判据用覆盖率而非保留比
 *
 * 覆盖率 = 本轮命中量 / 上下文总量。用「本轮命中/上轮命中」的保留比判存活
 * 会把陡崖抹平：前缀被截断到只剩开头一小段时，保留比看着还行，覆盖率已经塌了，
 * 而成本是按覆盖率决定的——大部分上下文仍要重传，等于没有缓存。
 *
 * ## 为什么不复用 usageReport
 *
 * `usageReport` 按模型累计 token 量，与时间无关；本模块按模型累计
 * 「间隔 → 存活与否」的样本对。两者共用同一份事件流，但聚合维度正交，
 * 合在一个模块里会让两边的类型互相污染。
 */

import type { WireEvent } from '../agent/wirelog.js';

/** 一个模型的 TTL 观测结果。 */
export interface CacheTtlStat {
  model: string;
  /** 参与判定的总轮次。 */
  turns: number;
  /** 命中轮次。 */
  hits: number;
  /** 命中率 = hits / turns。 */
  hitRate: number;
  /** 各归因的计数，键是 CacheMissReason。 */
  reasons: Record<string, number>;
  /** alive 样本（缓存仍活）的间隔秒数。 */
  aliveGaps: number[];
  /** expired 样本（确定过期）的间隔秒数。 */
  deadGaps: number[];
  /**
   * 存活率分档：每个间隔区间里「缓存还活着」的比例。
   *
   * **这是本模块的主输出，不是上下界。** 实测数据表明存活率是平滑衰减而非阶跃
   * （doubao 隔 1 小时仍有 98%，kimi-1021 只有 32%），说明服务端不是按固定 TTL
   * 过期，而是按容量概率性驱逐。在这种情况下「TTL 上下界」的表述会自相矛盾：
   * 实测出现「下界 6992s、上界 5s」——因为确有隔 2 小时仍命中的样本，也有隔 5 秒
   * 就失效的样本，两者并存说明不存在单一 TTL。
   *
   * 所以只报曲线，让读的人看到「这个模型的缓存在多久之后开始明显不可靠」。
   */
  survival: Array<{ band: string; alive: number; total: number; rate: number }>;
  /**
   * 存活率跌破 50% 的间隔（秒）：曲线上的半衰点。
   *
   * 比「最大间隔 / 最小间隔」有意义得多——它回答的是「隔多久之后，指望缓存命中
   * 就已经是赌运气了」。无足够样本时为 undefined。
   */
  halfLifeSeconds?: number;
  /** expired 样本的间隔中位数（秒），给出「失效最常发生在多久」的直观值。 */
  deadMedian?: number;
  /** alive 样本的最大间隔（秒）：观测到的最长存活时间。 */
  maxAliveSeconds?: number;
}

/** 存活率分档（秒）。 */
const SURVIVAL_BANDS: Array<[number, number]> = [
  [0, 60],
  [60, 300],
  [300, 600],
  [600, 1800],
  [1800, 3600],
  [3600, 7200],
];

/** 事件缺 model 字段时的分组名。 */
const UNKNOWN_MODEL = 'unknown';

function median(xs: number[]): number | undefined {
  if (xs.length === 0) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

function bandLabel(lo: number, hi: number): string {
  return `${lo}-${hi}s`;
}

/**
 * 按模型聚合缓存观测。
 *
 * 只统计带 `cacheMissReason` 的事件——旧版本落盘的 `model.usage` 没有这个字段，
 * 把它们算进来会让 hitRate 虚高（它们全被当成未判定而非未命中）。
 */
export function aggregateCacheTtl(events: readonly WireEvent[]): CacheTtlStat[] {
  const byModel = new Map<string, CacheTtlStat>();

  for (const ev of events) {
    if (ev.type !== 'model.usage') continue;
    const reason = ev.cacheMissReason;
    if (reason === undefined) continue;

    const model = ev.model ?? UNKNOWN_MODEL;
    let row = byModel.get(model);
    if (row === undefined) {
      row = {
        model,
        turns: 0,
        hits: 0,
        hitRate: 0,
        reasons: {},
        aliveGaps: [],
        deadGaps: [],
        survival: [],
      };
      byModel.set(model, row);
    }

    row.turns += 1;
    row.reasons[reason] = (row.reasons[reason] ?? 0) + 1;
    if (reason === 'hit') row.hits += 1;

    const gap = ev.cacheGapSeconds;
    if (gap === undefined) continue;
    if (reason === 'expired') {
      row.deadGaps.push(gap);
    } else if (reason === 'hit' && (ev.cacheCoverage ?? 0) >= 0.5) {
      row.aliveGaps.push(gap);
    }
  }

  for (const row of byModel.values()) {
    row.hitRate = row.turns > 0 ? row.hits / row.turns : 0;
    if (row.aliveGaps.length > 0) row.maxAliveSeconds = Math.max(...row.aliveGaps);
    if (row.deadGaps.length > 0) row.deadMedian = median(row.deadGaps);
    // 存活率分档：每个档里 alive / (alive + dead)。
    // 只有这两种样本能界定「这个间隔下缓存活着的概率」，
    // 其余归因的间隔不该混进来（它们失效的原因不是时间）。
    row.survival = SURVIVAL_BANDS.map(([lo, hi]) => {
      const alive = row.aliveGaps.filter((g) => g >= lo && g < hi).length;
      const dead = row.deadGaps.filter((g) => g >= lo && g < hi).length;
      const total = alive + dead;
      return { band: bandLabel(lo, hi), alive, total, rate: total > 0 ? alive / total : 0 };
    }).filter((b) => b.total > 0);
    // 半衰点：存活率首次跌破 50% 的档位下沿。
    //
    // 为什么取档位下沿而不是插值：档位本身的粒度已经是「几分钟」量级，
    // 插值出来的精度是假的。读的人要的是「大概多久之后别指望命中」，
    // 档位下沿已经够用，而且不会让人误以为测到了更细的东西。
    //
    // 只在该档样本足够时才报：1-2 个样本算出来的 50% 是噪音。
    const MIN_BAND_SAMPLES = 5;
    const broke = row.survival.find((b) => b.rate < 0.5 && b.total >= MIN_BAND_SAMPLES);
    if (broke !== undefined) {
      row.halfLifeSeconds = Number.parseInt(broke.band, 10);
    }
  }

  return [...byModel.values()].sort((a, b) => b.turns - a.turns);
}

/**
 * 把秒数格式化成人类可读的时长。
 *
 * 为什么不直接用 `toFixed`：TTL 观测的跨度从几秒到两小时，
 * 统一用秒读起来没感觉（「3600s」不如「1.0h」直观）。
 */
export function formatGap(seconds: number | undefined): string {
  if (seconds === undefined) return '—';
  if (seconds < 90) return `${Math.round(seconds)}s`;
  // 3600 而不是 5400：满一小时就该显示成小时。「60.0m」虽然等价，
  // 但读的人要在脑子里再换一次，而 TTL 判断恰恰是在比「多久」。
  if (seconds < 3600) return `${(seconds / 60).toFixed(1)}m`;
  return `${(seconds / 3600).toFixed(1)}h`;
}
