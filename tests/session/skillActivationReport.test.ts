import { describe, expect, it } from 'vitest';
import type { SkillDefinition, SkillRegistry } from '../../src/skill/registry.js';
import { buildSkillActivationReport } from '../../src/session/skillActivationReport.js';
import type { ActivationEvent } from '../../src/session/skillActivation.js';
import { formatSkillUsageReport } from '../../src/chat/skillUsagePanel.js';

function def(name: string): SkillDefinition {
  return { name, description: `${name} 描述`, content: '正文', dir: `C:/skills/${name}`, source: 'project' };
}

function registry(names: string[]): SkillRegistry {
  return { skills: new Map(names.map((name) => [name, def(name)])) };
}

function event(id: string, name: string, ts: string, trigger: ActivationEvent['trigger'], agentScope: ActivationEvent['agentScope']): ActivationEvent {
  return { id, name, source: 'project', trigger, ts, agentScope };
}

function cache(events: ActivationEvent[]) {
  return { version: 1, files: { 'a.wire.jsonl': { size: 100, events } } };
}

const NOW = new Date('2026-10-25T00:00:00Z');

describe('Skill 激活报表', () => {
  it('跨文件去重、时间窗口、来源与可见性共用同一模型', () => {
    const old = event('old', 'alpha', '2026-08-26T00:00:00Z', 'tool', 'main');
    const recent = event('recent', 'alpha', '2026-10-24T23:00:00Z', 'injection', 'main');
    const sub = event('sub', 'beta', '2026-10-24T22:00:00Z', 'command', 'subagent');
    const manual = event('manual', 'beta', '2026-10-24T21:00:00Z', 'unclassified', 'main');
    const caches = [cache([old, recent, sub, manual]), cache([old])];
    const report = buildSkillActivationReport({ caches, registry: registry(['alpha', 'beta', 'gamma']), listingBudget: 100_000, scope: 'global', now: NOW });

    expect(report.skills.map((r) => r.name)).toEqual(['alpha', 'beta']);
    expect(report.skills[0]).toMatchObject({
      total: 2,
      last30d: 1,
      last90d: 2,
      firstActivatedAt: old.ts,
      lastActivatedAt: recent.ts,
      main: 2,
      subagent: 0,
      listing: 'visible',
    });
    expect(report.skills[0]!.triggers).toEqual({ tool: 1, injection: 1, command: 0 });
    expect(report.skills[1]).toMatchObject({ total: 1, subagent: 1, unclassified: 1 });
    expect(report.noActivationRecord).toEqual(['gamma']);
    expect(report.dataThrough).toBe(recent.ts);
    expect(formatSkillUsageReport(report)).toContain('alpha');
  });

  it('30 天边界包含、预算省略与 historical_only 正确', () => {
    const boundary = event('boundary', 'alpha', '2026-09-25T00:00:00Z', 'tool', 'main');
    const historical = event('historical', 'old-skill', '2026-10-01T00:00:00Z', 'tool', 'main');
    const report = buildSkillActivationReport({ caches: [cache([boundary, historical])], registry: registry(['alpha']), listingBudget: 1, scope: 'cwd', now: NOW });
    expect(report.skills.find((r) => r.name === 'alpha')).toMatchObject({ last30d: 1, listing: 'omitted' });
    expect(report.skills.find((r) => r.name === 'old-skill')).toMatchObject({ listing: 'historical_only' });
  });

  it('无激活记录不生成全零大表', () => {
    const report = buildSkillActivationReport({ caches: [], registry: registry(['alpha']), listingBudget: 1000, scope: 'cwd', now: NOW });
    expect(report.skills).toEqual([]);
    expect(report.noActivationRecord).toEqual(['alpha']);
    expect(formatSkillUsageReport(report)).toContain('暂无激活记录');
  });
});
