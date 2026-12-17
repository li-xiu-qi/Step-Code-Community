import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StepCodeConfig } from '../../src/config/config.js';
import { buildSkillRegistry, renderSkillActivation, skillListing, skillRouteChildrenForConfig } from '../../src/skill/registry.js';
import { resolveSkillDirectPolicy, skillListingForConfig } from '../../src/skill/routing.js';

let dir: string;

function writeSkill(name: string, description = `${name} desc`): void {
  const skillDir = join(dir, '.step-code', 'skills', name);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n${name} body`);
}

function cfg(partial: Partial<StepCodeConfig>): StepCodeConfig {
  return { skillListingBudget: 8000, ...partial } as StepCodeConfig;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'stepcode-routing-'));
  writeSkill('alpha');
  writeSkill('beta');
  writeSkill('gamma');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('skill 直接分发策略', () => {
  it('skill_direct 只展示名单内技能，并按名单顺序渲染', () => {
    const reg = buildSkillRegistry(dir);
    const listing = skillListingForConfig(reg, cfg({ skillDirect: ['gamma', 'alpha'] }), dir);
    expect(listing).toContain('- gamma：');
    expect(listing).toContain('- alpha：');
    expect(listing).not.toContain('- beta：');
    expect(listing.indexOf('- gamma：')).toBeLessThan(listing.indexOf('- alpha：'));
  });

  it('skill_routing_map 读取 direct 对象数组', () => {
    const mapPath = join(dir, 'routing.json');
    writeFileSync(mapPath, JSON.stringify({ direct: [{ name: 'beta' }, { name: 'alpha' }] }));
    const policy = resolveSkillDirectPolicy(cfg({ skillRoutingMap: 'routing.json' }), dir);
    expect(policy.source).toBe('map');
    expect(policy.names).toEqual(['beta', 'alpha']);
    const listing = skillListingForConfig(buildSkillRegistry(dir), cfg({ skillRoutingMap: 'routing.json' }), dir);
    expect(listing).toContain('- beta：');
    expect(listing).toContain('- alpha：');
    expect(listing).not.toContain('- gamma：');
  });

  it('skill_direct 优先于 skill_routing_map', () => {
    writeFileSync(join(dir, 'routing.json'), JSON.stringify({ direct: ['beta'] }));
    const policy = resolveSkillDirectPolicy(cfg({ skillDirect: ['alpha'], skillRoutingMap: 'routing.json' }), dir);
    expect(policy.source).toBe('config');
    expect(policy.names).toEqual(['alpha']);
  });

  it('路由清单缺失时回退到全部展示并给出 warning', () => {
    const policy = resolveSkillDirectPolicy(cfg({ skillRoutingMap: 'missing.json' }), dir);
    expect(policy.names).toBeUndefined();
    expect(policy.warning).toContain('不存在');
    const listing = skillListingForConfig(buildSkillRegistry(dir), cfg({ skillRoutingMap: 'missing.json' }), dir);
    expect(listing).toContain('- alpha：');
    expect(listing).toContain('- beta：');
    expect(listing).toContain('- gamma：');
  });

  it('名单里不存在的名称被忽略，不会报错', () => {
    const listing = skillListingForConfig(buildSkillRegistry(dir), cfg({ skillDirect: ['alpha', 'nope'] }), dir);
    expect(listing).toContain('- alpha：');
    expect(listing).not.toContain('nope');
  });

  it('名单全部拼错时退回全量，避免清单整段消失', () => {
    const listing = skillListingForConfig(buildSkillRegistry(dir), cfg({ skillDirect: ['nope', 'also-nope'] }), dir);
    expect(listing).toContain('- alpha：');
    expect(listing).toContain('- beta：');
    expect(listing).toContain('- gamma：');
  });

  it('skillListing 自身支持 only 并保持给定顺序', () => {
    const listing = skillListing(buildSkillRegistry(dir), 8000, ['beta', 'alpha']);
    expect(listing.indexOf('- beta：')).toBeLessThan(listing.indexOf('- alpha：'));
    expect(listing).not.toContain('- gamma：');
  });

  it('skillRouteChildrenForConfig 读直接子节点并去重', () => {
    writeFileSync(join(dir, 'routing.json'), JSON.stringify({ routing: { router: ['beta', 'alpha', 'beta'] } }));
    expect(skillRouteChildrenForConfig(cfg({ skillRoutingMap: 'routing.json' }), dir, 'router')).toEqual([
      'beta',
      'alpha',
    ]);
  });

  it('skillRouteChildrenForConfig 在 map 缺失或没有子节点时返回空', () => {
    expect(skillRouteChildrenForConfig(cfg({ skillRoutingMap: 'missing.json' }), dir, 'router')).toEqual([]);
    writeFileSync(join(dir, 'routing.json'), JSON.stringify({ routing: { router: [] } }));
    expect(skillRouteChildrenForConfig(cfg({ skillRoutingMap: 'routing.json' }), dir, 'router')).toEqual([]);
    expect(skillRouteChildrenForConfig(cfg({ skillRoutingMap: 'routing.json' }), dir, 'no-such-router')).toEqual([]);
  });

  it('renderSkillActivation 注入路由子技能块，描述截断', () => {
    writeSkill('long-desc', 'x'.repeat(200));
    const reg = buildSkillRegistry(dir);
    const router = reg.skills.get('alpha');
    expect(router).toBeDefined();
    const out = renderSkillActivation(router!, '', [reg.skills.get('beta')!, reg.skills.get('long-desc')!]);
    expect(out).toContain('<step-skill-routes source="skill_routing_map">');
    expect(out).toContain('- beta：beta desc');
    expect(out).toContain(`- long-desc：${'x'.repeat(159)}…`);
  });

  it('renderSkillActivation 没有子技能时不注入路由块', () => {
    const reg = buildSkillRegistry(dir);
    const out = renderSkillActivation(reg.skills.get('alpha')!, '');
    expect(out).not.toContain('step-skill-routes');
  });
});
