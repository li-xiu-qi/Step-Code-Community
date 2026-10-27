import { describe, expect, it } from 'vitest';
import { PiChat } from '../../src/tui-pi/PiChat.js';

/** 只构造 /run 需要的最小控制器，真实走 bashTool 与进程执行。 */
function makeChat(): any {
  const notes: any[] = [];
  const chat = Object.create(PiChat.prototype);
  chat.deps = { ctx: { cwd: process.cwd() } };
  chat.transcript = { push: (item: unknown) => notes.push(item) };
  chat.history = [];
  chat.persist = () => {};
  chat.tui = { requestRender: () => {} };
  chat.status = { setState: () => {} };
  chat.chrome = { setTodos: () => {}, setQueue: () => {}, setBusy: () => {} };
  chat.goal = { get: () => null };
  chat.background = { list: () => [] };
  chat.todos = { items: [] };
  chat.queue = [];
  chat.notifyQueue = [];
  chat.finishTurn = async () => {};
  chat.activity = { setBusy: () => {}, setTip: () => {} };
  chat.mode = 'manual';
  chat.modelLabel = 'test';
  chat.thinkOverride = undefined;
  chat.maxContextSize = 1000;
  chat.planMode = false;
  chat.busy = false;
  chat.controller = null;
  chat.terminalProgressSupported = false;
  chat.notes = notes;
  return chat;
}

describe('/run 异步执行', () => {
  it('回传输出并恢复 busy/controller', async () => {
    const chat = makeChat();
    await chat.runShellCommand('node -p "1 + 1"');
    expect(chat.history.some((m: any) => String(m.message.content).includes('2'))).toBe(true);
    expect(chat.busy).toBe(false);
    expect(chat.controller).toBeNull();
  });

  it('命令结束后接入统一收尾，运行期间排队的消息不会滞留', async () => {
    const chat = makeChat();
    let finishCalls = 0;
    chat.finishTurn = async () => {
      finishCalls += 1;
      chat.queue = [];
    };
    const pending = chat.runShellCommand('node -p "1 + 1"');
    chat.queue.push('later');
    await pending;
    expect(finishCalls).toBe(1);
    expect(chat.queue).toEqual([]);
  });

  it('长命令被 abort 后快速收束并保留中断信息', async () => {
    const chat = makeChat();
    const started = Date.now();
    const pending = chat.runShellCommand('sleep 5');
    const controller = chat.controller;
    expect(controller).not.toBeNull();
    setTimeout(() => controller.abort(), 100);
    await pending;
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(chat.busy).toBe(false);
    expect(chat.controller).toBeNull();
    expect(chat.history.some((m: any) => /中断| aborted|用户中断/.test(String(m.message.content)))).toBe(true);
  });
});
