import { mkdir, open, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { applyActivationText, type ActivationEvent } from './skillActivation.js';
import { workdirKey } from './store.js';

export const SKILL_ACTIVATION_CACHE_FILE = '_skill-activation-cache.json';
const CACHE_VERSION = 1;

export interface SkillActivationCacheFileEntry {
  /** 已处理到完整行边界的字节游标。 */
  size: number;
  events: ActivationEvent[];
}

export interface SkillActivationCache {
  version: number;
  files: Record<string, SkillActivationCacheFileEntry>;
}

export function defaultSessionsRoot(): string {
  return join(homedir(), '.step-code', 'sessions');
}

export function skillActivationBucket(cwd: string, sessionsRoot = defaultSessionsRoot()): string {
  return join(sessionsRoot, workdirKey(cwd));
}

function emptyCache(): SkillActivationCache {
  return { version: CACHE_VERSION, files: {} };
}

export async function loadSkillActivationCache(bucket: string): Promise<SkillActivationCache> {
  try {
    const raw = await readFile(join(bucket, SKILL_ACTIVATION_CACHE_FILE), 'utf8');
    const parsed = JSON.parse(raw) as SkillActivationCache;
    if (parsed.version !== CACHE_VERSION || typeof parsed.files !== 'object' || parsed.files === null) return emptyCache();
    return parsed;
  } catch {
    return emptyCache();
  }
}

async function saveSkillActivationCache(bucket: string, cache: SkillActivationCache): Promise<void> {
  await mkdir(bucket, { recursive: true });
  const target = join(bucket, SKILL_ACTIVATION_CACHE_FILE);
  const temp = `${target}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(cache), 'utf8');
  await rename(temp, target);
}

async function refreshBucket(bucket: string): Promise<SkillActivationCache> {
  const cache = await loadSkillActivationCache(bucket);
  const discovered = new Map<string, 'main' | 'subagent'>();
  try {
    for (const name of await readdir(bucket)) {
      if (name.endsWith('.wire.jsonl')) discovered.set(name, 'main');
    }
  } catch {
    // 桶目录不存在时按空桶处理。
  }
  const subagents = join(bucket, 'subagents');
  try {
    for (const name of await readdir(subagents)) {
      if (name.endsWith('.full.jsonl')) discovered.set(join('subagents', name), 'subagent');
    }
  } catch {
    // 没有子 Agent 目录是常态。
  }

  for (const [relative, agentScope] of discovered) {
    const file = join(bucket, relative);
    let size: number;
    try {
      size = (await stat(file)).size;
    } catch {
      continue;
    }
    const previous = cache.files[relative];
    if (previous !== undefined && previous.size === size) continue;
    const from = previous !== undefined && previous.size < size ? previous.size : 0;
    const events = from === 0 ? [] : previous!.events;
    let consumed = 0;
    try {
      const fh = await open(file, 'r');
      try {
        const length = size - from;
        if (length > 0) {
          const buffer = Buffer.alloc(length);
          await fh.read(buffer, 0, length, from);
          consumed = applyActivationText(events, buffer.toString('utf8'), agentScope);
        }
      } finally {
        await fh.close();
      }
    } catch {
      continue;
    }
    cache.files[relative] = { size: from + consumed, events };
    await Promise.resolve();
  }

  for (const relative of Object.keys(cache.files)) {
    if (!discovered.has(relative)) delete cache.files[relative];
  }
  await saveSkillActivationCache(bucket, cache);
  return cache;
}

export async function refreshSkillActivationCache(cwd: string, sessionsRoot = defaultSessionsRoot()): Promise<SkillActivationCache> {
  return refreshBucket(skillActivationBucket(cwd, sessionsRoot));
}

export async function refreshGlobalSkillActivationCaches(sessionsRoot = defaultSessionsRoot()): Promise<SkillActivationCache[]> {
  const caches: SkillActivationCache[] = [];
  let names: string[] = [];
  try {
    names = await readdir(sessionsRoot);
  } catch {
    return caches;
  }
  for (const name of names.sort()) {
    const bucket = join(sessionsRoot, name);
    try {
      if (!(await stat(bucket)).isDirectory()) continue;
    } catch {
      continue;
    }
    caches.push(await refreshBucket(bucket));
    await Promise.resolve();
  }
  return caches;
}
