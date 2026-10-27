import type Anthropic from '@anthropic-ai/sdk';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { StepCodeConfig } from '../../src/config/config.js';
import { countContextTokens, stepTokenCountUrl, supportsOpenAITokenCount, supportsStepTokenCount } from '../../src/provider/tokenCount.js';

function config(overrides: Partial<StepCodeConfig> = {}): StepCodeConfig {
  return {
    provider: 'stepfun',
    apiKey: 'test-key',
    baseUrl: 'https://api.stepfun.com',
    model: 'step-3.7-flash',
    ...overrides,
  } as StepCodeConfig;
}

const tools: Anthropic.Tool[] = [{ name: 'read', description: 'read file', input_schema: { type: 'object' } }];
const messages: Anthropic.MessageParam[] = [{ role: 'user', content: 'hello' }];

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('step token count support', () => {
  test('只对 StepFun 宿主且协议已知的渠道启用', () => {
    expect(supportsStepTokenCount(config())).toBe(true);
    expect(supportsStepTokenCount(config({ provider: 'openai', baseUrl: 'https://api.stepfun.com/v1' }))).toBe(true);
    expect(supportsStepTokenCount(config({ provider: 'anthropic', baseUrl: 'https://api.anthropic.com' }))).toBe(false);
    expect(supportsStepTokenCount(config({ provider: 'openai_responses', baseUrl: 'https://api.stepfun.com/v1' }))).toBe(false);
  });

  test('按协议推导 token-count 端点', () => {
    expect(stepTokenCountUrl(config())).toBe('https://api.stepfun.com/v1/messages/count_tokens');
    expect(stepTokenCountUrl(config({ provider: 'openai', baseUrl: 'https://api.stepfun.com/v1' }))).toBe(
      'https://api.stepfun.com/v1/token/count',
    );
  });
});

describe('countContextTokens', () => {
  test('anthropic 协议分段计数并剥掉空请求基线', async () => {
    const fetchMock = vi.fn(async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as {
        messages: unknown[];
        system?: string;
        tools?: unknown[];
      };
      let inputTokens: number;
      if (body.messages.length > 0 && body.system !== undefined && body.tools !== undefined) inputTokens = 20;
      else if (body.system !== undefined) inputTokens = 5;
      else if (body.tools !== undefined) inputTokens = 8;
      else if (body.messages.length > 0) inputTokens = 10;
      else inputTokens = 3;
      return { ok: true, json: async () => ({ input_tokens: inputTokens }) };
    });
    vi.stubGlobal('fetch', fetchMock);

    const counts = await countContextTokens({ config: config(), system: 'system', tools, messages });

    expect(counts).toEqual({
      systemPrompt: 2,
      tools: 5,
      messages: 7,
      overhead: 6,
      total: 20,
      source: 'stepfun-tokenizer',
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.stepfun.com/v1/messages/count_tokens',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'x-api-key': 'test-key', 'anthropic-version': '2023-06-01' }),
      }),
    );
  });

  test('openai 协议走 token/count 与 Bearer 鉴权', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ data: { total_tokens: 4 } }) }));
    vi.stubGlobal('fetch', fetchMock);

    const counts = await countContextTokens({
      config: config({ provider: 'openai', baseUrl: 'https://api.stepfun.com/v1' }),
      system: 'system',
      tools,
      messages,
    });

    expect(counts?.total).toBe(4);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.stepfun.com/v1/token/count',
      expect.objectContaining({ headers: expect.objectContaining({ authorization: 'Bearer test-key' }) }),
    );
    const toolsCall = fetchMock.mock.calls
      .map((call) => JSON.parse((call[1] as { body: string }).body) as { tools?: Array<{ type?: string }> })
      .find((body) => body.tools !== undefined);
    expect(toolsCall?.tools?.[0]?.type).toBe('function');
  });

  test('任一段失败即整体回退，不返回半份精确计数', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: { body: string }) => {
        const body = JSON.parse(init.body) as { messages: unknown[]; system?: string; tools?: unknown };
        // 完整请求缺 total_tokens → 该段失败
        if (body.messages.length > 0 && body.system !== undefined && body.tools !== undefined) {
          return { ok: true, json: async () => ({}) };
        }
        return { ok: true, json: async () => ({ input_tokens: 1 }) };
      }),
    );

    await expect(countContextTokens({ config: config(), system: 'system', tools, messages })).resolves.toBeNull();
  });

  test('非 StepFun 端点或缺 key 直接回退', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      countContextTokens({
        config: config({ provider: 'anthropic', baseUrl: 'https://api.anthropic.com' }),
        system: 'system',
        tools,
        messages,
      }),
    ).resolves.toBeNull();
    await expect(
      countContextTokens({ config: config({ apiKey: undefined }), system: 'system', tools, messages }),
    ).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('OpenAI 家族模型走 gpt-tokenizer 本地近似，且不发网络请求', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const counts = await countContextTokens({
      config: config({ provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' }),
      system: 'system',
      tools,
      messages,
    });

    expect(counts?.source).toBe('openai-tokenizer');
    expect(counts?.encoding).toBe('o200k_base');
    expect(counts?.total).toBeGreaterThan(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('非 OpenAI 模型名不套 GPT tokenizer，继续回退本地估算', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      countContextTokens({
        config: config({ provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'deepseek-chat' }),
        system: 'system',
        tools,
        messages,
      }),
    ).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('supportsOpenAITokenCount 只放行 openai 协议的 OpenAI 家族模型', () => {
    expect(supportsOpenAITokenCount(config({ provider: 'openai', model: 'gpt-4o-mini' }))).toBe(true);
    expect(supportsOpenAITokenCount(config({ provider: 'openai', model: 'step-3.7-flash' }))).toBe(false);
    expect(supportsOpenAITokenCount(config({ provider: 'anthropic', model: 'claude-sonnet-4' }))).toBe(false);
  });
});
