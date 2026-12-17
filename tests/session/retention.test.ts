import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_RETENTION_DAYS, pruneOldSessions, retentionDaysFromEnv } from '../../src/session/retention.js';

let base: string;
const now = new Date(2026, 11, 17, 12, 0, 0).getTime();
const oldAt = new Date(now - 30 * 24 * 60 * 60 * 1000);
const freshAt = new Date(now - 60 * 60 * 1000);

function touchAll(paths: string[], at: Date): void {
  for (const p of paths) utimesSync(p, at, at);
}

function makeSession(bucket: string, id: string, at: Date, withTasks = true): string[] {
  mkdirSync(bucket, { recursive: true });
  const json = join(bucket, `${id}.json`);
  const wire = join(bucket, `${id}.wire.jsonl`);
  const full = join(bucket, `${id}.full.jsonl`);
  writeFileSync(json, '{"id":"' + id + '"}');
  writeFileSync(wire, '{"t":1}\n');
  writeFileSync(full, '{"t":1}\n');
  const files = [json, wire, full];
  if (withTasks) {
    const taskDir = join(bucket, `${id}.tasks`, 't1');
    mkdirSync(taskDir, { recursive: true });
    const meta = join(taskDir, 'meta.json');
    const log = join(taskDir, 'output.log');
    writeFileSync(meta, '{}');
    writeFileSync(log, 'done\n');
    files.push(meta, log);
    utimesSync(join(bucket, `${id}.tasks`), at, at);
  }
  touchAll(files, at);
  return files;
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'stepcode-retention-'));
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('pruneOldSessions', () => {
  it('整包删除过期会话，保留新会话、缓存与全局基础设施目录', () => {
    const bucket = join(base, 'bucket1');
    makeSession(bucket, 'old-session', oldAt);
    makeSession(bucket, 'new-session', freshAt);

    const cache = join(bucket, '_usage-cache.json');
    writeFileSync(cache, '{}');
    utimesSync(cache, oldAt, oldAt);

    const index = join(bucket, '_index.json');
    writeFileSync(index, '{"version":1}');

    const cronDir = join(base, 'cron', 'bucket1');
    mkdirSync(cronDir, { recursive: true });
    const cronFile = join(cronDir, 'job.json');
    writeFileSync(cronFile, '{}');
    utimesSync(cronFile, oldAt, oldAt);

    const stats = pruneOldSessions(base, { days: DEFAULT_RETENTION_DAYS, now });

    expect(stats.sessions).toBe(1);
    expect(existsSync(join(bucket, 'old-session.json'))).toBe(false);
    expect(existsSync(join(bucket, 'old-session.tasks', 't1', 'output.log'))).toBe(false);
    expect(existsSync(join(bucket, 'new-session.json'))).toBe(true);
    expect(existsSync(cache)).toBe(true);
    expect(existsSync(cronFile)).toBe(true);
    // 有删除时索引作废，下次读取按磁盘重建
    expect(existsSync(index)).toBe(false);
  });

  it('子会话按各自 mtime 清理，带锁的一律跳过', () => {
    const bucket = join(base, 'bucket2');
    mkdirSync(bucket, { recursive: true });
    makeSession(bucket, 'kept', freshAt);
    const subDir = join(bucket, 'subagents');
    mkdirSync(subDir, { recursive: true });
    const oldSub = join(subDir, 'sub-old.json');
    const lockedSub = join(subDir, 'sub-locked.json');
    writeFileSync(oldSub, '{}');
    writeFileSync(lockedSub, '{}');
    writeFileSync(join(subDir, 'sub-locked.lock'), '{}');
    touchAll([oldSub, lockedSub, join(subDir, 'sub-locked.lock')], oldAt);

    pruneOldSessions(base, { days: DEFAULT_RETENTION_DAYS, now });

    expect(existsSync(oldSub)).toBe(false);
    expect(existsSync(lockedSub)).toBe(true);
    expect(existsSync(join(bucket, 'kept.json'))).toBe(true);
  });

  it('dryRun 只统计不删除', () => {
    const bucket = join(base, 'bucket3');
    makeSession(bucket, 'old-session', oldAt);

    const stats = pruneOldSessions(base, { days: 14, now, dryRun: true });

    expect(stats.sessions).toBe(1);
    expect(existsSync(join(bucket, 'old-session.json'))).toBe(true);
  });

  it('天数非正数时直接跳过', () => {
    const bucket = join(base, 'bucket4');
    makeSession(bucket, 'old-session', oldAt);

    const stats = pruneOldSessions(base, { days: 0, now });

    expect(stats.sessions).toBe(0);
    expect(existsSync(join(bucket, 'old-session.json'))).toBe(true);
  });
});

describe('retentionDaysFromEnv', () => {
  it('默认值与合法覆盖值', () => {
    expect(retentionDaysFromEnv({})).toBe(DEFAULT_RETENTION_DAYS);
    expect(retentionDaysFromEnv({ STEP_CODE_SESSION_RETENTION_DAYS: '30' })).toBe(30);
  });

  it('零表示关闭，非法值与负数回退默认值', () => {
    expect(retentionDaysFromEnv({ STEP_CODE_SESSION_RETENTION_DAYS: '0' })).toBe(0);
    expect(retentionDaysFromEnv({ STEP_CODE_SESSION_RETENTION_DAYS: 'abc' })).toBe(DEFAULT_RETENTION_DAYS);
    expect(retentionDaysFromEnv({ STEP_CODE_SESSION_RETENTION_DAYS: '-3' })).toBe(DEFAULT_RETENTION_DAYS);
  });
});