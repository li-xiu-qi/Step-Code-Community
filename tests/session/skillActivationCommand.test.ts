import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runSkillUsageCommand } from '../../src/session/skillActivationCommand.js';
import { skillActivationBucket } from '../../src/session/skillActivationCache.js';
import type { StoredMessage } from '../../src/agent/message.js';

let base: string;
let cwd: string;
let sessionsRoot: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'skill-usage-command-'));
  cwd = join(base, 'project');
  sessionsRoot = join(base, 'sessions');
  mkdirSync(join(cwd, '.step-code', 'skills', 'alpha'), { recursive: true });
  writeFileSync(join(cwd, '.step-code', 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: 测试技能\n---\n正文');
  const bucket = skillActivationBucket(cwd, sessionsRoot);
  mkdirSync(bucket, { recursive: true });
  const message: StoredMessage = {
    id: 'm1',
    ts: '2026-10-24T08:00:00.000Z',
    origin: { kind: 'injection' },
    message: { role: 'user', content: '<step-skill-loaded name="alpha" source="project">\n正文\n</step-skill-loaded>' } as StoredMessage['message'],
  };
  writeFileSync(join(bucket, 'one.wire.jsonl'), JSON.stringify({ type: 'context.append_message', ts: message.ts, message }) + '\n');
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(base, { recursive: true, force: true });
});

describe('离线 Skill usage 命令', () => {
  it('JSON 与表格共用报表，且不发起网络请求', async () => {
    vi.stubGlobal('fetch', vi.fn(() => {
      throw new Error('offline command must not fetch');
    }));
    const now = new Date('2026-10-25T00:00:00Z');
    const json = await runSkillUsageCommand({ cwd, scope: 'cwd', format: 'json', sessionsRoot, now });
    const report = JSON.parse(json.stdout) as { scope: string; skills: { name: string; total: number }[] };
    expect(report.scope).toBe('cwd');
    expect(report.skills).toContainEqual(expect.objectContaining({ name: 'alpha', total: 1 }));

    const table = await runSkillUsageCommand({ cwd, scope: 'cwd', format: 'table', sessionsRoot, now });
    expect(table.stdout).toContain('alpha');
    expect(table.stdout).toContain('总数');
  });
});
