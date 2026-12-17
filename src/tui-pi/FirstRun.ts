/**
 * 首次运行与主动初始化配置引导（pi-tui 版）。
 *
 * 流程：选接入方式 → （自定义时）输 base_url → 粘贴 API key → 只读 /models 连通性校验
 *       → 选默认模型（或输入自定义模型 ID）→ 汇总确认 → 统一落盘。
 *
 * 落盘动作全部延后至确认步骤执行，避免中途 Esc 取消时留下半截配置：
 * - 写入 `[providers.<渠道>]` 的 base_url 与 api_key；
 * - 写入 `[models.<别名>]` 并将顶层 model 指向该别名。
 *
 * 全程只开一个 TuiAltScreen，步骤之间换内容而不是换屏：alt 屏接管 stdin 与光标，
 * 多个屏并存会争输入。
 */
import { ProcessTerminal, TuiAltScreen } from '@earendil-works/pi-tui';
import type { TUI } from '@earendil-works/pi-tui';
import { saveDefaultModel, saveModelAlias, saveProviderKey } from '../config/config.js';
import { t } from '../i18n.js';
import { Banner, askLine, showPicker } from './pickers.js';
import { c } from './theme.js';

export type FirstRunMode = 'firstRun' | 'init';

export type FirstRunResult =
  | { kind: 'configured'; apiKey: string; provider: string; model: string }
  /**
   * 用户选了「查看文档，稍后手动配置」。与 cancel 分开：这条路径要在退出后把文档链接
   * 打到终端上，否则 TUI 一清屏，用户刚选的那个链接就消失了（先前两者都返回 cancel，
   * 于是进程静默退出，选这一项等于什么也没得到）。
   */
  | { kind: 'docs'; url: string }
  | { kind: 'cancel' };

export interface PresetModelOption {
  alias: string;
  modelId: string;
  displayName: string;
  maxContext?: number;
}

export interface ProviderOption {
  /** 写进 [providers.<name>] 的渠道名。 */
  name: string;
  /** 显示名的 i18n key。存 key 而非文案：模块级常量在 import 时求值会把语言固化。 */
  labelKey: string;
  baseUrl: string;
  models: PresetModelOption[];
}

export const PROVIDER_OPTIONS: ProviderOption[] = [
  {
    name: 'stepfun-plan',
    labelKey: 'firstRun.optionPlan',
    baseUrl: 'https://api.stepfun.com/step_plan/v1',
    models: [
      { alias: 'step5-official', modelId: 'step-5', displayName: 'Step 5 (Official)', maxContext: 300000 },
      { alias: 'step5', modelId: 'step-5-preview', displayName: 'Step 5 Preview', maxContext: 300000 },
      { alias: 'step37-flash', modelId: 'step-3.7-flash', displayName: 'Step 3.7 Flash', maxContext: 262144 },
      { alias: 'step35-flash', modelId: 'step-3.5-flash-2603', displayName: 'Step 3.5 Flash 2603', maxContext: 262144 },
      { alias: 'router', modelId: 'step-router-v1', displayName: 'Step Router V1', maxContext: 262144 },
    ],
  },
  {
    name: 'stepfun',
    labelKey: 'firstRun.optionApi',
    baseUrl: 'https://api.stepfun.com/v1',
    models: [
      { alias: 'step37', modelId: 'step-3.7-flash', displayName: 'Step 3.7 Flash', maxContext: 262144 },
      { alias: 'step35', modelId: 'step-3.5-flash-2603', displayName: 'Step 3.5 Flash 2603', maxContext: 262144 },
    ],
  },
  { name: 'custom', labelKey: 'firstRun.optionCustom', baseUrl: 'https://', models: [] },
];

const DOCS_VALUE = '__docs__';
export const FIRST_RUN_DOCS_URL =
  'https://github.com/li-xiu-qi/Step-Code-Community/blob/step-code-community/docs/zh/quickstart.md#2-%E9%85%8D%E7%BD%AE-api-key';
/** 自定义渠道的模型别名与默认上下文窗口。 */
const CUSTOM_ALIAS = 'custom';
const DEFAULT_MAX_CONTEXT = 262144;
const VERIFY_TIMEOUT_MS = 10_000;

export type KeyVerifyResult =
  | { ok: true; modelCount: number }
  | { ok: false; reason: 'auth' | 'quota' | 'network' | 'http'; status?: number; detail: string };

/** 对 API key 做脱敏预览，避免完整密钥出现在终端屏幕。 */
export function maskApiKey(apiKey: string): string {
  if (apiKey.length <= 8) return '****';
  return `${apiKey.slice(0, 4)}...${apiKey.slice(-4)}`;
}

/**
 * 只读探测 `<baseUrl>/models`，确认 API key 与端点基本可用。
 * 不打印、不返回密钥原文；超时或网络异常统一归类为 network。
 */
export async function verifyApiKeyConnectivity(
  baseUrl: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<KeyVerifyResult> {
  const normalizedBase = baseUrl.trim().replace(/\/+$/, '');
  const endpoint = `${normalizedBase}/models`;
  try {
    const res = await fetchImpl(endpoint, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
    });
    if (res.ok) {
      let modelCount = 0;
      try {
        const body = (await res.json()) as { data?: unknown[] };
        if (Array.isArray(body?.data)) modelCount = body.data.length;
      } catch {
        // 某些兼容网关 /models 返回非标准 JSON，2xx 仍视为鉴权连通
      }
      return { ok: true, modelCount };
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, reason: 'auth', status: res.status, detail: `HTTP ${res.status}` };
    }
    if (res.status === 402) {
      return { ok: false, reason: 'quota', status: res.status, detail: `HTTP ${res.status}` };
    }
    return { ok: false, reason: 'http', status: res.status, detail: `HTTP ${res.status}` };
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    // 防御性脱敏：防止异常消息里偶发包含密钥
    const safe = apiKey.length > 0 ? raw.split(apiKey).join('***') : raw;
    return { ok: false, reason: 'network', detail: safe };
  }
}

function formatVerifyError(res: Extract<KeyVerifyResult, { ok: false }>): string {
  switch (res.reason) {
    case 'auth':
      return t('firstRun.verifyErrAuth', { status: res.status ?? 401 });
    case 'quota':
      return t('firstRun.verifyErrQuota', { status: res.status ?? 402 });
    case 'network':
      return t('firstRun.verifyErrNetwork', { detail: res.detail });
    case 'http':
      return t('firstRun.verifyErrHttp', { status: res.status ?? 500 });
  }
}

export interface FirstRunWizardIO {
  setBanner: (...extra: string[]) => void;
  pick: (opts: {
    title: string;
    subtitle?: string;
    hint?: string;
    items: { value: string; label: string; description?: string }[];
  }) => Promise<string | null>;
  ask: (placeholder: string, initialValue?: string, hint?: string) => Promise<string | null>;
  verify: (baseUrl: string, apiKey: string) => Promise<KeyVerifyResult>;
  save: (payload: {
    provider: string;
    baseUrl: string;
    apiKey: string;
    alias: string;
    modelId: string;
    displayName: string;
    maxContext: number;
  }) => void;
}

/**
 * 跑一遍交互式配置引导。返回 configured 时配置已落盘，调用方只需重载配置。
 *
 * 步骤流转用循环而不是递归：Esc 回退是常态路径（用户想改上一步的选择），
 * 递归实现会让回退变成栈增长。
 */
export async function runFirstRunPi(options: { mode?: FirstRunMode } = {}): Promise<FirstRunResult> {
  const mode = options.mode ?? 'firstRun';
  const titleText = mode === 'init' ? t('firstRun.initTitle') : t('firstRun.title');
  const tui = new TuiAltScreen(new ProcessTerminal(), undefined, undefined, {
    mouse: true,
  });
  const banner = new Banner();
  banner.setLines([c.accent(titleText), '']);
  tui.addChild(banner);
  tui.start();
  tui.requestRender();
  try {
    return await runFirstRunWizard(createTuiIO(tui, banner, titleText), mode);
  } finally {
    tui.stop();
  }
}

function createTuiIO(tui: TUI, banner: Banner, titleText: string): FirstRunWizardIO {
  return {
    setBanner: (...extra: string[]) => {
      banner.setLines([c.accent(titleText), ...extra, '']);
      tui.requestRender();
    },
    pick: (opts) => showPicker(tui, opts),
    ask: (placeholder, initialValue, hint) => askLine(tui, placeholder, initialValue, hint),
    verify: (baseUrl, apiKey) => verifyApiKeyConnectivity(baseUrl, apiKey),
    save: ({ provider, baseUrl, apiKey, alias, modelId, displayName, maxContext }) => {
      saveProviderKey(provider, 'base_url', baseUrl);
      saveProviderKey(provider, 'api_key', apiKey);
      saveModelAlias(alias, {
        provider,
        model: modelId,
        max_context_size: maxContext,
        display_name: displayName,
      });
      saveDefaultModel(alias);
    },
  };
}

/** 纯逻辑向导状态机（通过 IO 注入，便于 vitest 全路径单测）。 */
export async function runFirstRunWizard(
  io: FirstRunWizardIO,
  mode: FirstRunMode = 'firstRun',
): Promise<FirstRunResult> {
  let chosen: ProviderOption | null = null;
  let apiKey = '';
  let keyStatusBanner = t('firstRun.keyReady');
  let selectedModel: PresetModelOption | null = null;
  let step: 'select' | 'baseUrl' | 'key' | 'model' | 'confirm' = 'select';

  const titleText = mode === 'init' ? t('firstRun.initTitle') : t('firstRun.title');
  const hintText = mode === 'init' ? t('firstRun.initHint') : t('firstRun.hint');

  for (;;) {
    if (step === 'select') {
      io.setBanner();
      const picked = await io.pick({
        title: titleText,
        subtitle: hintText,
        items: [
          ...PROVIDER_OPTIONS.map((o) => ({ value: o.name, label: t(o.labelKey), description: o.baseUrl })),
          { value: DOCS_VALUE, label: t('firstRun.optionDocs'), description: FIRST_RUN_DOCS_URL },
        ],
      });
      if (picked === null) return { kind: 'cancel' };
      if (picked === DOCS_VALUE) {
        // 文档出口：不落盘，退出后由 cli 打印链接（stderr 在 tui.stop 之后才可靠）
        return { kind: 'docs', url: FIRST_RUN_DOCS_URL };
      }
      chosen = { ...PROVIDER_OPTIONS.find((o) => o.name === picked)! };
      step = chosen.name === 'custom' ? 'baseUrl' : 'key';
      continue;
    }

    if (step === 'baseUrl') {
      io.setBanner(c.dim(t('firstRun.confirmProvider', { label: chosen!.name })), c.accent(t('firstRun.baseUrlTitle')));
      const url = await io.ask(t('firstRun.baseUrlHint'), chosen!.baseUrl, t('firstRun.pasteEscHint'));
      if (url === null) {
        step = 'select';
        continue;
      }
      if (url.trim() === '') continue;
      chosen = { ...chosen!, baseUrl: url.trim() };
      step = 'key';
      continue;
    }

    if (step === 'key') {
      io.setBanner(
        c.dim(
          `${t('firstRun.confirmProvider', { label: chosen!.name })} · ${t('firstRun.confirmBaseUrl', { url: chosen!.baseUrl })}`,
        ),
        c.accent(t('firstRun.pasteTitle')),
      );
      const key = await io.ask(t('firstRun.pasteHint'), undefined, t('firstRun.pasteEscHint'));
      if (key === null) {
        step = chosen!.name === 'custom' ? 'baseUrl' : 'select';
        continue;
      }
      if (key.trim() === '') continue;
      apiKey = key.trim();

      // 先做只读 /models 连通性校验，暂不写盘；失败时允许重试或忽略继续
      const normalizedUrl = chosen!.baseUrl.trim().replace(/\/+$/, '');
      io.setBanner(
        c.dim(`${t('firstRun.confirmProvider', { label: chosen!.name })} · ${t('firstRun.confirmBaseUrl', { url: chosen!.baseUrl })}`),
        c.accent(t('firstRun.verifying', { url: normalizedUrl })),
      );
      const verifyRes = await io.verify(chosen!.baseUrl, apiKey);
      if (verifyRes.ok) {
        keyStatusBanner =
          verifyRes.modelCount > 0 ? t('firstRun.verifyOk', { count: verifyRes.modelCount }) : t('firstRun.keySaved');
        step = 'model';
        continue;
      }

      const errText = formatVerifyError(verifyRes);
      io.setBanner(
        c.dim(`${t('firstRun.confirmProvider', { label: chosen!.name })} · ${t('firstRun.confirmBaseUrl', { url: chosen!.baseUrl })}`),
        c.warn(errText),
      );
      const decision = await io.pick({
        title: t('firstRun.verifyFailedTitle'),
        subtitle: errText,
        items: [
          { value: 'retry', label: t('firstRun.verifyRetry'), description: t('firstRun.verifyRetryDesc') },
          { value: 'ignore', label: t('firstRun.verifyIgnore'), description: t('firstRun.verifyIgnoreDesc') },
        ],
      });
      if (decision === 'ignore') {
        keyStatusBanner = t('firstRun.keyReady');
        step = 'model';
      }
      // retry 或 Esc：留在 key 步骤重新输入
      continue;
    }

    if (step === 'model') {
      io.setBanner(
        c.dim(`${t('firstRun.confirmProvider', { label: chosen!.name })} · ${keyStatusBanner}`),
        c.accent(chosen!.models.length === 0 ? t('firstRun.customModelTitle') : t('firstRun.modelTitle')),
      );
      if (chosen!.models.length === 0) {
        const modelId = await io.ask(t('firstRun.customModelHint'), undefined, t('firstRun.pasteEscHint'));
        if (modelId === null) {
          step = 'key';
          continue;
        }
        if (modelId.trim() === '') continue;
        selectedModel = {
          alias: CUSTOM_ALIAS,
          modelId: modelId.trim(),
          displayName: modelId.trim(),
          maxContext: DEFAULT_MAX_CONTEXT,
        };
        step = 'confirm';
        continue;
      }
      const picked = await io.pick({
        title: t('firstRun.modelTitle'),
        subtitle: t('firstRun.modelHint'),
        hint: t('firstRun.modelEscHint'),
        items: chosen!.models.map((m) => ({ value: m.alias, label: m.displayName, description: m.modelId })),
      });
      if (picked === null) {
        step = 'key';
        continue;
      }
      const model = chosen!.models.find((m) => m.alias === picked)!;
      selectedModel = { ...model };
      step = 'confirm';
      continue;
    }

    // step === 'confirm'：汇总所有选择让用户核对一遍，确认后统一落盘
    const masked = maskApiKey(apiKey);
    io.setBanner(
      c.ok(t('firstRun.confirmTitle')),
      c.dim(t('firstRun.confirmProvider', { label: chosen!.name })),
      c.dim(t('firstRun.confirmBaseUrl', { url: chosen!.baseUrl })),
      c.dim(t('firstRun.confirmKey', { key: masked })),
      c.dim(t('firstRun.confirmModel', { model: `${selectedModel!.displayName} (${selectedModel!.modelId})` })),
      '',
    );
    const answer = await io.ask(t('firstRun.confirmHint'), undefined, t('firstRun.confirmEscHint'));
    if (answer !== null) {
      const trimmed = answer.trim().toLowerCase();
      if (trimmed === 'y' || trimmed === '') {
        io.save({
          provider: chosen!.name,
          baseUrl: chosen!.baseUrl,
          apiKey,
          alias: selectedModel!.alias,
          modelId: selectedModel!.modelId,
          displayName: selectedModel!.displayName,
          maxContext: selectedModel!.maxContext ?? DEFAULT_MAX_CONTEXT,
        });
        return { kind: 'configured', apiKey, provider: chosen!.name, model: selectedModel!.alias };
      }
    }
    // answer === null（Esc）或非 y 非空 → 返回模型选择步骤
    step = 'model';
  }
}
