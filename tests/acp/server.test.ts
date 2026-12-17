import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { acpThinkingEfforts, startAcpServer } from '../../src/acp/server.js';
import type { StepCodeConfig } from '../../src/config/config.js';
import { SessionStore } from '../../src/session/store.js';
import { stored } from '../../src/agent/message.js';
import type { WireEvent } from '../../src/agent/wirelog.js';
import { qualifyMcpToolName } from '../../src/mcp/manager.js';
import { isToolRegistered, registerDynamicTool, unregisterDynamicTool, executeTool } from '../../src/tools/index.js';
import { z } from 'zod';

/**
 * ACP 协议层测试：不跑真实 agent（prompt 端到端依赖 provider/文件系统），
 * 用 PassThrough 双向流驱动 JSON-RPC，验证握手字段、会话生命周期、错误形状。
 * 字段形状以官方 Agent Client Protocol 规范为准。
 */

interface Harness {
  input: PassThrough;
  output: PassThrough;
  messages: any[];
  done: Promise<void>;
}

function startHarness(store?: SessionStore, runtime?: any, config = {} as StepCodeConfig): Harness {
  const input = new PassThrough();
  const output = new PassThrough();
  const messages: any[] = [];
  let buf = '';
  output.on('data', (chunk: Buffer) => {
    buf += chunk.toString();
    let idx: number;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line.length > 0) messages.push(JSON.parse(line));
    }
  });
  const done = startAcpServer(
    { config, cwd: process.cwd(), provider: {} as any, store, runtime },
    { input, output },
  );
  return { input, output, messages, done };
}

function send(h: Harness, id: number, method: string, params?: Record<string, unknown>): void {
  h.input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: params ?? {} }) + '\n');
}

function waitFor<T>(h: Harness, pred: (m: any) => boolean, timeoutMs = 2000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const found = h.messages.find(pred);
    if (found !== undefined) return resolve(found as T);
    const started = Date.now();
    const timer = setInterval(() => {
      const m = h.messages.find(pred);
      if (m !== undefined) {
        clearInterval(timer);
        resolve(m as T);
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error('timeout waiting for ACP response'));
      }
    }, 10);
  });
}

describe('ACP server', () => {
  const harnesses: Harness[] = [];
  afterEach(() => {
    for (const h of harnesses) {
      h.input.destroy();
      h.output.destroy();
    }
    harnesses.length = 0;
  });

  it('initialize 返回协议版本、agentInfo 与 agentCapabilities（官方字段名）', async () => {
    const h = startHarness();
    harnesses.push(h);
    send(h, 1, 'initialize', { protocolVersion: 1 });
    const res = await waitFor<any>(h, (m) => m.id === 1);
    expect(res.error).toBeUndefined();
    const r = res.result;
    expect(r.protocolVersion).toBe(1);
    // 旧实现误用 serverInfo；官方字段是 agentInfo。
    expect(r.agentInfo).toMatchObject({ name: 'step-code', title: 'Step Code' });
    expect(r.agentCapabilities).toBeDefined();
    expect(r.agentCapabilities.sessionCapabilities).toMatchObject({ close: {} });
    // 未注入 store 时不声明 list/resume（客户端会据此调用并失败）。
    expect(r.agentCapabilities.sessionCapabilities.list).toBeUndefined();
    expect(r.agentCapabilities.sessionCapabilities.resume).toBeUndefined();
    expect(r.agentCapabilities.promptCapabilities.image).toBe(true);
    expect(r.authMethods).toEqual([]);
  });

  it('rejects native RPC and unnamespaced extensions in the ACP entry', async () => {
    const h = startHarness();
    harnesses.push(h);
    send(h, 1, 'rpc/initialize', { protocolVersion: 1 });
    send(h, 2, 'stepCode/session/steer');
    for (const id of [1, 2]) {
      expect((await waitFor<any>(h, (message) => message.id === id)).error.code).toBe(-32601);
    }
    send(h, 3, '_step-code/session/steer');
    expect((await waitFor<any>(h, (message) => message.id === 3)).error.code).toBe(-32602);
  });

  it('注入持久化 store 后 initialize 声明 list/resume capability', async () => {
    const h = startHarness(new SessionStore());
    harnesses.push(h);
    send(h, 1, 'initialize', { protocolVersion: 1 });
    const res = await waitFor<any>(h, (m) => m.id === 1);
    expect(res.result.agentCapabilities.sessionCapabilities).toMatchObject({ list: {}, resume: {} });
  });

  it('未注入 store 时 session/list 返回 error（能力未声明时的诚实失败）', async () => {
    const h = startHarness();
    harnesses.push(h);
    send(h, 1, 'session/list', { cwd: process.cwd() });
    const res = await waitFor<any>(h, (m) => m.id === 1);
    expect(res.error).toBeDefined();
  });

  it('validates reasoning effort for the current model and resets it on model change', async () => {
    const config = {
      provider: 'openai', baseUrl: 'https://api.stepfun.com/v1', model: 'step-5-ga-alpha-b-261120',
    } as StepCodeConfig;
    expect(acpThinkingEfforts(config)).toEqual({ supportedEfforts: ['low', 'medium', 'high'], defaultEffort: 'none' });
    expect(acpThinkingEfforts({ ...config, model: 'unverified' }).supportedEfforts).toEqual([]);
    expect(acpThinkingEfforts({ ...config, baseUrl: 'https://example.com/v1' }).supportedEfforts).toEqual([]);
    const h = startHarness(undefined, undefined, config);
    harnesses.push(h);
    send(h, 1, 'session/new', { cwd: process.cwd() });
    const created = await waitFor<any>(h, (m) => m.id === 1);
    const sessionId = created.result.sessionId;
    expect(created.result.configOptions).toContainEqual(expect.objectContaining({ id: 'thought_level', currentValue: 'none' }));
    send(h, 2, 'session/set_config_option', { sessionId, configId: 'thought_level', value: 'high' });
    const selected = await waitFor<any>(h, (m) => m.id === 2);
    expect(selected.result.configOptions).toContainEqual(expect.objectContaining({ id: 'thought_level', currentValue: 'high' }));
    send(h, 3, 'session/set_config_option', { sessionId, configId: 'thought_level', value: 'xhigh' });
    expect((await waitFor<any>(h, (m) => m.id === 3)).error).toBeDefined();
    send(h, 4, 'session/set_config_option', { sessionId, id: 'model', value: 'step-5-preview' });
    const changed = await waitFor<any>(h, (m) => m.id === 4);
    expect(changed.result.configOptions).toContainEqual(expect.objectContaining({ id: 'thought_level', currentValue: 'none' }));
  });

  it('session/new 返回 configOptions（含 model 选择）', async () => {
    const h = startHarness();
    harnesses.push(h);
    send(h, 1, 'session/new', { cwd: process.cwd() });
    const res = await waitFor<any>(h, (m) => m.id === 1);
    const opts = res.result.configOptions;
    expect(Array.isArray(opts)).toBe(true);
    expect(opts.some((o: any) => o.id === 'model')).toBe(true);
  });

  it('持久化会话可经 session/list 列出、session/resume 恢复（真实临时 store）', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'acp-sessions-'));
    const store = new SessionStore(dir);
    try {
      // 造一个持久化会话。
      const cwd = process.cwd();
      const sess = store.create(cwd, 'test-model');
      store.save(sess);

      const h = startHarness(store);
      harnesses.push(h);

      // list 能看到（且不含子 agent 会话过滤逻辑依赖 depth/agentType 字段缺失）。
      send(h, 1, 'session/list', { cwd });
      const list = await waitFor<any>(h, (m) => m.id === 1);
      expect(list.error).toBeUndefined();
      expect(Array.isArray(list.result.sessions)).toBe(true);
      expect(list.result.sessions.some((s: any) => s.sessionId === sess.id)).toBe(true);

      // resume 能恢复并返回 sessionId。
      send(h, 2, 'session/resume', { cwd, sessionId: sess.id });
      const resumed = await waitFor<any>(h, (m) => m.id === 2);
      expect(resumed.error).toBeUndefined();
      expect(resumed.result.sessionId).toBeUndefined();

      // 未知会话 resume 报错。
      send(h, 3, 'session/resume', { cwd, sessionId: 'nope' });
      const bad = await waitFor<any>(h, (m) => m.id === 3);
      expect(bad.error).toBeDefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('initialize 声明 loadSession/embeddedContext/delete/fork 与 MCP 能力（注入 runtime 时）', async () => {
    const h = startHarness(new SessionStore(), {
      startupToolNames: [],
      toolSearch: { deferred: [], load: () => {} },
      manager: {},
    } as any);
    harnesses.push(h);
    send(h, 1, 'initialize', { protocolVersion: 1, clientCapabilities: {} });
    const res = await waitFor<any>(h, (m) => m.id === 1);
    const caps = res.result.agentCapabilities;
    expect(caps.loadSession).toBe(true);
    expect(caps.promptCapabilities.embeddedContext).toBe(true);
    expect(caps.sessionCapabilities.delete).toBeDefined();
    expect(caps._meta['step-code/fork']).toBe(true);
    expect(caps.mcpCapabilities).toMatchObject({ http: true, sse: true });
  });

  it('session/load 恢复会话并回放历史文本', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'acp-load-'));
    const store = new SessionStore(dir);
    try {
      const cwd = process.cwd();
      const sess = store.create(cwd, 'test-model');
      sess.messages = [
        stored({ role: 'user', content: 'LOAD-HISTORY-USER' }, { kind: 'user' }),
        stored({ role: 'assistant', content: 'LOAD-HISTORY-ASSISTANT' }, { kind: 'injection' }),
      ];
      // 事件日志是 resume 的事实源：只 save 快照而没有 wire 事件时 resume 会按空基底重放。
      const events: WireEvent[] = sess.messages.map((m) => ({
        type: 'context.append_message',
        ts: new Date().toISOString(),
        message: m,
      }));
      store.appendWire(cwd, sess.id, events);
      store.save(sess);

      const h = startHarness(store);
      harnesses.push(h);
      send(h, 1, 'session/load', { cwd, sessionId: sess.id });
      const res = await waitFor<any>(h, (m) => m.id === 1);
      expect(res.error).toBeUndefined();
      expect(res.result.sessionId).toBeUndefined();

      const replayed = h.messages
        .filter((m) => m.method === 'session/update')
        .map((m) => m.params?.update?.content?.text ?? '')
        .join('');
      expect(replayed).toContain('LOAD-HISTORY-USER');
      expect(replayed).toContain('LOAD-HISTORY-ASSISTANT');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('session/fork 分叉出可 load 的会话，session/delete 能永久删除', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'acp-fork-'));
    const store = new SessionStore(dir);
    try {
      const cwd = process.cwd();
      const source = store.create(cwd, 'test-model');
      source.messages = [stored({ role: 'user', content: 'FORK-SOURCE' }, { kind: 'user' })];
      const sourceEvents: WireEvent[] = source.messages.map((m) => ({
        type: 'context.append_message',
        ts: new Date().toISOString(),
        message: m,
      }));
      store.appendWire(cwd, source.id, sourceEvents);
      store.save(source);

      const h = startHarness(store);
      harnesses.push(h);
      send(h, 1, '_step-code/session/fork', { cwd, sessionId: source.id });
      const forked = await waitFor<any>(h, (m) => m.id === 1);
      expect(forked.error).toBeUndefined();
      const forkId = String(forked.result.sessionId);
      expect(forkId).not.toBe(source.id);

      const loaded = store.load(cwd, forkId);
      expect(loaded).not.toBeNull();
      expect(loaded?.forkedFrom).toBe(source.id);
      expect(loaded?.messages.length).toBe(1);

      send(h, 2, 'session/delete', { cwd, sessionId: forkId });
      const deleted = await waitFor<any>(h, (m) => m.id === 2);
      expect(deleted.error).toBeUndefined();
      expect(store.load(cwd, forkId)).toBeNull();

      send(h, 3, 'session/delete', { cwd, sessionId: 'nope' });
      const missing = await waitFor<any>(h, (m) => m.id === 3);
      expect(missing.error).toBeDefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('initialize 版本协商：客户端版本更高时回落到服务器支持的版本', async () => {
    const h = startHarness();
    harnesses.push(h);
    send(h, 1, 'initialize', { protocolVersion: 99 });
    const res = await waitFor<any>(h, (m) => m.id === 1);
    expect(res.result.protocolVersion).toBe(1);
  });

  it('authenticate 直接 resolve（ACP 层不做鉴权）', async () => {
    const h = startHarness();
    harnesses.push(h);
    send(h, 2, 'authenticate');
    const res = await waitFor<any>(h, (m) => m.id === 2);
    expect(res.error).toBeUndefined();
  });

  it('session/new 返回会话 id，session/close 正常关闭', async () => {
    const h = startHarness();
    harnesses.push(h);
    send(h, 1, 'session/new', { cwd: process.cwd() });
    const created = await waitFor<any>(h, (m) => m.id === 1);
    const sessionId: string = created.result.sessionId;
    expect(typeof sessionId).toBe('string');
    expect(sessionId.length).toBeGreaterThan(0);

    send(h, 2, 'session/close', { sessionId });
    const closed = await waitFor<any>(h, (m) => m.id === 2);
    expect(closed.error).toBeUndefined();
  });

  it('未知方法返回 JSON-RPC error，而不是挂起', async () => {
    const h = startHarness();
    harnesses.push(h);
    send(h, 1, 'session/bogus');
    const res = await waitFor<any>(h, (m) => m.id === 1);
    expect(res.error).toBeDefined();
    expect(res.error.code).toBe(-32601);
  });

  it('session/prompt 未知会话返回 error', async () => {
    const h = startHarness();
    harnesses.push(h);
    send(h, 1, 'session/prompt', { sessionId: 'does-not-exist', prompt: [] });
    const res = await waitFor<any>(h, (m) => m.id === 1);
    expect(res.error).toBeDefined();
  });
});


function fakeMcpRuntime() {
  const connections = new Map<string, any[]>();
  const lifecycle: string[] = [];
  const manager = {
    statuses: () => [...connections.keys()].map((name) => ({ name })),
    connect: async (name: string, _config: any) => {
      lifecycle.push(`connect:${name}`);
      connections.set(name, [{ qualifiedName: qualifyMcpToolName(name, 'search'), serverName: name,
        toolName: 'search', description: 'Search fixture', inputSchema: { type: 'object' } }]);
      return true;
    },
    toolsOf: (name: string) => connections.get(name) ?? [],
    find: (name: string) => {
      const info = [...connections.values()].flat().find((tool) => tool.qualifiedName === name);
      return info ? { info } : undefined;
    },
    closeServer: async (name: string) => { lifecycle.push(`close:${name}`); connections.delete(name); },
    callTool: async () => ({ content: 'SESSION', isError: false }),
  };
  const runtime = { manager, toolSearch: { deferred: [], load: () => {} }, startupToolNames: [],
    prepareForPrompt: async () => {},
    close: async () => { lifecycle.push('runtime:close'); connections.clear(); } };
  const store = { resume: (_cwd: string, id: string) => ({ session: { id, cwd: 'C:/fixture', messages: [], model: 'fixture' } }) } as any;
  return { runtime, manager, connections, lifecycle, store };
}

const searchMcp = [{ name: 'search-router', command: 'node', args: ['fixture.js'], env: [] }];

describe('ACP restored session MCP lifecycle', () => {
  for (const method of ['session/load', 'session/resume']) {
    it(`${method} reconnects MCP and isolates cleanup from other sessions and startup tools`, async () => {
      const fixture = fakeMcpRuntime();
      const globalTool = 'mcp__global__search';
      registerDynamicTool({ name: globalTool, description: 'Startup fixture', schema: z.object({}),
        execute: async () => ({ content: 'GLOBAL', isError: false }) });
      const h = startHarness(fixture.store, fixture.runtime);
      const one = qualifyMcpToolName('acp-session-one-search-router', 'search');
      const two = qualifyMcpToolName('acp-session-two-search-router', 'search');
      try {
        for (const [id, sessionId] of [[1, 'session-one'], [2, 'session-two']] as const) {
          send(h, id, method, { sessionId, mcpServers: searchMcp });
          expect((await waitFor<any>(h, (message) => message.id === id)).error).toBeUndefined();
        }
        expect(isToolRegistered(one)).toBe(true);
        expect(isToolRegistered(two)).toBe(true);
        // Omission preserves an already connected session. Explicit replacement closes the old connection first.
        send(h, 3, method, { sessionId: 'session-one' });
        await waitFor(h, (message) => message.id === 3);
        expect(fixture.lifecycle.filter((entry) => entry.startsWith('connect:')).length).toBe(2);
        send(h, 4, method, { sessionId: 'session-one', mcpServers: searchMcp });
        expect((await waitFor<any>(h, (message) => message.id === 4)).error).toBeUndefined();
        expect(fixture.lifecycle.slice(-2)).toEqual(['close:acp-session-one-search-router', 'connect:acp-session-one-search-router']);
        send(h, 5, 'session/close', { sessionId: 'session-one' });
        await waitFor(h, (message) => message.id === 5);
        expect(isToolRegistered(one)).toBe(false);
        expect(isToolRegistered(two)).toBe(true);
        send(h, 6, method, { sessionId: 'session-two', mcpServers: [] });
        await waitFor(h, (message) => message.id === 6);
        expect(isToolRegistered(two)).toBe(false);
        expect(isToolRegistered(globalTool)).toBe(true);
      } finally {
        h.input.end();
        await h.done;
        h.output.destroy();
        unregisterDynamicTool(globalTool);
      }
    });
  }

  it('does not overwrite or unregister an existing tool with a colliding qualified name', async () => {
    const fixture = fakeMcpRuntime();
    const name = qualifyMcpToolName('acp-collision-search-router', 'search');
    registerDynamicTool({ name, description: 'Existing fixture', schema: z.object({}),
      execute: async () => ({ content: 'ORIGINAL', isError: false }) });
    const h = startHarness(fixture.store, fixture.runtime);
    try {
      send(h, 1, 'session/load', { sessionId: 'collision', mcpServers: searchMcp });
      expect((await waitFor<any>(h, (message) => message.id === 1)).error).toBeUndefined();
      expect((await executeTool(name, {}, {} as any)).content).toBe('ORIGINAL');
      send(h, 2, 'session/close', { sessionId: 'collision' });
      await waitFor(h, (message) => message.id === 2);
      expect((await executeTool(name, {}, {} as any)).content).toBe('ORIGINAL');
    } finally {
      h.input.end(); await h.done; h.output.destroy(); unregisterDynamicTool(name);
    }
  });

  it('reserves deferred startup tool names before they are loaded', async () => {
    const fixture = fakeMcpRuntime();
    const name = qualifyMcpToolName('acp-deferred-search-router', 'search');
    (fixture.runtime.startupToolNames as string[]).push(name);
    const h = startHarness(fixture.store, fixture.runtime);
    try {
      send(h, 1, 'session/load', { sessionId: 'deferred', mcpServers: searchMcp });
      expect((await waitFor<any>(h, (message) => message.id === 1)).error).toBeUndefined();
      expect(isToolRegistered(name)).toBe(false);
      registerDynamicTool({ name, description: 'Deferred startup fixture', schema: z.object({}),
        execute: async () => ({ content: 'STARTUP', isError: false }) });
      send(h, 2, 'session/close', { sessionId: 'deferred' });
      await waitFor(h, (message) => message.id === 2);
      expect(isToolRegistered(name)).toBe(true);
    } finally {
      h.input.end(); await h.done; h.output.destroy(); unregisterDynamicTool(name);
    }
  });

  it('rejects a scoped name collision without closing the startup connection', async () => {
    const fixture = fakeMcpRuntime();
    const name = 'acp-collision-search-router';
    fixture.connections.set(name, []);
    const h = startHarness(fixture.store, fixture.runtime);
    try {
      send(h, 1, 'session/load', { sessionId: 'collision', mcpServers: searchMcp });
      expect((await waitFor<any>(h, (message) => message.id === 1)).error.message).toContain('already in use');
      expect(fixture.connections.has(name)).toBe(true);
      expect(fixture.lifecycle).toEqual([]);
    } finally {
      h.input.end(); await h.done; h.output.destroy();
    }
  });

  it('rejects concurrent restore operations and waits for connecting MCP before shutdown cleanup', async () => {
    const fixture = fakeMcpRuntime();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const connect = fixture.manager.connect;
    fixture.manager.connect = async (name, config) => { await gate; return connect(name, config); };
    const h = startHarness(fixture.store, fixture.runtime);
    send(h, 1, 'session/load', { sessionId: 'connecting', mcpServers: searchMcp });
    send(h, 2, 'session/resume', { sessionId: 'connecting', mcpServers: searchMcp });
    expect((await waitFor<any>(h, (message) => message.id === 2)).error.message).toContain('being restored');
    h.input.end();
    release();
    await h.done;
    expect(fixture.lifecycle).toEqual(['connect:acp-connecting-search-router', 'close:acp-connecting-search-router', 'runtime:close']);
    expect(isToolRegistered(qualifyMcpToolName('acp-connecting-search-router', 'search'))).toBe(false);
    h.output.destroy();
  });
});
