import type { ToolUsageReport } from '../session/toolUsageReport.js';

function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function ms(n: number): string {
  if (n < 1000) return `${n} ms`;
  return `${(n / 1000).toFixed(1)} s`;
}

function count(n: number): string {
  return n.toLocaleString('en-US');
}

/** 表格列宽按内容自适应，中文按两格宽估算。 */
function width(text: string): number {
  let w = 0;
  for (const ch of text) w += (ch.codePointAt(0) ?? 0) > 0x2e80 ? 2 : 1;
  return w;
}

function pad(text: string, target: number, align: 'left' | 'right' = 'left'): string {
  const gap = Math.max(0, target - width(text));
  return align === 'left' ? `${text}${' '.repeat(gap)}` : `${' '.repeat(gap)}${text}`;
}

function table(headers: readonly string[], aligns: readonly ('left' | 'right')[], rows: readonly string[][]): string {
  const widths = headers.map((h, i) => Math.max(width(h), ...rows.map((r) => width(r[i] ?? ''))));
  const line = (cells: readonly string[]): string =>
    cells.map((c, i) => pad(c, widths[i]!, aligns[i]!)).join('  ');
  const rule = widths.map((w) => '-'.repeat(w)).join('  ');
  return [line(headers), rule, ...rows.map(line)].join('\n');
}

export function formatToolUsageReport(report: ToolUsageReport): string {
  const scope = report.scope === 'global' ? '全局' : '当前工作目录';
  // 起点取所有工具里最早的 firstUsedAt：`tool.settle` 事件是 2026-09-28 才引入的，
  // 更早的会话只有消息记录、没有工具级事件，不标出来会被误读成「那时没调用工具」。
  const earliest = report.tools
    .map((t) => t.firstUsedAt)
    .filter((v): v is string => v !== undefined)
    .sort()[0];
  const head = [
    '# 工具调用统计',
    '',
    `生成时间: ${report.generatedAt}`,
    `范围: ${scope}`,
    `覆盖: ${count(report.sessions)} 个会话, ${count(report.totals.calls)} 次调用, ${report.totals.tools} 个工具`,
    `数据区间: ${earliest?.slice(0, 10) ?? '-'} 至 ${report.dataThrough.slice(0, 10)}`,
    '',
  ];

  if (report.tools.length === 0) {
    return [...head, '没有工具调用记录。'].join('\n');
  }

  const body = table(
    ['工具', '调用', '30d', '90d', '错误', '成功率', '结果中位', '结果峰值', '耗时中位'],
    ['left', 'right', 'right', 'right', 'right', 'right', 'right', 'right', 'right'],
    report.tools.map((t) => [
      t.name,
      count(t.calls),
      count(t.calls30d),
      count(t.calls90d),
      count(t.errors),
      `${(t.successRate * 100).toFixed(1)}%`,
      bytes(t.medianResultBytes),
      bytes(t.maxResultBytes),
      ms(t.medianDurationMs),
    ]),
  );

  // 低频工具单列：迭代时先看「几乎没人用」的那批，不必在长表里翻。
  const rare = [...report.tools].sort((a, b) => a.calls - b.calls).slice(0, 8);
  const rareBlock = rare.length === 0
    ? []
    : [
        '',
        '## 调用最少的 8 个',
        '',
        table(
          ['工具', '调用', '90d', '最近一次'],
          ['left', 'right', 'right', 'left'],
          rare.map((t) => [t.name, count(t.calls), count(t.calls90d), t.lastUsedAt?.slice(0, 10) ?? '-']),
        ),
      ];

  // 结果体积单列：这是与上下文成本直接相关的一列，按累计字节排比按次数排更能看出谁在烧 token。
  const heavy = [...report.tools]
    .filter((t) => t.totalResultBytes > 0)
    .sort((a, b) => b.totalResultBytes - a.totalResultBytes)
    .slice(0, 8);
  const heavyBlock = heavy.length === 0
    ? []
    : [
        '',
        '## 结果体积最大的 8 个',
        '',
        table(
          ['工具', '累计结果', '中位', '峰值', '调用'],
          ['left', 'right', 'right', 'right', 'right'],
          heavy.map((t) => [
            t.name,
            bytes(t.totalResultBytes),
            bytes(t.medianResultBytes),
            bytes(t.maxResultBytes),
            count(t.calls),
          ]),
        ),
      ];

  return [...head, body, ...heavyBlock, ...rareBlock].join('\n');
}
