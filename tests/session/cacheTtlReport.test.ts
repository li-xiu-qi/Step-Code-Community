import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildCacheTtlReport } from '../../src/session/cacheTtlReportBuilder.js';
import { formatCacheTtlReport } from '../../src/chat/cacheTtlPanel.js';
import { runCacheCommand } from '../../src/session/cacheCommand.js';

/**
 * `step cache` 的端到端测试：从 wire 文件读到表格输出。
 *
 * 这里要守住的不是判定逻辑（那个在 cacheObserve.test.ts），而是**扫描层**：
 * 缺 `cacheMissReason` 的旧事件必须被跳过。漏了这条，所有升级前的会话
 * 都会被当成「未命中」，命中率直接塌掉，而错误是静默的——表还是能打出来。
 */

const NOW = new Date('2026-10-28T00:00:00Z');

function usage(over: Record<string, unknown>): string {
  return JSON.stringify({
    type: 'model.usage',
    ts: '2026-10-27T10:00:00Z',
    totalTokens: 200_000,
    billedTokens: 1_500,
    estimatedTokens: 190_000,
    frameworkTokens: 35_000,
    measuredLength: 100,
    stopReason: 'tool_use',
    ...over,
  });
}

async function makeRoot(files: Record<string, string[]>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'cache-ttl-'));
  for (const [relative, lines] of Object.entries(files)) {
    const target = join(root, relative);
    await mkdir(join(target, '..'), { recursive: true });
    await writeFile(target, `${lines.join('\n')}\n`, 'utf8');
  }
  return root;
}

describe('缓存 TTL 报告：扫描层', () => {
  it('缺 cacheMissReason 的旧事件被跳过，不计入轮次', async () => {
    const root = await makeRoot({
      'bucketA/s1.wire.jsonl': [
        // 旧事件：没有判定字段
        usage({ model: 'step-5-preview' }),
        usage({ model: 'step-5-preview', cacheReadTokens: 190_000 }),
        // 新事件：有判定字段
        usage({ model: 'step-5-preview', cacheMissReason: 'hit', cacheGapSeconds: 30, cacheCoverage: 0.98 }),
      ],
    });
    const report = await buildCacheTtlReport({ cwd: 'C:/x', scope: 'global', sessionsRoot: root, now: NOW });
    expect(report.turns).toBe(1);
    expect(report.sessions).toBe(1);
    const m = report.models.find((r) => r.model === 'step-5-preview')!;
    expect(m.turns).toBe(1);
    expect(m.hitRate).toBe(1);
  });

  it('按模型分组，跨文件累计', async () => {
    const root = await makeRoot({
      'bucketA/s1.wire.jsonl': [
        usage({ model: 'a', cacheMissReason: 'hit', cacheGapSeconds: 10, cacheCoverage: 0.98 }),
      ],
      'bucketA/s2.wire.jsonl': [
        usage({ model: 'a', cacheMissReason: 'expired', cacheGapSeconds: 400 }),
        usage({ model: 'b', cacheMissReason: 'hit', cacheGapSeconds: 20, cacheCoverage: 0.99 }),
      ],
    });
    const report = await buildCacheTtlReport({ cwd: 'C:/x', scope: 'global', sessionsRoot: root, now: NOW });
    expect(report.sessions).toBe(2);
    expect(report.turns).toBe(3);
    expect(report.models.map((m) => m.model).sort()).toEqual(['a', 'b']);
  });

  it('损坏行不影响其余行（wire 追加写，崩溃会留半行）', async () => {
    const root = await makeRoot({
      'bucketA/s1.wire.jsonl': [
        usage({ model: 'a', cacheMissReason: 'hit', cacheGapSeconds: 10, cacheCoverage: 0.98 }),
        '{"type":"model.usage","ts":"2026-10-27T10:0',
        usage({ model: 'a', cacheMissReason: 'hit', cacheGapSeconds: 20, cacheCoverage: 0.98 }),
      ],
    });
    const report = await buildCacheTtlReport({ cwd: 'C:/x', scope: 'global', sessionsRoot: root, now: NOW });
    expect(report.turns).toBe(2);
  });

  it('sessionsRoot 不存在时返回空报告而不是抛错', async () => {
    const report = await buildCacheTtlReport({
      cwd: 'C:/x',
      scope: 'global',
      sessionsRoot: join(tmpdir(), 'definitely-not-here-xyz'),
      now: NOW,
    });
    expect(report.models).toHaveLength(0);
    expect(report.turns).toBe(0);
  });
});

describe('缓存 TTL 报告：渲染', () => {
  it('无数据时说明原因，而不是打一张空表', async () => {
    const root = await makeRoot({ 'bucketA/s1.wire.jsonl': [usage({ model: 'a' })] });
    const report = await buildCacheTtlReport({ cwd: 'C:/x', scope: 'global', sessionsRoot: root, now: NOW });
    const text = formatCacheTtlReport(report);
    expect(text).toContain('没有缓存判定记录');
    // 必须说清为什么，否则用户会以为功能坏了。
    expect(text).toContain('cacheMissReason');
  });

  it('有数据时输出模型、命中率与存活率曲线', async () => {
    const lines = [];
    for (let i = 0; i < 6; i++) {
      lines.push(usage({ model: 'kimi-1021', cacheMissReason: 'hit', cacheGapSeconds: 10 + i, cacheCoverage: 0.98 }));
    }
    for (let i = 0; i < 6; i++) {
      lines.push(usage({ model: 'kimi-1021', cacheMissReason: 'expired', cacheGapSeconds: 700 + i }));
    }
    const root = await makeRoot({ 'bucketA/s1.wire.jsonl': lines });
    const report = await buildCacheTtlReport({ cwd: 'C:/x', scope: 'global', sessionsRoot: root, now: NOW });
    const text = formatCacheTtlReport(report);
    expect(text).toContain('kimi-1021');
    expect(text).toContain('50.0%');
    // 600-1800 档 0 活 6 死 → 跌破 50%，结论应指出 10m。
    expect(text).toContain('10.0m 后跌破 50%');
  });

  it('归因表把「延续miss」与「过期」分开列', async () => {
    const lines = [];
    for (let i = 0; i < 20; i++) {
      lines.push(usage({ model: 'a', cacheMissReason: 'expired', cacheGapSeconds: 400 }));
    }
    lines.push(usage({ model: 'a', cacheMissReason: 'no-cache-continued', cacheGapSeconds: 30 }));
    const root = await makeRoot({ 'bucketA/s1.wire.jsonl': lines });
    const report = await buildCacheTtlReport({ cwd: 'C:/x', scope: 'global', sessionsRoot: root, now: NOW });
    const text = formatCacheTtlReport(report);
    expect(text).toContain('延续miss');
    expect(text).toContain('只有「过期」是时间造成的');
  });
});

describe('runCacheCommand', () => {
  it('json 格式返回可解析的报告', async () => {
    const root = await makeRoot({
      'bucketA/s1.wire.jsonl': [
        usage({ model: 'a', cacheMissReason: 'hit', cacheGapSeconds: 10, cacheCoverage: 0.98 }),
      ],
    });
    const res = await runCacheCommand({
      cwd: 'C:/x',
      scope: 'global',
      format: 'json',
      sessionsRoot: root,
      now: NOW,
    });
    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.stdout) as { version: number; turns: number };
    expect(parsed.version).toBe(1);
    expect(parsed.turns).toBe(1);
  });

  it('table 格式以标题开头', async () => {
    const root = await makeRoot({
      'bucketA/s1.wire.jsonl': [
        usage({ model: 'a', cacheMissReason: 'hit', cacheGapSeconds: 10, cacheCoverage: 0.98 }),
      ],
    });
    const res = await runCacheCommand({
      cwd: 'C:/x',
      scope: 'global',
      format: 'table',
      sessionsRoot: root,
      now: NOW,
    });
    expect(res.code).toBe(0);
    expect(res.stdout.startsWith('# 缓存存活率统计')).toBe(true);
  });
});
