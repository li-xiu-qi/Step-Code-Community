/**
 * Prompt cache 冷启动判定与 TTL 观测。
 *
 * ## 为什么需要它
 *
 * 服务端的前缀缓存什么时候过期，客户端文档里通常不写，各家还不一样（实测
 * doubao-seed-evolving 隔 1 小时仍有 98% 存活，kimi-1021-preview 只有 32%）。
 * 缓存一冷，那一轮就要全量重传上下文——实测这类轮只占 4.5%，却吃掉 70.7% 的
 * 总成本。所以「这一轮为什么没命中」必须可归因，否则永远只能猜。
 *
 * ## 判据设计
 *
 * 一次请求没命中缓存有五种原因，必须分开，否则登记出来的 TTL 全是噪音：
 *
 * 1. **模型/provider 切换**——缓存按「路由 + 模型」隔离，切了必然冷，与 TTL 无关。
 * 2. **请求信封变化**——system prompt 或 tools 定义变了，前缀从变化点起不匹配。
 * 3. **历史被改写**——压缩（`context.apply_compaction`）会重排历史，前缀全灭。
 * 4. **历史变短**——不一定是缓存过期，可能只是上下文被裁。
 * 5. **真的过期**——同模型、同信封、历史未改写未变短，仍未命中。只有这一种算 TTL。
 *
 * 本模块只做判定，不做统计聚合（聚合在 `cacheTtlReport.ts`）。判定与聚合分开，
 * 是因为判定要在热路径每轮跑一次，必须便宜且无状态；聚合可以事后慢慢算。
 *
 * ## 为什么不新建事件类型
 *
 * 冷启动信息挂在 `model.usage` 事件的字段上，不新增 `cache.miss` 之类的事件。
 * 理由：每轮已经有一条 `model.usage`，再记一条等于把日志量翻倍，而两者的
 * 生命周期完全一致（都是「这一轮的模型往返」）。字段缺省即「旧版本未判定」，
 * 消费方按字段在不在判断，与 `subagentSessionId` 同一套约定。
 */

/** 未命中缓存的归因。只有 `expired` 与 `unknown` 该计入 TTL 观测。 */
export type CacheMissReason =
  /** 命中，不是未命中。 */
  | 'hit'
  /** 该 provider/model 不上报 cache 字段，无法判定。 */
  | 'unsupported'
  /** 本会话第一轮，没有前序缓存可复用。 */
  | 'first-turn'
  /** 模型或 provider 与上一轮不同：缓存按路由隔离，必然冷。 */
  | 'model-switch'
  /** 请求信封（system prompt / tools）变了，前缀从变化点起不匹配。 */
  | 'envelope-change'
  /** 刚发生过压缩，历史被改写。 */
  | 'compacted'
  /** 历史明显变短（非压缩），前缀被裁。 */
  | 'history-shrink'
  /**
   * 上一轮自己就没命中、也没建立缓存，本轮继续未命中。
   *
   * 这一项是踩过坑补的：早期实现把「连续 miss 段」的每一轮都判成 `expired`，
   * 结果 1,075 个「过期」样本里绝大多数间隔不足 60 秒，把失效中位数压到 34 秒。
   * 但缓存不可能 34 秒就死——真相是段首那一次因为别的原因没命中（换后端实例），
   * 后续轮次**没有缓存可复用**，自然继续 miss。没有缓存可过期，就不该计入 TTL。
   */
  | 'no-cache-continued'
  /** 同模型同信封未改写未变短仍未命中：可归因为缓存过期/被驱逐。 */
  | 'expired'
  /** 没有可比的上一轮（间隔过长、缺 ts 等），无法判定。 */
  | 'unknown';

/** 判定所需的「上一轮」最小信息。 */
export interface CachePrevTurn {
  /** 上一轮结束时刻（ms）。 */
  atMs: number;
  /** 上一轮请求的模型。 */
  model: string;
  /** 上一轮请求的 provider 名。 */
  provider: string;
  /** 上一轮请求的缓存读取量。 */
  cacheRead: number;
  /**
   * 上一轮请求的缓存写入量。
   *
   * 与 `cacheRead` 一起构成「上一轮到底有没有留下缓存」的判据：首轮全量重传时
   * `cacheRead` 为 0 但 `cacheCreation` 很大，说明缓存是新建的、后续 miss 仍是
   * 有效过期样本；两者都 <= 0 才说明真的没有缓存可复用。
   */
  cacheCreation?: number;
  /** 上一轮请求的上下文总占用。 */
  total: number;
  /** 上一轮请求的信封指纹（system + tools 签名）。 */
  envelope: string;
}

/** 判定所需的本轮信息。 */
export interface CacheCurTurn {
  /** 本轮开始时刻（ms）。 */
  atMs: number;
  model: string;
  provider: string;
  cacheRead: number;
  cacheCreation: number | undefined;
  /** 本轮未命中量（服务端 input，已排除命中部分）。 */
  input: number;
  /** 本轮上下文总占用。 */
  total: number;
  envelope: string;
  /** 自上一轮以来是否发生过压缩。 */
  compactedSincePrev: boolean;
}

/** 判定结果。 */
export interface CacheVerdict {
  reason: CacheMissReason;
  /** 与上一轮的间隔（秒）。无法判定时为 undefined。 */
  gapSeconds?: number;
  /**
   * 本轮命中量 / 上一轮命中量。
   *
   * 这个比值衡量「前缀被保留了多少」，但不是「缓存是否还覆盖上下文」。
   * 两者会背离：实测 kimi-1021 隔 600-1800 秒时，保留比中位数塌到 0.04，
   * 而绝对命中率同样只有 3.2%——一致。但隔 300-600 秒时，42% 的样本保留比
   * 已跌破 0.5，绝对命中率中位数却还有 36.6%，说明前缀被截断成「只剩开头
   * 一小段」，此时保留比看起来还行而实际已不可用。
   *
   * 所以判断缓存是否可用要看 `coverage`（命中量 / 上下文总量），
   * `retentionRatio` 只用于描述「掉了多少」，不用于判存活。
   */
  retentionRatio?: number;
  /**
   * 本轮缓存覆盖率 = `cacheRead / total`。
   *
   * 这是判断「缓存还有没有用」的正确口径：缓存的价值在于省掉重传，
   * 覆盖率低于一半意味着大部分上下文仍要重传，成本上接近没缓存。
   */
  coverage?: number;
}

/** 超过这个间隔就不判定：多半是隔天续聊，不是缓存行为。 */
export const CACHE_GAP_MAX_SECONDS = 7200;

/**
 * 低于这个间隔不判定为过期。
 *
 * 实测踩到过：114 个样本在 0.04-0.4 秒内就「过期」了，这在物理上不可能——
 * 真实原因是同一轮内的重试（空响应重试、上游 5xx 重试）会连续发多次请求，
 * 后一次相对前一次只有几十毫秒，而重试请求可能走了不同后端实例、或上一次
 * 请求本身没成功所以没建缓存。把它当 TTL 样本会把上界压到 0 秒。
 *
 * 5 秒是保守下限：正常人类交互不可能在 5 秒内完成「看回复→打字→发送」，
 * 所以短于这个间隔的必然不是用户驱动的新轮次。
 */
export const CACHE_GAP_MIN_SECONDS = 5;

/** 命中量保留比例低于此值视为「缓存已死」。 */
export const CACHE_DEAD_RATIO = 0.05;

/** 命中量保留比例高于此值视为「缓存仍活」。 */
export const CACHE_ALIVE_RATIO = 0.5;

/** 历史缩短超过此比例视为「被裁」而非缓存过期。 */
export const CACHE_SHRINK_RATIO = 0.9;

/**
 * 未命中量占比超过此值才算「真的全量重传」。
 *
 * 有些未命中是「增量部分没命中」——上下文涨了 2k，那 2k 自然不在缓存里，
 * 但整体缓存是好的。这类不算冷启动，否则会把正常轮误判成过期。
 */
export const CACHE_FULL_RETRANSMIT_RATIO = 0.8;

/**
 * 判定本轮是否命中缓存，未命中时给出归因。
 *
 * 顺序有讲究：从「最确定的排除项」到「最不确定的推断」。
 * 模型切换、压缩这类有明确事件佐证的先判，最后才轮到「看起来像过期」。
 * 反过来写会让「过期」把一切异常都吃掉，登记出的 TTL 就全是假的。
 */
export function judgeCacheMiss(
  cur: CacheCurTurn,
  prev: CachePrevTurn | undefined,
): CacheVerdict {
  // 该通道根本不上报 cache 字段：任何判断都是猜。
  if (cur.cacheCreation === undefined && cur.cacheRead === 0 && prev === undefined) {
    return { reason: 'unsupported' };
  }
  // 有命中就是命中，无需归因。
  if (cur.cacheRead > 0) {
    const gap = prev !== undefined ? Math.max(0, (cur.atMs - prev.atMs) / 1000) : undefined;
    const ratio =
      prev !== undefined && prev.cacheRead > 0 ? cur.cacheRead / prev.cacheRead : undefined;
    const coverage = cur.total > 0 ? cur.cacheRead / cur.total : undefined;
    // 间隔过长时不给 gap：命中说明缓存活着，但隔了 46 小时还能命中，
    // 要么是会话 resume 后服务端仍留着（真实但不可作为 TTL 下界，它会把
    // 下界抬到 46 小时，让估计彻底失真），要么是 prev 来自另一段运行。
    // 两种情况都不该进 TTL 样本，所以这里把 gap 丢弃，让 isTtlSample 判 false。
    const usableGap = gap !== undefined && gap <= CACHE_GAP_MAX_SECONDS ? gap : undefined;
    return {
      reason: 'hit',
      ...(usableGap !== undefined ? { gapSeconds: usableGap } : {}),
      ...(ratio !== undefined ? { retentionRatio: ratio } : {}),
      ...(coverage !== undefined ? { coverage } : {}),
    };
  }
  // 到这里 cacheRead 必为 0，是未命中，开始归因。
  if (prev === undefined) return { reason: 'first-turn' };

  const gap = (cur.atMs - prev.atMs) / 1000;
  // 间隔异常（时钟回拨、隔天续聊）：不判定，别污染 TTL 样本。
  if (!(gap > 0) || gap > CACHE_GAP_MAX_SECONDS) {
    return { reason: 'unknown', gapSeconds: gap > 0 ? gap : undefined };
  }
  // 间隔过短：多半是同轮重试（空响应/5xx 重试会连发请求），不是新的用户轮次。
  // 这类「过期」在物理上不成立，计入会把 TTL 上界压到 0。
  if (gap < CACHE_GAP_MIN_SECONDS) {
    return { reason: 'unknown', gapSeconds: gap };
  }

  if (cur.model !== prev.model || cur.provider !== prev.provider) {
    return { reason: 'model-switch', gapSeconds: gap };
  }
  if (cur.compactedSincePrev) {
    return { reason: 'compacted', gapSeconds: gap };
  }
  if (cur.envelope !== prev.envelope) {
    return { reason: 'envelope-change', gapSeconds: gap };
  }
  // 历史变短：前缀被裁，不是过期。压缩已被上面拦掉，这里剩下的是别的裁剪路径。
  if (prev.total > 0 && cur.total < prev.total * CACHE_SHRINK_RATIO) {
    return { reason: 'history-shrink', gapSeconds: gap };
  }
  // 只有「整体全量重传」才算冷启动。增量未命中（上下文刚涨的部分）是正常现象。
  const retransmit = cur.total > 0 ? cur.input / cur.total : 0;
  if (retransmit < CACHE_FULL_RETRANSMIT_RATIO) {
    return { reason: 'unknown', gapSeconds: gap };
  }
  // 上一轮自己没有可复用的缓存（既没命中也没写入），本轮 miss 是延续而非过期。
  // 判据用 cr>0 || cc>0：首轮全量重传时 cr=0 但 cc>0（缓存被建立），
  // 那种情况下隔两小时 miss 仍是有效的过期上界，不能一并排除。
  if (prev.cacheRead <= 0 && (prev.cacheCreation ?? 0) <= 0) {
    return { reason: 'no-cache-continued', gapSeconds: gap };
  }
  return { reason: 'expired', gapSeconds: gap };
}

/**
 * 从判定结果提取「可用于 TTL 观测的样本」。
 *
 * 只有 alive（命中且覆盖率过半）与 expired（确定过期）两种能界定 TTL：
 *   - alive 样本的间隔 → 至少能活这么久
 *   - expired 样本的间隔 → 这么久一定死了
 *
 * 判存活用 `coverage`（命中量/上下文总量）而不是 `retentionRatio`
 * （本轮命中/上轮命中）。原因见 `CacheVerdict.retentionRatio` 的注释：
 * 前缀被截断到只剩开头一小段时，保留比看着还行，覆盖率已经塌了，
 * 而成本是按覆盖率决定的。用保留比判会把陡崖抹平，报出偏高的存活率。
 *
 * 其余归因（model-switch / compacted / envelope-change / history-shrink /
 * no-cache-continued）都在别的原因下失效，混进来会把 TTL 估小。
 */
export function isTtlSample(v: CacheVerdict): boolean {
  if (v.gapSeconds === undefined) return false;
  if (v.reason === 'expired') return true;
  if (v.reason === 'hit' && v.coverage !== undefined) {
    return v.coverage >= CACHE_ALIVE_RATIO;
  }
  return false;
}
