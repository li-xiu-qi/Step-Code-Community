import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { startAcpServer } from '../../src/acp/server.js';
import { SessionStore } from '../../src/session/store.js';
import { GoalStore } from '../../src/agent/goal/store.js';

it('stores the actual agent final message once and can resume it after restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-real-agent-'));
  const input = new PassThrough(), output = new PassThrough(), messages: any[] = [];
  let buffer = '';
  output.on('data', (data) => {
    buffer += data.toString();
    let end: number;
    while ((end = buffer.indexOf('\n')) >= 0) {
      messages.push(JSON.parse(buffer.slice(0, end))); buffer = buffer.slice(end + 1);
    }
  });
  const systems: string[] = [];
  const scripted: Array<{ type: string; [key: string]: unknown }> = [];
  const toolLists: string[][] = [];
  const provider = { stream({ system, tools }: { system: string; tools: Array<{ name: string }> }) {
    systems.push(system);
    toolLists.push(tools.map(({ name }) => name));
    const block = scripted.shift() ?? { type: 'text', text: 'answer' };
    return {
    async *[Symbol.asyncIterator]() {
      if (block.type === 'text') {
        yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: block.text } };
      } else {
        yield { type: 'content_block_start', index: 0, content_block: block };
      }
    },
    async finalMessage() { return { role: 'assistant', content: [block], stop_reason: block.type === 'tool_use' ? 'tool_use' : 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }; },
  }; } };
  const cwd = process.cwd(), store = new SessionStore(dir);
  const goalStore = new GoalStore(store.goalsDir());
  void startAcpServer({ cwd, store, goalStore, provider: provider as any, config: { model: 'fixture', maxContextSize: 100000, compaction: { triggerRatio: 0.8, reservedTokens: 1000, blockRatio: 0.9, maxCompactionPerTurn: 1 } } as any }, { input, output });
  const send = (id: number, method: string, params: object) => input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  const wait = async (id: number) => {
    // The first prompt loads the actual agent and tool modules on demand.
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const response = messages.find((message) => message.id === id && message.method === undefined);
      if (response) return response;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`timeout: ${id}`);
  };
  try {
    send(0, 'initialize', { protocolVersion: 1 });
    expect((await wait(0)).result.agentCapabilities.sessionCapabilities.systemPrompt).toEqual({});
    const extension = (text: string) => ({ mode: 'append', content: [{ type: 'text', text }] });
    // Deliberately split a Chinese character across two UTF-8 chunks.
    const frame = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new',
      params: { cwd, systemPrompt: extension('飞书渠道规则') } }) + '\n');
    const split = frame.indexOf(Buffer.from('飞')) + 1;
    input.write(frame.subarray(0, split));
    input.write(frame.subarray(split));
    const id = (await wait(1)).result.sessionId;
    send(2, 'session/prompt', { sessionId: id, prompt: [{ type: 'text', text: 'question' }] });
    expect((await wait(2)).result.stopReason).toBe('end_turn');
    const history = new SessionStore(dir).resume(cwd, id)!.session.messages;
    expect(history).toHaveLength(2);
    expect(history[0].message.content).toBe('question');
    expect(history[1].message.content).toEqual([{ type: 'text', text: 'answer' }]);
    expect(systems[0]).toContain('飞书渠道规则');
    expect(systems[0]).not.toContain('此会话已启用原生定时');

    send(3, 'session/resume', { cwd, sessionId: id, systemPrompt: extension('restored rule') });
    expect((await wait(3)).result.sessionId).toBeUndefined();
    send(4, 'session/prompt', {
      sessionId: id, prompt: [{ type: 'text', text: 'resume question' }],
      _meta: { stepCodeHostWork: true },
    });
    expect((await wait(4)).result.stopReason).toBe('end_turn');
    expect(systems[1]).toContain('restored rule');
    expect(systems[1]).toContain('此会话已启用原生定时');
    expect(toolLists[1]).toEqual(expect.arrayContaining(['cron_list', 'cron_create', 'cron_delete']));
    expect(systems[1]).not.toContain('飞书渠道规则');

    send(5, 'session/load', { cwd, sessionId: id, systemPrompt: null });
    expect((await wait(5)).result.sessionId).toBeUndefined();
    send(6, 'session/prompt', { sessionId: id, prompt: [{ type: 'text', text: 'default question' }] });
    expect((await wait(6)).result.stopReason).toBe('end_turn');
    expect(systems[2]).not.toContain('restored rule');
    expect(systems[2]).not.toContain('飞书渠道规则');

    send(7, 'session/new', { cwd, systemPrompt: { ...extension('replace'), mode: 'override' } });
    expect((await wait(7)).error.code).toBe(-32602);
    send(8, '_step-code/session/fork', { cwd, sessionId: id, systemPrompt: extension('forked rule') });
    const forked = (await wait(8)).result.sessionId;
    expect(forked).not.toBe(id);
    send(9, 'session/prompt', { sessionId: forked, prompt: [{ type: 'text', text: 'fork question' }] });
    expect((await wait(9)).result.stopReason).toBe('end_turn');
    expect(systems[3]).toContain('forked rule');

    scripted.push(
      { type: 'tool_use', id: 'create-1', name: 'create_goal', input: { objective: 'Fixture goal', completion_criterion: 'Fixture check passes' } },
      { type: 'text', text: 'First stage done' },
      { type: 'tool_use', id: 'complete-1', name: 'update_goal', input: { status: 'complete' } },
      { type: 'text', text: 'Fixture goal complete' },
    );
    const approve = (data: Buffer) => {
      for (const line of data.toString().trim().split('\n')) {
        const request = JSON.parse(line);
        if (request.method === 'session/request_permission') {
          input.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { outcome: { outcome: 'selected', optionId: 'allow-once' } } }) + '\n');
        }
      }
    };
    output.on('data', approve);
    send(10, 'session/prompt', { sessionId: forked, prompt: [{ type: 'text', text: 'Keep going until the fixture check passes' }] });
    expect((await wait(10)).result.stopReason).toBe('end_turn');
    output.off('data', approve);
    expect(scripted).toHaveLength(0);
    const goalHistory = new SessionStore(dir).resume(cwd, forked)!.session.messages;
    const continuation = goalHistory.find((message) => message.origin.kind === 'injection');
    expect(continuation?.message.content).toContain('Fixture check passes');
    expect(goalStore.listBySession(forked)).toEqual([
      expect.objectContaining({ objective: 'Fixture goal', completed: true, turnsUsed: 1 }),
    ]);
    const replayStart = messages.length;
    send(11, 'session/load', { cwd, sessionId: forked });
    expect((await wait(11)).result.sessionId).toBeUndefined();
    const replay = messages.slice(replayStart).filter((message) => message.params?.update?.sessionUpdate === 'user_message_chunk');
    expect(replay.map((message) => message.params.update.content.text)).toContain('Keep going until the fixture check passes');

    expect(JSON.stringify(replay)).not.toContain('Fixture check passes');

    send(12, 'session/prompt', {
      sessionId: id, prompt: [{ type: 'text', text: 'scheduled round' }],
      _meta: { stepCodeScheduledExecution: true, stepCodeHostWork: true },
    });
    expect((await wait(12)).error.code).toBe(-32602);
    scripted.push({ type: 'tool_use', id: 'timer', name: 'cron_list', input: {} });
    send(13, 'session/prompt', {
      sessionId: id, prompt: [{ type: 'text', text: 'scheduled round' }],
      _meta: { stepCodeScheduledExecution: true },
    });
    expect((await wait(13)).result.stopReason).toBe('end_turn');
    expect(toolLists.at(-1)?.filter((name) => name.startsWith('cron_') || name === 'create_goal' || name === 'update_goal')).toEqual([]);
    expect(systems.at(-1)).not.toContain('此会话已启用原生定时');
    const scheduledHistory = new SessionStore(dir).resume(cwd, id)!.session.messages;
    const toolResult = scheduledHistory.flatMap(({ message }) => Array.isArray(message.content) ? message.content : [])
      .find((block) => block.type === 'tool_result' && block.tool_use_id === 'timer');
    expect(toolResult).toMatchObject({ is_error: true });
  } finally { input.destroy(); output.destroy(); rmSync(dir, { recursive: true, force: true }); }
}, 90_000);
