import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import type { StepCodeConfig } from '../config/config.js';
import { skillListing, type SkillRegistry } from './registry.js';

/**
 * skill 可见性策略：system prompt 清单的“直接层”。
 *
 * 设计边界：名单外的 skill 不从注册表删除，skill / skill_search 仍能激活；
 * 这里只控制“每轮常驻清单”展示谁。这样路由型 skill 不必被 disabled_skills
 * 彻底屏蔽，也不需要把目录搬来搬去。
 */
export interface SkillDirectPolicy {
  /** undefined = 展示全部；数组 = 只展示这些，数组顺序即清单顺序。 */
  names: string[] | undefined;
  source: 'all' | 'config' | 'map';
  /** 命中的路由清单绝对路径（source=map 时给出）。 */
  mapPath?: string;
  /** 有子技能的路由 skill 名。清单超预算时这些 skill 保留更长的描述，否则子技能不可达。 */
  routerNames?: string[];
  /** 配置存在但无法使用时的人类可读原因（供测试与后续诊断入口使用）。 */
  warning?: string;
}

function expandHome(p: string): string {
  const home = homedir();
  if (p === '~') return home;
  if (p.startsWith('~/') || p.startsWith('~\\')) return resolve(home, p.slice(2));
  return p;
}

function resolveFromCwd(cwd: string, p: string): string {
  const expanded = expandHome(p);
  return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}

function normalizeNames(raw: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const name = item.trim();
    if (name === '' || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

/** 从路由清单 JSON 顶层 `direct` 取 skill 名。支持 string[] 与 {name}[] 两种写法。 */
export function readRoutingMapDirect(mapPath: string): string[] | undefined {
  const parsed = JSON.parse(readFileSync(mapPath, 'utf8')) as unknown;
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const direct = (parsed as { direct?: unknown }).direct;
  if (!Array.isArray(direct)) return undefined;
  const names: string[] = [];
  for (const item of direct) {
    if (typeof item === 'string') names.push(item);
    else if (typeof item === 'object' && item !== null && typeof (item as { name?: unknown }).name === 'string') {
      names.push((item as { name: string }).name);
    }
  }
  return normalizeNames(names);
}

/** 从路由清单 JSON 顶层 `routing` 取路由 skill 名（有子技能的那些）。 */
export function readRoutingMapRouters(mapPath: string): string[] {
  const parsed = JSON.parse(readFileSync(mapPath, 'utf8')) as unknown;
  if (typeof parsed !== 'object' || parsed === null) return [];
  const routing = (parsed as { routing?: unknown }).routing;
  if (typeof routing !== 'object' || routing === null) return [];
  return normalizeNames(Object.keys(routing as Record<string, unknown>));
}

/**
 * 解析当前生效的直接展示清单。优先级：skill_direct > skill_routing_map > 全部。
 * 空数组按“未配置”处理，避免手滑写 `skill_direct = []` 把清单清空。
 */
export function resolveSkillDirectPolicy(config: StepCodeConfig | undefined, cwd: string): SkillDirectPolicy {
  const explicit = config?.skillDirect !== undefined ? normalizeNames(config.skillDirect) : [];
  const rawMapPath = config?.skillRoutingMap?.trim();
  const mapPath =
    rawMapPath === undefined || rawMapPath === '' ? undefined : resolveFromCwd(cwd, rawMapPath);

  // 路由名与 direct 名单同源：清单超预算时靠它区分“保留长描述”的节点。
  const routerNames = (() => {
    if (mapPath === undefined || !existsSync(mapPath)) return undefined;
    try {
      return readRoutingMapRouters(mapPath);
    } catch {
      return undefined;
    }
  })();

  if (explicit.length > 0) return { names: explicit, source: 'config', mapPath, routerNames };

  if (mapPath === undefined) return { names: undefined, source: 'all' };

  if (!existsSync(mapPath)) {
    return { names: undefined, source: 'all', mapPath, warning: `skill_routing_map 不存在：${mapPath}` };
  }
  try {
    const names = readRoutingMapDirect(mapPath);
    if (names === undefined || names.length === 0) {
      return { names: undefined, source: 'all', mapPath, warning: `skill_routing_map 没有可用的 direct 列表：${mapPath}` };
    }
    return { names, source: 'map', mapPath, routerNames };
  } catch (e) {
    return {
      names: undefined,
      source: 'all',
      mapPath,
      warning: `skill_routing_map 解析失败：${mapPath}（${(e as Error).message}）`,
    };
  }
}

/** 按配置生成 skill 清单。没有配置或配置不可用时退回全部，保证不会因清单问题让 skill 消失。 */
export function skillListingForConfig(
  registry: SkillRegistry,
  config: StepCodeConfig | undefined,
  cwd: string,
  budget?: number,
): string {
  const policy = resolveSkillDirectPolicy(config, cwd);
  const effectiveBudget = budget ?? config?.skillListingBudget;
  if (policy.names !== undefined) {
    // 名单全部拼错时退回全量，避免一次 typo 让 system prompt 里的 skill 清单整段消失。
    const present = policy.names.filter((name) => registry.skills.has(name));
    if (present.length > 0) return skillListing(registry, effectiveBudget, present, policy.routerNames);
  }
  return skillListing(registry, effectiveBudget);
}
