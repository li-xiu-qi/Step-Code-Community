import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildToolUsageReport } from '../../src/session/toolUsageReport.js';
import { formatToolUsageReport } from '../../src/chat/toolUsagePanel.js';

const NOW = new Date('2026-10-28T00:00:00Z');

function settle(name: string, ts: string, opts: { isError?: boolean; resultBytes?: number; durationMs?: number } = {}): string {
  return JSON.stringify({
    type: 'tool.settle',
    ts,
    id: `${name}-${ts}`,
    name,
    isError: opts.isError ?? false,
    resultBytes: opts.resultBytes ?? 100,
    durationMs: opts.durationMs ?? 10,
  });
}

async function makeRoot(files: Record<string, string[]>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'tool-usage-'));
  for (const [relative, lines] of Object.entries(files)) {
    const target = join(root, relative);
    await mkdir(join(target, '..'), { recursive: true });
    await writeFile(target, `${lines.join('\n')}\n`, 'utf8');
  }
  return root;
}

describe('工具调用统计', () => {
  it('按工具聚合次数、错误与成功率', async () => {
    const root = await makeRoot({
      'bucketA/s1.wire.jsonl': [
        settle('bash', '2026-10-27T10:00:00Z', { resultBytes: 100, durationMs: 5 }),
        settle('bash', '2026-10-27T10:01:00Z', { isError: true, resultBytes: 300, durationMs: 15 }),
        settle('read_file', '2026-10-27T10:02:00Z', { resultBytes: 50, durationMs: 1 }),
      ],
    });
    const report = await buildToolUsageReport({ cwd: 'C:/x', scope: 'global', sessionsRoot: root, now: NOW });

    expect(report.totals.calls).toBe(3);
    expect(report.totals.errors).toBe(1);
    expect(report.totals.tools).toBe(2);
    expect(report.sessions).toBe(1);

    const bash = report.tools.find((t) => t.name === 'bash')!;
    expect(bash.calls).toBe(2);
    expect(bash.errors).toBe(1);
    expect(bash.successRate).toBeCloseTo(0.5);
    expect(bash.totalResultBytes).toBe(400);
    expect(bash.medianResultBytes).toBe(200);
    expect(bash.maxResultBytes).toBe(300);
    // 调用多的排前面
    expect(report.tools[0]!.name).toBe('bash');
  });

  it('时间窗口按 30 / 90 天分档', async () => {
    const root = await makeRoot({
      'bucketA/s1.wire.jsonl': [
        settle('grep', '2026-10-27T00:00:00Z'),
        settle('grep', '2026-09-01T00:00:00Z'),
        settle('grep', '2026-01-01T00:00:00Z'),
      ],
    });
    const report = await buildToolUsageReport({ cwd: 'C:/x', scope: 'global', sessionsRoot: root, now: NOW });
    const grep = report.tools[0]!;
    expect(grep.calls).toBe(3);
    expect(grep.calls30d).toBe(1);
    expect(grep.calls90d).toBe(2);
    expect(grep.firstUsedAt).toBe('2026-01-01T00:00:00Z');
    expect(grep.lastUsedAt).toBe('2026-10-27T00:00:00Z');
  });

  it('跳过非 tool.settle 行与损坏行', async () => {
    const root = await makeRoot({
      'bucketA/s1.wire.jsonl': [
        JSON.stringify({ type: 'model.usage', ts: '2026-10-27T00:00:00Z', inputTokens: 10 }),
        '{ 半行损坏',
        settle('edit_file', '2026-10-27T00:00:00Z'),
      ],
    });
    const report = await buildToolUsageReport({ cwd: 'C:/x', scope: 'global', sessionsRoot: root, now: NOW });
    expect(report.totals.calls).toBe(1);
    expect(report.tools[0]!.name).toBe('edit_file');
  });

  it('过滤不是工具名的脏 name', async () => {
    const root = await makeRoot({
      'bucketA/s1.wire.jsonl': [
        settle('bash', '2026-10-27T00:00:00Z'),
        settle('bdate=$((0)) 2', '2026-10-27T00:00:00Z'),
        settle('spawn_parameter name="agent" string="true', '2026-10-27T00:00:00Z'),
        settle('mcp__cua-driver__get_window_state', '2026-10-27T00:00:00Z'),
      ],
    });
    const report = await buildToolUsageReport({ cwd: 'C:/x', scope: 'global', sessionsRoot: root, now: NOW });
    expect(report.tools.map((t) => t.name).sort()).toEqual(['bash', 'mcp__cua-driver__get_window_state']);
  });

  it('目录为空时返回空报告而不是抛错', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tool-usage-empty-'));
    const report = await buildToolUsageReport({ cwd: 'C:/x', scope: 'global', sessionsRoot: root, now: NOW });
    expect(report.totals).toEqual({ calls: 0, errors: 0, tools: 0 });
    expect(report.tools).toEqual([]);
    expect(formatToolUsageReport(report)).toContain('没有工具调用记录');
  });

  it('表格输出含表头与低频清单', async () => {
    const root = await makeRoot({
      'bucketA/s1.wire.jsonl': [settle('bash', '2026-10-27T00:00:00Z'), settle('glob', '2026-10-27T00:00:00Z')],
    });
    const report = await buildToolUsageReport({ cwd: 'C:/x', scope: 'global', sessionsRoot: root, now: NOW });
    const text = formatToolUsageReport(report);
    expect(text).toContain('# 工具调用统计');
    expect(text).toContain('成功率');
    expect(text).toContain('调用最少的 8 个');
  });
});
