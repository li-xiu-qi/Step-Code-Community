import { describe, expect, it, vi } from 'vitest';
import { finishHeadless } from '../src/headlessShutdown.js';

describe('headless shutdown', () => {
  it('bounds a stuck MCP close and terminates the remaining servers', async () => {
    const killAllSync = vi.fn();
    const mcp = { closeAll: () => new Promise<void>(() => {}), killAllSync };
    const result = await Promise.race([
      finishHeadless(mcp, 30).then(() => 'finished'),
      new Promise<string>((resolve) => setTimeout(() => resolve('hung'), 1000)),
    ]);
    expect(result).toBe('finished');
    expect(killAllSync).toHaveBeenCalledOnce();
  });

  it('does not kill servers after a clean close', async () => {
    const killAllSync = vi.fn();
    await finishHeadless({ closeAll: async () => {}, killAllSync }, 1000);
    expect(killAllSync).not.toHaveBeenCalled();
  });
});
