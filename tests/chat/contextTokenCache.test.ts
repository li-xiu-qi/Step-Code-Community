import { describe, expect, test } from 'vitest';
import { contextTokenCacheKey, type ContextTokenCacheKeyInput } from '../../src/chat/contextTokenCache.js';
import type { StepCodeConfig } from '../../src/config/config.js';

function config(overrides: Partial<StepCodeConfig> = {}): StepCodeConfig {
  return {
    provider: 'stepfun',
    model: 'step-3',
    baseUrl: 'https://api.stepfun.com/v1',
    anonymous: false,
    ...overrides,
  } as StepCodeConfig;
}

function input(overrides: Partial<ContextTokenCacheKeyInput> = {}): ContextTokenCacheKeyInput {
  return {
    config: config(),
    system: 'system prompt',
    tools: [{ name: 'bash' }],
    messages: [{ role: 'user', content: 'hello' }],
    ...overrides,
  };
}

describe('contextTokenCacheKey', () => {
  test('相同输入给出相同键', () => {
    expect(contextTokenCacheKey(input())).toBe(contextTokenCacheKey(input()));
  });

  test('键是 SHA-256 十六进制', () => {
    expect(contextTokenCacheKey(input())).toMatch(/^[0-9a-f]{64}$/);
  });

  test('渠道身份变化会换键', () => {
    const base = contextTokenCacheKey(input());
    expect(contextTokenCacheKey(input({ config: config({ model: 'step-3.7-flash' }) }))).not.toBe(base);
    expect(contextTokenCacheKey(input({ config: config({ baseUrl: 'https://api.stepfun.ai/v1' }) }))).not.toBe(base);
    expect(contextTokenCacheKey(input({ config: config({ anonymous: true }) }))).not.toBe(base);
  });

  test('system / tools / messages 变化都会换键', () => {
    const base = contextTokenCacheKey(input());
    expect(contextTokenCacheKey(input({ system: 'other' }))).not.toBe(base);
    expect(contextTokenCacheKey(input({ tools: [] }))).not.toBe(base);
    expect(contextTokenCacheKey(input({ messages: [{ role: 'user', content: 'other' }] }))).not.toBe(base);
  });
});
