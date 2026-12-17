import { afterEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '../../src/i18n.js';
import {
  FIRST_RUN_DOCS_URL,
  PROVIDER_OPTIONS,
  maskApiKey,
  runFirstRunWizard,
  verifyApiKeyConnectivity,
  type FirstRunWizardIO,
  type KeyVerifyResult,
} from '../../src/tui-pi/FirstRun.js';

afterEach(() => {
  setLocale('zh');
});

function createMockIO(opts: {
  picks: (string | null)[];
  asks: (string | null)[];
  verify?: (baseUrl: string, apiKey: string) => Promise<KeyVerifyResult>;
}) {
  const picks = [...opts.picks];
  const asks = [...opts.asks];
  const saved: Parameters<FirstRunWizardIO['save']>[0][] = [];
  const banners: string[][] = [];
  const verifyCalls: { baseUrl: string; apiKey: string }[] = [];

  const io: FirstRunWizardIO = {
    setBanner: (...extra) => {
      banners.push(extra);
    },
    pick: vi.fn(async () => {
      if (picks.length === 0) throw new Error('unexpected pick() call');
      return picks.shift()!;
    }),
    ask: vi.fn(async () => {
      if (asks.length === 0) throw new Error('unexpected ask() call');
      return asks.shift()!;
    }),
    verify: vi.fn(async (baseUrl, apiKey) => {
      verifyCalls.push({ baseUrl, apiKey });
      if (opts.verify) return opts.verify(baseUrl, apiKey);
      return { ok: true, modelCount: 6 };
    }),
    save: vi.fn((payload) => {
      saved.push(payload);
    }),
  };

  return { io, saved, banners, verifyCalls };
}

describe('FirstRun 预设与工具函数', () => {
  it('stepfun-plan 预设包含正式版 step-5 与预览版 step-5-preview', () => {
    const plan = PROVIDER_OPTIONS.find((p) => p.name === 'stepfun-plan');
    expect(plan).toBeDefined();
    expect(plan!.models.map((m) => m.modelId)).toContain('step-5');
    expect(plan!.models.map((m) => m.modelId)).toContain('step-5-preview');
    expect(plan!.models[0]?.alias).toBe('step5-official');
  });

  it('maskApiKey 隐藏中间字符且短密钥返回 ****', () => {
    expect(maskApiKey('sk-1234567890abcd')).toBe('sk-1...abcd');
    expect(maskApiKey('short')).toBe('****');
  });
});

describe('verifyApiKeyConnectivity', () => {
  it('HTTP 200 且返回 data 数组时报告可用模型数量', async () => {
    const fakeFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('https://api.stepfun.com/step_plan/v1/models');
      expect((init?.headers as Record<string, string>)?.Authorization).toBe('Bearer sk-test-key');
      return new Response(JSON.stringify({ data: [{ id: 'step-5' }, { id: 'step-3.7-flash' }] }), { status: 200 });
    });
    const res = await verifyApiKeyConnectivity('https://api.stepfun.com/step_plan/v1/', 'sk-test-key', fakeFetch as typeof fetch);
    expect(res).toEqual({ ok: true, modelCount: 2 });
  });

  it('HTTP 401/403 归类为 auth，HTTP 402 归类为 quota，HTTP 500 归类为 http', async () => {
    const f401 = vi.fn(async () => new Response('Unauthorized', { status: 401 }));
    const f402 = vi.fn(async () => new Response('Quota exceeded', { status: 402 }));
    const f500 = vi.fn(async () => new Response('Server error', { status: 500 }));
    expect(await verifyApiKeyConnectivity('https://example.com/v1', 'sk-x', f401 as typeof fetch)).toMatchObject({
      ok: false,
      reason: 'auth',
      status: 401,
    });
    expect(await verifyApiKeyConnectivity('https://example.com/v1', 'sk-x', f402 as typeof fetch)).toMatchObject({
      ok: false,
      reason: 'quota',
      status: 402,
    });
    expect(await verifyApiKeyConnectivity('https://example.com/v1', 'sk-x', f500 as typeof fetch)).toMatchObject({
      ok: false,
      reason: 'http',
      status: 500,
    });
  });

  it('网络异常归类为 network 且对错误中的 key 原文脱敏', async () => {
    const secret = 'sk-super-secret-value';
    const fakeFetch = vi.fn(async () => {
      throw new Error(`connect failed with ${secret}`);
    });
    const res = await verifyApiKeyConnectivity('https://example.com/v1', secret, fakeFetch as typeof fetch);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe('network');
      expect(res.detail).not.toContain(secret);
      expect(res.detail).toContain('***');
    }
  });
});

describe('runFirstRunWizard 状态机', () => {
  it('选完模型后正常进入 confirm 步骤，确认后才统一落盘（回归修复死循环 Bug）', async () => {
    const { io, saved, verifyCalls } = createMockIO({
      picks: ['stepfun-plan', 'step5-official'],
      asks: ['sk-valid-12345678', ''],
    });
    const res = await runFirstRunWizard(io, 'init');
    expect(res).toEqual({
      kind: 'configured',
      apiKey: 'sk-valid-12345678',
      provider: 'stepfun-plan',
      model: 'step5-official',
    });
    expect(verifyCalls).toEqual([{ baseUrl: 'https://api.stepfun.com/step_plan/v1', apiKey: 'sk-valid-12345678' }]);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toEqual({
      provider: 'stepfun-plan',
      baseUrl: 'https://api.stepfun.com/step_plan/v1',
      apiKey: 'sk-valid-12345678',
      alias: 'step5-official',
      modelId: 'step-5',
      displayName: 'Step 5 (Official)',
      maxContext: 300000,
    });
  });

  it('确认页输入 n 退回模型选择，随后中途 Esc 取消时不写盘', async () => {
    const { io, saved } = createMockIO({
      picks: ['stepfun-plan', 'step5-official', null, null],
      asks: ['sk-valid-12345678', 'n', null],
    });
    const res = await runFirstRunWizard(io, 'firstRun');
    expect(res).toEqual({ kind: 'cancel' });
    expect(saved).toHaveLength(0);
  });

  it('连通校验失败后可选择重新输入 key，也可选择忽略校验继续', async () => {
    let attempt = 0;
    const { io, saved } = createMockIO({
      picks: ['stepfun-plan', 'retry', 'ignore', 'step37-flash'],
      asks: ['sk-bad-11111111', 'sk-still-bad-22222222', 'y'],
      verify: async () => {
        attempt += 1;
        return { ok: false, reason: 'auth', status: 401, detail: 'HTTP 401' };
      },
    });
    const res = await runFirstRunWizard(io, 'init');
    expect(attempt).toBe(2);
    expect(res.kind).toBe('configured');
    expect(saved).toHaveLength(1);
    expect(saved[0]?.apiKey).toBe('sk-still-bad-22222222');
    expect(saved[0]?.alias).toBe('step37-flash');
  });

  it('自定义渠道输入 base_url 和模型 ID 后同样进入 confirm 确认落盘', async () => {
    const { io, saved } = createMockIO({
      picks: ['custom'],
      asks: ['https://proxy.example.com/v1', 'sk-custom-99999999', 'my-model-v1', 'y'],
    });
    const res = await runFirstRunWizard(io, 'init');
    expect(res).toEqual({
      kind: 'configured',
      apiKey: 'sk-custom-99999999',
      provider: 'custom',
      model: 'custom',
    });
    expect(saved[0]).toMatchObject({
      provider: 'custom',
      baseUrl: 'https://proxy.example.com/v1',
      alias: 'custom',
      modelId: 'my-model-v1',
    });
  });

  it('选择查看文档直接返回 docs 路径且不落盘', async () => {
    const { io, saved } = createMockIO({
      picks: ['__docs__'],
      asks: [],
    });
    const res = await runFirstRunWizard(io, 'firstRun');
    expect(res).toEqual({ kind: 'docs', url: FIRST_RUN_DOCS_URL });
    expect(saved).toHaveLength(0);
  });
});
