import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultSessionsRoot } from './skillActivationCache.js';
import { workdirKey } from './store.js';

/**
 * 工具调用统计：从会话 wire 日志的 `tool.settle` 事件聚合每个工具的
 * 调用次数、失败率、结果体积与耗时，供后续迭代判断「哪个工具用得少 / 哪个工具在烧上下文」。
 *
 * 为什么单独做一份而不复用 skill 激活缓存：两者的数据源虽然都是 wire，但 `tool.settle`
 * 的字段与聚合口径完全不同（skill 关心「何时被激活」，工具关心「调用多少次、多大、多慢」），
 * 合并进同一个缓存只会让两边的失效条件互相牵连。
 *
 * 只读：不创建 provider、不访问网络、不写会话目录。
 */

export interface ToolUsageRow {
  name: string;
  calls: number;
  errors: number;
  /** 成功率，0 到 1；calls 为 0 时缺省。 */
  successRate: number;
  totalResultBytes: number;
  medianResultBytes: number;
  maxResultBytes: number;
  totalDurationMs: number;
  medianDurationMs: number;
  firstUsedAt?: string;
  lastUsedAt?: string;
  calls30d: number;
  calls90d: number;
}

export interface ToolUsageReport {
  version: 1;
  scope: 'cwd' | 'global';
  generatedAt: string;
  dataThrough: string;
  sessions: number;
  totals: {
    calls: number;
    errors: number;
    tools: number;
  };
  tools: ToolUsageRow[];
}

interface RawCall {
  name: string;
  isError: boolean;
  resultBytes: number;
  durationMs: number;
  ts: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 合法工具名：字母开头，允许字母数字与 `_ . -`（MCP 工具形如 `mcp__server__tool`）。
 *
 * 为什么要校验：历史 wire 里混进过被截断或串味的 name（`bdate=$((0)) 2`、
 * `spawn_parameter name="agent" string="true`），它们不是真实工具，混进统计会污染
 * 「低频工具」清单，让真正该淘汰的工具被这些噪音挤下去。
 */
const TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]*$/;

/** 逐行扫一份 wire，挑出 `tool.settle`。用子串预筛，避免对每行都跑 JSON.parse。 */
async function collectFromWire(file: string, sink: RawCall[]): Promise<void> {
  const fh = await open(file, 'r');
  try {
    const { size } = await fh.stat();
    if (size === 0) return;
    const buffer = Buffer.alloc(size);
    await fh.read(buffer, 0, size, 0);
    const text = buffer.toString('utf8');
    for (const line of text.split('\n')) {
      if (line === '' || !line.includes('"tool.settle"')) continue;
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (parsed['type'] !== 'tool.settle') continue;
        const name = typeof parsed['name'] === 'string' ? parsed['name'] : '';
        if (name === '' || !TOOL_NAME_RE.test(name)) continue;
        sink.push({
          name,
          isError: parsed['isError'] === true,
          resultBytes: typeof parsed['resultBytes'] === 'number' ? parsed['resultBytes'] : 0,
          durationMs: typeof parsed['durationMs'] === 'number' ? parsed['durationMs'] : 0,
          ts: typeof parsed['ts'] === 'string' ? parsed['ts'] : '',
        });
      } catch {
        // 单行损坏不影响整体统计：wire 是追加写的，崩溃时可能出现半行。
      }
    }
  } finally {
    await fh.close();
  }
}

/** 列出一个会话桶里的主会话 wire 文件（子 agent 的工具调用已由父会话 wire 记录）。 */
async function wireFilesOf(bucket: string): Promise<string[]> {
  try {
    const names = await readdir(bucket);
    return names.filter((n) => n.endsWith('.wire.jsonl')).map((n) => join(bucket, n));
  } catch {
    return [];
  }
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? Math.round((sorted[mid - 1]! + sorted[mid]!) / 2) : sorted[mid]!;
}

function aggregate(calls: readonly RawCall[], now: Date): ToolUsageRow[] {
  const byName = new Map<string, RawCall[]>();
  for (const call of calls) {
    const list = byName.get(call.name);
    if (list === undefined) byName.set(call.name, [call]);
    else list.push(call);
  }
  const rows: ToolUsageRow[] = [];
  for (const [name, list] of byName) {
    const errors = list.filter((c) => c.isError).length;
    const bytes = list.map((c) => c.resultBytes);
    const durations = list.map((c) => c.durationMs);
    const times = list.map((c) => c.ts).filter((t) => t !== '').sort();
    const within = (days: number): number => {
      const cutoff = now.getTime() - days * DAY_MS;
      return list.filter((c) => c.ts !== '' && Date.parse(c.ts) >= cutoff).length;
    };
    rows.push({
      name,
      calls: list.length,
      errors,
      successRate: list.length === 0 ? 0 : (list.length - errors) / list.length,
      totalResultBytes: bytes.reduce((a, b) => a + b, 0),
      medianResultBytes: median(bytes),
      maxResultBytes: bytes.length === 0 ? 0 : Math.max(...bytes),
      totalDurationMs: durations.reduce((a, b) => a + b, 0),
      medianDurationMs: median(durations),
      ...(times.length > 0 ? { firstUsedAt: times[0]!, lastUsedAt: times[times.length - 1]! } : {}),
      calls30d: within(30),
      calls90d: within(90),
    });
  }
  // 调用多的在前，同次数按总耗时降序：先看最常用的，再看最慢的。
  rows.sort((a, b) => b.calls - a.calls || b.totalDurationMs - a.totalDurationMs);
  return rows;
}

export async function buildToolUsageReport(input: {
  cwd: string;
  scope: 'cwd' | 'global';
  sessionsRoot?: string;
  now?: Date;
}): Promise<ToolUsageReport> {
  const root = input.sessionsRoot ?? defaultSessionsRoot();
  const now = input.now ?? new Date();
  const buckets = input.scope === 'global'
    ? await (async (): Promise<string[]> => {
        try {
          const names = await readdir(root);
          const out: string[] = [];
          for (const name of names) {
            const full = join(root, name);
            try {
              if ((await stat(full)).isDirectory()) out.push(full);
            } catch {
              // 单个桶读不到就跳过，不影响其余桶。
            }
          }
          return out;
        } catch {
          return [];
        }
      })()
    : [join(root, workdirKey(input.cwd))];

  const calls: RawCall[] = [];
  let sessions = 0;
  for (const bucket of buckets) {
    const files = await wireFilesOf(bucket);
    for (const file of files) {
      sessions++;
      await collectFromWire(file, calls);
    }
  }

  const tools = aggregate(calls, now);
  const lastTs = calls.reduce((acc, c) => (c.ts > acc ? c.ts : acc), '');
  return {
    version: 1,
    scope: input.scope,
    generatedAt: now.toISOString(),
    dataThrough: lastTs === '' ? now.toISOString() : lastTs,
    sessions,
    totals: {
      calls: calls.length,
      errors: calls.filter((c) => c.isError).length,
      tools: tools.length,
    },
    tools,
  };
}
