import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it, vi } from 'vitest';

/**
 * 回归测试：堆水位压力必须真的触发压缩，即使 token 占用远低于阈值。
 *
 * 修复前的缺陷：`runAgent` 在 `shouldBlock(...) || heapPressure` 时调用 `maybeCompact`，
 * 但 `maybeCompact` 第一行就是 `if (!shouldCompact(...)) return { acted: false }`。
 * 堆压力路径的设计目的恰恰是「token 不高但内存高时也要压缩」（loop 注释写明
 * 「历史上四次 OOM 有三次是在 token 占用不高时炸的」），而这道门把它挡得死死的：
 * 只要 token 没超线，一次压缩都不做，日志却照打「堆水位压力触发压缩」。
 *
 * 现有 `longRunningMemory.test.ts` 只断言 isHeapPressure() 在低堆时返回 false，
 * 没有一条用例验证「堆压力 → 真的发生压缩」，所以这个空操作一直没被测出来。
 * 本文件补的就是这个行为断言，并且两个方向都测。
 */

/** 用可变开关控制堆压力，避免依赖真实 V8 堆水位（测试里不可控）。 */
const heap = vi.hoisted(() => ({ pressure: true }));

vi.mock('../../src/agent/compaction/compact.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/agent/compaction/compact.js')>();
  return {
    ...actual,
    isHeapPressure: () => heap.pressure,
    heapUsageRatio: () => 0.9,
  };
});

import { runAgent } from '../../src/agent/loop.js';
import { stored, type StoredMessage } from '../../src/agent/message.js';
import { collect, makeFakeProvider, textBlock, toolUseBlock } from '../helpers/fakeProvider.js';
import type { ChatProvider } from '../../src/provider/types.js';

function sm(message: Anthropic.MessageParam, origin: 'user' | 'assistant' | 'tool' = 'user'): StoredMessage {
  return stored(message, { kind: origin });
}

const baseOpts = (
  provider: ReturnType<typeof makeFakeProvider>['provider'],
  messages: StoredMessage[],
) => ({ provider, system: 'sys', ctx: { cwd: process.cwd() }, messages, maxAutoContinues: 0 as number | undefined });

/**
 * 故意把窗口配得极大：maxContextSize=100000，而历史只有一句话。
 * 于是 shouldCompact 必然为 false——这正是修复前堆压力路径被门挡死的输入条件。
 * 如果压缩仍然发生，只可能是 force（堆压力）放行的。
 */
const HUGE_WINDOW = { maxContextSize: 100_000, triggerRatio: 0.85, reservedTokens: 10 };

/**
 * 历史要够长才能进 fullCompact：它内部 `desired = messages.length - keepRecent`，
 * `desired <= 1` 就直接返回、连摘要请求都不发。只有一两条消息时，即使 force 放行
 * 也压不了，测试会误以为修复无效。12 条短消息既越过这个下限，token 又远低于阈值。
 */
function tinyHistory(): StoredMessage[] {
  return Array.from({ length: 12 }, (_, i) =>
    i % 2 === 0
      ? sm({ role: 'user', content: `第${i}轮提问` })
      : sm({ role: 'assistant', content: [textBlock(`第${i}轮回答`)] }, 'assistant'),
  );
}

const SUMMARY =
  '早期对话摘要：用户打了个招呼，没有提出具体任务，也没有产生任何文件、命令或代码改动。' +
  '后续如需继续，应先询问用户要做什么，不要假设已有上下文任务。';

describe('堆水位压力触发压缩', () => {
  it('token 远低于阈值时，堆压力仍然执行 full 压缩', async () => {
    heap.pressure = true;
    const { provider, streamCalls } = makeFakeProvider([
      // 第一次调用是 fullCompact 的摘要请求
      { textChunks: [], finalContent: [textBlock(SUMMARY)] },
      // 第二次是压缩后的正常回合
      { textChunks: ['继续'], finalContent: [textBlock('继续')] },
    ]);
    const messages = tinyHistory();
    const events = await collect(runAgent({ ...baseOpts(provider, messages), compaction: HUGE_WINDOW }));

    // 核心断言：provider 被调了两次。修复前这里只会调一次（正常回合），
    // 因为 maybeCompact 在 shouldCompact 为 false 时直接返回，摘要请求根本不会发出。
    expect(streamCalls()).toBe(2);

    // 产物里要真的有摘要消息，不能只看调用次数。
    expect(messages.some((m) => m.origin.kind === 'compaction_summary')).toBe(true);
    expect(events.at(-1)!.type).toBe('turn_done');
  });

  it('持续高压下连续工具回合不重复 full 压缩', async () => {
    heap.pressure = true;
    const summary = makeFakeProvider([{ textChunks: [], finalContent: [textBlock(SUMMARY)] }]);
    const normal = makeFakeProvider([
      { textChunks: [], finalContent: [toolUseBlock('tool-1', 'read_file', { path: 'package.json', limit: 1 })] },
      { textChunks: [], finalContent: [toolUseBlock('tool-2', 'read_file', { path: 'tsconfig.json', limit: 1 })] },
      { textChunks: ['完成'], finalContent: [textBlock('完成')] },
    ]);
    // 摘要请求与正常回合分别计数，测试桩不按修复前的错误调用顺序消费响应。
    const provider: ChatProvider = {
      stream(p) {
        const only = p.messages.length === 1 ? p.messages[0] : undefined;
        const isSummary = typeof only?.content === 'string' && only.content.includes('以下是即将被清空的对话历史');
        return (isSummary ? summary : normal).provider.stream(p);
      },
    };
    const streamCalls = () => summary.streamCalls() + normal.streamCalls();
    const messages = tinyHistory();
    const events = await collect(runAgent({ ...baseOpts(provider, messages), compaction: HUGE_WINDOW }));

    expect(streamCalls()).toBe(4);
    expect(summary.streamCalls()).toBe(1);
    expect(normal.streamCalls()).toBe(3);
    expect(messages.filter((m) => m.origin.kind === 'compaction_summary')).toHaveLength(1);
    expect(events.at(-1)!.type).toBe('turn_done');
  });

  it('没有堆压力时，同样的低 token 历史不压缩（对照组）', async () => {
    heap.pressure = false;
    const { provider, streamCalls } = makeFakeProvider([
      { textChunks: ['继续'], finalContent: [textBlock('继续')] },
    ]);
    const messages = tinyHistory();
    const events = await collect(runAgent({ ...baseOpts(provider, messages), compaction: HUGE_WINDOW }));

    // 只调一次：证明上面的两次调用确实来自堆压力，而不是别的原因。
    expect(streamCalls()).toBe(1);
    expect(messages.some((m) => m.origin.kind === 'compaction_summary')).toBe(false);
    expect(events.at(-1)!.type).toBe('turn_done');

    heap.pressure = true;
  });
});
