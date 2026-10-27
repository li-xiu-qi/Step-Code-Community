import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

let versionLine = '';

vi.mock('node:child_process', () => ({
  spawn: () => {
    const child = new EventEmitter() as any;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from(versionLine));
      child.emit('exit', 0);
    });
    return child;
  },
}));

import { smokeTest } from '../src/update.js';

async function run(output: string, expected: string): Promise<boolean> {
  versionLine = output;
  const result = await smokeTest('/fake/version-binary', expected);
  return result.ok;
}

describe('smokeTest 版本输出解析', () => {
  it('接受裸版本', async () => {
    expect(await run('0.1.6', '0.1.6')).toBe(true);
  });

  it('接受 commit/time 与 dirty 后缀', async () => {
    expect(await run('0.1.6 (abc1234 2026-10-25T00:00:00Z)', '0.1.6')).toBe(true);
    expect(await run('0.1.6 (abc1234+dirty 2026-10-25T00:00:00Z)', '0.1.6')).toBe(true);
  });

  it('错误版本仍拒绝', async () => {
    expect(await run('not-a-version', '0.1.6')).toBe(false);
  });
});
