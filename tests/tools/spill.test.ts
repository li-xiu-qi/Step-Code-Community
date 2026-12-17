import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getToolOutputDirs, TOOL_OUTPUT_DIR_ENV } from '../../src/tools/toolOutputDir.js';
import {
  createSpillStore,
  formatSpillNotice,
  hasSpillNotice,
  retainHeadTail,
  safeSegment,
  SpillStore,
  sweepSpillRoot,
} from '../../src/tools/spill.js';

/**
 * Spill Store 单元测试：存储语义、命名安全、保留与清扫、通知与头尾保留。
 *
 * 这里只测模块本身；接进 grep / 兜底层的端到端行为在 grepSpill / toolResultLimitSpill 里。
 */

let dir: string;
let fakeHome: string;
let previousTestHome: string | undefined;
let previousOutputOverride: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sc-spill-'));
  fakeHome = mkdtempSync(join(tmpdir(), 'sc-spill-home-'));
  previousTestHome = process.env.STEP_CODE_TEST_HOME;
  previousOutputOverride = process.env[TOOL_OUTPUT_DIR_ENV];
  process.env.STEP_CODE_TEST_HOME = fakeHome;
  delete process.env[TOOL_OUTPUT_DIR_ENV];
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(fakeHome, { recursive: true, force: true });
  if (previousTestHome === undefined) delete process.env.STEP_CODE_TEST_HOME;
  else process.env.STEP_CODE_TEST_HOME = previousTestHome;
  if (previousOutputOverride === undefined) delete process.env[TOOL_OUTPUT_DIR_ENV];
  else process.env[TOOL_OUTPUT_DIR_ENV] = previousOutputOverride;
});

/** 可控时钟：保留期与文件数上限的断言都需要精确控制 mtime。 */
function clockAt(ms: number): () => Date {
  return () => new Date(ms);
}

describe('safeSegment', () => {
  it('路径穿越与分隔符被清洗成单段', () => {
    // 模型给的 suggestedName 是不可信输入：不能让它逃出会话目录
    expect(safeSegment('../../etc/passwd')).toBe('etc_passwd');
    expect(safeSegment('a/b\\c.txt')).toBe('a_b_c.txt');
    expect(safeSegment('..')).toBe('spill');
    expect(safeSegment('')).toBe('spill');
    expect(safeSegment('.hidden')).toBe('hidden');
  });

  it('普通名字原样保留', () => {
    expect(safeSegment('grep-import.txt')).toBe('grep-import.txt');
  });
});

describe('SpillStore.save', () => {
  it('完整内容落盘，返回定位符与字节数', () => {
    const store = new SpillStore({ cwd: dir, sessionId: 'sess-1' });
    const ref = store.save('hello 世界', { tool: 'grep' });
    expect(ref).not.toBeNull();
    expect(readFileSync(ref!.path, 'utf8')).toBe('hello 世界');
    expect(ref!.bytes).toBe(Buffer.byteLength('hello 世界', 'utf8'));
  });

  it('按会话隔离：同会话同目录，不同会话不同目录', () => {
    const a1 = new SpillStore({ cwd: dir, sessionId: 'sess-a' });
    const a2 = new SpillStore({ cwd: dir, sessionId: 'sess-a' });
    const b = new SpillStore({ cwd: dir, sessionId: 'sess-b' });
    const r1 = a1.save('x', { tool: 't' })!;
    const r2 = a2.save('x', { tool: 't' })!;
    const r3 = b.save('x', { tool: 't' })!;
    expect(join(r1.path, '..')).toBe(join(r2.path, '..'));
    expect(join(r1.path, '..')).not.toBe(join(r3.path, '..'));
    // 目录名是会话 id 的哈希，不含原始 id
    expect(r1.path).toContain('session-');
    expect(r1.path).not.toContain('sess-a');
  });

  it('suggestedName 不可信时也不会逃出会话目录', () => {
    const store = new SpillStore({ cwd: dir, sessionId: 'sess-1' });
    const ref = store.save('x', { tool: 'grep', suggestedName: '../../../evil.txt' })!;
    expect(ref.path.startsWith(store.sessionDir())).toBe(true);
    expect(ref.path.endsWith('.txt')).toBe(true);
  });

  it('空内容不落盘（没有可恢复的东西，省一次 IO）', () => {
    const store = new SpillStore({ cwd: dir, sessionId: 'sess-1' });
    expect(store.save('', { tool: 't' })).toBeNull();
  });

  it('落盘不可用时返回 null 而不抛（只读目录等降级场景）', () => {
    // 在根路径上放一个文件：mkdirSync(session 子目录) 必然失败
    const blocker = join(dir, 'blocked');
    writeFileSync(blocker, 'not a dir');
    const store = new SpillStore({ cwd: dir, sessionId: 'sess-1', root: blocker });
    expect(store.save('x', { tool: 't' })).toBeNull();
  });

  it('同毫秒多次落盘不互相覆盖', () => {
    const store = new SpillStore({ cwd: dir, sessionId: 'sess-1', now: clockAt(1_700_000_000_000) });
    const refs = [store.save('a', { tool: 't' })!, store.save('b', { tool: 't' })!, store.save('c', { tool: 't' })!];
    const paths = new Set(refs.map((r) => r.path));
    expect(paths.size).toBe(3);
    expect(readFileSync(refs[0]!.path, 'utf8')).toBe('a');
    expect(readFileSync(refs[2]!.path, 'utf8')).toBe('c');
  });

  it('单会话文件数超上限时删最旧的', () => {
    const base = 1_700_000_000_000;
    let t = base;
    const store = new SpillStore({
      cwd: dir,
      sessionId: 'sess-1',
      maxFilesPerSession: 3,
      now: () => new Date((t += 60_000)),
    });
    const first = store.save('oldest', { tool: 't' })!;
    store.save('mid', { tool: 't' });
    store.save('newer', { tool: 't' });
    store.save('newest', { tool: 't' });
    const files = readdirSync(store.sessionDir());
    expect(files.length).toBe(3);
    // 最旧的那个被删（路径不存在即删）
    expect(() => statSync(first.path)).toThrow();
  });
});

describe('sweepSpillRoot', () => {
  it('删早于保留期的文件，保留新文件', () => {
    const now = 1_700_000_000_000;
    const day = 24 * 60 * 60 * 1000;
    const store = new SpillStore({ cwd: dir, sessionId: 'sess-1', now: clockAt(now) });
    const old = store.save('old', { tool: 't' })!;
    const fresh = store.save('fresh', { tool: 't' })!;
    // 把 old 的 mtime 拨到 40 天前
    utimesSync(old.path, new Date(now - 40 * day), new Date(now - 40 * day));
    const removed = sweepSpillRoot(getToolOutputDirs(dir).spill, 30, clockAt(now));
    expect(removed).toBe(1);
    expect(() => statSync(old.path)).toThrow();
    expect(readFileSync(fresh.path, 'utf8')).toBe('fresh');
  });

  it('目录空掉才移除；非 .txt 与非 session 目录不动', () => {
    const now = 1_700_000_000_000;
    const day = 24 * 60 * 60 * 1000;
    const root = getToolOutputDirs(dir).spill;
    const store = new SpillStore({ cwd: dir, sessionId: 'sess-1', now: clockAt(now) });
    const ref = store.save('old', { tool: 't' })!;
    // 同目录放一个 .keep（非 .txt）与一个顶层非 session 目录
    writeFileSync(join(store.sessionDir(), 'keep.me'), 'keep');
    mkdirSync(join(root, 'not-a-session'), { recursive: true });
    writeFileSync(join(root, 'not-a-session', 'stale.txt'), 'stale');
    utimesSync(ref.path, new Date(now - 40 * day), new Date(now - 40 * day));

    const removed = sweepSpillRoot(root, 30, clockAt(now));
    expect(removed).toBe(1); // 只删了过期的 .txt
    expect(() => statSync(join(store.sessionDir(), 'keep.me'))).not.toThrow();
    expect(() => statSync(join(root, 'not-a-session', 'stale.txt'))).not.toThrow();
  });

  it('保留期为 0 时完全不清扫（显式关闭）', () => {
    const store = new SpillStore({ cwd: dir, sessionId: 'sess-1' });
    store.save('x', { tool: 't' });
    expect(sweepSpillRoot(getToolOutputDirs(dir).spill, 0)).toBe(0);
  });
});

describe('retainHeadTail', () => {
  it('短于预算之和时整体保留，无省略', () => {
    const r = retainHeadTail('short', 100, 50);
    expect(r.head).toBe('short');
    expect(r.tail).toBe('');
    expect(r.omittedChars).toBe(0);
  });

  it('超长时保留头尾并报省略量', () => {
    const text = `H${'x'.repeat(90)}T`;
    const r = retainHeadTail(text, 10, 5);
    expect(r.head).toBe('Hxxxxxxxxx');
    expect(r.tail).toBe('xxxxT');
    expect(r.omittedChars).toBe(text.length - 15);
  });
});

describe('formatSpillNotice / hasSpillNotice', () => {
  it('通知含定位符、体量与取回指引', () => {
    const notice = formatSpillNotice({ path: '/tmp/x.txt', bytes: 2048 }, { detail: '共 2000 条' });
    expect(notice).toContain('/tmp/x.txt');
    expect(notice).toContain('2 KB');
    expect(notice).toContain('共 2000 条');
    expect(notice).toContain('read_file');
    expect(notice).toContain('grep');
    expect(hasSpillNotice(notice)).toBe(true);
  });

  it('hasSpillNotice 不误判普通结果', () => {
    expect(hasSpillNotice('一次普通的 grep 结果')).toBe(false);
  });
});

describe('createSpillStore', () => {
  it('从工具上下文构造，缺 sessionId 时退化为进程级目录', () => {
    const store = createSpillStore({ cwd: dir });
    expect(store.root).toBe(getToolOutputDirs(dir).spill);
    expect(store.sessionDir()).toContain(`session-pid-${String(process.pid)}`);
    const ref = store.save('x', { tool: 't' });
    expect(ref).not.toBeNull();
  });

  it('STEP_CODE_TOOL_OUTPUT_DIR 覆盖 spill 根目录', () => {
    const override = join(fakeHome, 'custom-output-root');
    process.env[TOOL_OUTPUT_DIR_ENV] = override;
    const store = createSpillStore({ cwd: dir, sessionId: 'override' });
    expect(store.root).toBe(join(override, 'spill'));
    const ref = store.save('x', { tool: 't' });
    expect(ref?.path.startsWith(store.root)).toBe(true);
  });
});
