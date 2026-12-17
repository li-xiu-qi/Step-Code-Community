import { buildToolUsageReport } from './toolUsageReport.js';
import { formatToolUsageReport } from '../chat/toolUsagePanel.js';

/**
 * `step tool usage [global] [json]` 的命令实现。
 *
 * 与 `step skill usage` 同样只读：不加载 provider、不碰模型凭证、不访问网络。
 * 统计口径完全来自会话 wire 日志的 `tool.settle` 事件，因此结果与会话历史一致，
 * 不需要额外的埋点。
 */
export async function runToolUsageCommand(input: {
  cwd: string;
  scope: 'cwd' | 'global';
  format: 'table' | 'json';
  sessionsRoot?: string;
  now?: Date;
}): Promise<{ code: number; stdout: string }> {
  const report = await buildToolUsageReport({
    cwd: input.cwd,
    scope: input.scope,
    ...(input.sessionsRoot !== undefined ? { sessionsRoot: input.sessionsRoot } : {}),
    ...(input.now !== undefined ? { now: input.now } : {}),
  });
  const stdout =
    input.format === 'json' ? `${JSON.stringify(report, null, 2)}\n` : `${formatToolUsageReport(report)}\n`;
  return { code: 0, stdout };
}
