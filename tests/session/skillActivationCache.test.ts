import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StoredMessage } from '../../src/agent/message.js';
import {
  refreshGlobalSkillActivationCaches,
  refreshSkillActivationCache,
  skillActivationBucket,
  SKILL_ACTIVATION_CACHE_FILE,
} from '../../src/session/skillActivationCache.js';

const TS = '2026-10-24T08:00:00.000Z';
let root: string;
let bucket: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'skill-activation-cache-'));
  bucket = skillActivationBucket('C:/project', root);
  mkdirSync(join(bucket, 'subagents'), { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function stored(id: string, name: string): StoredMessage {
  const text = `<step-skill-loaded name="${name}" source="project">\n正文\n</step-skill-loaded>`;
  return {
    id,
    ts: TS,
    origin: { kind: 'injection' },
    message: { role: 'user', content: text } as StoredMessage['message'],
  };
}

function wire(id: string, name: string): string {
  return JSON.stringify({ type: 'context.append_message', ts: TS, message: stored(id, name) }) + '\n';
}

describe('Skill 激活增量缓存', () => {
  it('初次扫描、无变化刷新、追加与全量重建一致', async () => {
    const file = join(bucket, 'a.wire.jsonl');
    writeFileSync(file, wire('m1', 'alpha'));
    writeFileSync(join(bucket, 'subagents', 'child.full.jsonl'), JSON.stringify(stored('m2', 'beta')) + '\n');
    const first = await refreshSkillActivationCache('C:/project', root);
    expect(Object.values(first.files).flatMap((f) => f.events).map((e) => e.name).sort()).toEqual(['alpha', 'beta']);
    expect(readFileSync(join(bucket, SKILL_ACTIVATION_CACHE_FILE), 'utf8')).toContain('alpha');

    const second = await refreshSkillActivationCache('C:/project', root);
    expect(second).toEqual(first);

    writeFileSync(file, wire('m3', 'alpha'), { flag: 'a' });
    const third = await refreshSkillActivationCache('C:/project', root);
    expect(Object.values(third.files).flatMap((f) => f.events)).toHaveLength(3);

    unlinkSync(join(bucket, SKILL_ACTIVATION_CACHE_FILE));
    const rebuilt = await refreshSkillActivationCache('C:/project', root);
    expect(rebuilt).toEqual(third);
  });

  it('残行不推进、完整坏行推进、删除文件清理条目', async () => {
    const file = join(bucket, 'a.wire.jsonl');
    const full = wire('m1', 'alpha');
    writeFileSync(file, full.slice(0, -4));
    const partial = await refreshSkillActivationCache('C:/project', root);
    expect(partial.files['a.wire.jsonl']!.size).toBeLessThan(full.length - 4);

    writeFileSync(file, full);
    expect((await refreshSkillActivationCache('C:/project', root)).files['a.wire.jsonl']!.events).toHaveLength(1);
    writeFileSync(file, '{bad json}\n', { flag: 'a' });
    const withBadLine = await refreshSkillActivationCache('C:/project', root);
    expect(withBadLine.files['a.wire.jsonl']!.size).toBeGreaterThan(full.length);

    unlinkSync(file);
    expect((await refreshSkillActivationCache('C:/project', root)).files['a.wire.jsonl']).toBeUndefined();
  });

  it('损坏缓存自动重建，全局桶复用同一解析路径', async () => {
    writeFileSync(join(bucket, 'a.wire.jsonl'), wire('shared', 'alpha'));
    writeFileSync(join(bucket, SKILL_ACTIVATION_CACHE_FILE), '{broken');
    const current = await refreshSkillActivationCache('C:/project', root);
    expect(Object.values(current.files).flatMap((f) => f.events)).toHaveLength(1);

    const other = skillActivationBucket('D:/other', root);
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, 'fork.wire.jsonl'), wire('shared', 'alpha'));
    const global = await refreshGlobalSkillActivationCaches(root);
    expect(global).toHaveLength(2);
    expect(global.flatMap((c) => Object.values(c.files).flatMap((f) => f.events))).toHaveLength(2);
  });
});
