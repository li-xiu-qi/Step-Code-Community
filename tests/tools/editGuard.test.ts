import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileGuard } from '../../src/tools/fileGuard.js';
import { editFileTool } from '../../src/tools/edit.js';

/**
 * edit_file 与 Stale Guard 的边界。
 *
 * 背景：实测 1,605 次 edit 失败里 657 次（41%）是「文件未被读取过」，而模型能给出
 * `old_string` 就说明它有内容来源（grep、bash 输出、上下文里已有的读取结果）。
 * 这条门槛挡掉的正是这类情形，每次都要多跑一轮 read_file 才能继续。
 * 现在只保留「读过之后被外部改动」（stale）与「受保护文件」两道。
 */
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'stepcode-guard-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('edit_file 的读取门槛', () => {
  it('没读过也能编辑：old_string 匹配本身就是内容证明', async () => {
    const file = join(dir, 'a.txt');
    writeFileSync(file, 'hello\nworld\n', 'utf8');
    const guard = new FileGuard();

    const r = await editFileTool.execute(
      { path: file, old_string: 'world', new_string: 'there' },
      { cwd: dir, fileGuard: guard },
    );
    expect(r.isError).toBeFalsy();
    expect(r.content).not.toContain('未被读取过');
  });

  it('没读过但 old_string 不匹配时照常报未找到', async () => {
    const file = join(dir, 'b.txt');
    writeFileSync(file, 'alpha\n', 'utf8');
    const guard = new FileGuard();

    const r = await editFileTool.execute(
      { path: file, old_string: '不存在的片段', new_string: 'x' },
      { cwd: dir, fileGuard: guard },
    );
    expect(r.isError).toBe(true);
    expect(r.content).toContain('未找到 old_string');
  });

  it('读过之后文件被外部改动：仍然拦住，并给出大小变化', async () => {
    const file = join(dir, 'c.txt');
    writeFileSync(file, 'one\n', 'utf8');
    const guard = new FileGuard();
    guard.track(file);

    writeFileSync(file, 'one\ntwo\n', 'utf8');

    const r = await editFileTool.execute(
      { path: file, old_string: 'one', new_string: 'uno' },
      { cwd: dir, fileGuard: guard },
    );
    expect(r.isError).toBe(true);
    expect(r.content).toContain('自上次读取后已被修改');
    expect(r.content).toContain('大小 4 → 8 字节（+4）');
  });
});
