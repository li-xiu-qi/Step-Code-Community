import { describe, expect, it } from 'vitest';
import { generateContextReport, estimateMessageCategories } from '../../src/chat/contextReport.js';
import { stored } from '../../src/agent/message.js';
import { estimateTokens } from '../../src/agent/compaction/compact.js';
import type Anthropic from '@anthropic-ai/sdk';
import type { ContextReportOptions } from '../../src/chat/contextReport.js';

function options(overrides: Partial<ContextReportOptions> = {}): ContextReportOptions {
  return {
    prefix: 'x',
    skills: '',
    subagents: '',
    agentsMd: '',
    memory: '',
    sessionContext: '',
    messages: [],
    maxContextSize: 100,
    reserveTokens: 10,
    tools: [],
    ...overrides,
  };
}

describe('generateContextReport', () => {
  it('本地估算下给出窗口占用、压缩预留与预留后可用量', () => {
    const text = generateContextReport(options());
    expect(text).toContain('上下文窗口分解（本地估算）');
    // prefix 'x' = 1 token；无工具无消息，合计就是 1
    expect(text).toContain('当前占用: 1 tokens (1.0%)');
    expect(text).toContain('压缩预留: 10 tokens');
    expect(text).toContain('预留后可用: 89 tokens');
  });

  it('tokenizer 精确计数优先，且请求开销单独成行', () => {
    const text = generateContextReport(
      options({
        tokenCounts: { systemPrompt: 40, tools: 30, messages: 20, overhead: 10, total: 100 },
        reserveTokens: 20,
        maxContextSize: 200,
      }),
    );
    expect(text).toContain('上下文窗口分解（tokenizer 精确计数）');
    expect(text).toContain('请求开销');
    expect(text).toContain('当前占用: 100 tokens (50.0%)');
    expect(text).toContain('预留后可用: 80 tokens');
  });

  it('精确计数下系统分段按比例摊派，子项和等于父项', () => {
    const text = generateContextReport(
      options({
        prefix: 'abcdefgh', // 2 tokens
        tokenCounts: { systemPrompt: 10, tools: 0, messages: 0, overhead: 0, total: 10 },
      }),
    );
    // 只有 prefix 一个非零分段，10 token 全落在它上面
    expect(text).toMatch(/prefix\s+10\s+100\.0%/);
  });

  it('占用加预留达到上限时给出明确告警', () => {
    const text = generateContextReport(
      options({
        maxContextSize: 20,
        reserveTokens: 10,
        tokenCounts: { systemPrompt: 10, tools: 0, messages: 0, overhead: 0, total: 10 },
      }),
    );
    expect(text).toContain('占用加预留已达上限');
  });

  it('消息条数进入 messages 行', () => {
    const text = generateContextReport(
      options({ messages: [stored({ role: 'user', content: 'hi' }, { kind: 'user' })] }),
    );
    expect(text).toContain('(1 条)');
  });

  it('消息分类子项相加等于 messages 估算，且覆盖用户/工具/助手/思考/注入', () => {
    const messages = [
      stored({ role: 'user', content: 'hello' }, { kind: 'user' }),
      stored(
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'result' }] },
        { kind: 'tool' },
      ),
      stored(
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'answer' },
            { type: 'thinking', thinking: 'why', signature: 's' },
            { type: 'tool_use', id: 't1', name: 'grep', input: { q: 'x' } },
          ] as unknown as Anthropic.MessageParam['content'],
        },
        { kind: 'assistant' },
      ),
      stored({ role: 'user', content: 'injected' }, { kind: 'injection' }),
    ];
    const parts = estimateMessageCategories(messages);
    const sum = parts.reduce((acc, p) => acc + p.tokens, 0);
    expect(sum).toBe(estimateTokens(messages));
    const byLabel = new Map(parts.map((p) => [p.label.trim(), p]));
    expect(byLabel.get('user inputs')?.count).toBe(1);
    expect(byLabel.get('tool results')?.count).toBe(1);
    expect(byLabel.get('assistant answers')?.count).toBe(1);
    expect(byLabel.get('reasoning')?.count).toBe(1);
    expect(byLabel.get('tool calls')?.count).toBe(1);
    expect(byLabel.get('injected context')?.count).toBe(1);
  });

  it('messages 行给出图片估算，并展开分类子项', () => {
    const text = generateContextReport(
      options({
        messages: [
          stored(
            {
              role: 'user',
              content: [
                { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
              ],
            },
            { kind: 'user' },
          ),
        ],
      }),
    );
    expect(text).toContain('1 图≈1,500 tokens');
    expect(text).toContain('user inputs');
  });

  it('OpenAI tokenizer 来源与 StepFun 精确计数分开标注', () => {
    const text = generateContextReport(
      options({
        tokenCounts: {
          systemPrompt: 40,
          tools: 30,
          messages: 20,
          overhead: 10,
          total: 100,
          source: 'openai-tokenizer',
          encoding: 'o200k_base',
        },
      }),
    );
    expect(text).toContain('OpenAI tokenizer 计数（本地近似）');
    expect(text).toContain('计数来源: gpt-tokenizer');
  });
});
