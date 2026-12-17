/**
 * ACP（Agent Client Protocol，Zed 主导的 editor↔agent JSON-RPC stdio 协议）服务端。
 *
 * 让 IDE / 编辑器（Zed、Neovim、JetBrains 等）通过 stdin/stdout 驱动 step-code。
 * 协议规范：agentclientprotocol.com。协议字段以官方 @agentclientprotocol/sdk
 * 的形状为准，不自行发明字段名。
 *
 * 支持的方法（client → server）：
 * - initialize: 版本协商 + agentInfo / agentCapabilities
 * - authenticate: 占位（step-code 不做 ACP 层鉴权，直接 resolve）
 * - session/new: 创建 agent 会话（接受 mcpServers，见下方 MCP 边界）
 * - session/prompt: 发送任务，跑一轮 agent，流式 session/update 回传
 * - session/cancel（notification）: 取消当前 turn
 * - session/close: 关闭内存中的活动会话
 * - session/list: 列出本工作目录可恢复的持久化会话（需注入 SessionStore）
 * - session/resume: 从持久化恢复一个历史会话，不回放历史（需注入 SessionStore）
 * - session/load: 从持久化恢复会话，并把历史文本回放入 session/update（需注入 SessionStore）
 * - session/delete: 永久删除持久化会话（需注入 SessionStore）
 * - _step-code/session/fork: 从源会话分叉出可 resume 的新会话（需注入 SessionStore）
 * - session/set_config_option: 会话级切换模型（需注入 SessionStore）
 *
 * server → client：
 * - session/update（notification）: agent_message_chunk / agent_thought_chunk /
 *   tool_call / tool_call_update / usage_update
 * - session/request_permission（request）: 写/执行类工具运行前向编辑器请求一次性授权
 *
 * 从 agent 事件单向投影成 ACP update；权限只发一次性选项，
 * 客户端报错/断开一律降级为拒绝，绝不从未知响应推断持久授权。
 *
 * 已知边界（诚实声明，不声明对应 capability）：
 * - fs/read_text_file / fs/write_text_file：未实现。文件改动经 tool_call 的 content
 *   回传给编辑器渲染，step-code 不单独实现这两个方法。
 * - terminal/* 与 elicitation/*：未实现。shell 仍走本地工具路径，澄清问题通过普通回复。
 * - MCP：session/new、session/load 与 session/resume 的 mcpServers 支持 stdio/http/sse，
 *   按会话前缀连接，session/close
 *   或进程退出时断开；不支持会话创建后热挂新 server，也不支持 type:'acp' 等不稳定
 *   transport（丢弃并写 stderr）。ACP 模式不并入插件贡献的 MCP，只读 ~/.step-code/mcp.json。
 */

import type { Readable, Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { isThinkingLevelName, supportsThinkingEffort, THINKING_LEVEL_NAMES, type StepCodeConfig, type ThinkingLevelName } from '../config/config.js';
import { thinkLevelsOf, thinkStatusLabel, thinkStreamParam } from '../chat/thinkCommand.js';
import type { ChatProvider } from '../provider/types.js';
import { isSystemAuthoredUser, stored, type StoredMessage } from '../agent/message.js';
import type { LoopHooks, ToolCallRequest, Authorization } from '../agent/hooks.js';
import { isReadOnly } from '../agent/permission/mode.js';
import type { SessionStore, SessionData } from '../session/store.js';
import type { ResumeResult } from '../session/store.js';
import type { AcpRuntime } from './compose.js';
import { acpMcpServersToConfigs, acpPromptToModelContent } from './convert.js';
import type { ToolSearchRegistry } from '../tools/toolSearch.js';
import type { WireEvent } from '../agent/wirelog.js';
import type { McpToolInfo } from '../mcp/manager.js';
import { assembleGoalInject, decideGoalTurn } from '../agent/goal/drive.js';
import { GoalMode } from '../agent/goal/mode.js';
import type { GoalStore } from '../agent/goal/store.js';
import { createSubagentRunner } from '../agent/subagent/runner.js';
import { SubagentStore } from '../agent/subagent/store.js';
import { AcpWork } from './work.js';
import { directReminderRequest, focusReminderProvider } from './reminder.js';

// ─── JSON-RPC 传输（newline-delimited，server 端） ─────────────────────────

/** 等待客户端响应的 server→client 请求。 */
interface PendingRequest {
  resolve: (result: any) => void;
  reject: (error: Error) => void;
}

class InvalidParamsError extends Error {}
class MethodNotFoundError extends Error {}

const nativeMethods = new Map([
  ['rpc/initialize', 'initialize'],
  ['thread/start', 'session/new'],
  ['thread/resume', 'session/resume'],
  ['thread/read', 'session/load'],
  ['thread/list', 'session/list'],
  ['thread/configure', 'session/set_config_option'],
  ['thread/compact', '_step-code/session/compact'],
  ['thread/work', '_step-code/session/work'],
  ['turn/start', 'session/prompt'],
  ['turn/steer', '_step-code/session/steer'],
  ['turn/pauseForReload', '_step-code/session/pauseForReload'],
]);

const privateUpdates = new Set(['step_code_retry', 'step_code_activity', 'step_code_context_compacted']);

function readSystemPrompt(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidParamsError('ACP: systemPrompt must be an object');
  }
  const { mode, content } = value as Record<string, unknown>;
  if (mode !== 'append') throw new InvalidParamsError('ACP: systemPrompt mode must be append');
  if (!Array.isArray(content) || content.length === 0) {
    throw new InvalidParamsError('ACP: systemPrompt requires at least one text block');
  }
  const text = content.map((block: unknown) => {
    const part = block as { type?: unknown; text?: unknown } | null;
    if (part?.type !== 'text' || typeof part.text !== 'string') {
      throw new InvalidParamsError('ACP: systemPrompt only accepts text blocks');
    }
    return part.text;
  }).join('\n\n');
  if (!text.trim()) throw new InvalidParamsError('ACP: systemPrompt text must not be blank');
  return text;
}

/**
 * 工具白名单硬门（config enabled_tools，仅 ACP 模式）：名单非空且 name 不在名单内时
 * 返回拒绝授权；未配置或名单为空时返回 null（交后续授权流程，行为不变）。
 *
 * 层次说明（勿高估本函数的作用）：主门是 runTurn 的 allowedSet——ACP 每轮 prompt
 * 把 toolNames（白名单过滤 + deferred 白名单名补全后的集合）交给 runTurn，名单外
 * 调用在执行前就被拒（「当前 agent 不可用」），到不了 authorizeToolCall。本函数是
 * 二道门：防止未来 allowedTools 传参路径变化（如改成 live getter）时白名单被绕过。
 */
export function whitelistDeny(name: string, enabledTools: string[] | undefined): Authorization | null {
  if (enabledTools !== undefined && enabledTools.length > 0 && !enabledTools.includes(name)) {
    return { decision: 'deny', reason: `工具 ${name} 不在 enabled_tools 白名单内` };
  }
  return null;
}

/** newline-delimited JSON-RPC server，支持处理 client 请求、发通知、发请求等响应。 */
class JsonRpcServer {
  private buffer = '';
  private readonly decoder = new StringDecoder('utf8');
  private readonly pending = new Map<number, PendingRequest>();
  private reqSeq = 1;

  constructor(
    private readonly input: Readable,
    private readonly output: Writable,
    private readonly onRequest: (method: string, params: Record<string, unknown>) => Promise<unknown>,
    private readonly protocol: 'acp' | 'native',
    private readonly onNotification: (method: string, params: Record<string, unknown>) => void = () => {},
  ) {
    this.input.on('data', (chunk: Buffer) => this.onData(chunk));
    this.input.on('end', () => {
      // 连接断开：拒绝所有在途的 server→client 请求（如未应答的权限弹窗）。
      for (const [, p] of this.pending) p.reject(new Error('client disconnected'));
      this.pending.clear();
    });
  }

  private onData(chunk: Buffer): void {
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (line.length === 0) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }

      // 入站响应（对应我们发出的 request）：有 id、无 method、带 result/error。
      if (msg.method === undefined && (msg.id !== undefined && msg.id !== null)) {
        const p = this.pending.get(Number(msg.id));
        if (p !== undefined) {
          this.pending.delete(Number(msg.id));
          if (msg.error !== undefined && msg.error !== null) {
            const e = msg.error as { message?: string };
            p.reject(new Error(typeof e.message === 'string' ? e.message : 'request failed'));
          } else {
            p.resolve(msg.result);
          }
        }
        continue;
      }

      // 入站请求或通知。
      if (msg.method === undefined) continue;
      const method = String(msg.method);
      const params = (msg.params as Record<string, unknown>) ?? {};
      if (msg.id === undefined || msg.id === null) {
        this.onNotification(this.protocol === 'native' ? (method === 'turn/interrupt' ? 'session/cancel' : '') : method, params);
        continue;
      }
      const id = msg.id;
      const operation = this.protocol === 'native' ? nativeMethods.get(method) : method;
      void (operation ? this.onRequest(operation, params) : Promise.reject(new MethodNotFoundError(method)))
        .then((result) => {
          if (this.protocol === 'acp' && result && typeof result === 'object'
              && (operation === 'session/prompt' || operation === 'session/load' || operation === 'session/resume')) {
            const { sessionId: _sessionId, ...standard } = result as Record<string, unknown>;
            result = standard;
          }
          this.write({ jsonrpc: '2.0', id, result: result ?? {} });
        })
        .catch((e: Error) => this.write({
          jsonrpc: '2.0', id, error: { code: e instanceof MethodNotFoundError ? -32601 : e instanceof InvalidParamsError ? -32602 : -32603, message: e.message },
        }));
    }
  }

  /** server → client notification（无 id，不等响应）。 */
  notify(method: string, params: Record<string, unknown>): void {
    if (method === 'session/update') {
      if (this.protocol === 'native') {
        this.write({ jsonrpc: '2.0', method: 'thread/event', params });
        return;
      }
      const { sessionId, historyRole, ...update } = params;
      if (privateUpdates.has(String(update.sessionUpdate))) {
        this.write({ jsonrpc: '2.0', method: '_step-code/session/activity', params });
        return;
      }
      if (historyRole === 'user') update.sessionUpdate = 'user_message_chunk';
      if (update.sessionUpdate === 'usage_update' && typeof update.size !== 'number') return;
      if (update.sessionUpdate === 'tool_call_update' && Array.isArray(update.content)) {
        update.content = update.content.map((content) => ({ type: 'content', content }));
      }
      params = { sessionId, update };
    }
    this.write({ jsonrpc: '2.0', method, params });
  }

  /** server → client request（带 id，等客户端回 result）。用于权限请求等。 */
  request(method: string, params: Record<string, unknown>): Promise<any> {
    const id = this.reqSeq++;
    return new Promise<any>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const wireMethod = this.protocol === 'native' && method === 'session/request_permission'
        ? 'tool/requestPermission' : method;
      this.write({ jsonrpc: '2.0', id, method: wireMethod, params });
    });
  }

  private write(obj: Record<string, unknown>): void {
    this.output.write(JSON.stringify(obj) + '\n');
  }
}

// ─── Session 管理 ───────────────────────────────────────────────────────────

interface SessionMcpState {
  /** 本会话拥有的 MCP server 名及连接状态（带会话前缀，避免跨会话重名）。 */
  serverNames: string[];
  /** 这些 server 暴露的工具名（mcp__server__tool）。 */
  toolNames: string[];
}

interface AcpSession {
  goal: GoalMode;
  steering?: { turnId: string; queue: string[]; pauseRequested?: boolean };
  work?: AcpWork;
  subagentCounter?: { spawned: number };
  recoveredDanglingToolUse?: boolean;
  /** Client-supplied append for this activation. Never written to the session store. */
  systemPromptAppend?: string;
  id: string;
  cwd: string;
  messages: StoredMessage[];
  data?: SessionData;
  persistedCount: number;
  controller: AbortController | null;
  /** 会话级模型覆盖（session/set_config_option 设置）；undefined = 用服务器默认。 */
  model?: string;
  thinking?: ThinkingLevelName;
  /** 已发出 in_progress 通知的工具调用 id（保证 tool_call 先于权限请求到达）。 */
  announcedTools: Set<string>;
  /** 会话级 MCP 连接（session/new 的 mcpServers）；关闭会话时同步清理。 */
  mcp?: SessionMcpState;
  /** 会话级 tool_search 视图：启动 MCP + 本会话 MCP，避免看到别的会话动态挂的工具。 */
  toolSearch?: ToolSearchRegistry;
}

// ─── ACP Server 主逻辑 ──────────────────────────────────────────────────────

export interface AcpServerOptions {
  protocol?: 'acp' | 'native';
  config: StepCodeConfig;
  cwd: string;
  provider: ChatProvider | ((config: StepCodeConfig) => Promise<ChatProvider>);
  resolveModel?: (id?: string) => StepCodeConfig;
  modelOptions?: ReadonlyArray<{ id: string; displayName: string; isDefault: boolean } & ReturnType<typeof acpThinkingEfforts>>;
  model?: string;
  providerName?: string;
  /**
   * 会话持久化。注入后 session/list、session/resume、session/load、session/delete、
   * session/fork、session/set_config_option 的能力开启，initialize 会声明对应
   * sessionCapabilities；不注入（如测试）则这些方法报 unsupported。
   */
  store?: SessionStore;
  goalStore?: GoalStore;
  sessionStorageIsolated?: boolean;
  /**
   * ACP 运行时组合（skill 注册表 + MCP 接入）。注入后 system prompt 拼 skill 清单、
   * ToolContext 带 skills/toolSearch，模型可激活领域 skill 并经 tool_search 发现
   * MCP 工具。不注入（如协议层测试）时行为与原先一致：无 skill 清单、MCP 不可用。
   */
  runtime?: AcpRuntime;
  loadRuntime?: () => Promise<AcpRuntime>;
}

export interface AcpServerStreams {
  input: Readable;
  output: Writable;
}

const ACP_PROTOCOL_VERSION = 1;
const AGENT_NAME = 'step-code';
const AGENT_VERSION = '1.0.0';

export async function startAcpServer(
  options: AcpServerOptions,
  streams?: AcpServerStreams,
): Promise<void> {
  const opts = { ...options };
  const protocol = opts.protocol ?? 'acp';
  let runtimeReady: Promise<AcpRuntime> | undefined;
  const ensureRuntime = async () => {
    if (opts.runtime || !opts.loadRuntime) return;
    opts.runtime = await (runtimeReady ??= opts.loadRuntime());
  };
  const sessions = new Map<string, AcpSession>();
  const input = streams?.input ?? process.stdin;
  const output = streams?.output ?? process.stdout;
  const hasStore = opts.store !== undefined;
  const sessionSetups = new Map<string, Promise<Record<string, unknown>>>();
  const setupSession = (key: string, params: Record<string, unknown>, setup: () => Promise<Record<string, unknown>>) => {
    const task = Promise.resolve().then(async () => {
      if (Array.isArray(params.mcpServers) && params.mcpServers.length > 0) await ensureRuntime();
      return setup();
    });
    sessionSetups.set(key, task);
    return task.finally(() => sessionSetups.delete(key));
  };

  const server = new JsonRpcServer(
    input,
    output,
    async (method, params) => {
      const sessionId = String(params.sessionId ?? '');
      if (sessionId && sessionSetups.has(sessionId)) {
        throw new Error(`ACP: session '${sessionId}' is being restored`);
      }
      switch (method) {
        case 'initialize': {
          const info = handleInitialize(params, hasStore, opts);
          return protocol === 'native' ? { ...info, protocol: 'step-code-rpc' } : info;
        }
        case 'authenticate':
          return {};
        case 'session/new':
          return setupSession(randomUUID(), params, () => handleSessionNew(params, sessions, opts));
        case 'session/prompt':
          return await handleSessionPrompt(params, sessions, server, opts, ensureRuntime);
        case '_step-code/session/steer': {
          const steering = sessions.get(sessionId)?.steering;
          if (!steering || steering.turnId !== params.turnId) {
            throw new InvalidParamsError('ACP: the requested turn is no longer accepting guidance');
          }
          if (typeof params.text !== 'string' || !params.text.trim()) {
            throw new InvalidParamsError('ACP: guidance requires text');
          }
          steering.queue.push(params.text);
          return {};
        }
        case '_step-code/session/compact':
          return await handleCompact(sessions.get(sessionId), opts);
        case '_step-code/session/pauseForReload': {
          const turn = sessions.get(sessionId)?.steering;
          if (!turn || turn.turnId !== params.turnId) return { accepted: false };
          turn.pauseRequested = true;
          return { accepted: true };
        }
        case '_step-code/session/work': {
          const session = sessions.get(sessionId);
          if (!session || !opts.store) throw new InvalidParamsError('ACP: work requires a persisted session');
          if (session.controller && !session.work) return { running: false };
          protectInterruptedGoal(session);
          const work = session.work ??= openWork(session, opts);
          const status = work.status(session.controller !== null);
          const goal = session.goal.get();
          const pendingId = status.pendingId ?? (!session.controller && !status.running && goal?.status === 'active'
            ? `goal:${goal.id}` : undefined);
          return { ...status, pendingId };
        }
        case 'session/close':
          return await handleSessionClose(params, sessions, opts);
        case 'session/list':
          return handleSessionList(params, opts);
        case 'session/resume':
          return setupSession(sessionId, params, () => handleSessionResume(params, sessions, opts));
        case 'session/load':
          return setupSession(sessionId, params, () => handleSessionLoad(params, sessions, opts, server));
        case 'session/delete':
          return await handleSessionDelete(params, sessions, opts);
        case '_step-code/session/fork':
          return await handleSessionFork(params, sessions, opts);
        case 'session/set_config_option':
          return handleSetConfigOption(params, sessions, opts);
        default:
          throw new MethodNotFoundError(`Unsupported method '${method}'`);
      }
    },
    protocol,
    (method, params) => {
      // 通知：session/cancel 无 id。
      if (method === 'session/cancel') {
        const sessionId = String(params.sessionId ?? '');
        const session = sessions.get(sessionId);
        if (session !== undefined && session.controller !== null) {
          session.controller.abort();
          session.steering = undefined;
          try {
            if (session.goal.get()?.status === 'active') session.goal.update('paused');
          } catch (error) {
            notifyPromptError(server, sessionId, String(error));
          }
        }
      }
    },
  );

  process.stderr.write(`[${protocol === 'native' ? 'step-code-rpc' : 'acp'}] server started, protocol v${ACP_PROTOCOL_VERSION}\n`);

  return new Promise<void>((resolve) => {
    input.on('end', () => {
      process.stderr.write('[acp] stdin closed, shutting down\n');
      for (const [, session] of sessions) {
        session.controller?.abort();
      }
      // MCP server 是本进程拉起的 stdio 子进程：先断开连接（kill 子进程）再 resolve，
      // 否则进程退出时子进程成孤儿。会话级 MCP 也要先于进程级 runtime 关闭。
      void (async () => {
        await Promise.allSettled(sessionSetups.values());
        await runtimeReady?.catch(() => undefined);
        for (const [, session] of sessions) {
          session.work?.close();
          await closeSessionMcp(opts.runtime, session.mcp);
        }
        await (opts.runtime?.close() ?? Promise.resolve());
      })().finally(() => resolve());
    });
  });
}

// ─── 方法处理器 ─────────────────────────────────────────────────────────────

function handleInitialize(
  params: Record<string, unknown>,
  hasStore: boolean,
  opts: AcpServerOptions,
): Record<string, unknown> {
  // 版本协商：当前只实现 v1。客户端报更高版本时回落到 1（不假装支持未来 major）。
  const clientVersion = typeof params.protocolVersion === 'number' ? params.protocolVersion : ACP_PROTOCOL_VERSION;
  if (clientVersion !== ACP_PROTOCOL_VERSION) {
    process.stderr.write(`[acp] client requested protocol v${clientVersion}, falling back to v${ACP_PROTOCOL_VERSION}\n`);
  }

  const sessionCapabilities: Record<string, unknown> = { close: {}, systemPrompt: {} };
  if (hasStore) {
    sessionCapabilities.list = {};
    sessionCapabilities.resume = {};
    sessionCapabilities.delete = {};
  }

  // ACP changes only the model id on the existing provider instance.
  const currentModel = opts.model ?? opts.config.model;
  const models = new Map<string, string>();
  if (currentModel) models.set(currentModel, currentModel);
  for (const [alias, entry] of Object.entries(opts.config.models ?? {})) {
    if (entry.provider || entry.baseUrl || entry.apiKey || entry.apiKeyEnv) continue;
    models.set(entry.model ?? alias, entry.displayName ?? alias);
  }

  return {
    protocolVersion: ACP_PROTOCOL_VERSION,
    agentInfo: { name: AGENT_NAME, title: 'Step Code', version: AGENT_VERSION },
    agentCapabilities: {
      loadSession: hasStore,
      _meta: {
        ...(opts.protocol === 'native' ? {
          stepCodeSteer: true,
          stepCodeCompact: true,
          stepCodePauseForReload: true,
          ...(hasStore ? { stepCodeWork: true, stepCodeScheduledExecution: true } : {}),
        } : {
          'step-code/steer': true,
          'step-code/compact': true,
          'step-code/pauseForReload': true,
          'step-code/activity': true,
          ...(hasStore ? { 'step-code/work': true, 'step-code/fork': true } : {}),
        }),
        ...(hasStore ? { stepCodeDurableSessions: true, stepCodeHistoryRoles: true } : {}),
        ...(opts.sessionStorageIsolated ? { stepCodeIsolatedSessionStorage: true } : {}),
        stepCodeModels: opts.modelOptions ?? [...models].map(([id, displayName]) => ({ id, displayName, isDefault: id === currentModel })),
      },
      // MCP 在会话创建或恢复时连接；创建后的活动会话不支持热挂。
      mcpCapabilities: opts.runtime || opts.loadRuntime ? { http: true, sse: true } : {},
      // 图片输入：模型多为多模态；实际可用性取决于当前 provider/model 是否支持视觉。
      promptCapabilities: { image: true, audio: false, embeddedContext: true },
      sessionCapabilities,
    },
    authMethods: [],
  };
}

export function acpThinkingEfforts(config: StepCodeConfig): {
  supportedEfforts: readonly ThinkingLevelName[];
  defaultEffort: string;
} {
  return supportsThinkingEffort(config)
    ? { supportedEfforts: THINKING_LEVEL_NAMES, defaultEffort: thinkStatusLabel(undefined, config.thinking) ?? 'none' }
    : { supportedEfforts: [], defaultEffort: 'none' };
}

function sessionConfigOptions(session: AcpSession, opts: AcpServerOptions): Array<Record<string, unknown>> {
  const model = session.model ?? opts.model ?? opts.config.model;
  const models = (opts.modelOptions ?? []).map(({ id, displayName }) => ({ value: id, name: displayName }));
  if (!models.some(({ value }) => value === model)) models.push({ value: model, name: model });
  const options: Array<Record<string, unknown>> = [{
    id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: models,
  }];
  const thinking = acpThinkingEfforts(opts.resolveModel?.(model) ?? opts.config);
  if (thinking.supportedEfforts.length) {
    options.push({
      id: 'thought_level', name: 'Reasoning effort', category: 'thought_level', type: 'select',
      currentValue: session.thinking ?? thinking.defaultEffort,
      options: [{ value: 'none', name: 'Default' }, ...thinking.supportedEfforts.map((value) => ({ value, name: value }))],
    });
  }
  return options;
}

/** 注册一个 MCP 工具到全局动态工具表（tool_search 命中后即可执行）。 */
async function registerMcpTool(manager: AcpRuntime['manager'], tool: McpToolInfo): Promise<boolean> {
  const { registerDynamicTool, isToolRegistered } = await import('../tools/index.js');
  const { mcpInputSchemaToZod } = await import('../mcp/manager.js');
  if (isToolRegistered(tool.qualifiedName)) return false;
  registerDynamicTool({
    name: tool.qualifiedName,
    description: tool.description,
    schema: mcpInputSchemaToZod(tool.inputSchema),
    execute: async (input) => {
      const r = await manager.callTool(tool.qualifiedName, input as Record<string, unknown>);
      return { content: r.content, isError: r.isError, images: r.images };
    },
  });
  return true;
}

/**
 * 连接 ACP `session/new` 传入的 mcpServers。server 名带会话前缀，避免跨会话重名；
 * 连接失败由 McpManager 记录；配置冲突或工具注册失败时清理已建立的会话连接。
 */
async function connectSessionMcp(
  runtime: AcpRuntime | undefined,
  sessionId: string,
  servers: unknown,
): Promise<SessionMcpState> {
  const state: SessionMcpState = { serverNames: [], toolNames: [] };
  if (runtime === undefined) return state;

  const { configs, dropped } = acpMcpServersToConfigs(servers);
  for (const d of dropped) {
    process.stderr.write(`[acp] dropping unsupported MCP server: ${d.name || '(unnamed)'} (${d.type})\n`);
  }

  try {
    for (const [name, config] of Object.entries(configs)) {
      const scoped = `acp-${sessionId}-${name}`;
      // A caller's scoped name must never replace a startup connection.
      if (runtime.manager.statuses().some((entry) => entry.name === scoped)) {
        throw new Error('ACP: session MCP server name is already in use');
      }
      state.serverNames.push(scoped);
      const ok = await runtime.manager.connect(scoped, config);
      if (!ok) continue;
      for (const tool of runtime.manager.toolsOf(scoped)) {
        // Deferred startup tools reserve their names even before tool_search loads them.
        if (runtime.startupToolNames.includes(tool.qualifiedName)) continue;
        if (await registerMcpTool(runtime.manager, tool)) state.toolNames.push(tool.qualifiedName);
      }
    }
  } catch (error) {
    await closeSessionMcp(runtime, state);
    throw error;
  }
  return state;
}

/** 关闭会话级 MCP：先注销动态工具，再断开 server。 */
async function closeSessionMcp(
  runtime: AcpRuntime | undefined,
  state: SessionMcpState | undefined,
): Promise<void> {
  if (runtime === undefined || state === undefined) return;
  const { unregisterDynamicTool } = await import('../tools/index.js');
  for (const toolName of state.toolNames) unregisterDynamicTool(toolName);
  for (const serverName of state.serverNames) await runtime.manager.closeServer(serverName);
  state.serverNames = [];
  state.toolNames = [];
}

/** 会话级 tool_search 视图：启动 MCP + 本会话 MCP，避免看到别的会话动态挂的工具。 */
function buildSessionToolSearch(
  runtime: AcpRuntime | undefined,
  mcp: SessionMcpState | undefined,
): ToolSearchRegistry | undefined {
  if (runtime === undefined) return undefined;
  const deferred = [...runtime.toolSearch.deferred];
  for (const name of mcp?.toolNames ?? []) {
    const found = runtime.manager.find(name);
    if (found !== undefined) {
      deferred.push({
        name: found.info.qualifiedName,
        description: found.info.description,
        inputSchema: found.info.inputSchema,
      });
    }
  }
  return {
    deferred,
    load: (names) => runtime.toolSearch.load(names),
  };
}

/** 把 resume 产物激活为内存会话（不写盘、不回放历史）。 */
function activateGoal(sessionId: string, goals?: GoalStore): GoalMode {
  const goal = new GoalMode();
  if (!goals) return goal;
  let previous = goals.listBySession(sessionId)
    .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)[0];
  if (previous?.completed !== true) goal.restore(previous);
  goal.setOnChange(({ type, goal: snapshot }) => {
    if (type === 'created' && previous && !previous.completed && previous.id !== snapshot.id) {
      if (!goals.save({ ...previous, completed: true }, previous.updatedAt)) {
        goal.restore(goals.load(previous.id));
        throw new Error('Goal changed in another session');
      }
    }
    const record = { ...snapshot, lastSessionId: sessionId, completed: type === 'completed' };
    if (!goals.save(record, previous?.id === record.id ? previous.updatedAt : undefined)) {
      const current = goals.load(record.id);
      goal.restore(current?.completed ? null : current);
      throw new Error('Goal changed in another session');
    }
    previous = goals.load(record.id) ?? record;
    goal.touchUpdatedAt(previous.updatedAt);
  });
  return goal;
}

async function activateSession(
  resumed: ResumeResult,
  sessions: Map<string, AcpSession>,
  runtime: AcpRuntime | undefined,
  servers: unknown,
  systemPromptAppend: string | undefined,
  goalStore?: GoalStore,
): Promise<AcpSession> {
  const previous = sessions.get(resumed.session.id);
  if (previous?.controller) throw new Error(`ACP: session '${previous.id}' has an in-flight prompt`);
  // An omitted list preserves an existing connection; an explicit [] removes only this session's MCP.
  let mcp = previous?.mcp;
  if (servers !== undefined || previous === undefined) {
    await closeSessionMcp(runtime, previous?.mcp);
    if (previous) previous.toolSearch = buildSessionToolSearch(runtime, undefined);
    mcp = await connectSessionMcp(runtime, resumed.session.id, servers);
  }
  const session: AcpSession = {
    goal: previous?.goal ?? activateGoal(resumed.session.id, goalStore),
    work: previous?.work,
    subagentCounter: previous?.subagentCounter,
    recoveredDanglingToolUse: previous?.recoveredDanglingToolUse ?? resumed.closedDanglingToolUse,
    id: resumed.session.id,
    cwd: resumed.session.cwd,
    messages: resumed.session.messages,
    data: resumed.session,
    persistedCount: resumed.session.messages.length - (resumed.closedDanglingToolUse ? 1 : 0),
    controller: null,
    model: resumed.session.model,
    systemPromptAppend,
    announcedTools: new Set(),
    mcp,
    toolSearch: buildSessionToolSearch(runtime, mcp),
  };
  sessions.set(session.id, session);
  return session;
}

/** session/load 的历史回放：只回放 user/assistant 文本，工具调用走 tool_call 事件不重放。 */
function replayHistory(server: JsonRpcServer, session: AcpSession): void {
  for (const m of session.messages) {
    if (m.message.role !== 'user' && m.message.role !== 'assistant') continue;
    if (m.message.role === 'user' && isSystemAuthoredUser(m.origin)) continue;
    const historyRole = m.message.role;
    const content = m.message.content;
    if (typeof content === 'string') {
      if (content.length > 0) {
        server.notify('session/update', {
          sessionId: session.id,
          sessionUpdate: 'agent_message_chunk',
          historyRole,
          content: { type: 'text', text: content },
        });
      }
      continue;
    }
    if (Array.isArray(content)) {
      for (const block of content) {
        if (typeof block === 'object' && block !== null && block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
          server.notify('session/update', {
            sessionId: session.id,
            sessionUpdate: 'agent_message_chunk',
            historyRole,
            content: { type: 'text', text: block.text },
          });
        }
      }
    }
  }
}

async function handleSessionNew(
  params: Record<string, unknown>,
  sessions: Map<string, AcpSession>,
  opts: AcpServerOptions,
): Promise<Record<string, unknown>> {
  const systemPromptAppend = readSystemPrompt(params.systemPrompt);
  const cwd = typeof params.cwd === 'string' && params.cwd.length > 0 ? params.cwd : process.cwd();
  const sessionId = randomUUID();
  const mcp = await connectSessionMcp(opts.runtime, sessionId, params.mcpServers);
  let data: SessionData | undefined;
  try {
    if (opts.store !== undefined) {
      data = opts.store.create(cwd, opts.model ?? opts.config.model ?? '');
      data.id = sessionId;
      opts.store.save(data);
    }
  } catch (error) {
    await closeSessionMcp(opts.runtime, mcp);
    throw error;
  }
  const session: AcpSession = {
    goal: activateGoal(sessionId, opts.goalStore),
    id: sessionId,
    cwd,
    systemPromptAppend,
    messages: data?.messages ?? [],
    data,
    persistedCount: 0,
    controller: null,
    announcedTools: new Set(),
    mcp,
    toolSearch: buildSessionToolSearch(opts.runtime, mcp),
  };
  sessions.set(sessionId, session);
  process.stderr.write(`[acp] session/new: ${sessionId} (cwd=${cwd}, mcpServers=${mcp.serverNames.length})\n`);
  return { sessionId, configOptions: sessionConfigOptions(sessions.get(sessionId)!, opts) };
}

async function handleSessionClose(
  params: Record<string, unknown>,
  sessions: Map<string, AcpSession>,
  opts: AcpServerOptions,
): Promise<Record<string, unknown>> {
  const sessionId = String(params.sessionId ?? '');
  const session = sessions.get(sessionId);
  if (session !== undefined) {
    if (session.controller !== null) throw new Error(`ACP: session '${sessionId}' has an in-flight prompt`);
    session.work?.close();
    await closeSessionMcp(opts.runtime, session.mcp);
    sessions.delete(sessionId);
  }
  return {};
}

function handleSessionList(
  params: Record<string, unknown>,
  opts: AcpServerOptions,
): Record<string, unknown> {
  if (opts.store === undefined) throw new Error('ACP: session/list not supported (no persistence store)');
  const cwd = typeof params.cwd === 'string' && params.cwd.length > 0 ? params.cwd : opts.cwd;
  const limit = typeof params.limit === 'number' ? params.limit : 50;
  const cursor = typeof params.cursor === 'string' ? params.cursor : undefined;
  const page = opts.store.listPaginated(cwd, limit, cursor);
  // 只暴露主会话：过滤掉子 agent 会话（depth/agentType/owner 标记）。
  const sessions = page.items
    .filter((m) => m.depth === undefined && m.agentType === undefined && m.parentId === undefined)
    .map((m) => ({
      sessionId: m.id,
      cwd: m.cwd,
      title: m.name ?? m.title ?? '',
      messageCount: m.messageCount,
      updatedAt: m.updatedAt,
    }));
  return { sessions, nextCursor: page.nextCursor };
}

async function handleSessionResume(
  params: Record<string, unknown>,
  sessions: Map<string, AcpSession>,
  opts: AcpServerOptions,
): Promise<Record<string, unknown>> {
  const systemPromptAppend = readSystemPrompt(params.systemPrompt);
  if (opts.store === undefined) throw new Error('ACP: session/resume not supported (no persistence store)');
  const sessionId = String(params.sessionId ?? '');
  const cwd = typeof params.cwd === 'string' && params.cwd.length > 0 ? params.cwd : opts.cwd;
  const resumed = opts.store.resume(cwd, sessionId);
  if (resumed === null) throw new Error(`ACP: no such session '${sessionId}' in cwd '${cwd}'`);
  // resume() 已重放尾段、闭合悬空 tool_use；载入为活动会话，模型沿用会话持久值。
  await activateSession(resumed, sessions, opts.runtime, params.mcpServers, systemPromptAppend, opts.goalStore);
  process.stderr.write(`[acp] session/resume: ${sessionId} (${resumed.session.messages.length} messages)\n`);
  return { sessionId, configOptions: sessionConfigOptions(sessions.get(sessionId)!, opts) };
}

/** session/load：恢复磁盘会话，并在响应前把历史文本以 session/update 回放给客户端。 */
async function handleSessionLoad(
  params: Record<string, unknown>,
  sessions: Map<string, AcpSession>,
  opts: AcpServerOptions,
  server: JsonRpcServer,
): Promise<Record<string, unknown>> {
  const systemPromptAppend = readSystemPrompt(params.systemPrompt);
  if (opts.store === undefined) throw new Error('ACP: session/load not supported (no persistence store)');
  const sessionId = String(params.sessionId ?? '');
  const cwd = typeof params.cwd === 'string' && params.cwd.length > 0 ? params.cwd : opts.cwd;
  const resumed = opts.store.resume(cwd, sessionId);
  if (resumed === null) throw new Error(`ACP: no such session '${sessionId}' in cwd '${cwd}'`);
  const session = await activateSession(resumed, sessions, opts.runtime, params.mcpServers, systemPromptAppend, opts.goalStore);
  replayHistory(server, session);
  process.stderr.write(`[acp] session/load: ${sessionId} (${session.messages.length} messages)\n`);
  return { sessionId, configOptions: sessionConfigOptions(sessions.get(sessionId)!, opts) };
}

/** session/delete：永久删除持久化会话；若会话在内存活动中止之并清理会话级 MCP。 */
async function handleSessionDelete(
  params: Record<string, unknown>,
  sessions: Map<string, AcpSession>,
  opts: AcpServerOptions,
): Promise<Record<string, unknown>> {
  if (opts.store === undefined) throw new Error('ACP: session/delete not supported (no persistence store)');
  const sessionId = String(params.sessionId ?? '');
  const cwd = typeof params.cwd === 'string' && params.cwd.length > 0 ? params.cwd : opts.cwd;
  const active = sessions.get(sessionId);
  // 等调用方先 cancel 并等 prompt 结束，避免 finally 在删除后重建快照。
  if (active?.controller) throw new Error(`ACP: session '${sessionId}' has an in-flight prompt`);
  if (active?.work?.status(true).running) throw new Error('ACP: session has running background work');
  if (!opts.store.delete(cwd, sessionId)) {
    throw new Error(`ACP: no such session '${sessionId}' in cwd '${cwd}'`);
  }
  if (active !== undefined) {
    active.work?.close();
    await closeSessionMcp(opts.runtime, active.mcp);
    sessions.delete(sessionId);
  }
  return {};
}

/**
 * session/fork：从源会话分叉。复制消息与事件日志，保证分叉会话可被 resume
 * （快照 + wire 检查点齐全）；忽略请求带的 mcpServers/additionalDirectories。
 */
async function handleSessionFork(
  params: Record<string, unknown>,
  sessions: Map<string, AcpSession>,
  opts: AcpServerOptions,
): Promise<Record<string, unknown>> {
  const systemPromptAppend = readSystemPrompt(params.systemPrompt);
  if (opts.store === undefined) throw new Error('ACP: session/fork not supported (no persistence store)');
  const sourceId = String(params.sessionId ?? '');
  const cwd = typeof params.cwd === 'string' && params.cwd.length > 0 ? params.cwd : opts.cwd;
  const resumed = opts.store.resume(cwd, sourceId);
  if (resumed === null) throw new Error(`ACP: no such session '${sourceId}' in cwd '${cwd}'`);

  const forked = opts.store.create(resumed.session.cwd, resumed.session.model, resumed.session.mode);
  forked.messages = [...resumed.session.messages];
  forked.forkedFrom = sourceId;
  forked.title = resumed.session.title;
  forked.preview = resumed.session.preview;
  forked.planMode = resumed.session.planMode;
  forked.thinkOverride = resumed.session.thinkOverride;

  // 事件日志是 resume 的事实源：复制源事件（去掉 metadata，appendWire 会为新会话补元数据）。
  // 源没有事件日志时（极端旧快照）退化为把消息补成 context.append_message，避免分叉后 resume 变空会话。
  const sourceEvents = opts.store.loadWire(cwd, sourceId).filter((e) => e.type !== 'metadata');
  const events: WireEvent[] = sourceEvents.length > 0
    ? sourceEvents
    : forked.messages.map((m) => ({ type: 'context.append_message', ts: new Date().toISOString(), message: m }));
  if (events.length > 0) opts.store.appendWire(cwd, forked.id, events);
  opts.store.save(forked);

  sessions.set(forked.id, {
    goal: activateGoal(forked.id, opts.goalStore),
    id: forked.id,
    cwd: forked.cwd,
    messages: forked.messages,
    data: forked,
    persistedCount: forked.messages.length,
    controller: null,
    model: forked.model,
    systemPromptAppend,
    announcedTools: new Set(),
    mcp: { serverNames: [], toolNames: [] },
    toolSearch: buildSessionToolSearch(opts.runtime, undefined),
  });
  process.stderr.write(`[acp] session/fork: ${sourceId} -> ${forked.id}\n`);
  return { sessionId: forked.id, configOptions: sessionConfigOptions(sessions.get(forked.id)!, opts) };
}

function handleSetConfigOption(
  params: Record<string, unknown>,
  sessions: Map<string, AcpSession>,
  opts: AcpServerOptions,
): Record<string, unknown> {
  const sessionId = String(params.sessionId ?? '');
  const session = sessions.get(sessionId);
  if (session === undefined) throw new Error(`ACP: unknown session '${sessionId}'`);
  const optionId = String(params.configId ?? params.id ?? params.optionId ?? '');
  const rawValue = params.value;
  if (optionId === 'model') {
    // 兼容裸 model id 字符串与 JSON 序列化的 [provider, model] 二元数组。
    let model: string | undefined;
    if (typeof rawValue === 'string') {
      model = rawValue;
      if (rawValue.startsWith('[')) {
        try {
          const arr = JSON.parse(rawValue);
          if (Array.isArray(arr) && typeof arr[arr.length - 1] === 'string') model = arr[arr.length - 1];
        } catch {
          // 非 JSON 数组就按裸字符串处理。
        }
      }
    }
    if (model === undefined) throw new Error('ACP: model option requires a string value');
    if (model !== (session.model ?? opts.model ?? opts.config.model)) session.thinking = undefined;
    session.model = model;
    return { configOptions: sessionConfigOptions(session, opts) };
  }
  if (optionId === 'thought_level') {
    const config = opts.resolveModel?.(session.model) ?? opts.config;
    if (!supportsThinkingEffort(config) || (rawValue !== 'none' && !isThinkingLevelName(rawValue))) {
      throw new Error('ACP: unsupported reasoning effort for this model');
    }
    session.thinking = rawValue === 'none' ? undefined : rawValue;
    return { configOptions: sessionConfigOptions(session, opts) };
  }
  throw new Error(`ACP: unsupported config option '${optionId}'`);
}

function openWork(session: AcpSession, opts: AcpServerOptions): AcpWork {
  const store = opts.store!;
  return new AcpWork(store.tasksDirFor(session.cwd, session.id), session.id, opts.config.background?.bashTaskTimeoutS ?? 600,
    store.resume(session.cwd, session.id)?.deliveredNotifications ?? new Set(), session.messages);
}

function protectInterruptedGoal(session: AcpSession): void {
  if (!session.recoveredDanglingToolUse) return;
  if (session.goal.get()?.status === 'active') {
    session.goal.update('blocked', '上次进程在工具执行期间退出，请先核对工作区和外部操作结果');
  }
  session.recoveredDanglingToolUse = false;
}

async function handleCompact(session: AcpSession | undefined, opts: AcpServerOptions): Promise<Record<string, unknown>> {
  if (!session || session.controller) throw new InvalidParamsError('ACP: compaction requires an idle session');
  const controller = new AbortController();
  session.controller = controller;
  try {
    const { fullCompact, estimateTokens } = await import('../agent/compaction/compact.js');
    const selected = session.model ?? opts.model ?? opts.config.model;
    const config = opts.resolveModel?.(selected) ?? opts.config;
    const provider = typeof opts.provider === 'function' ? await opts.provider(config) : opts.provider;
    const messages = await fullCompact(provider, session.messages, 6, undefined, opts.resolveModel ? config.model : selected,
      undefined, controller.signal, config.compaction.preserveThinking);
    if (messages === session.messages || controller.signal.aborted) return { compacted: false, usage: null };
    opts.store?.appendWire(session.cwd, session.id, [{
      type: 'context.apply_compaction', ts: new Date().toISOString(), messages,
    }]);
    session.messages = messages;
    session.persistedCount = messages.length;
    if (session.data) session.data.messages = messages;
    return { compacted: true, usage: { usedTokens: estimateTokens(messages), contextWindow: config.maxContextSize } };
  } finally {
    session.controller = null;
  }
}

async function handleSessionPrompt(
  params: Record<string, unknown>,
  sessions: Map<string, AcpSession>,
  server: JsonRpcServer,
  opts: AcpServerOptions,
  ensureRuntime: () => Promise<void>,
): Promise<Record<string, unknown>> {
  const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
  const found = sessions.get(sessionId);
  if (found === undefined) throw new Error(`ACP: unknown session '${sessionId}'`);
  const session: AcpSession = found;
  if (session.controller !== null) throw new Error(`ACP: session '${sessionId}' already has an in-flight prompt`);
  protectInterruptedGoal(session);
  const meta = params._meta as {
    stepCodeTurnId?: unknown; stepCodeHostWork?: unknown; stepCodeWakeId?: unknown; stepCodeScheduledExecution?: unknown;
  } | undefined;
  const scheduled = meta?.stepCodeScheduledExecution === true;
  if (scheduled && (!opts.store || meta?.stepCodeHostWork || meta?.stepCodeWakeId !== undefined)) {
    throw new InvalidParamsError('Scheduled execution requires a stored session and host-managed scheduling');
  }
  const blockedBySchedule = (name: string) => scheduled
    && (name.startsWith('cron_') || name === 'create_goal' || name === 'update_goal');
  if (opts.store && meta?.stepCodeHostWork === true) session.work ??= openWork(session, opts);
  const work = session.work;
  const goal = session.goal.get();
  const resumingGoal = goal?.status === 'active' && meta?.stepCodeWakeId === `goal:${goal.id}`;
  const wake = resumingGoal
    ? stored({ role: 'user', content: assembleGoalInject(session.goal, session.goal.continuationPrompt(), [])! },
      { kind: 'injection', startsPromptTurn: true })
    : typeof meta?.stepCodeWakeId === 'string' ? work?.message(meta.stepCodeWakeId) : undefined;
  if (meta?.stepCodeWakeId !== undefined && !wake) throw new InvalidParamsError('ACP: work is no longer pending');

  // 提取 prompt：text 累积为正文，image 转 Anthropic base64 图片块，resource/resource_link
  // 降级为嵌入文本（embeddedContext）。丢弃的块写 stderr，不静默当成文本。
  const promptBlocks = Array.isArray(params.prompt) ? params.prompt : [];
  const { text: promptText, images: imageBlocks } = acpPromptToModelContent(promptBlocks, (message, details) => {
    process.stderr.write(`[acp] ${message}${details === undefined ? '' : ` ${JSON.stringify(details)}`}\n`);
  });
  if (!wake && promptText.trim().length === 0 && imageBlocks.length === 0) {
    throw new Error('ACP: prompt must contain at least one text or image block');
  }

  const userContent: string | any[] = imageBlocks.length > 0
    ? [...(promptText.length > 0 ? [{ type: 'text', text: promptText }] : []), ...imageBlocks]
    : promptText;
  const controller = new AbortController();
  session.controller = controller;
  const steeringQueue: string[] = [];
  if (typeof meta?.stepCodeTurnId === 'string') {
    session.steering = { turnId: meta.stepCodeTurnId, queue: steeringQueue };
  }
  const selectedModel = session.model ?? opts.model ?? opts.config.model;
  const config = opts.resolveModel?.(selectedModel) ?? opts.config;
  const thinking = thinkStreamParam(session.thinking, thinkLevelsOf(config.thinking));
  let provider: ChatProvider;
  try {
    provider = typeof opts.provider === 'function' ? await opts.provider(config) : opts.provider;
    if (!controller.signal.aborted) await ensureRuntime();
  } catch (error) {
    session.steering = undefined;
    session.controller = null;
    throw error;
  }
  if (controller.signal.aborted) {
    session.steering = undefined;
    session.controller = null;
    return { sessionId, stopReason: 'cancelled' };
  }
  let persistedCount = session.persistedCount;
  let storageError: unknown;
  const writeWire = (events: WireEvent[]): void => {
    if (opts.store === undefined) return;
    if (storageError !== undefined) throw storageError;
    try { opts.store.appendWire(session.cwd, session.id, events); }
    catch (error) { storageError = error; controller.abort(); throw error; }
  };
  const flushMessages = (): void => {
    if (storageError !== undefined) throw storageError;
    if (session.messages.length > persistedCount) {
      writeWire(session.messages.slice(persistedCount).map((message) => ({
        type: 'context.append_message', ts: message.ts, message,
      })));
      persistedCount = session.messages.length;
      session.persistedCount = persistedCount;
    }
  };
  const userMessage = wake ?? stored({ role: 'user', content: userContent }, { kind: 'user' });
  session.messages.push(userMessage);
  try {
    flushMessages();
    if (wake && !resumingGoal && typeof meta?.stepCodeWakeId === 'string') work?.accept(meta.stepCodeWakeId);
  } catch (error) {
    if (storageError !== undefined) session.messages.pop();
    session.steering = undefined;
    session.controller = null;
    throw error;
  }

  try {
  const [{ runAgent }, { buildSystemPrompt }, { allToolNames }] = await Promise.all([
    import('../agent/loop.js'),
    import('../agent/systemPrompt.js'),
    import('../tools/index.js'),
    opts.runtime?.prepareForPrompt(),
  ]);
  if (opts.runtime) session.toolSearch = buildSessionToolSearch(opts.runtime, session.mcp);

  // 工具白名单（config enabled_tools，仅 ACP 模式）：非空时收窄 agent 工具面。
  // 两层生效：toolNames 过滤决定每轮可见清单（名单外工具模型看不到）；
  // authorizeToolCall 里的 whitelistDeny 在执行前硬拒名单外调用。供嵌入式驱动方
  // （如 HearSight 问答 agent）用。注意 MCP 工具是 deferred 机制，名单需含
  // tool_search，模型才能发现并加载它们；已加载的 MCP 工具也建议显式列名
  // （mcp__server__tool），否则下一轮过滤会把它移出可见清单。未配置时行为不变。
  const enabledTools = opts.config.enabledTools;
  const whitelist = enabledTools !== undefined && enabledTools.length > 0 ? enabledTools : null;
  // 动态 MCP 工具按会话过滤：只放行启动装配 + 本会话接入的工具，避免看到/调用别的会话
  // 动态挂的 MCP。未配置白名单时这条过滤是唯一防线；配了白名单时名单优先。
  const startupToolNames = new Set(opts.runtime?.startupToolNames ?? []);
  const sessionToolNames = new Set(session.mcp?.toolNames ?? []);
  const visibleTools = allToolNames().filter((n) => !n.startsWith('mcp__') || startupToolNames.has(n) || sessionToolNames.has(n));
  const toolNames = whitelist !== null ? visibleTools.filter((n) => whitelist.includes(n)) : visibleTools;
  if (whitelist !== null) {
    // 白名单显式列了 MCP 工具名，但 MCP 工具走 deferred：tool_search 命中前不在
    // allToolNames() 里，会被上面的过滤丢掉，而 runTurn 的 allowedSet 由本名单生成，
    // 于是模型加载后调用仍被拒（「当前 agent 不可用」）。把名单里尚未注册的名字补进
    // 可见集：模型经 tool_search 加载后即可调用；未经加载就调用则走 executeTool 的
    // UNKNOWN_TOOL 正常错误路径，由模型自行重试。非 MCP 工具名一律按名单补入。
    const listed = new Set(toolNames);
    for (const n of whitelist) {
      if (listed.has(n)) continue;
      if (!n.startsWith('mcp__') || startupToolNames.has(n) || sessionToolNames.has(n)) toolNames.push(n);
    }
  }
  const allowedTools = toolNames.filter((name) =>
    name !== 'ask_user' && !blockedBySchedule(name) && (name !== 'create_goal' || toolNames.includes('update_goal')));
  const nativeScheduleInstructions = work && allowedTools.includes('cron_create')
    ? '\n\n# 当前会话的定时任务\n'
      + '此会话已启用原生定时，到点会自动唤起当前会话。用户用自然语言安排提醒、一次性定时或周期任务时，直接调用 cron_create。'
      + '用工具回执确认任务 ID 和下次触发时间。以当前轮的能力为准，历史消息里的「不支持定时」可能来自旧版本。'
      + '只有用户明确要求创建操作系统计划任务时，才使用 Windows 任务计划程序、cron 等系统调度。'
    : '';
  const system = buildSystemPrompt(session.cwd, { pureMode: true, interactiveQuestions: false })
    + (opts.runtime?.skillSection ?? '')
    + (session.systemPromptAppend ? '\n\n' + session.systemPromptAppend : '')
    + nativeScheduleInstructions;

  // 工具授权：只读放行；写/执行类向编辑器发一次性权限请求。
  const reminder = !wake && imageBlocks.length === 0 && nativeScheduleInstructions
    && !opts.config.disabledTools?.includes('cron_create')
    && goal?.status !== 'active' ? directReminderRequest(promptText) : undefined;
  const turnProvider = reminder ? focusReminderProvider(provider, reminder) : provider;

  const hooks: LoopHooks = {
    shouldContinueAfterStop() {
      if (scheduled) return null;
      const decision = decideGoalTurn(session.goal);
      if (decision.kind === 'continue') return { inject: decision.inject };
      if (decision.kind === 'blocked') {
        session.goal.update('blocked', decision.budget === 'turns' ? '轮次预算用尽' : 'token 预算用尽');
      }
      return null;
    },
    authorizeToolCall: (req) => authorize(req, false),
  };

  async function authorize(req: ToolCallRequest, child: boolean): Promise<Authorization> {
      // 先确保 tool_call(in_progress) 已建立，权限请求里的 toolCallId 客户端能关联上。
      if (!child) announceToolCall(server, session, req);
      // 白名单硬门先于只读放行与权限弹窗：名单外调用直接拒，不问编辑器。
      if (blockedBySchedule(req.name)) return { decision: 'deny', reason: '定时任务由宿主管理。' };
      const denied = whitelistDeny(req.name, enabledTools);
      if (denied !== null) return denied;
      if (isReadOnly(req.name)) return { decision: 'allow' };
      try {
        const res = await server.request('session/request_permission', {
          sessionId: session.id,
          toolCall: { toolCallId: req.id },
          ...(child ? { _meta: { stepCodeChildPermission: true } } : {}),
          options: [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
          ],
        });
        const optionId = readOptionId(res);
        if (optionId === 'allow-once') return { decision: 'allow' };
        return { decision: 'deny', reason: `工具 ${req.name} 被用户拒绝（编辑器授权弹窗选择了拒绝）` };
      } catch (e) {
        // 客户端不支持权限请求 / 断开 / 报错：安全降级为拒绝，绝不默认放行。
        return { decision: 'deny', reason: `无法获得编辑器授权（${(e as Error).message}），已拒绝 ${req.name}` };
      }
  }

    const compaction = {
      maxContextSize: config.maxContextSize,
      triggerRatio: config.compaction.triggerRatio,
      reservedTokens: config.compaction.reservedTokens,
      blockRatio: config.compaction.blockRatio,
      maxCompactionPerTurn: config.compaction.maxCompactionPerTurn,
      preserveThinking: config.compaction.preserveThinking,
    };
    const subagentStore = work && opts.store && config.subagent ? new SubagentStore(opts.store) : undefined;
    const subagent = subagentStore && createSubagentRunner({
      provider, cwd: session.cwd, apiKey: config.apiKey, baseUrl: config.baseUrl, config, compaction,
      hooks: { authorizeToolCall: (req) => authorize(req, true) },
      maxDepth: config.subagent.maxDepth, maxStepsDefault: config.subagent.maxSteps,
      subagentMaxConcurrent: config.subagent.maxConcurrent,
      subagentTimeoutMs: config.subagent.timeoutS > 0 ? config.subagent.timeoutS * 1000 : undefined,
      sessionCounter: session.subagentCounter ??= { spawned: 0 },
      parentSessionId: session.id, subagentStore, skills: opts.runtime?.skills, capabilities: config.capabilities,
    });

    let continuation: string | undefined;
    const pauseAtBoundary = (): boolean => {
      if (!session.steering?.pauseRequested) {
        const updates = work?.backgroundMessages();
        if (updates?.length) {
          session.messages.push(...updates.map(({ message }) => message));
          flushMessages();
          for (const { id } of updates) work?.accept(id);
        }
        return false;
      }
      // Preserve already acknowledged guidance before allowing a worker update.
      if (steeringQueue.length) {
        session.messages.push(stored({ role: 'user', content: steeringQueue.splice(0).join('\n\n') }, { kind: 'user' }));
      }
      flushMessages();
      controller.abort();
      return true;
    };
    do {
      continuation = undefined;
      let failed = false;
      for await (const ev of runAgent({
        provider: turnProvider,
        system,
        ctx: {
          cwd: session.cwd,
          sessionId: session.id,
          apiKey: config.apiKey,
          baseUrl: config.baseUrl,
          signal: controller.signal,
          onToolActivity: (toolCallId) => {
            server.notify('session/update', {
              sessionId,
              sessionUpdate: 'tool_call_update',
              toolCallId,
              status: 'in_progress',
            });
          },
          attachments: opts.store?.attachments,
          background: work?.background,
          cron: work?.cron,
          runSubagent: subagent?.run,
          subagentStore,
          preferBackgroundSubagents: !!work,
          bashAutoBackgroundOnTimeout: config.background?.bashAutoBackgroundOnTimeout,
          subagentMaxConcurrent: config.subagent?.maxConcurrent,
          depth: 0,
          goal: session.goal,
          capabilities: config.capabilities,
          skills: opts.runtime?.skills,
          skillRoutingMap: opts.config.skillRoutingMap,
          toolSearch: session.toolSearch ?? opts.runtime?.toolSearch,
        },
        messages: session.messages,
        steerQueue: steeringQueue,
        shouldPauseAtBoundary: pauseAtBoundary,
        signal: controller.signal,
        // 压缩阈值与 TUI 同源：ACP 模式不传就等于关掉循环内压缩，本地小窗口模型
        // （如 8K 上下文的推理服务）多轮工具循环必爆 400。max_context_size 由驱动方
        // 在 config.toml 按实际服务窗口配置。
        compaction,
        model: opts.resolveModel ? config.model : selectedModel,
        thinking,
        maxIterations: 50,
        // ACP has no structured question callback, even when explicitly allowlisted.
        allowedTools: reminder ? ['cron_create'] : allowedTools,
        hooks,
        onBeforeCompaction: flushMessages,
        onWireEvent: (event) => {
          writeWire([event]);
          if (event.type === 'context.apply_compaction') {
            persistedCount = session.messages.length;
            session.persistedCount = persistedCount;
            server.notify('session/update', { sessionId, sessionUpdate: 'step_code_context_compacted' });
          }
        },
      })) {
        if (ev.type === 'continuation') continuation = ev.inject;
        if (ev.type === 'error') failed = true;
        projectEvent(server, session, ev, config.maxContextSize);
        if (ev.type === 'attempt_start' || ev.type === 'tool_end') flushMessages();
      }
      if (session.steering?.pauseRequested && !controller.signal.aborted && (continuation || steeringQueue.length > 0)
        && pauseAtBoundary()) break;
      if (!controller.signal.aborted && steeringQueue.length > 0) continue;
      if (controller.signal.aborted || session.goal.get()?.status !== 'active') break;
      if (failed || !continuation) {
        session.goal.update('blocked', '本轮执行未能继续推进');
        break;
      }
      if (work?.status(true).running) break;
      session.goal.incrementTurn();
      session.goal.update('active');
      const text = assembleGoalInject(session.goal, continuation, []);
      if (text === null) break;
      session.messages.push(stored({ role: 'user', content: text }, { kind: 'injection' }));
      flushMessages();
    } while (!controller.signal.aborted);
  } catch (e: any) {
    if (storageError !== undefined) throw storageError;
    if (!controller.signal.aborted) notifyPromptError(server, sessionId, e instanceof Error ? e.message : String(e));
  } finally {
    try {
      flushMessages();
      if (opts.store !== undefined && session.data !== undefined) {
        session.data.messages = session.messages;
        session.data.model = session.model ?? session.data.model;
        opts.store.save(session.data);
      }
    } finally {
      session.steering = undefined;
      session.controller = null;
    }
  }

  return { sessionId, stopReason: controller.signal.aborted ? 'cancelled' : 'end_turn' };
}

// ─── 事件投影：AgentEvent → ACP session/update ──────────────────────────────

function notifyPromptError(server: JsonRpcServer, sessionId: string, message: string): void {
  server.notify('session/update', {
    sessionId,
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: `\n[error: ${message}]` },
    _meta: { stepCodeError: message },
  });
}

/** 发出 tool_call(in_progress)，每个工具调用只发一次。 */
function announceToolCall(server: JsonRpcServer, session: AcpSession, req: ToolCallRequest): void {
  if (session.announcedTools.has(req.id)) return;
  session.announcedTools.add(req.id);
  server.notify('session/update', {
    sessionId: session.id,
    sessionUpdate: 'tool_call',
    toolCallId: req.id,
    title: req.name,
    kind: 'other',
    status: 'in_progress',
    rawInput: req.input,
  });
}

/**
 * 把 agent 事件单向投影成 ACP update。
 * 字段形状以官方 sdk 的类型为准。
 */
function projectEvent(
  server: JsonRpcServer,
  session: AcpSession,
  ev: import('../agent/events.js').AgentEvent,
  contextWindow: number,
): void {
  const sid = session.id;
  switch (ev.type) {
    case 'text':
      server.notify('session/update', {
        sessionId: sid,
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: ev.text },
      });
      break;
    case 'thinking_delta':
      server.notify('session/update', {
        sessionId: sid,
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: ev.text },
      });
      break;
    case 'tool_start':
      announceToolCall(server, session, { id: ev.id, name: ev.name, input: ev.input });
      break;
    case 'tool_end':
      server.notify('session/update', {
        sessionId: sid,
        sessionUpdate: 'tool_call_update',
        toolCallId: ev.id,
        status: ev.isError ? 'failed' : 'completed',
        content: [{ type: 'text', text: String(ev.result ?? '') }],
      });
      break;
    case 'usage':
      if (typeof ev.totalTokens === 'number') {
        server.notify('session/update', {
          sessionId: sid,
          sessionUpdate: 'usage_update',
          used: ev.totalTokens,
          ...(contextWindow > 0 ? { size: contextWindow } : {}),
        });
      }
      break;
    case 'retry':
      server.notify('session/update', {
        sessionId: sid, sessionUpdate: 'step_code_retry', delayMs: ev.delayMs, message: ev.message,
      });
      break;
    case 'attempt_start':
    case 'thinking_start':
      server.notify('session/update', { sessionId: sid, sessionUpdate: 'step_code_activity' });
      break;
    case 'error':
      // agent 循环内的错误（provider 报错、空响应重试耗尽等）必须投影给客户端：
      // 否则嵌入式驱动方只看到「空答案 + end_turn」，无从区分「模型没话说」
      // 与「请求失败」。2026-09-21 实录：本地推理服务上下文超限返回 400，
      // 错误事件被 default 分支吞掉，前端拿到空 final_answer 无任何线索。
      if (!session.controller?.signal.aborted) notifyPromptError(server, sid, ev.message);
      break;
    default:
      break;
  }
}

/** 从 request_permission_response 里宽容读取 optionId（兼容不同包装形状）。 */
function readOptionId(res: any): string | undefined {
  if (res === null || typeof res !== 'object') return undefined;
  if (typeof res.optionId === 'string') return res.optionId;
  const outcome = res.outcome;
  if (outcome !== null && typeof outcome === 'object' && typeof outcome.optionId === 'string') {
    return outcome.optionId;
  }
  return undefined;
}
