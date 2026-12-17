import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSpillStore } from '../../src/tools/spill.js';
import { TOOL_OUTPUT_DIR_ENV } from '../../src/tools/toolOutputDir.js';
import {
  capToolResult,
  truncateMiddle,
  DEFAULT_MAX_TOOL_RESULT_CHARS,
  SPILL_PREVIEW_HEAD_CHARS,
  SPILL_PREVIEW_TAIL_CHARS,
} from '../../src/agent/toolResultLimit.js';

describe('truncateMiddle', () => {
  it('未超限时原样返回同一引用', () => {
    const s = 'hello world';
    expect(truncateMiddle(s, 100)).toBe(s);
    expect(truncateMiddle(s, s.length)).toBe(s);
  });

  it('maxChars 为 0 表示不限制', () => {
    const s = 'x'.repeat(10_000);
    expect(truncateMiddle(s, 0)).toBe(s);
  });

  it('超限时保留头尾、挖掉中间，且结果不长于上限', () => {
    const head = 'HEAD_MARKER_START';
    const tail = 'TAIL_MARKER_END';
    const text = head + 'm'.repeat(5_000) + tail;
    const out = truncateMiddle(text, 1_000);
    expect(out.startsWith(head)).toBe(true);
    expect(out.endsWith(tail)).toBe(true);
    expect(out.length).toBeLessThanOrEqual(1_000);
    expect(out).toContain('characters omitted by the tool-result size cap');
  });

  it('截断标记里报告被省略字符数与原始总长', () => {
    const text = 'a'.repeat(3_000);
    const out = truncateMiddle(text, 500);
    expect(out).toMatch(/\[\.\.\. \d+ characters omitted/);
    expect(out).toContain('total 3000');
  });

  it('上限极小（标记本身超预算）时退化为头部截断，不产出比上限更长的结果', () => {
    const text = 'b'.repeat(1_000);
    const out = truncateMiddle(text, 10);
    expect(out.length).toBe(10);
    expect(out).toBe('b'.repeat(10));
  });

  it('中间被真正挖掉：原文中段的内容不出现在结果里', () => {
    const text = 'A'.repeat(1_000) + 'NEEDLE_IN_THE_MIDDLE' + 'Z'.repeat(1_000);
    const out = truncateMiddle(text, 600);
    expect(out).not.toContain('NEEDLE_IN_THE_MIDDLE');
  });
});

describe('capToolResult', () => {
  it('未超限时返回原对象（同一引用，不复制）', () => {
    const r = { content: 'short', isError: false };
    expect(capToolResult(r)).toBe(r);
  });

  it('超限时返回浅拷贝并截断 content，保留 isError 与 images', () => {
    const images = [{ mediaType: 'image/png', base64: 'AAAA' }];
    const r = { content: 'c'.repeat(2_000), isError: true, images };
    const out = capToolResult(r, 500);
    expect(out).not.toBe(r);
    expect(out.content.length).toBeLessThanOrEqual(500);
    expect(out.isError).toBe(true);
    expect(out.images).toBe(images);
    // 原对象不被就地修改
    expect(r.content.length).toBe(2_000);
  });

  it('默认上限为 400k 字符：略低于上限不截断，略高于上限截断', () => {
    expect(DEFAULT_MAX_TOOL_RESULT_CHARS).toBe(400_000);
    const under = { content: 'u'.repeat(DEFAULT_MAX_TOOL_RESULT_CHARS), isError: false };
    expect(capToolResult(under).content.length).toBe(DEFAULT_MAX_TOOL_RESULT_CHARS);
    const over = { content: 'o'.repeat(DEFAULT_MAX_TOOL_RESULT_CHARS + 1), isError: false };
    expect(capToolResult(over).content.length).toBeLessThanOrEqual(DEFAULT_MAX_TOOL_RESULT_CHARS);
  });

  it('maxChars 为 0 时不限制（配置侧可关闭本层）', () => {
    const r = { content: 'z'.repeat(1_000_000), isError: false };
    expect(capToolResult(r, 0)).toBe(r);
  });
});

/**
 * 兜底层的溢出落盘接线。
 *
 * 存储语义本身在 tests/tools/spill.test.ts 用直接构造覆盖；这里只守「装没装对」：
 * 超限结果是不是整份落盘、内联是不是换成预览加通知、以及三条回退路径
 * （落盘失败 / 已带通知 / 上限比预览预算还紧）是否都退回到中间截断。
 */
describe('capToolResult 溢出落盘', () => {
  const big = (): string => 'HEAD_START' + 'x'.repeat(50_000) + 'NEEDLE_IN_MIDDLE' + 'y'.repeat(50_000) + 'TAIL_END';
  let cwd: string;
  let fakeHome: string;
  let previousTestHome: string | undefined;
  let previousOutputOverride: string | undefined;
  let store: ReturnType<typeof createSpillStore>;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'sc-capspill-'));
    fakeHome = mkdtempSync(join(tmpdir(), 'sc-capspill-home-'));
    previousTestHome = process.env.STEP_CODE_TEST_HOME;
    previousOutputOverride = process.env[TOOL_OUTPUT_DIR_ENV];
    process.env.STEP_CODE_TEST_HOME = fakeHome;
    delete process.env[TOOL_OUTPUT_DIR_ENV];
    store = createSpillStore({ cwd, sessionId: 'sess-a' });
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
    if (previousTestHome === undefined) delete process.env.STEP_CODE_TEST_HOME;
    else process.env.STEP_CODE_TEST_HOME = previousTestHome;
    if (previousOutputOverride === undefined) delete process.env[TOOL_OUTPUT_DIR_ENV];
    else process.env[TOOL_OUTPUT_DIR_ENV] = previousOutputOverride;
  });

  /** 从通知里取出 spill 文件路径。 */
  function spilledPath(content: string): string {
    const m = /完整内容已保存到 (\S+?)（/.exec(content);
    expect(m).not.toBeNull();
    return m![1]!;
  }

  /** 落盘文件所在的会话目录（目录名是 sessionId 的哈希，别去猜）。 */
  function sessionDirOf(content: string): string {
    return dirname(spilledPath(content));
  }

  it('超限时完整内容落盘，内联换成头尾预览加定位符通知', () => {
    const text = big();
    const r = { content: text, isError: false };
    const out = capToolResult(r, 10_000, store, 'bash');

    expect(out).not.toBe(r);
    expect(out.content).toContain('HEAD_START');
    expect(out.content).toContain('TAIL_END');
    expect(out.content).toContain('完整内容已保存到');
    // 中段不摊在上下文里，只在落盘文件里
    expect(out.content).not.toContain('NEEDLE_IN_MIDDLE');

    const path = spilledPath(out.content);
    expect(path).toContain('bash'); // toolName 进文件名
    expect(readFileSync(path, 'utf8')).toBe(text); // 落盘的是完整原文，不是预览
    expect(out.content).toContain('约 '); // 通知里报了省略量
  });

  it('未超限时不落盘（saver 一次都不该被调用）', () => {
    const calls: unknown[] = [];
    const spy = { save: (c: string) => (calls.push(c), store.save(c)) };
    const r = { content: 'tiny', isError: false };
    expect(capToolResult(r, 10_000, spy)).toBe(r);
    expect(calls.length).toBe(0);
  });

  it('落盘不可用时回退中间截断：英文标记、头尾仍在、不承诺文件', () => {
    const dead = { save: () => null };
    const text = big();
    const out = capToolResult({ content: text, isError: false }, 10_000, dead, 'bash');
    expect(out.content).toContain('characters omitted by the tool-result size cap');
    expect(out.content).toContain('HEAD_START');
    expect(out.content).toContain('TAIL_END');
    expect(out.content.length).toBeLessThanOrEqual(10_000);
    expect(out.content).not.toContain('完整内容已保存到');
  });

  it('结果已带 spill 通知时不二次落盘（grep 自己落过盘的那份）', () => {
    const text = big();
    const first = capToolResult({ content: text, isError: false }, 10_000, store, 'bash');
    expect(first.content).toContain('完整内容已保存到');
    const filesAfterFirst = readdirSync(sessionDirOf(first.content)).length;
    expect(filesAfterFirst).toBe(1);

    // 已带通知的内容本身仍超限时，走中间截断，不再写第二份盘
    // （通知文本会作为被保留的尾部一起活下来，这不代表二次落盘；判据是文件数没变）
    const second = capToolResult({ content: first.content, isError: false }, 5_000, store, 'bash');
    expect(second.content).toContain('characters omitted by the tool-result size cap');
    expect(readdirSync(sessionDirOf(first.content)).length).toBe(1);
  });

  it('上限比预览预算还紧时不落盘（那时的痛点是上限太紧，落盘不解决）', () => {
    const tight = SPILL_PREVIEW_HEAD_CHARS + SPILL_PREVIEW_TAIL_CHARS;
    const out = capToolResult({ content: big(), isError: false }, tight, store, 'bash');
    expect(out.content).toContain('characters omitted by the tool-result size cap');
    expect(out.content).not.toContain('完整内容已保存到');
    expect(out.content.length).toBeLessThanOrEqual(tight);
  });
});
