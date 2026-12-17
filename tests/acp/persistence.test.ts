import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { stored } from '../../src/agent/message.js';
import { SessionStore } from '../../src/session/store.js';

const state = vi.hoisted(() => ({ gate: undefined as Promise<void> | undefined, entered: false, compact: false }));
vi.mock('../../src/agent/loop.js', () => ({
  async *runAgent(opts: any) {
    state.entered = true;
    if (state.compact) {
      opts.messages.push(stored({ role: 'assistant', content: 'before compact' }, { kind: 'assistant' }));
      opts.onBeforeCompaction();
      opts.messages.splice(0, opts.messages.length, stored({ role: 'user', content: 'summary' }, { kind: 'user' }));
      opts.onWireEvent({ type: 'context.apply_compaction', ts: new Date().toISOString(), messages: [...opts.messages] });
    }
    if (state.gate) await state.gate;
    if (!opts.signal.aborted) {
      opts.messages.push(stored({ role: 'assistant', content: 'answer' }, { kind: 'assistant' }));
      yield { type: 'text', text: 'answer' };
    }
  },
}));
import { startAcpServer } from '../../src/acp/server.js';

const dirs: string[] = [];
const streams: PassThrough[] = [];
afterEach(() => {
  for (const s of streams.splice(0)) s.destroy();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  state.gate = undefined;
  state.entered = false;
  state.compact = false;
});

function harness(store: SessionStore) {
  const input = new PassThrough(), output = new PassThrough();
  streams.push(input, output);
  const messages: any[] = [];
  let buffer = '';
  output.on('data', (chunk) => {
    buffer += chunk.toString();
    let end: number;
    while ((end = buffer.indexOf('\n')) >= 0) {
      messages.push(JSON.parse(buffer.slice(0, end)));
      buffer = buffer.slice(end + 1);
    }
  });
  void startAcpServer({ cwd: process.cwd(), store, provider: {} as any,
    config: { model: 'fixture', compaction: {} } as any }, { input, output });
  const send = (id: number | undefined, method: string, params: object) => input.write(JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, params }) + '\n');
  const wait = async (id: number) => {
    // The first prompt loads the tool registry before reaching the mocked loop.
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      const result = messages.find((m) => m.id === id);
      if (result) return result;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`response ${id} timed out`);
  };
  return { send, wait };
}

it('persists new and actual agent messages across server restart without duplication', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-persistence-')); dirs.push(dir);
  const store = new SessionStore(dir), cwd = process.cwd(), h = harness(store);
  const save = vi.spyOn(store, 'save');
  h.send(9, 'initialize', { protocolVersion: 1 });
  expect((await h.wait(9)).result.agentCapabilities._meta.stepCodeDurableSessions).toBe(true);
  h.send(1, 'session/new', { cwd });
  const id = (await h.wait(1)).result.sessionId;
  expect(save).toHaveBeenCalledTimes(1);
  expect(store.resume(cwd, id)).not.toBeNull();
  h.send(2, 'session/prompt', { sessionId: id, prompt: [{ type: 'text', text: 'question' }] });
  expect((await h.wait(2)).result.stopReason).toBe('end_turn');
  expect(save).toHaveBeenCalledTimes(2);
  const resumed = store.resume(cwd, id)!.session;
  expect(resumed.messages.map((m) => m.message.content)).toEqual(['question', 'answer']);
  const h2 = harness(new SessionStore(dir));
  h2.send(3, 'session/load', { cwd, sessionId: id });
  expect((await h2.wait(3)).result.sessionId).toBeUndefined();
});

it('persists input before execution and retains the lock until cancelled prompt settles', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-persistence-')); dirs.push(dir);
  const store = new SessionStore(dir), cwd = process.cwd(), h = harness(store);
  let release!: () => void;
  state.gate = new Promise<void>((resolve) => { release = resolve; });
  h.send(1, 'session/new', { cwd });
  const id = (await h.wait(1)).result.sessionId;
  h.send(2, 'session/prompt', { sessionId: id, prompt: [{ type: 'text', text: 'pending' }] });
  for (let i = 0; i < 200 && !state.entered; i++) await new Promise((r) => setTimeout(r, 10));
  expect(state.entered).toBe(true);
  expect(store.resume(cwd, id)!.session.messages[0].message.content).toBe('pending');
  expect(new SessionStore(dir).resume(cwd, id)!.session.messages[0].message.content).toBe('pending');
  h.send(undefined, 'session/cancel', { sessionId: id });
  h.send(3, 'session/prompt', { sessionId: id, prompt: [{ type: 'text', text: 'too early' }] });
  expect((await h.wait(3)).error).toBeDefined();
  h.send(4, 'session/delete', { cwd, sessionId: id });
  expect((await h.wait(4)).error).toBeDefined();
  h.send(5, 'session/close', { sessionId: id });
  expect((await h.wait(5)).error).toBeDefined();
  release();
  expect((await h.wait(2)).result.stopReason).toBe('cancelled');
  expect(store.resume(cwd, id)!.session.messages.map((m) => m.message.content)).toEqual(['pending']);
});

it('fails prompt before execution if writing user wire fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-persistence-')); dirs.push(dir);
  const store = new SessionStore(dir), cwd = process.cwd(), h = harness(store);
  h.send(1, 'session/new', { cwd });
  const id = (await h.wait(1)).result.sessionId;
  vi.spyOn(store, 'appendWire').mockImplementation(() => { throw new Error('storage failed'); });
  h.send(2, 'session/prompt', { sessionId: id, prompt: [{ type: 'text', text: 'question' }] });
  expect((await h.wait(2)).error).toBeDefined();
  expect(state.entered).toBe(false);
});

it('writes the committed tail before compaction and recovers the compacted context before final save', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-persistence-')); dirs.push(dir);
  const store = new SessionStore(dir), cwd = process.cwd(), h = harness(store);
  let release!: () => void;
  state.gate = new Promise<void>((resolve) => { release = resolve; });
  state.compact = true;
  h.send(1, 'session/new', { cwd });
  const id = (await h.wait(1)).result.sessionId;
  h.send(2, 'session/prompt', { sessionId: id, prompt: [{ type: 'text', text: 'question' }] });
  for (let i = 0; i < 200 && !state.entered; i++) await new Promise((r) => setTimeout(r, 10));
  const restarted = new SessionStore(dir);
  expect(restarted.loadFull(cwd, id).map((m) => m.message.content)).toEqual(['question', 'before compact']);
  expect(restarted.resume(cwd, id)!.session.messages.map((m) => m.message.content)).toEqual(['summary']);
  release();
  expect((await h.wait(2)).result.stopReason).toBe('end_turn');
});
