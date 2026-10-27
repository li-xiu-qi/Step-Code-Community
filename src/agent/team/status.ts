import { formatDuration } from '../../chat/duration.js';
import type { TeamMission } from './types.js';

/** 任务状态 + 依赖排队原因 + 当前 attempt 耗时；旧档案无时间字段时只显示状态。 */
export function missionStatusWithTiming(
  mission: Pick<TeamMission, 'status' | 'startedAt' | 'endedAt'>,
  now = Date.now(),
  pendingDeps: readonly string[] = [],
  queueLabel = '（排队）',
): string {
  const state = mission.status === 'planned' && pendingDeps.length > 0
    ? `${mission.status}${queueLabel}`
    : mission.status;
  if (mission.startedAt === undefined) return state;
  const started = Date.parse(mission.startedAt);
  const ended = mission.endedAt === undefined ? now : Date.parse(mission.endedAt);
  if (!Number.isFinite(started) || !Number.isFinite(ended)) return state;
  return `${state} · ${formatDuration(Math.max(0, ended - started))}`;
}
