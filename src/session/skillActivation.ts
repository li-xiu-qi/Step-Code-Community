import { createHash } from 'node:crypto';
import type { StoredMessage } from '../agent/message.js';

export type ActivationTrigger = 'tool' | 'injection' | 'command' | 'unclassified';
export type ActivationAgentScope = 'main' | 'subagent';

export interface ActivationEvent {
  readonly id: string;
  readonly name: string;
  readonly source: string;
  readonly trigger: ActivationTrigger;
  readonly ts: string;
  readonly agentScope: ActivationAgentScope;
}

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ACTIVATION_RE = /<(?:step-skill-loaded|skill-loaded)\s+name="([^"]+)"(?:\s+source="([^"]+)")?/g;

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((block) => {
    if (typeof block !== 'object' || block === null) return '';
    const type = (block as { type?: string }).type;
    return type === 'text' && typeof (block as { text?: string }).text === 'string' ? (block as { text: string }).text : '';
  }).filter(Boolean).join('\n');
}

function validName(name: string): boolean {
  return NAME_RE.test(name);
}

function fallbackId(event: Pick<ActivationEvent, 'name' | 'source' | 'trigger' | 'ts'>, index: number): string {
  const digest = createHash('sha1').update(`${event.name}\0${event.source}\0${event.trigger}\0${event.ts}\0${index}`).digest('hex');
  return `sha1:${digest}`;
}

function parseEnvelopes(
  text: string,
  ts: string,
  agentScope: ActivationAgentScope,
  trigger: ActivationTrigger,
  idOf: (name: string, index: number) => string,
): ActivationEvent[] {
  const out: ActivationEvent[] = [];
  ACTIVATION_RE.lastIndex = 0;
  const seen = new Map<string, number>();
  for (const match of text.matchAll(ACTIVATION_RE)) {
    const name = match[1] ?? '';
    if (!validName(name)) continue;
    const source = match[2] ?? 'unknown';
    const index = seen.get(name) ?? 0;
    seen.set(name, index + 1);
    out.push({ id: idOf(name, index), name, source, trigger, ts, agentScope });
  }
  return out;
}

function parseToolResult(block: Record<string, unknown>, ts: string, agentScope: ActivationAgentScope): ActivationEvent[] {
  if (block['is_error'] === true) return [];
  const text = textOf(block['content']).trimStart();
  if (!text.startsWith('<step-skill-loaded') && !text.startsWith('<skill-loaded')) return [];
  const header = text.split('\n', 1)[0]!;
  const name = /<(?:step-skill-loaded|skill-loaded)\s+name="([^"]+)"/.exec(header)?.[1] ?? '';
  if (!validName(name)) return [];
  const source = /\bsource="([^"]+)"/.exec(header)?.[1] ?? 'unknown';
  const toolUseId = typeof block['tool_use_id'] === 'string' ? block['tool_use_id'] : '';
  const id = toolUseId !== '' ? `${toolUseId}:${name}:0` : fallbackId({ name, source, trigger: 'tool', ts }, 0);
  return [{ id, name, source, trigger: 'tool', ts, agentScope }];
}

/** 从一条存储消息提取主动激活。origin=user 的信封只保留为 unclassified。 */
export function activationsFromMessage(message: StoredMessage, agentScope: ActivationAgentScope): ActivationEvent[] {
  const ts = message.ts;
  const content = message.message.content;
  if (Array.isArray(content)) {
    const out: ActivationEvent[] = [];
    for (const raw of content) {
      if (typeof raw !== 'object' || raw === null) continue;
      const block = raw as unknown as Record<string, unknown>;
      if (block['type'] === 'tool_result') out.push(...parseToolResult(block, ts, agentScope));
    }
    if (out.length > 0) return out;
  }
  const text = textOf(content);
  if (text === '') return [];
  const kind = message.origin.kind;
  if (kind === 'user') {
    return parseEnvelopes(text, ts, agentScope, 'unclassified', (name, index) => `${message.id}:${name}:${index}`);
  }
  if (kind !== 'injection') return [];
  const trigger = text.includes('<command:') ? 'command' : 'injection';
  return parseEnvelopes(text, ts, agentScope, trigger, (name, index) => `${message.id}:${name}:${index}`);
}

/** 主会话只接受 context.append_message；压缩载荷不重复计数。 */
export function activationsFromWireEvent(event: unknown): ActivationEvent[] {
  if (typeof event !== 'object' || event === null) return [];
  const wire = event as { type?: string; ts?: string; message?: StoredMessage };
  if (wire.type !== 'context.append_message' || wire.message === undefined) return [];
  const message = wire.ts !== undefined && wire.message.ts === undefined ? { ...wire.message, ts: wire.ts } : wire.message;
  return activationsFromMessage(message, 'main');
}

/** 子 Agent 的 full.jsonl 每行直接是一条 StoredMessage。 */
export function activationsFromSubagentMessage(message: StoredMessage): ActivationEvent[] {
  return activationsFromMessage(message, 'subagent');
}

/**
 * 处理一段日志文本并返回完整行字节边界。残行不推进，完整坏行跳过但推进。
 * 预过滤含激活信封的行，避免把大部分无关日志交给 JSON.parse。
 */
export function applyActivationText(events: ActivationEvent[], text: string, agentScope: ActivationAgentScope): number {
  let consumed = 0;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const lineBytes = Buffer.byteLength(line, 'utf8') + (i < lines.length - 1 ? 1 : 0);
    const tail = i === lines.length - 1 && !text.endsWith('\n');
    if (tail) break;
    consumed += lineBytes;
    if (!line.includes('<step-skill-loaded') && !line.includes('<skill-loaded')) continue;
    try {
      const data = JSON.parse(line) as unknown;
      const next = agentScope === 'main' ? activationsFromWireEvent(data) : activationsFromSubagentMessage(data as StoredMessage);
      events.push(...next);
    } catch {
      // 完整坏行不阻断整桶，也不在下一次重复读取。
    }
  }
  return consumed;
}
