import type { QuickJSContext } from 'quickjs-emscripten';
import { z } from 'zod';
import { DynamicWorkflowSandbox } from '../agent/dynamicWorkflow/sandbox.js';
import { fail, ok, type ToolContext, type ToolDef, type ToolResult } from './types.js';

/**
 * REPL 工具：在 QuickJS 沙箱内执行 JavaScript，会话工具作为异步全局函数暴露。
 * 沙箱按 sessionId 隔离并持久化，同会话调用串行，避免变量与执行上下文串用。
 */

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_LOG_ENTRIES = 50;
const MAX_LOG_TOTAL_CHARS = 4 * 1024;
const MAX_RESULT_CHARS = 32 * 1024;

const schema = z.object({
  code: z
    .string()
    .describe(
      '要执行的 JavaScript 代码。支持 top-level await。' +
        '会话工具已预加载为异步全局函数，直接调用即可：' +
        'Read({path, offset?, limit?})、Bash({command, timeout?})、' +
        'Grep({pattern, path?, glob?, output_mode?, -i?, -n?, head_limit?})、' +
        'Glob({pattern, path?})、Write({path, content})、' +
        'Edit({path, old_string, new_string, replace_all?})、' +
        'WebSearch({query})、WebFetch({url})、' +
        'ListDir({path})、Skill({skill, args?})。' +
        '变量跨调用持久化（同一会话内）。' +
        '用 return 或最后一个表达式作为结果，只有它进入对话。' +
        '适用场景：同一操作对多个对象、后续调用依赖前序结果、只需要大结果的摘要。' +
        '不适用：单次工具调用（直接调工具更好）。',
    ),
  timeout: z
    .number()
    .int()
    .positive()
    .max(MAX_TIMEOUT_MS / 1000)
    .optional()
    .describe(`执行超时（秒），默认 ${DEFAULT_TIMEOUT_MS / 1000}，最大 ${MAX_TIMEOUT_MS / 1000}。`),
});

interface ReplSessionState {
  sandbox: DynamicWorkflowSandbox | null;
  ctx: ToolContext | null;
  logEntries: string[];
  logTotalChars: number;
  queue: Promise<void>;
}

const sessions = new Map<string, ReplSessionState>();

function sessionState(ctx: ToolContext): ReplSessionState {
  const key = ctx.sessionId ?? `cwd:${ctx.cwd}`;
  let state = sessions.get(key);
  if (state === undefined) {
    state = { sandbox: null, ctx: null, logEntries: [], logTotalChars: 0, queue: Promise.resolve() };
    sessions.set(key, state);
  }
  return state;
}

function appendLog(state: ReplSessionState, line: string): void {
  if (state.logEntries.length >= MAX_LOG_ENTRIES || state.logTotalChars >= MAX_LOG_TOTAL_CHARS) return;
  const trimmed = line.length > 512 ? `${line.slice(0, 512)}…` : line;
  state.logEntries.push(trimmed);
  state.logTotalChars += trimmed.length;
}

function resetLog(state: ReplSessionState): void {
  state.logEntries = [];
  state.logTotalChars = 0;
}

const TOOL_BRIDGE_PRELUDE = `
// __callTool 接收 JSON 字符串，避免 QuickJS 对象被强制转成 [object Object]。
globalThis.Read = (args) => __callTool('read_file', JSON.stringify(args));
globalThis.Write = (args) => __callTool('write_file', JSON.stringify(args));
globalThis.Edit = (args) => __callTool('edit_file', JSON.stringify(args));
globalThis.ListDir = (args) => __callTool('list_dir', JSON.stringify(args));
globalThis.Glob = (args) => __callTool('glob', JSON.stringify(args));
globalThis.Grep = (args) => __callTool('grep', JSON.stringify(args));
globalThis.Bash = (args) => __callTool('bash', JSON.stringify(args));
globalThis.WebSearch = (args) => __callTool('web_search', JSON.stringify(args));
globalThis.WebFetch = (args) => __callTool('web_fetch', JSON.stringify(args));
globalThis.Skill = (args) => __callTool('skill', JSON.stringify(args));
globalThis.console = {
  log: (...args) => __log(args.map(String).join(' ')),
  info: (...args) => __log(args.map(String).join(' ')),
  warn: (...args) => __log(args.map(String).join(' ')),
  error: (...args) => __log(args.map(String).join(' ')),
};
`;

async function ensureSandbox(state: ReplSessionState, ctx: ToolContext, timeoutMs: number): Promise<DynamicWorkflowSandbox> {
  if (state.sandbox !== null && !state.sandbox.isDisposed) {
    state.ctx = ctx;
    state.sandbox.resetExecution(ctx.signal, timeoutMs);
    return state.sandbox;
  }

  const sandbox = await DynamicWorkflowSandbox.create({ signal: ctx.signal, wallClockMs: timeoutMs });
  state.sandbox = sandbox;
  state.ctx = ctx;
  const qctx: QuickJSContext = sandbox.context;

  const callToolFn = qctx.newFunction('__callTool', (nameH, argsH) => {
    const name = qctx.getString(nameH);
    const argsJson = qctx.getString(argsH);
    const deferred = qctx.newPromise();
    sandbox.trackHostDisposable(deferred);
    void (async () => {
      try {
        const args: unknown = JSON.parse(argsJson);
        const invocationCtx = state.ctx;
        if (invocationCtx?.executeNestedTool === undefined) {
          throw new Error('当前上下文没有受控的 REPL 嵌套工具执行器');
        }
        const result = await invocationCtx.executeNestedTool(name, args);
        if (sandbox.isDisposed) return;
        const text = result.isError ? `[ERROR] ${result.content}` : result.content;
        const h = qctx.newString(text);
        deferred.resolve(h);
        h.dispose();
        sandbox.releaseHostDisposable(deferred);
      } catch (e) {
        if (sandbox.isDisposed) return;
        const h = qctx.newString(`[ERROR] ${(e as Error).message}`);
        deferred.resolve(h);
        h.dispose();
        sandbox.releaseHostDisposable(deferred);
      }
    })();
    return deferred.handle;
  });
  qctx.setProp(qctx.global, '__callTool', callToolFn);
  callToolFn.dispose();

  const logFn = qctx.newFunction('__log', (lineH) => {
    appendLog(state, qctx.getString(lineH));
  });
  qctx.setProp(qctx.global, '__log', logFn);
  logFn.dispose();

  const preludeResult = await sandbox.eval(TOOL_BRIDGE_PRELUDE, 'repl-bridge.js');
  if (preludeResult.error !== undefined) {
    preludeResult.error.dispose();
    throw new Error('REPL 工具桥接 prelude 注入失败');
  }
  preludeResult.value.dispose();
  return sandbox;
}

function serializeResult(ctx: QuickJSContext, handle: unknown): string {
  const dumped = ctx.dump(handle as Parameters<QuickJSContext['dump']>[0]);
  if (dumped === undefined) return 'undefined';
  if (dumped === null) return 'null';
  if (typeof dumped === 'string') return dumped;
  if (typeof dumped === 'number' || typeof dumped === 'boolean') return String(dumped);
  const json = JSON.stringify(dumped, null, 2);
  if (json === undefined) return String(dumped);
  if (json.length > MAX_RESULT_CHARS) {
    return json.slice(0, MAX_RESULT_CHARS) + `\n... [结果过长，已截断到 ${MAX_RESULT_CHARS} 字符]`;
  }
  return json;
}

function errorMessage(sandbox: DynamicWorkflowSandbox, handle: Parameters<QuickJSContext['dump']>[0]): string {
  try {
    const dumped = sandbox.context.dump(handle);
    return typeof dumped === 'object' && dumped !== null
      ? `${(dumped as { name?: string; message?: string }).name ?? 'Error'}: ${(dumped as { message?: string }).message ?? String(dumped)}`
      : String(dumped);
  } catch {
    return 'REPL 执行错误（无法序列化）';
  } finally {
    handle.dispose();
  }
}

function withLogs(state: ReplSessionState, output: string): string {
  return state.logEntries.length > 0 ? `${output}\n\n[console 输出]\n${state.logEntries.join('\n')}` : output;
}

export function disposeReplSessions(): void {
  for (const state of sessions.values()) {
    state.sandbox?.dispose();
    state.sandbox = null;
    state.ctx = null;
  }
  sessions.clear();
}

export const replTool: ToolDef<z.infer<typeof schema>> = {
  name: 'repl',
  description:
    '在 JavaScript 沙箱内执行代码，会话工具作为异步全局函数可直接调用。' +
    '变量跨调用持久化（按会话隔离）。适用于批量操作、依赖前序结果的调用和结果聚合。' +
    '不适用于单次工具调用。返回最后一个表达式的值，只有它进入对话，中间结果不进上下文。',
  schema,
  async execute(input, ctx): Promise<ToolResult> {
    const state = sessionState(ctx);
    const previous = state.queue;
    let release!: () => void;
    state.queue = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    resetLog(state);

    try {
      const timeoutMs = (input.timeout ?? DEFAULT_TIMEOUT_MS / 1000) * 1000;
      const sandbox = await ensureSandbox(state, ctx, timeoutMs);
      const result = await sandbox.eval(`(async () => { ${input.code} })()`, 'repl-user.js');
      if (result.error !== undefined) {
        return fail(withLogs(state, `REPL 执行错误：${errorMessage(sandbox, result.error)}`));
      }

      const promiseHandle = result.value;
      try {
        const settled = await sandbox.settle(promiseHandle);
        if (settled.type === 'rejected') {
          return fail(withLogs(state, `REPL 执行错误：${errorMessage(sandbox, settled.error)}`));
        }

        let output = 'undefined';
        if (settled.type === 'fulfilled') {
          output = serializeResult(sandbox.context, settled.value);
          settled.value.dispose();
        }
        return ok(withLogs(state, output));
      } finally {
        promiseHandle.dispose();
      }
    } catch (e) {
      state.sandbox?.dispose();
      state.sandbox = null;
      state.ctx = null;
      return fail(withLogs(state, `REPL 错误：${(e as Error).message}`));
    } finally {
      release();
    }
  },
  access: () => ({ kind: 'all' as const }),
  timeoutMs: MAX_TIMEOUT_MS,
};
