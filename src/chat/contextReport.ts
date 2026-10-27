/**
 * `/context` 命令的上下文分解报告。
 *
 * 显示当前上下文窗口的 token 占用分解：
 * - system prompt（分段：prefix / skills / subagents / AGENTS.md / memory / sessionContext）
 * - tools schema
 * - messages（历史；再按 user inputs / tool results / assistant answers / reasoning /
 *   tool calls / injected context 分子项，有图片时在 messages 行给出图片数与估算 token）
 * - 总计 vs 上限，以及压缩预留后的可用余量
 *
 * 与 `/usage` 的区别：`/usage` 是跨轮累计统计（token 用量、缓存命中），
 * `/context` 是当前窗口快照（各部分此刻各占多少）。
 *
 * 计数来源有两层：StepFun tokenizer 精确计数（`tokenCounts` 存在时）与本地结构估算。
 * 精确计数整体缺失时不要混用——半份精确半份估算比纯估算更难解释。
 */

import type Anthropic from '@anthropic-ai/sdk';
import { estimateTextTokens, estimateTokens, PER_IMAGE_TOKENS } from '../agent/compaction/compact.js';
import { toAnthropicTools } from '../tools/index.js';
import { forEachBlockDeep, isSystemAuthoredUser, type StoredMessage } from '../agent/message.js';
import type { ContextTokenCounts } from '../provider/tokenCount.js';

export interface ContextReportOptions {
  /** 静态前缀 */
  prefix: string;
  /** skill 清单文本（已生成） */
  skills: string;
  /** 子 agent 清单文本（已生成） */
  subagents: string;
  /** AGENTS.md 正文 */
  agentsMd: string;
  /** memory 段正文 */
  memory: string;
  /** SessionStart hook stdout */
  sessionContext: string;
  /** 消息历史 */
  messages: readonly StoredMessage[];
  /** 上下文上限（maxContextSize） */
  maxContextSize: number;
  /** 压缩预留 token（[compaction] reserved_tokens）。用于计算预留后剩余可用量。 */
  reserveTokens?: number;
  /** 已组装并实际发送的 system prompt；缺省时按上面的分段现拼（测试/旧调用方用）。 */
  system?: string;
  /** 实际发送的工具定义；缺省时取全量工具。 */
  tools?: readonly Anthropic.Tool[];
  /** StepFun tokenizer 精确计数；缺失或任一段失败时用本地估算。 */
  tokenCounts?: ContextTokenCounts | null;
}

export interface ContextBreakdown {
  label: string;
  tokens: number;
  note?: string;
}

/** 消息历史按“模型读到的内容类型”分解的一条。count 是条目数（块/条），供 note 使用。 */
export interface MessageCategoryBreakdown extends ContextBreakdown {
  count: number;
}

type MessageCategoryKey =
  | 'user'
  | 'toolResults'
  | 'answers'
  | 'reasoning'
  | 'toolCalls'
  | 'injected';

/**
 * 把消息历史按内容类型分解：用户输入、工具结果、助手回答、思考、工具调用、注入上下文。
 *
 * 为什么单列：`/context` 原先只给一个 messages 总数，回答不了“上下文是被对话撑大的
 * 还是被工具结果撑大的”。压缩与裁剪要按类型区别对待（工具结果可清、用户原话要保真），
 * 监控先得能看见各类占比。
 *
 * 计数口径与 {@link estimateTokens} 一致：文本按 ASCII÷4 + 非 ASCII×1，图片按固定常数，
 * 不按 base64 字符数虚增。分类通过把每条消息拆成单块 synthetic 消息后复用 estimateTokens，
 * 避免第二套块计价公式与 compact.ts 漂移。
 */
export function estimateMessageCategories(messages: readonly StoredMessage[]): MessageCategoryBreakdown[] {
  const buckets: Record<MessageCategoryKey, StoredMessage[]> = {
    user: [],
    toolResults: [],
    answers: [],
    reasoning: [],
    toolCalls: [],
    injected: [],
  };

  for (const sm of messages) {
    const msg = sm.message;
    if (typeof msg.content === 'string') {
      const key: MessageCategoryKey =
        msg.role === 'user'
          ? (isSystemAuthoredUser(sm.origin) ? 'injected' : 'user')
          : msg.role === 'assistant'
            ? 'answers'
            : 'injected';
      buckets[key].push(sm);
      continue;
    }
    for (const block of msg.content) {
      const synthetic: StoredMessage = {
        ...sm,
        message: { ...msg, content: [block] } as Anthropic.MessageParam,
      };
      if (block.type === 'tool_result') {
        buckets.toolResults.push(synthetic);
        continue;
      }
      if (msg.role === 'user') {
        buckets[isSystemAuthoredUser(sm.origin) ? 'injected' : 'user'].push(synthetic);
      } else if (msg.role === 'assistant') {
        if (block.type === 'text') buckets.answers.push(synthetic);
        else if (block.type === 'thinking') buckets.reasoning.push(synthetic);
        else if (block.type === 'tool_use') buckets.toolCalls.push(synthetic);
        else buckets.answers.push(synthetic);
      } else {
        buckets.injected.push(synthetic);
      }
    }
  }

  const make = (label: string, key: MessageCategoryKey): MessageCategoryBreakdown => {
    const bucket = buckets[key];
    return {
      label,
      tokens: estimateTokens(bucket),
      count: bucket.length,
      note: bucket.length > 0 ? `${bucket.length} 块` : undefined,
    };
  };

  return [
    make('  user inputs', 'user'),
    make('  tool results', 'toolResults'),
    make('  assistant answers', 'answers'),
    make('  reasoning', 'reasoning'),
    make('  tool calls', 'toolCalls'),
    make('  injected context', 'injected'),
  ];
}

/** 统计消息历史里的图片块数（含 tool_result 内嵌图片）。 */
function countImageBlocks(messages: readonly StoredMessage[]): number {
  let images = 0;
  for (const m of messages) {
    forEachBlockDeep(m.message.content, (block) => {
      if (block.type === 'image') images++;
    });
  }
  return images;
}

/** 按 % 格式化占比。 */
function pct(tokens: number, total: number): string {
  if (total === 0) return '—';
  return `${((tokens / total) * 100).toFixed(1)}%`;
}

/** 紧凑数字（千分位）。 */
function fmt(n: number): string {
  return n.toLocaleString('en-US');
}

/** 一行渲染。 */
function row(label: string, tokens: number, total: number, note?: string): string {
  const labelPart = label.padEnd(16);
  const tokPart = fmt(tokens).padStart(10);
  const pctPart = pct(tokens, total).padStart(6);
  const notePart = note !== undefined ? `  ${note}` : '';
  return `  ${labelPart}${tokPart}  ${pctPart}${notePart}`;
}

/** 把分段估算按比例摊到精确总数上，保证子项相加恒等于父项。 */
function scaleToTotal(parts: readonly ContextBreakdown[], total: number): ContextBreakdown[] {
  const sum = parts.reduce((acc, p) => acc + p.tokens, 0);
  if (sum <= 0 || sum === total) return [...parts];
  const factor = total / sum;
  const scaled = parts.map((p) => ({ ...p, tokens: Math.round(p.tokens * factor) }));
  const diff = total - scaled.reduce((acc, p) => acc + p.tokens, 0);
  if (diff !== 0 && scaled.length > 0) {
    // 把取整残差落在最大分段上，避免给一个 0 token 的行加出负数。
    let target = 0;
    for (let i = 1; i < scaled.length; i++) {
      if (scaled[i]!.tokens > scaled[target]!.tokens) target = i;
    }
    scaled[target] = { ...scaled[target]!, tokens: Math.max(0, scaled[target]!.tokens + diff) };
  }
  return scaled;
}

/**
 * 生成上下文分解报告文本。
 */
export function generateContextReport(opts: ContextReportOptions): string {
  // 直接使用预计算的文本，分段统计
  const prefixTokens = estimateTextTokens(opts.prefix);
  const skillsTokens = opts.skills !== '' ? estimateTextTokens(opts.skills) : 0;
  const subagentsTokens = opts.subagents !== '' ? estimateTextTokens(opts.subagents) : 0;
  const agentsMdTokens = opts.agentsMd !== '' ? estimateTextTokens(opts.agentsMd) : 0;
  const memoryTokens = opts.memory !== '' ? estimateTextTokens(opts.memory) : 0;
  const sessionCtxTokens = opts.sessionContext !== '' ? estimateTextTokens(opts.sessionContext) : 0;

  const estimatedSystemParts: ContextBreakdown[] = [
    { label: '  prefix', tokens: prefixTokens },
    { label: '  skills', tokens: skillsTokens, note: opts.skills === '' ? '(无)' : undefined },
    { label: '  subagents', tokens: subagentsTokens, note: opts.subagents === '' ? '(无)' : undefined },
    { label: '  AGENTS.md', tokens: agentsMdTokens, note: opts.agentsMd === '' ? '(无)' : undefined },
    { label: '  memory', tokens: memoryTokens, note: opts.memory === '' ? '(无/未开)' : undefined },
    { label: '  sessionContext', tokens: sessionCtxTokens, note: opts.sessionContext === '' ? '(无)' : undefined },
  ];

  // 工具 schema token
  const tools = opts.tools ?? toAnthropicTools();
  const estimatedToolsTokens = tools.length === 0 ? 0 : estimateTextTokens(JSON.stringify(tools));

  // 消息历史 token
  const estimatedMessagesTokens = estimateTokens(opts.messages);
  const estimatedMessageParts = estimateMessageCategories(opts.messages);
  const imageCount = countImageBlocks(opts.messages);
  const imageTokens = imageCount * PER_IMAGE_TOKENS;

  const counts = opts.tokenCounts ?? null;
  const systemTokens = counts?.systemPrompt ?? estimatedSystemParts.reduce((acc, p) => acc + p.tokens, 0);
  const toolsTokens = counts?.tools ?? estimatedToolsTokens;
  const messagesTokens = counts?.messages ?? estimatedMessagesTokens;
  const overheadTokens = counts?.overhead ?? 0;
  const total = counts?.total ?? systemTokens + toolsTokens + messagesTokens;

  // 精确计数只给到父项时，子项按估算结构比例摊派，保证「子项和 = 父项」。
  const systemParts = counts === null ? estimatedSystemParts : scaleToTotal(estimatedSystemParts, systemTokens);
  const messageParts = counts === null ? estimatedMessageParts : scaleToTotal(estimatedMessageParts, messagesTokens);

  const lines: string[] = [];

  // 表头
  const countSource = counts?.source ?? 'stepfun-tokenizer';
  const countLabel = countSource === 'openai-tokenizer' ? 'OpenAI tokenizer 计数（本地近似）' : 'tokenizer 精确计数';
  lines.push(counts === null ? '上下文窗口分解（本地估算）' : `上下文窗口分解（${countLabel}）`);
  lines.push('');
  if (counts !== null && countSource === 'openai-tokenizer') {
    lines.push(`  计数来源: gpt-tokenizer${counts.encoding !== undefined ? ` (${counts.encoding})` : ''}；非平台精确计数`);
  }
  lines.push(`  ${'组件'.padEnd(16)}${'tokens'.padStart(10)}  ${'占比'.padStart(6)}`);
  lines.push(`  ${'─'.repeat(16)}${'─'.repeat(10)}  ${'─'.repeat(6)}`);

  // system prompt（分段展示）
  lines.push(row('system prompt', systemTokens, total));
  for (const p of systemParts) {
    if (p.tokens > 0 || p.note !== undefined) {
      lines.push(row(p.label, p.tokens, total, p.note));
    }
  }

  // tools
  lines.push(row('tools schema', toolsTokens, total, `(${tools.length} 个工具)`));

  // messages
  const imageNote = imageCount > 0 ? `, ${imageCount} 图≈${fmt(imageTokens)} tokens` : '';
  lines.push(row('messages', messagesTokens, total, `(${opts.messages.length} 条${imageNote})`));
  for (const p of messageParts) {
    if (p.tokens > 0 || p.note !== undefined) {
      lines.push(row(p.label, p.tokens, total, p.note));
    }
  }

  // 请求开销只在精确计数下可见：本地估算没有这一项，编一个数反而不诚实
  if (counts !== null && overheadTokens > 0) {
    lines.push(row('请求开销', overheadTokens, total));
  }

  // 分隔线
  lines.push(`  ${'─'.repeat(16)}${'─'.repeat(10)}  ${'─'.repeat(6)}`);
  lines.push(row('合计', total, total));

  // 上限与占比
  lines.push('');
  const reserve = opts.reserveTokens ?? 0;
  const ctxPct = ((total / opts.maxContextSize) * 100).toFixed(1);
  const free = Math.max(0, opts.maxContextSize - total - reserve);
  lines.push(`  窗口上限: ${fmt(opts.maxContextSize)} tokens`);
  lines.push(`  当前占用: ${fmt(total)} tokens (${ctxPct}%)`);
  lines.push(`  压缩预留: ${fmt(reserve)} tokens`);
  lines.push(`  预留后可用: ${fmt(free)} tokens`);

  if (total + reserve >= opts.maxContextSize) {
    lines.push('  ⚠ 占用加预留已达上限，建议立即 /compact 或 /new');
  } else if (total > opts.maxContextSize * 0.9) {
    lines.push('  ⚠ 接近上限，建议 /compact 压缩历史');
  } else if (total > opts.maxContextSize * 0.7) {
    lines.push('  ⚠ 占用较高，长任务可能触发自动压缩');
  }

  return lines.join('\n');
}
