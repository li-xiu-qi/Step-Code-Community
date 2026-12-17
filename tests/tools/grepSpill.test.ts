import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { executeTool } from '../../src/tools/index.js';
import { getToolOutputDirs, isPathWithin, TOOL_OUTPUT_DIR_ENV } from '../../src/tools/toolOutputDir.js';

/**
 * grep 溢出接线的端到端验证（真写盘、真扫描）。
 *
 * 模块本身的存储语义在 spill.test.ts 用直接构造覆盖；这里只守「装配是否接对」：
 * 匹配数超内联上限后是否真的继续扫描、完整清单是否真的落盘、落盘失败是否退回旧行为。
 */

let cwd: string;
let fakeHome: string;
let previousTestHome: string | undefined;
let previousOutputOverride: string | undefined;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'sc-grepspill-'));
  fakeHome = mkdtempSync(join(tmpdir(), 'sc-grepspill-home-'));
  previousTestHome = process.env.STEP_CODE_TEST_HOME;
  previousOutputOverride = process.env[TOOL_OUTPUT_DIR_ENV];
  process.env.STEP_CODE_TEST_HOME = fakeHome;
  delete process.env[TOOL_OUTPUT_DIR_ENV];
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
  rmSync(fakeHome, { recursive: true, force: true });
  if (previousTestHome === undefined) delete process.env.STEP_CODE_TEST_HOME;
  else process.env.STEP_CODE_TEST_HOME = previousTestHome;
  if (previousOutputOverride === undefined) delete process.env[TOOL_OUTPUT_DIR_ENV];
  else process.env[TOOL_OUTPUT_DIR_ENV] = previousOutputOverride;
});

/** 建 N 个各含一行匹配的文件。 */
function seedMatches(n: number): void {
  for (let i = 0; i < n; i++) {
    writeFileSync(join(cwd, `f${String(i).padStart(4, '0')}.txt`), `line-${String(i)} NEEDLE here\n`);
  }
}

/** 从通知里取出 spill 文件路径（取回指引的第一项就是它）。 */
function spillPathOf(content: string): string {
  const m = /完整内容已保存到 (\S+?)（/.exec(content);
  expect(m).not.toBeNull();
  return m![1]!;
}

function spillDir(): string {
  return getToolOutputDirs(cwd).spill;
}

describe('grep 匹配数超限：完整结果落盘', () => {
  it('超过内联上限时继续扫描到收集上限，完整清单落盘、内联只给前 200 条', async () => {
    seedMatches(250);
    const r = await executeTool('grep', { pattern: 'NEEDLE' }, { cwd });
    expect(r.isError).toBe(false);

    const lines = r.content.split('\n');
    // 内联恰好 200 条匹配行（通知行也含 pattern，故按 "NEEDLE here" 计，不算它）
    const matchLines = lines.filter((l) => l.includes('NEEDLE here'));
    expect(matchLines.length).toBe(200);

    // 落盘文件含全部 250 条
    const path = spillPathOf(r.content);
    expect(isPathWithin(spillDir(), path)).toBe(true);
    expect(isPathWithin(cwd, path)).toBe(false); // 默认位置在 cwd 外
    const full = readFileSync(path, 'utf8');
    expect(full.split('\n').filter((l) => l.includes('NEEDLE')).length).toBe(250);
    expect(r.content).toContain('共 250 条');
  });

  it('落盘文件可被两条取回路径读到：read_file 分页与 grep 检索', async () => {
    seedMatches(250);
    const r = await executeTool('grep', { pattern: 'NEEDLE' }, { cwd });
    const path = spillPathOf(r.content);

    const page = await executeTool('read_file', { path, limit: 5 }, { cwd });
    expect(page.isError).toBe(false);
    expect(page.content).toContain('NEEDLE');

    const found = await executeTool('grep', { pattern: 'line-249 NEEDLE', path }, { cwd });
    expect(found.isError).toBe(false);
    expect(found.content).toContain('f0249.txt');
  });

  it('匹配数未超限时不落盘、不出通知', async () => {
    seedMatches(50);
    const r = await executeTool('grep', { pattern: 'NEEDLE' }, { cwd });
    expect(r.content.split('\n').filter((l) => l.includes('NEEDLE')).length).toBe(50);
    expect(r.content).not.toContain('完整内容已保存到');
    expect(existsSync(spillDir())).toBe(false);
  });

  it('path 指向单个文件时正常搜（取回指引让模型在落盘文件里搜关键行，这条路必须通）', async () => {
    writeFileSync(join(cwd, 'solo.txt'), 'alpha\nNEEDLE\nbeta\n');
    const r = await executeTool('grep', { pattern: 'NEEDLE', path: 'solo.txt' }, { cwd });
    expect(r.isError).toBe(false);
    expect(r.content).toContain('solo.txt:2:NEEDLE');
  });

  it('path 不存在时明确报错，不返回 [无匹配]（空结果会被读成「文件里没有」）', async () => {
    const r = await executeTool('grep', { pattern: 'NEEDLE', path: 'nope.txt' }, { cwd });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('路径不存在');
  });

  it('落盘不可用时退回旧行为：明说上限，不承诺不存在的文件', async () => {
    seedMatches(250);
    // 用环境变量显式指向一个文件：spill 子目录无法创建，必须回退内联截断。
    const blocker = join(cwd, '.step-code');
    process.env[TOOL_OUTPUT_DIR_ENV] = blocker;
    writeFileSync(blocker, 'not a dir');
    const r = await executeTool('grep', { pattern: 'NEEDLE' }, { cwd });
    expect(r.isError).toBe(false);
    expect(r.content.split('\n').filter((l) => l.includes('NEEDLE')).length).toBe(200);
    expect(r.content).toContain('完整结果未能落盘');
    expect(r.content).not.toContain('完整内容已保存到');
  });
});
