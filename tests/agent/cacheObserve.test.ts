import { describe, expect, it } from 'vitest';
import {
  judgeCacheMiss,
  isTtlSample,
  type CacheCurTurn,
  type CachePrevTurn,
} from '../../src/agent/cacheObserve.js';
import { aggregateCacheTtl, formatGap } from '../../src/session/cacheTtlReport.js';
import type { WireEvent } from '../../src/agent/wirelog.js';

/**
 * 缓存冷启动判定与 TTL 聚合的回归测试。
 *
 * 核心要守住的两件事：
 * 1. **归因不能错**。模型切换、压缩、历史缩短都不是「缓存过期」，混进去会让
 *    登记出的 TTL 全是噪音——这是本次改动的主要风险，因为错误是静默的，
 *    只体现在统计结果里。
 * 2. **只有真正的全量重传才算过期**。增量未命中（上下文刚涨的部分不在缓存里）
 *    是正常现象，判成过期会让 TTL 估计严重偏小。
 */

const BASE_PREV: CachePrevTurn = {
  atMs: 1_000_000,
  model: 'step-5-preview',
  provider: 'stepfun',
  cacheRead: 200_000,
  total: 210_000,
  envelope: 'stepfun|step-5-preview|35000|12000',
};

const BASE_CUR: CacheCurTurn = {
  atMs: 1_030_000, // 30 秒后
  model: 'step-5-preview',
  provider: 'stepfun',
  cacheRead: 200_000,
  cacheCreation: 0,
  input: 1_200,
  total: 212_000,
  envelope: 'stepfun|step-5-preview|35000|12000',
  compactedSincePrev: false,
};

/** 构造本轮：在 BASE_CUR 上覆盖字段。 */
function cur(over: Partial<CacheCurTurn>): CacheCurTurn {
  return { ...BASE_CUR, ...over };
}

/** 构造上一轮：在 BASE_PREV 上覆盖字段。 */
function prev(over: Partial<CachePrevTurn>): CachePrevTurn {
  return { ...BASE_PREV, ...over };
}

describe('judgeCacheMiss：命中与不支持', () => {
  it('有命中即判 hit，并给出间隔与保留比例', () => {
    const v = judgeCacheMiss(BASE_CUR, BASE_PREV);
    expect(v.reason).toBe('hit');
    expect(v.gapSeconds).toBe(30);
    expect(v.retentionRatio).toBeCloseTo(1, 5);
  });

  it('无前序且无 cache 字段 → unsupported（该通道不上报，任何判断都是猜）', () => {
    const v = judgeCacheMiss(
      cur({ cacheRead: 0, cacheCreation: undefined, input: 50_000 }),
      undefined,
    );
    expect(v.reason).toBe('unsupported');
  });

  it('有 cacheCreation 字段但无前序 → first-turn（会话首轮，无缓存可复用）', () => {
    const v = judgeCacheMiss(
      cur({ cacheRead: 0, cacheCreation: 0, input: 50_000 }),
      undefined,
    );
    expect(v.reason).toBe('first-turn');
  });
});

describe('judgeCacheMiss：排除项优先于「过期」', () => {
  it('hit 但间隔超 2 小时 → 不给 gap，不进 TTL 样本', () => {
    // 实测踩到过：会话 resume 后隔 46 小时仍命中，若把它当 alive 样本，
    // TTL 下界会被抬到 46 小时，整个估计失真。
    const v = judgeCacheMiss(
      cur({ atMs: 1_000_000 + 46 * 3600 * 1000, cacheRead: 200_000 }),
      BASE_PREV,
    );
    expect(v.reason).toBe('hit');
    expect(v.gapSeconds).toBeUndefined();
    expect(isTtlSample(v)).toBe(false);
  });

  it('模型切换 → model-switch，不算过期', () => {
    const v = judgeCacheMiss(
      cur({ model: 'kimi-1021-preview', cacheRead: 0, input: 200_000 }),
      BASE_PREV,
    );
    expect(v.reason).toBe('model-switch');
  });

  it('provider 切换 → model-switch（缓存按路由隔离，同模型换渠道也必冷）', () => {
    const v = judgeCacheMiss(
      cur({ provider: 'openai', cacheRead: 0, input: 200_000 }),
      BASE_PREV,
    );
    expect(v.reason).toBe('model-switch');
  });

  it('刚压缩过 → compacted（历史被重排，前缀全灭，与 TTL 无关）', () => {
    const v = judgeCacheMiss(
      cur({ cacheRead: 0, input: 45_000, total: 47_000, compactedSincePrev: true }),
      BASE_PREV,
    );
    expect(v.reason).toBe('compacted');
  });

  it('信封变化 → envelope-change（system/tools 变了，前缀不匹配）', () => {
    const v = judgeCacheMiss(
      cur({ envelope: 'stepfun|step-5-preview|35000|13000', cacheRead: 0, input: 200_000 }),
      BASE_PREV,
    );
    expect(v.reason).toBe('envelope-change');
  });

  it('历史明显变短 → history-shrink（被裁，不是过期）', () => {
    const v = judgeCacheMiss(
      cur({ cacheRead: 0, input: 80_000, total: 85_000 }),
      BASE_PREV, // prev.total 210k，85k < 210k*0.9
    );
    expect(v.reason).toBe('history-shrink');
  });

  it('排除项的顺序：压缩优先于信封变化（两者同时成立时报更确定的原因）', () => {
    const v = judgeCacheMiss(
      cur({
        cacheRead: 0,
        input: 45_000,
        total: 47_000,
        compactedSincePrev: true,
        envelope: 'changed',
      }),
      BASE_PREV,
    );
    expect(v.reason).toBe('compacted');
  });
});

describe('judgeCacheMiss：真正过期与「不算过期」的边界', () => {
  it('同模型同信封未改写未变短 + 全量重传 → expired', () => {
    const v = judgeCacheMiss(
      cur({ cacheRead: 0, input: 205_000, total: 210_000 }),
      BASE_PREV,
    );
    expect(v.reason).toBe('expired');
    expect(v.gapSeconds).toBe(30);
  });

  it('间隔过短（同轮重试）→ unknown，不判过期', () => {
    // 实测有 114 个样本在 0.04-0.4 秒内就「过期」，物理上不可能。
    // 真实原因是空响应/5xx 重试会连发请求，后一次相对前一次只隔几十毫秒。
    const v = judgeCacheMiss(
      cur({ atMs: 1_000_000 + 200, cacheRead: 0, input: 205_000 }),
      BASE_PREV,
    );
    expect(v.reason).toBe('unknown');
  });

  it('刚好 5 秒的间隔仍可判定（门槛是开区间）', () => {
    const v = judgeCacheMiss(
      cur({ atMs: 1_000_000 + 5000, cacheRead: 0, input: 205_000 }),
      BASE_PREV,
    );
    expect(v.reason).toBe('expired');
  });

  it('增量未命中（input 占上下文比例低）→ unknown，不是过期', () => {
    // 上下文涨了 2k，那 2k 不在缓存里，但整体缓存是好的。
    // 若判成过期，TTL 会被这类正常轮严重低估。
    const v = judgeCacheMiss(
      cur({ cacheRead: 0, input: 2_000, total: 212_000 }),
      BASE_PREV,
    );
    expect(v.reason).toBe('unknown');
  });

  it('间隔超过 2 小时 → unknown（多半隔天续聊，不是缓存行为）', () => {
    const v = judgeCacheMiss(
      cur({ atMs: 1_000_000 + 3 * 3600 * 1000, cacheRead: 0, input: 205_000 }),
      BASE_PREV,
    );
    expect(v.reason).toBe('unknown');
  });

  it('时钟回拨（间隔为负）→ unknown，不产出负间隔样本', () => {
    const v = judgeCacheMiss(
      cur({ atMs: 1_000_000 - 5000, cacheRead: 0, input: 205_000 }),
      BASE_PREV,
    );
    expect(v.reason).toBe('unknown');
    expect(v.gapSeconds).toBeUndefined();
  });

  it('上一轮 cacheRead 为 0 但写了缓存（cc>0）时，仍能判 expired', () => {
    // 首轮全量重传：cr=0 但 cc 很大，说明缓存是新建的。
    // 这种情况下隔两小时 miss 仍是有效的过期上界，不能当「延续 miss」排除。
    const v = judgeCacheMiss(
      cur({ cacheRead: 0, input: 205_000, total: 210_000 }),
      prev({ cacheRead: 0, cacheCreation: 200_000 }),
    );
    expect(v.reason).toBe('expired');
  });

  it('上一轮既没命中也没写缓存 → no-cache-continued，不算过期', () => {
    // 踩过的坑：连续 miss 段的每一轮都被判成 expired，导致「失效中位 34 秒」
    // 这种荒谬结果。缓存不可能 34 秒就死——段首那一次因别的原因没命中，
    // 后续轮次没有缓存可复用，自然继续 miss。没有缓存可过期就不该计入 TTL。
    const v = judgeCacheMiss(
      cur({ cacheRead: 0, input: 205_000, total: 210_000 }),
      prev({ cacheRead: 0, cacheCreation: 0 }),
    );
    expect(v.reason).toBe('no-cache-continued');
    expect(isTtlSample(v)).toBe(false);
  });
});

describe('isTtlSample：只有 alive / expired 能界定 TTL', () => {
  it('alive（hit 且覆盖率过半）计入', () => {
    const v = judgeCacheMiss(BASE_CUR, BASE_PREV);
    expect(isTtlSample(v)).toBe(true);
  });

  it('expired 计入', () => {
    const v = judgeCacheMiss(cur({ cacheRead: 0, input: 205_000, total: 210_000 }), BASE_PREV);
    expect(isTtlSample(v)).toBe(true);
  });

  it('覆盖率低（前缀被截断）不计入——保留比还行但实际已不可用', () => {
    // 实测 kimi-1021 隔 300-600 秒时大量出现这种：保留比 0.8 看着还行，
    // 但命中量只占上下文 10%，大部分仍要重传，成本上等于没有缓存。
    const v = judgeCacheMiss(
      cur({ cacheRead: 20_000, total: 200_000 }),
      prev({ cacheRead: 25_000 }),
    );
    expect(v.reason).toBe('hit');
    expect(v.retentionRatio).toBeCloseTo(0.8, 2);
    expect(v.coverage).toBeCloseTo(0.1, 2);
    expect(isTtlSample(v)).toBe(false);
  });

  it('model-switch / compacted / envelope-change / no-cache-continued 都不计入', () => {
    for (const c of [
      cur({ model: 'other', cacheRead: 0 }),
      cur({ compactedSincePrev: true, cacheRead: 0 }),
      cur({ envelope: 'x', cacheRead: 0 }),
    ]) {
      expect(isTtlSample(judgeCacheMiss(c, BASE_PREV))).toBe(false);
    }
    expect(
      isTtlSample(
        judgeCacheMiss(
          cur({ cacheRead: 0, input: 205_000 }),
          prev({ cacheRead: 0, cacheCreation: 0 }),
        ),
      ),
    ).toBe(false);
  });
});

describe('aggregateCacheTtl：按模型聚合', () => {
  /** 构造一条 model.usage 事件。 */
  function usage(over: Partial<Extract<WireEvent, { type: 'model.usage' }>>): WireEvent {
    return {
      type: 'model.usage',
      ts: '2026-10-28T10:00:00.000Z',
      totalTokens: 200_000,
      billedTokens: 1_500,
      estimatedTokens: 190_000,
      frameworkTokens: 35_000,
      measuredLength: 100,
      stopReason: 'tool_use',
      ...over,
    } as WireEvent;
  }

  it('旧事件（无 cacheMissReason）不参与统计，避免命中率虚高', () => {
    const rows = aggregateCacheTtl([usage({}), usage({ model: 'x' })]);
    expect(rows).toHaveLength(0);
  });

  it('按模型分组，统计命中率与归因', () => {
    const events = [
      usage({ model: 'a', cacheMissReason: 'hit', cacheGapSeconds: 10, cacheCoverage: 0.98 }),
      usage({ model: 'a', cacheMissReason: 'expired', cacheGapSeconds: 400 }),
      usage({ model: 'b', cacheMissReason: 'hit', cacheGapSeconds: 5, cacheCoverage: 0.98 }),
    ];
    const rows = aggregateCacheTtl(events);
    const a = rows.find((r) => r.model === 'a')!;
    expect(a.turns).toBe(2);
    expect(a.hits).toBe(1);
    expect(a.hitRate).toBe(0.5);
    expect(a.reasons.expired).toBe(1);
    expect(a.maxAliveSeconds).toBe(10);
    expect(a.deadMedian).toBe(400);
  });

  it('半衰点：存活率首次跌破 50% 且样本足够时才报', () => {
    const events: WireEvent[] = [];
    // 0-60s：全活（5 个）
    for (let i = 0; i < 5; i++) {
      events.push(usage({ model: 'm', cacheMissReason: 'hit', cacheGapSeconds: 10 + i, cacheCoverage: 0.98 }));
    }
    // 600-1800s：1 活 5 死 → 存活率 16.7%，样本 6 ≥ 5，应报半衰点 600
    events.push(usage({ model: 'm', cacheMissReason: 'hit', cacheGapSeconds: 700, cacheCoverage: 0.98 }));
    for (let i = 0; i < 5; i++) {
      events.push(usage({ model: 'm', cacheMissReason: 'expired', cacheGapSeconds: 800 + i }));
    }
    const row = aggregateCacheTtl(events).find((r) => r.model === 'm')!;
    expect(row.halfLifeSeconds).toBe(600);
  });

  it('样本不足的档位不算半衰点（1-2 个样本的 50% 是噪音）', () => {
    const events = [
      usage({ model: 'm', cacheMissReason: 'hit', cacheGapSeconds: 10, cacheCoverage: 0.98 }),
      usage({ model: 'm', cacheMissReason: 'expired', cacheGapSeconds: 700 }),
    ];
    const row = aggregateCacheTtl(events).find((r) => r.model === 'm')!;
    expect(row.halfLifeSeconds).toBeUndefined();
  });

  it('分档存活率：区间内 alive/(alive+dead)', () => {
    const events = [
      // 60-300 档：2 活 1 死
      usage({ model: 'm', cacheMissReason: 'hit', cacheGapSeconds: 100, cacheCoverage: 0.98 }),
      usage({ model: 'm', cacheMissReason: 'hit', cacheGapSeconds: 200, cacheCoverage: 0.98 }),
      usage({ model: 'm', cacheMissReason: 'expired', cacheGapSeconds: 250 }),
    ];
    const row = aggregateCacheTtl(events).find((r) => r.model === 'm')!;
    const band = row.survival.find((b) => b.band === '60-300s')!;
    expect(band.alive).toBe(2);
    expect(band.total).toBe(3);
    expect(band.rate).toBeCloseTo(2 / 3, 5);
  });

  it('覆盖率低的 hit 不计入 alive 样本（前缀被截断说明不了 TTL）', () => {
    // 保留比 0.8 看着还行，但覆盖率只有 10%：缓存只剩开头一小段。
    const events = [
      usage({
        model: 'm',
        cacheMissReason: 'hit',
        cacheGapSeconds: 500,
        cacheRetentionRatio: 0.8,
        cacheCoverage: 0.1,
      }),
    ];
    const row = aggregateCacheTtl(events).find((r) => r.model === 'm')!;
    expect(row.aliveGaps).toHaveLength(0);
    expect(row.maxAliveSeconds).toBeUndefined();
  });
});

describe('formatGap：时长格式化', () => {
  it('秒 / 分 / 小时三档', () => {
    expect(formatGap(30)).toBe('30s');
    expect(formatGap(300)).toBe('5.0m');
    expect(formatGap(3600)).toBe('1.0h');
  });

  it('undefined 显示为破折号', () => {
    expect(formatGap(undefined)).toBe('—');
  });
});
