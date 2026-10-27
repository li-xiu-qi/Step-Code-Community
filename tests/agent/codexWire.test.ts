import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { CodexAppServerWire } from '../../src/agent/subagent/codexWire.js';

/** 最小 JSON-RPC app-server 驱动：只回应握手与 turn/start，不发 turn/completed。 */
describe('CodexAppServerWire 进程/传输退出收束', () => {
  it('turn/start 后关闭输入流会拒绝等待中的 turn', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const wire = new CodexAppServerWire(input, output);
    const controller = new AbortController();
    let turnResponded!: () => void;
    const responded = new Promise<void>((resolve) => { turnResponded = resolve; });

    output.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n').filter((x) => x.trim() !== '')) {
        const msg = JSON.parse(line) as { id?: number; method?: string };
        if (msg.id === undefined || msg.method === undefined) continue;
        const respond = (result: unknown): void => {
          input.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
        };
        if (msg.method === 'initialize') respond({});
        else if (msg.method === 'thread/start') respond({ thread: { id: 'thread-1' } });
        else if (msg.method === 'turn/start') {
          respond({ turn: { id: 'turn-1' } });
          turnResponded();
        }
      }
    });

    try {
      await wire.initialize(controller.signal);
      await wire.startThread(process.cwd(), controller.signal);
      const pending = wire.runTurn('做一件事', controller.signal);
      await responded;
      input.end();
      await expect(pending).rejects.toThrow(/closed|transport/);
    } finally {
      wire.close();
      input.destroy();
      output.destroy();
    }
  });
});

describe('Codex 请求资源清理', () => {
  it('响应成功后清理请求超时定时器与 abort 监听', async () => {
    vi.useFakeTimers();
    const input = new PassThrough();
    const output = new PassThrough();
    const wire = new CodexAppServerWire(input, output);
    const controller = new AbortController();
    output.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n').filter((x) => x.trim() !== '')) {
        const msg = JSON.parse(line) as { id?: number; method?: string };
        if (msg.id === undefined || msg.method === undefined) continue;
        const result = msg.method === 'thread/start' ? { thread: { id: 'thread-1' } } : {};
        input.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
      }
    });
    try {
      await wire.initialize(controller.signal);
      expect(vi.getTimerCount()).toBe(0);
      await wire.startThread(process.cwd(), controller.signal);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      wire.close();
      input.destroy();
      output.destroy();
      vi.useRealTimers();
    }
  });
});
