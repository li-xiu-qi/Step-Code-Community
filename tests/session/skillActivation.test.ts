import { describe, expect, it } from 'vitest';
import type { StoredMessage } from '../../src/agent/message.js';
import {
  activationsFromMessage,
  activationsFromSubagentMessage,
  activationsFromWireEvent,
  applyActivationText,
  type ActivationEvent,
} from '../../src/session/skillActivation.js';

const TS = '2026-10-24T08:00:00.000Z';

function message(id: string, origin: StoredMessage['origin']['kind'], content: unknown): StoredMessage {
  return { id, ts: TS, origin: { kind: origin }, message: { role: 'user', content } as StoredMessage['message'] };
}

function envelope(name = 'alpha', source = 'project'): string {
  return `<step-skill-loaded name="${name}" source="${source}">\n正文\n</step-skill-loaded>`;
}

describe('Skill 激活识别', () => {
  it('成功 tool_result 计为一次 tool，失败结果不计入', () => {
    const block = { type: 'tool_result', tool_use_id: 'skill_1', is_error: false, content: envelope() };
    expect(activationsFromMessage(message('m1', 'tool', [block]), 'main')).toEqual([
      { id: 'skill_1:alpha:0', name: 'alpha', source: 'project', trigger: 'tool', ts: TS, agentScope: 'main' },
    ]);
    expect(activationsFromMessage(message('m2', 'tool', [{ ...block, is_error: true }]), 'main')).toEqual([]);
  });

  it('自定义命令中的多个 Skill 分别计为 command', () => {
    const text = `<command:demo>\n说明</command:demo>\n${envelope('alpha')}\n${envelope('beta', 'user')}`;
    const events = activationsFromMessage(message('m-command', 'injection', text), 'main');
    expect(events.map((e) => [e.id, e.trigger])).toEqual([
      ['m-command:alpha:0', 'command'],
      ['m-command:beta:0', 'command'],
    ]);
  });

  it('origin=user 的信封只进入 unclassified', () => {
    const events = activationsFromMessage(message('m-user', 'user', envelope()), 'main');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ trigger: 'unclassified', name: 'alpha' });
  });

  it('主会话只接受 append_message，子 Agent 标记 subagent，旧格式可解析', () => {
    const stored = message('m-sub', 'tool', [{ type: 'tool_result', tool_use_id: 'skill_sub', content: envelope('legacy').replace('step-skill-loaded', 'skill-loaded') }]);
    expect(activationsFromWireEvent({ type: 'context.apply_compaction', message: stored })).toEqual([]);
    expect(activationsFromWireEvent({ type: 'context.append_message', ts: TS, message: stored })).toHaveLength(1);
    expect(activationsFromSubagentMessage(stored)[0]).toMatchObject({ agentScope: 'subagent', name: 'legacy' });
  });

  it('非法 Skill 名与正文中的格式示例不计入', () => {
    expect(activationsFromMessage(message('m1', 'injection', envelope('Bad_Name')))).toEqual([]);
    expect(activationsFromMessage(message('m2', 'tool', [{ type: 'tool_result', tool_use_id: 'x', content: `前缀${envelope()}` }]), 'main')).toEqual([]);
  });

  it('残行不推进，补全后只处理一次', () => {
    const line = JSON.stringify({ type: 'context.append_message', ts: TS, message: message('m-wire', 'injection', envelope()) }) + '\n';
    const events: ActivationEvent[] = [];
    const partial = line.slice(0, -5);
    expect(applyActivationText(events, partial, 'main')).toBe(0);
    expect(applyActivationText(events, line, 'main')).toBe(Buffer.byteLength(line));
    expect(events).toHaveLength(1);
    expect(applyActivationText(events, '', 'main')).toBe(0);
    expect(events).toHaveLength(1);
  });
});
