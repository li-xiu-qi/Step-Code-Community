import { describe, expect, it, vi } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import { spawnAgentTool } from '../../src/tools/spawnAgent.js';
import { BackgroundManager } from '../../src/agent/background/manager.js';
import type { ToolContext } from '../../src/tools/types.js';

/**
 * 后台派生子 agent 的生命周期契约。
 *
 * 核心不变量：`run_in_background: true` 承诺「脱离当前回合独立存活」，因此父回合的
 * AbortSignal **不得**贯穿后台子 agent 全程——否则父回合一结束或被 Esc 中断，
 * 后台子 agent 立即被连带杀死，承诺当场失效（实际症状：派出去的后台任务全部返回
 * 「子 agent 已被中断」）。
 *
 * 对照：前台派生走 runForegroundSubagent，用独立 subCtrl + 转后台时 unbind() 切断父信号；
 * 后台派生此前直接传 ctx.signal，两条路径行为相反，反而是「后台」的那条活不下来。
 */

/** 造一个最小可用的 ToolContext：只提供后台派生路径实际用到的字段。 */
function makeCtx(opts: {
  signal?: AbortSignal;
  runSubagent: ToolContext['runSubagent'];
  onStopCapture?: (fn: (() => void) | undefined) => void;
}): ToolContext {
  return {
    cwd: process.cwd(),
    signal: opts.signal,
    depth: 0,
    runSubagent: opts.runSubagent,
    background: {
      startTask: (
        _label: string,
        _run: Promise<{ output: string; ok: boolean }> | (() => Promise<{ output: string; ok: boolean }>),
        _onDone?: unknown,
        _meta?: unknown,
        taskOpts?: { onStop?: () => void },
      ) => {
        opts.onStopCapture?.(taskOpts?.onStop);
        const promise = typeof _run === 'function' ? _run() : _run;
        void promise;
        return 'task-1';
      },
    },
  } as unknown as ToolContext;
}

describe('spawn_agent 后台派生的生命周期', () => {
  it('父 signal 中断后，后台子 agent 不被连带杀死', async () => {
    const parent = new AbortController();
    let childSignal: AbortSignal | undefined;
    // 子 agent 长跑：解析前先让父信号 abort，检验子是否受影响
    const runSubagent = vi.fn(async (req: { signal?: AbortSignal }) => {
      childSignal = req.signal;
      parent.abort(); // 模拟父回合结束 / 用户 Esc
      await new Promise((r) => setTimeout(r, 10));
      return { summary: '后台跑完了', isError: false, sessionId: 's1' };
    });

    const ctx = makeCtx({ signal: parent.signal, runSubagent: runSubagent as never });
    const res = await spawnAgentTool.execute(
      { prompt: 'x', run_in_background: true, description: 'bg' },
      ctx,
    );

    expect(res.isError ?? false).toBe(false);
    expect(childSignal).toBeDefined();
    // 关键断言：子 agent 拿到的不是父 signal，父 abort 不传导
    expect(childSignal).not.toBe(parent.signal);
    expect(parent.signal.aborted).toBe(true);
    expect(childSignal!.aborted).toBe(false);
  });

  it('task_stop 经 onStop 能真正中断后台子 agent（不只是改状态）', async () => {
    let onStop: (() => void) | undefined;
    let childSignal: AbortSignal | undefined;
    const runSubagent = vi.fn(async (req: { signal?: AbortSignal }) => {
      childSignal = req.signal;
      return { summary: 'ok', isError: false };
    });

    const ctx = makeCtx({
      runSubagent: runSubagent as never,
      onStopCapture: (fn) => {
        onStop = fn;
      },
    });
    await spawnAgentTool.execute({ prompt: 'x', run_in_background: true }, ctx);

    // 后台 async 任务没有进程可杀，中止只能靠 onStop 钩子传达
    expect(onStop).toBeTypeOf('function');
    expect(childSignal!.aborted).toBe(false);
    onStop!();
    expect(childSignal!.aborted).toBe(true);
  });

  it('派生前父信号已中断则不开工（回合已结束，无人取结果）', async () => {
    const parent = new AbortController();
    parent.abort();
    const runSubagent = vi.fn();

    const ctx = makeCtx({ signal: parent.signal, runSubagent: runSubagent as never });
    const res = await spawnAgentTool.execute({ prompt: 'x', run_in_background: true }, ctx);

    expect(res.isError).toBe(true);
    expect(runSubagent).not.toHaveBeenCalled();
  });

  it('真实并发名额满时不会先启动孤立子 agent', async () => {
    const manager = new BackgroundManager(1);
    manager.startTask('占位', new Promise<{ output: string; ok: boolean }>(() => {}));
    const runSubagent = vi.fn(async () => ({ summary: '不应启动', isError: false }));
    const ctx = {
      cwd: process.cwd(),
      depth: 0,
      runSubagent,
      background: manager,
    } as unknown as ToolContext;
    const result = await spawnAgentTool.execute({ prompt: 'x', run_in_background: true }, ctx);
    expect(result.isError).toBe(true);
    expect(runSubagent).not.toHaveBeenCalled();
    expect(manager.activeCount()).toBe(1);
    manager.stop(manager.list()[0]!.id);
  });

  it('后台 settle output 带上失败原因（cause 摘要），不再只有「执行出错」', async () => {
    // 回归契约：子 agent 出错时 settle 通知 / task_output 必须可见真实 provider 报错。
    // 此前只回 summary（「子 agent 执行出错，未产出结果。」），无从判断是 429、溢出还是超时。
    // 用真 Anthropic.APIError（带 status）：summarizeError 对它会输出 `HTTP <status> · ...`。
    const cause = new Anthropic.APIError(429, { type: 'rate_limit_error' }, 'rate limited', null);
    let capturedRun: Promise<{ output: string; ok: boolean }> | undefined;
    const runSubagent = vi.fn(async () => ({
      summary: '子 agent 执行出错，未产出结果。',
      isError: true,
      sessionId: 's-err',
      cause,
    }));
    const ctx = makeCtx({
      runSubagent: runSubagent as never,
      onStopCapture: () => {},
    });
    // 覆写 startTask 以捕获 run，resolve 后断言 output
    (ctx.background as unknown as { startTask: unknown }).startTask = (
      _label: string,
      r: Promise<{ output: string; ok: boolean }> | (() => Promise<{ output: string; ok: boolean }>),
    ) => {
      capturedRun = typeof r === 'function' ? r() : r;
      return 'task-err';
    };
    await spawnAgentTool.execute({ prompt: 'x', run_in_background: true }, ctx);
    const settled = await capturedRun!;
    expect(settled.ok).toBe(false);
    // output 含结构化头 + 失败原因摘要（summarizeError 对带 status 的错误输出 HTTP 状态码）
    expect(settled.output).toContain('status: error');
    expect(settled.output).toContain('失败原因：');
    expect(settled.output).toContain('429');
  });

  it('后台 settle output 在 done 时不拼失败原因', async () => {
    let capturedRun: Promise<{ output: string; ok: boolean }> | undefined;
    const runSubagent = vi.fn(async () => ({
      summary: '做完了',
      isError: false,
      sessionId: 's-ok',
    }));
    const ctx = makeCtx({ runSubagent: runSubagent as never, onStopCapture: () => {} });
    (ctx.background as unknown as { startTask: unknown }).startTask = (
      _label: string,
      r: Promise<{ output: string; ok: boolean }> | (() => Promise<{ output: string; ok: boolean }>),
    ) => {
      capturedRun = typeof r === 'function' ? r() : r;
      return 'task-ok';
    };
    await spawnAgentTool.execute({ prompt: 'x', run_in_background: true }, ctx);
    const settled = await capturedRun!;
    expect(settled.ok).toBe(true);
    expect(settled.output).toContain('status: completed');
    expect(settled.output).not.toContain('失败原因');
  });
});
