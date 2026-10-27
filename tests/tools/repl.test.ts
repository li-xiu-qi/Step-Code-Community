import { afterAll, describe, expect, it } from 'vitest';
import { disposeReplSessions, replTool } from '../../src/tools/repl.js';
import { ok, type ToolContext } from '../../src/tools/types.js';

afterAll(() => {
  disposeReplSessions();
});

function makeContext(sessionId: string, nested?: ToolContext['executeNestedTool']): ToolContext {
  return {
    cwd: process.cwd(),
    sessionId,
    executeNestedTool: nested ?? (async (name, args) => ok(JSON.stringify({ name, args }))),
  };
}

describe('REPL 工具桥接与会话隔离', () => {
  it('对象参数完整传到嵌套工具', async () => {
    const result = await replTool.execute(
      { code: "return await Read({path:'a.ts', limit:2})" },
      makeContext('repl-bridge'),
    );
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content)).toEqual({
      name: 'read_file',
      args: { path: 'a.ts', limit: 2 },
    });
  });

  it('变量只在所属会话内持久化', async () => {
    const first = makeContext('repl-session-a');
    const second = makeContext('repl-session-b');
    await replTool.execute({ code: 'globalThis.__reviewValue = 42; return __reviewValue' }, first);
    const sameSession = await replTool.execute({ code: 'return __reviewValue' }, first);
    const otherSession = await replTool.execute({ code: 'return typeof __reviewValue' }, second);
    expect(sameSession.content).toBe('42');
    expect(otherSession.content).toBe('undefined');
  });

  it('复用沙箱时采用本次调用的取消信号', async () => {
    const ctx = makeContext('repl-signal');
    await replTool.execute({ code: 'return 1' }, ctx);
    const controller = new AbortController();
    const next = makeContext('repl-signal', async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return ok('done');
    });
    next.signal = controller.signal;
    const timer = setTimeout(() => controller.abort(), 10);
    try {
      const result = await replTool.execute({ code: "return await Read({path:'a'})" }, next);
      expect(result.isError).toBe(true);
      expect(result.content).toContain('用户取消');
    } finally {
      clearTimeout(timer);
    }
  });

  it('timeout 按本次调用生效，而不是复用首次沙箱 deadline', async () => {
    const ctx = makeContext('repl-timeout');
    const controller = new AbortController();
    ctx.signal = controller.signal;
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      const result = await replTool.execute({ code: 'await new Promise(() => {})', timeout: 1 }, ctx);
      expect(result.isError).toBe(true);
      expect(result.content).toContain('执行超时');
    } finally {
      clearTimeout(timer);
    }
  });

  it('同会话的并发调用串行进入嵌套工具', async () => {
    let active = 0;
    let maxActive = 0;
    const nested: ToolContext['executeNestedTool'] = async (_name, _args) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 30));
      active -= 1;
      return ok('done');
    };
    const ctx = makeContext('repl-serial', nested);
    await Promise.all([
      replTool.execute({ code: "return await Read({path:'a'})" }, ctx),
      replTool.execute({ code: "return await Read({path:'b'})" }, ctx),
    ]);
    expect(maxActive).toBe(1);
  });
});
