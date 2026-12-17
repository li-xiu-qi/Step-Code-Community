import { loadConfig } from '../config/config.js';
import { buildSkillRegistry, SKILL_LISTING_BUDGET, type SkillRegistry } from '../skill/registry.js';
import { resolveSkillDirectPolicy } from '../skill/routing.js';
import { discoverPlugins, defaultPluginsDir } from '../plugin/manager.js';
import { pluginsStatePath, readPluginsState } from '../plugin/manage.js';
import { refreshGlobalSkillActivationCaches, refreshSkillActivationCache } from './skillActivationCache.js';
import { buildSkillActivationReport, type SkillActivationReport } from './skillActivationReport.js';
import { formatSkillUsageReport } from '../chat/skillUsagePanel.js';

export async function buildSkillUsageReport(input: {
  cwd: string;
  scope: 'cwd' | 'global';
  registry: SkillRegistry;
  listingBudget: number;
  listingNames?: readonly string[];
  sessionsRoot?: string;
  now?: Date;
}): Promise<SkillActivationReport> {
  const caches = input.scope === 'global'
    ? await refreshGlobalSkillActivationCaches(input.sessionsRoot)
    : [await refreshSkillActivationCache(input.cwd, input.sessionsRoot)];
  return buildSkillActivationReport({
    caches,
    registry: input.registry,
    listingBudget: input.listingBudget,
    listingNames: input.listingNames,
    scope: input.scope,
    now: input.now,
  });
}

export async function runSkillUsageCommand(input: {
  cwd: string;
  scope: 'cwd' | 'global';
  format: 'table' | 'json';
  sessionsRoot?: string;
  now?: Date;
}): Promise<{ code: number; stdout: string }> {
  // 只加载配置与注册表，不创建 provider、不读取模型凭证用途、不访问网络。
  const config = loadConfig(input.cwd);
  const pluginsState = readPluginsState(pluginsStatePath());
  const plugins = discoverPlugins(defaultPluginsDir(), new Set(pluginsState.disabled));
  const registry = buildSkillRegistry(
    input.cwd,
    plugins.flatMap((p) => p.skillDirs),
    config.extraSkillDirs,
    config.disabledSkills,
  );
  const report = await buildSkillUsageReport({
    cwd: input.cwd,
    scope: input.scope,
    registry,
    listingBudget: config.skillListingBudget ?? SKILL_LISTING_BUDGET,
    listingNames: resolveSkillDirectPolicy(config, input.cwd).names,
    sessionsRoot: input.sessionsRoot,
    now: input.now,
  });
  const stdout = input.format === 'json' ? `${JSON.stringify(report, null, 2)}\n` : `${formatSkillUsageReport(report)}\n`;
  return { code: 0, stdout };
}
