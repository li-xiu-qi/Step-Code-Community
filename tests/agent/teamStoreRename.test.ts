import { describe, expect, it } from 'vitest';
import { renameWithRetry, type RenameFn } from '../../src/agent/team/store.js';

/** TeamStore.save 的 rename 重试 seam：Windows 目标被并发读时返回 EPERM/EBUSY/EACCES。 */

function errno(code: string): NodeJS.ErrnoException {
  const e = new Error(code) as NodeJS.ErrnoException;
  e.code = code;
  return e;
}

describe('renameWithRetry', () => {
  it('可重试错误按退避序列重试，成功后返回', async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const renameFn: RenameFn = async () => {
      calls += 1;
      if (calls <= 2) throw errno('EPERM');
    };
    await renameWithRetry('tmp', 'state.json', renameFn, async (ms) => {
      sleeps.push(ms);
    });
    expect(calls).toBe(3);
    expect(sleeps).toEqual([20, 50]);
  });

  it('持续可重试错误在有限次数后抛出，不会无限重试', async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const renameFn: RenameFn = async () => {
      calls += 1;
      throw errno('EBUSY');
    };
    await expect(
      renameWithRetry('tmp', 'state.json', renameFn, async (ms) => {
        sleeps.push(ms);
      }),
    ).rejects.toMatchObject({ code: 'EBUSY' });
    expect(calls).toBe(7); // 首次 + 6 次退避
    expect(sleeps).toEqual([20, 50, 100, 200, 400, 800]);
  });

  it('不可重试错误立即抛出，不进入退避', async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const renameFn: RenameFn = async () => {
      calls += 1;
      throw errno('ENOENT');
    };
    await expect(
      renameWithRetry('tmp', 'state.json', renameFn, async (ms) => {
        sleeps.push(ms);
      }),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
  });
});
