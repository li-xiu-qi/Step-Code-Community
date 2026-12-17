import type { CacheTtlReport } from '../session/cacheTtlReportBuilder.js';
import type { CacheTtlStat } from '../session/cacheTtlReport.js';
import { formatGap } from '../session/cacheTtlReport.js';

/**
 * `step cache` 的表格渲染。
 *
 * 主输出是每个模型的**存活率曲线**，不是「TTL 是多少秒」这个数。原因：
 * 实测各家缓存不是按固定时间整块过期，而是覆盖率随时间下滑，且不同厂商
 * 的滑法差别极大（step-5 隔 2 小时仍有 50% 覆盖，kimi-1021 隔 10 分钟只剩 23%）。
 * 报一个平均数会把这些差异抹平，读的人反而没法据此安排「要不要开新会话」。
 */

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

function table(
  headers: readonly string[],
  aligns: readonly ('left' | 'right')[],
  rows: readonly string[][],
): string {
  const widths = headers.map((h, i) => Math.max(width(h), ...rows.map((r) => width(r[i] ?? ''))));
  const line = (cells: readonly string[]): string =>
    cells.map((c, i) => pad(c, widths[i]!, aligns[i]!)).join('  ');
  const rule = widths.map((w) => '-'.repeat(w)).join('  ');
  return [line(headers), rule, ...rows.map(line)].join('\n');
}

/**
 * 把存活率曲线渲染成一行紧凑文本。
 *
 * 只保留有样本的档位，并把档位缩写成 `2m/10m/30m/2h` 这种读起来有感觉的形式——
 * 原始档位标签是 `300-600s`，读的人每次都要在脑子里换算。
 */
function curve(stat: CacheTtlStat): string {
  const label = (band: string): string => {
    const lo = Number.parseInt(band, 10);
    if (lo < 60) return '<1m';
    if (lo < 3600) return `${Math.round(lo / 60)}m`;
    return `${(lo / 3600).toFixed(0)}h`;
  };
  return stat.survival
    .filter((b) => b.total >= 3)
    .map((b) => `${label(b.band)} ${(b.rate * 100).toFixed(0)}%`)
    .join(' · ');
}

/**
 * 一句话结论：这个模型的缓存「多久之后别指望了」。
 *
 * 优先用半衰点；没有半衰点说明在观测范围内一直可靠，就用最长存活时间兜底，
 * 并明确标成「≥」——那是观测上限，不是真实上限。
 */
function verdict(stat: CacheTtlStat): string {
  if (stat.halfLifeSeconds !== undefined) {
    return `${formatGap(stat.halfLifeSeconds)} 后跌破 50%`;
  }
  if (stat.maxAliveSeconds !== undefined) {
    return `≥${formatGap(stat.maxAliveSeconds)} 仍可用`;
  }
  return '样本不足';
}

export function formatCacheTtlReport(report: CacheTtlReport): string {
  const scope = report.scope === 'global' ? '全局' : '当前工作目录';
  const head = [
    '# 缓存存活率统计',
    '',
    `生成时间: ${report.generatedAt}`,
    `范围: ${scope}`,
    `覆盖: ${count(report.sessions)} 个会话, ${count(report.turns)} 个已判定轮次`,
    '',
  ];

  if (report.models.length === 0) {
    return [
      ...head,
      '没有缓存判定记录。',
      '',
      '原因：`cacheMissReason` 字段是新增的，只有升级后的会话才会写入。',
      '继续使用一段时间后再来看，就能反推出各厂商的缓存存活时间。',
    ].join('\n');
  }

  const rows = report.models.map((m) => [
    m.model,
    count(m.turns),
    `${(m.hitRate * 100).toFixed(1)}%`,
    verdict(m),
    curve(m),
  ]);
  const body = table(
    ['模型', '轮次', '命中率', '结论', '存活率曲线'],
    ['left', 'right', 'right', 'left', 'left'],
    rows,
  );

  // 失效归因单列：知道「没命中」不够，要知道为什么没命中。
  // 只有 expired 是时间造成的，其余都是别的原因，分开才能判断该优化什么。
  const attrRows = report.models
    .filter((m) => m.turns >= 20)
    .slice(0, 10)
    .map((m) => {
      const pct = (k: string): string => {
        const n = m.reasons[k] ?? 0;
        return n === 0 ? '-' : `${((n / m.turns) * 100).toFixed(2)}%`;
      };
      return [
        m.model,
        pct('expired'),
        pct('no-cache-continued'),
        pct('model-switch'),
        pct('compacted'),
        pct('envelope-change'),
        pct('history-shrink'),
      ];
    });
  const attrBlock = attrRows.length === 0
    ? []
    : [
        '',
        '## 未命中归因（占该模型总轮次的比例）',
        '',
        table(
          ['模型', '过期', '延续miss', '换模型', '压缩', '信封变化', '历史变短'],
          ['left', 'right', 'right', 'right', 'right', 'right', 'right'],
          attrRows,
        ),
        '',
        '只有「过期」是时间造成的。其余都是别的原因，不该算进 TTL。',
        '「延续miss」指上一轮自己就没建立缓存，本轮没有缓存可过期。',
      ];

  const notes = [
    '',
    '## 怎么读',
    '',
    '存活率 = 该间隔档内「缓存覆盖了上下文一半以上」的轮次占比。',
    '用覆盖率而不是「命中几个 token」：前缀被截断到只剩开头一小段时，',
    '仍然算命中，但大部分上下文要重传，成本上等于没有缓存。',
    '',
    '间隔超过 2 小时的样本不计入（多半是隔天续聊，不是缓存行为）；',
    '短于 5 秒的也不计入（同轮重试会连发请求，不是新的用户轮次）。',
  ];

  return [...head, body, ...attrBlock, ...notes].join('\n');
}
