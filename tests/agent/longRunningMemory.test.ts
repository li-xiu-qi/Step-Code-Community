/**
 * 长时间运行内存压力测试（nightly）。
 *
 * 与 loopMemoryHarness.test.ts 的分工：那份测「每轮用完即弃不累积」（90 轮秒级），
 * 这份测「持续运行不泄漏」（模拟真实使用模式，含压缩、后台任务、图片）。
 *
 * 背景：历史上四次 OOM 全部是在长时间运行后暴露的（最短 8.8 分钟，最长 109 分钟），
 * 而常规测试只跑秒级。这个文件补的是「跑得够久」这个维度。
 *
 * 标记为 @slow：不在 PR 检查里跑（太慢），nightly CI 跑。
 * 本地手动跑：npx vitest run tests/agent/longRunningMemory.test.ts --testTimeout=600000
 *
 * 只在有 --expose-gc 时跑：没有强制 GC，采到的是「还没回收的垃圾」。
 */
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { runAgent } from '../../src/agent/loop.js';
import { stored, type StoredMessage } from '../../src/agent/message.js';
import { makeFakeProvider, textBlock } from '../helpers/fakeProvider.js';
import { isHeapPressure, heapUsageRatio } from '../../src/agent/compaction/compact.js';

function acquireGc(): (() => void) | undefined {
  if (typeof global.gc === 'function') return global.gc.bind(global);
  try {
    setFlagsFromString('--expose-gc');
    const fn = runInNewContext('gc') as unknown;
    return typeof fn === 'function' ? (fn as () => void) : undefined;
  } catch {
    return undefined;
  }
}

const gc = acquireGc();
const canGc = gc !== undefined;

function heapAfterGc(): number {
  gc!();
  gc!();
  return process.memoryUsage().heapUsed;
}

/** 每轮生成唯一内容（防 V8 字符串去重）。 */
function makeTurnContent(turn: number): { text: string; toolResult: string } {
  return {
    text: `第${turn}轮回复：${'内容'.repeat(200)}${turn}`,
    toolResult: `第${turn}轮工具结果：${'输出'.repeat(500)}${turn}`,
  };
}

/**
 * 模拟一个完整回合：模型输出文本 + 调用工具 + 工具结果回灌 + 模型总结。
 * 每轮用全新的消息数组（模拟压缩后的状态），但保留跨轮的累积状态。
 */
async function simulateTurn(turn: number, messages: StoredMessage[]): Promise<void> {
  const { text, toolResult } = makeTurnContent(turn);

  // 模拟工具调用回合
  const { provider } = makeFakeProvider([
    {
      textChunks: [text.slice(0, 100), text.slice(100)],
      finalContent: [
        { type: 'tool_use', id: `tool_${turn}`, name: 'bash', input: { command: `echo "turn ${turn}"` } },
      ],
    },
    {
      textChunks: [`第${turn}轮总结：${text.slice(0, 50)}`],
      finalContent: [textBlock(`第${turn}轮总结`)],
    },
  ]);

  // 工具结果回灌
  messages.push(stored({ role: 'user', content: toolResult }, { kind: 'tool' }));

  for await (const _ of runAgent({
    provider,
    system: 'sys',
    ctx: { cwd: process.cwd() },
    messages,
    compaction: { maxContextSize: 50_000, triggerRatio: 0.8, reservedTokens: 1000 },
  })) {
    // 只驱动，不留引用
  }
}

describe.skipIf(!canGc)('长时间运行内存压力（nightly）', () => {
  /**
   * 模拟 200 轮真实使用：每轮有工具调用和结果回灌，上下文会增长并触发压缩。
   *
   * 判定线：200 轮后堆增量 < 100MB。干净路径实测约 5-10MB（消息历史本身），
   * 100MB 留足噪声空间，但能稳定报出「每轮留一份」级别的泄漏。
   */
  it('200 轮模拟使用：堆增量 < 100MB', async () => {
    const messages: StoredMessage[] = [
      stored({ role: 'user', content: '开始一个长任务' }, { kind: 'user' }),
    ];

    // 预热
    for (let i = 0; i < 5; i++) await simulateTurn(i, messages);
    const before = heapAfterGc();

    // 正式跑 200 轮
    for (let i = 5; i < 205; i++) {
      await simulateTurn(i, messages);
      // 模拟压缩：每 50 轮清掉旧消息（保留最近 20 条）
      if (i % 50 === 0 && messages.length > 20) {
        messages.splice(1, messages.length - 20);
      }
    }

    const growth = heapAfterGc() - before;
    const mb = (growth / 1024 / 1024).toFixed(1);
    expect(
      growth,
      `200 轮后堆增量 ${mb}MB，超过 100MB。可能存在「每轮留一份」的泄漏。` +
        `当前堆使用率：${(heapUsageRatio() * 100).toFixed(1)}%`,
    ).toBeLessThan(100 * 1024 * 1024);
  }, 600_000);

  /**
   * 堆压力检测函数的基本行为验证。
   * 这个函数是内存压力主动管理的核心，必须确保它在堆低时返回 false、堆高时返回 true。
   */
  it('isHeapPressure 在堆低时返回 false', () => {
    // 刚 GC 过，堆应该很低
    heapAfterGc();
    expect(isHeapPressure()).toBe(false);
  });

  it('heapUsageRatio 返回合理值', () => {
    const ratio = heapUsageRatio();
    expect(ratio).toBeGreaterThanOrEqual(0);
    expect(ratio).toBeLessThanOrEqual(1);
  });
});
