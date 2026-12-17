import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultSessionsRoot } from './skillActivationCache.js';
import { workdirKey } from './store.js';
import type { WireEvent } from '../agent/wirelog.js';
import { aggregateCacheTtl, type CacheTtlStat } from './cacheTtlReport.js';

/**
 * 缓存 TTL 统计：从会话 wire 日志的 `model.usage` 事件聚合每个模型
 * 「间隔多久之后缓存还活着」的存活率曲线。
 *
 * ## 为什么需要单独一份报告
 *
 * `usageReport` 只回答「花了多少 token」，回答不了「为什么这一轮全量重传了」。
 * 而后者才是钱漏掉的地方：实测冷启动轮只占 4.5%，却吃掉 70.7% 的总成本。
 * 缓存是否命中取决于间隔——但各家厂商的缓存能活多久，文档里通常不写，
 * 只能靠自己的会话记录反推。这份报告就是那个反推结果。
 *
 * ## 口径
 *
 * 存活判据是 `cacheReadTokens / totalTokens >= 50%`（覆盖率），不是
 * 「本轮命中/上轮命中」（保留比）。原因：前缀被截断到只剩开头一小段时，
 * 保留比看着还行，覆盖率已经塌了，而成本按覆盖率决定。
 *
 * 只统计带 `cacheMissReason` 的事件——旧版本落盘的 `model.usage` 没有这个字段，
 * 算进来会让命中率虚高（它们全被当成未判定而非未命中）。
 *
 * 只读：不创建 provider、不访问网络、不写会话目录。
 */

export interface CacheTtlReport {
  version: 1;
  scope: 'cwd' | 'global';
  generatedAt: string;
  /** 参与统计的会话数。 */
  sessions: number;
  /** 带判定字段的轮次总数（旧会话没有该字段，不计入）。 */
  turns: number;
  models: CacheTtlStat[];
}

/** 逐行扫一份 wire，挑出 `model.usage`。用子串预筛，避免对每行都跑 JSON.parse。 */
async function collectFromWire(file: string, sink: WireEvent[]): Promise<number> {
  let turns = 0;
  const fh = await open(file, 'r');
  try {
    const { size } = await fh.stat();
    if (size === 0) return 0;
    const buffer = Buffer.alloc(size);
    await fh.read(buffer, 0, size, 0);
    const text = buffer.toString('utf8');
    for (const line of text.split('\n')) {
      if (line === '' || !line.includes('"model.usage"')) continue;
      try {
        const parsed = JSON.parse(line) as WireEvent;
        if (parsed.type !== 'model.usage') continue;
        // 没有判定字段的旧事件直接跳过：混进来会把未判定当成未命中。
        if (parsed.cacheMissReason === undefined) continue;
        sink.push(parsed);
        turns++;
      } catch {
        // 单行损坏不影响整体统计：wire 是追加写的，崩溃时可能出现半行。
      }
    }
  } finally {
    await fh.close();
  }
  return turns;
}

/** 列出一个会话桶里的主会话 wire 文件。 */
async function wireFilesOf(bucket: string): Promise<string[]> {
  try {
    const names = await readdir(bucket);
    return names.filter((n) => n.endsWith('.wire.jsonl')).map((n) => join(bucket, n));
  } catch {
    return [];
  }
}

export async function buildCacheTtlReport(input: {
  cwd: string;
  scope: 'cwd' | 'global';
  sessionsRoot?: string;
  now?: Date;
}): Promise<CacheTtlReport> {
  const root = input.sessionsRoot ?? defaultSessionsRoot();
  const now = input.now ?? new Date();
  let buckets: string[];
  if (input.scope === 'global') {
    try {
      const names = await readdir(root);
      buckets = [];
      for (const name of names) {
        const full = join(root, name);
        try {
          if ((await stat(full)).isDirectory()) buckets.push(full);
        } catch {
          // 单个桶读不到就跳过，不影响其余桶。
        }
      }
    } catch {
      buckets = [];
    }
  } else {
    buckets = [join(root, workdirKey(input.cwd))];
  }

  const events: WireEvent[] = [];
  let sessions = 0;
  let turns = 0;
  for (const bucket of buckets) {
    const files = await wireFilesOf(bucket);
    for (const file of files) {
      sessions++;
      turns += await collectFromWire(file, events);
    }
  }

  return {
    version: 1,
    scope: input.scope,
    generatedAt: now.toISOString(),
    sessions,
    turns,
    models: aggregateCacheTtl(events),
  };
}
