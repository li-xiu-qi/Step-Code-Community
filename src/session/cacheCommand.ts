import { buildCacheTtlReport } from './cacheTtlReportBuilder.js';
import { formatCacheTtlReport } from '../chat/cacheTtlPanel.js';

/**
 * `step cache [global] [json]` 的命令实现。
 *
 * 与 `step tool usage` / `step skill usage` 同样只读：不加载 provider、
 * 不碰模型凭证、不访问网络。数据源是会话 wire 的 `model.usage` 事件。
 *
 * 为什么做成命令而不是只在 TUI 里显示：TTL 是跨会话、跨天的统计量，
 * 单次会话里样本根本不够（一个模型要几十个长间隔样本才能看出陡崖在哪）。
 * 命令能扫全部历史，TUI 面板做不到。
 */
export async function runCacheCommand(input: {
  cwd: string;
  scope: 'cwd' | 'global';
  format: 'table' | 'json';
  sessionsRoot?: string;
  now?: Date;
}): Promise<{ code: number; stdout: string }> {
  const report = await buildCacheTtlReport({
    cwd: input.cwd,
    scope: input.scope,
    ...(input.sessionsRoot !== undefined ? { sessionsRoot: input.sessionsRoot } : {}),
    ...(input.now !== undefined ? { now: input.now } : {}),
  });
  const stdout =
    input.format === 'json'
      ? `${JSON.stringify(report, null, 2)}\n`
      : `${formatCacheTtlReport(report)}\n`;
  return { code: 0, stdout };
}
