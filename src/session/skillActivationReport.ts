import { skillListing, type SkillRegistry } from '../skill/registry.js';
import type { SkillActivationCache } from './skillActivationCache.js';
import type { ActivationEvent, ActivationTrigger } from './skillActivation.js';

export type SkillListingState = 'visible' | 'omitted' | 'historical_only';

export interface SkillActivationReportRow {
  readonly name: string;
  readonly total: number;
  readonly last30d: number;
  readonly last90d: number;
  readonly firstActivatedAt: string;
  readonly lastActivatedAt: string;
  readonly main: number;
  readonly subagent: number;
  readonly triggers: Record<'tool' | 'injection' | 'command', number>;
  readonly sources: string[];
  readonly unclassified: number;
  readonly listing: SkillListingState;
  readonly hasActivationRecord: true;
}

export interface SkillActivationReport {
  readonly version: 1;
  readonly scope: 'cwd' | 'global';
  readonly generatedAt: string;
  readonly dataThrough: string | null;
  readonly visibilityScope: 'current-cwd';
  readonly skills: SkillActivationReportRow[];
  readonly noActivationRecord: string[];
}

interface MutableRow {
  name: string;
  total: number;
  last30d: number;
  last90d: number;
  firstActivatedAt: string;
  lastActivatedAt: string;
  main: number;
  subagent: number;
  triggers: Record<'tool' | 'injection' | 'command', number>;
  sources: Set<string>;
  unclassified: number;
}

function emptyRow(name: string, ts: string): MutableRow {
  return {
    name,
    total: 0,
    last30d: 0,
    last90d: 0,
    firstActivatedAt: ts,
    lastActivatedAt: ts,
    main: 0,
    subagent: 0,
    triggers: { tool: 0, injection: 0, command: 0 },
    sources: new Set<string>(),
    unclassified: 0,
  };
}

function isTrusted(event: ActivationEvent): event is ActivationEvent & { trigger: Exclude<ActivationTrigger, 'unclassified'> } {
  return event.trigger !== 'unclassified';
}

export function buildSkillActivationReport(input: {
  caches: readonly SkillActivationCache[];
  registry: SkillRegistry;
  listingBudget: number;
  /** 直接分发的 skill 名单；缺省 = 全部参与可见性判定。 */
  listingNames?: readonly string[];
  scope: 'cwd' | 'global';
  now?: Date;
}): SkillActivationReport {
  const now = input.now ?? new Date();
  const generatedAt = now.toISOString();
  const nowMs = now.getTime();
  const day30 = nowMs - 30 * 24 * 60 * 60 * 1000;
  const day90 = nowMs - 90 * 24 * 60 * 60 * 1000;
  const dedup = new Map<string, ActivationEvent>();
  for (const cache of input.caches) {
    for (const file of Object.values(cache.files)) {
      for (const event of file.events) {
        if (!dedup.has(event.id)) dedup.set(event.id, event);
      }
    }
  }

  const rows = new Map<string, MutableRow>();
  let dataThrough: string | null = null;
  for (const event of dedup.values()) {
    const row = rows.get(event.name) ?? emptyRow(event.name, event.ts);
    rows.set(event.name, row);
    if (!isTrusted(event)) {
      row.unclassified += 1;
      continue;
    }
    const atMs = Date.parse(event.ts);
    if (!Number.isFinite(atMs)) continue;
    row.total += 1;
    if (atMs >= day30) row.last30d += 1;
    if (atMs >= day90) row.last90d += 1;
    if (event.ts < row.firstActivatedAt) row.firstActivatedAt = event.ts;
    if (event.ts > row.lastActivatedAt) row.lastActivatedAt = event.ts;
    if (event.agentScope === 'main') row.main += 1;
    else row.subagent += 1;
    row.triggers[event.trigger] += 1;
    row.sources.add(event.source);
    if (dataThrough === null || event.ts > dataThrough) dataThrough = event.ts;
  }

  const listingText = skillListing(input.registry, input.listingBudget, input.listingNames);
  const visible = new Set([...input.registry.skills.keys()].filter((name) => listingText.includes(`- ${name}：`)));
  const reportRows = [...rows.values()]
    .filter((row) => row.total > 0)
    .map((row): SkillActivationReportRow => ({
      name: row.name,
      total: row.total,
      last30d: row.last30d,
      last90d: row.last90d,
      firstActivatedAt: row.firstActivatedAt,
      lastActivatedAt: row.lastActivatedAt,
      main: row.main,
      subagent: row.subagent,
      triggers: row.triggers,
      sources: [...row.sources].sort(),
      unclassified: row.unclassified,
      listing: input.registry.skills.has(row.name) ? visible.has(row.name) ? 'visible' : 'omitted' : 'historical_only',
      hasActivationRecord: true,
    }))
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
  const noActivationRecord = [...input.registry.skills.keys()].filter((name) => !rows.get(name)?.total).sort();
  return {
    version: 1,
    scope: input.scope,
    generatedAt,
    dataThrough,
    visibilityScope: 'current-cwd',
    skills: reportRows,
    noActivationRecord,
  };
}
