import { describe, expect, it } from 'vitest';
import { formatTeamStatus } from '../../src/tui-pi/commandText.js';
import { getLocale, setLocale } from '../../src/i18n.js';
import type { TeamMission } from '../../src/agent/team/types.js';

function mission(overrides: Partial<TeamMission>): TeamMission {
  return {
    id: 'M1',
    title: '任务',
    kind: 'build',
    scope: ['src/a/**'],
    repo: '/repo',
    branch: 'team/m1-task',
    worktree: 'wt-1',
    deps: [],
    status: 'planned',
    ...overrides,
  };
}

describe('team 状态视图', () => {
  it('区分排队、执行、完成、失败并显示当前 attempt 耗时', () => {
    const previous = getLocale();
    setLocale('zh');
    try {
      const now = Date.parse('2026-01-01T00:00:10.000Z');
      const text = formatTeamStatus('main', '/tmp/team', [
        mission({ id: 'M1', status: 'active', startedAt: '2026-01-01T00:00:00.000Z' }),
        mission({ id: 'M2', status: 'planned', deps: ['M1'] }),
        mission({ id: 'M3', status: 'completed', startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:00:05.000Z' }),
        mission({ id: 'M4', status: 'blocked', startedAt: '2026-01-01T00:00:02.000Z', endedAt: '2026-01-01T00:00:06.000Z' }),
        mission({ id: 'M5', status: 'merged' }),
      ], now);
      expect(text).toContain('M1 [active · 10s]');
      expect(text).toContain('M2 [planned（排队）]');
      expect(text).toContain('M3 [completed · 5s]');
      expect(text).toContain('M4 [blocked · 4s]');
      expect(text).toContain('M5 [merged]');
    } finally {
      setLocale(previous);
    }
  });
});
