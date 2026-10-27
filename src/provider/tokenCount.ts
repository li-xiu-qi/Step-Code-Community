import type Anthropic from '@anthropic-ai/sdk';
import { PROVIDER_PRESETS, type StepCodeConfig } from '../config/config.js';
import { VERSION } from '../version.js';
import { messagesToOpenAi, toolsToOpenAi } from './openaiCommon.js';

/**
 * StepFun 平台 tokenizer 的上下文分段计数结果。
 *
 * 四个分段都对应用户在 `/context` 里看到的行：system prompt、工具定义、消息历史，
 * 以及无法归入任一分段的请求开销（协议外壳、固定字段等）。`total` 直接取完整请求的
 * 计数，不用分段相加——相加会漏掉（或重复计算）协议开销，而上下文占用要看的是
 * 「这个请求发出去有多大」。
 */
export interface ContextTokenCounts {
  systemPrompt: number;
  tools: number;
  messages: number;
  overhead: number;
  total: number;
  /** 计数来源：StepFun 平台 tokenizer / OpenAI 家族本地 tokenizer。缺省按 StepFun 处理，兼容旧调用方。 */
  source?: 'stepfun-tokenizer' | 'openai-tokenizer';
  /** OpenAI 家族 tokenizer 的 encoding 名（source 为 openai-tokenizer 时带上，便于 UI 标注）。 */
  encoding?: string;
}

/** tokenizer 计数入参：与当轮真实请求同构的 system / tools / messages。 */
export interface CountContextTokensOptions {
  config: StepCodeConfig;
  system: string;
  tools: readonly Anthropic.Tool[];
  messages: readonly Anthropic.MessageParam[];
  signal?: AbortSignal;
}

/** StepFun tokenizer 已知宿主。只认这两个域名，避免把密钥发到同名第三方端点。 */
const STEP_TOKEN_COUNT_HOSTS = new Set(['api.stepfun.com', 'api.stepfun.ai']);

/** 单次计数超时。tokenizer 不生成内容，10 秒足够；超时按失败处理并回退本地估算。 */
const TOKEN_COUNT_TIMEOUT_MS = 10_000;

function protocolOf(config: StepCodeConfig): string {
  return PROVIDER_PRESETS[config.provider]?.protocol ?? 'anthropic';
}

function hostOf(baseUrl: string): string | null {
  try {
    return new URL(baseUrl).hostname;
  } catch {
    return null;
  }
}

/**
 * 是否走 StepFun tokenizer：协议已知（anthropic / openai）且 base_url 指向 StepFun 宿主。
 *
 * `openai_responses` 不支持：官方 token-count 契约只覆盖 Messages 与 Chat Completions，
 * Responses 的 input_tokens 语义不同，硬发请求形状会拿到不可比的数量。
 */
export function supportsStepTokenCount(config: StepCodeConfig): boolean {
  const protocol = protocolOf(config);
  if (protocol !== 'anthropic' && protocol !== 'openai') return false;
  const host = hostOf(config.baseUrl);
  return host !== null && STEP_TOKEN_COUNT_HOSTS.has(host);
}

/** 供测试与诊断复用：按协议推导 token-count 端点。 */
export function stepTokenCountUrl(config: StepCodeConfig): string {
  const base = config.baseUrl.replace(/\/+$/, '');
  const hasV1 = (() => {
    try {
      return new URL(base).pathname.replace(/\/+$/, '').endsWith('/v1');
    } catch {
      return false;
    }
  })();
  if (protocolOf(config) === 'anthropic') {
    return hasV1 ? `${base}/messages/count_tokens` : `${base}/v1/messages/count_tokens`;
  }
  return hasV1 ? `${base}/token/count` : `${base}/v1/token/count`;
}

/**
 * 是否是 OpenAI 家族模型名。只按模型名判断，不按 base_url：第三方 OpenAI 兼容网关
 * 也可能挂 `gpt-4o-mini`，此时用 GPT tokenizer 仍比本地字符估算更接近；
 * 但非 OpenAI 模型名（step-*、claude-*、deepseek-* 等）绝不套 GPT BPE。
 */
export function isOpenAiFamilyModel(model: string): boolean {
  return /^(gpt|chatgpt|o1|o3|o4)(?:[.-]|$)/i.test(model);
}

/** OpenAI 家族且协议为 openai 时才走本地 GPT tokenizer；Anthropic/Responses 不套用。 */
export function supportsOpenAITokenCount(config: StepCodeConfig): boolean {
  return protocolOf(config) === 'openai' && isOpenAiFamilyModel(config.model);
}

/**
 * OpenAI 家族模型的本地 tokenizer 回退。
 *
 * 定位是“比本地字符估算更接近的近似”，不是平台精确计数：OpenAI 没有公开的
 * pre-request count_tokens 端点，tools/messages 的协议外壳仍会与真实计费有偏差。
 * 因此返回 `source: 'openai-tokenizer'`，UI 必须与 StepFun 精确计数分开标注。
 *
 * 依赖懒加载：只有真走到 OpenAI 家族分支时才 import gpt-tokenizer，避免非 OpenAI
 * 渠道为词表付出启动与体积成本。
 */
async function countOpenAiTokens(options: CountContextTokensOptions): Promise<ContextTokenCounts | null> {
  const { config, system, tools, messages } = options;
  const { modelToEncodingMap } = await import('gpt-tokenizer/mapping');
  const known = modelToEncodingMap[config.model as keyof typeof modelToEncodingMap];
  const encoding = known ?? (isOpenAiFamilyModel(config.model) ? 'o200k_base' : null);
  // 只接现代 GPT 家族的两套 encoding； legacy gpt2/r50k/p50k 不回退，继续本地估算。
  if (encoding !== 'o200k_base' && encoding !== 'cl100k_base') return null;

  const tokenizer = encoding === 'cl100k_base'
    ? await import('gpt-tokenizer/encoding/cl100k_base')
    : await import('gpt-tokenizer/encoding/o200k_base');
  const countTokens = tokenizer.countTokens;

  const systemTokens = system === '' ? 0 : countTokens(system);
  const openAiTools = tools.length === 0 ? [] : toolsToOpenAi([...tools]);
  const toolTokens = openAiTools.length === 0 ? 0 : countTokens(JSON.stringify(openAiTools));
  const openAiMessages = messagesToOpenAi('', [...messages], true);
  const messageTokens = openAiMessages.length === 0 ? 0 : countTokens(JSON.stringify(openAiMessages));
  const total = systemTokens + toolTokens + messageTokens;

  return {
    systemPrompt: systemTokens,
    tools: toolTokens,
    messages: messageTokens,
    overhead: 0,
    total,
    source: 'openai-tokenizer',
    encoding,
  };
}

interface TokenCountRequestBody {
  messages: unknown[];
  tools?: unknown[];
  /** 仅 Anthropic 协议使用：system 走顶层字段，不进 messages。 */
  system?: string;
}

function readPositiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

async function countOne(
  config: StepCodeConfig,
  request: TokenCountRequestBody,
  signal?: AbortSignal,
): Promise<number | null> {
  const protocol = protocolOf(config);
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    // 自报家门：诚实标识客户端与版本，便于上游识别与归因。
    'user-agent': `step-code/${VERSION}`,
    'x-atg-source': 'step-code',
  };
  // 匿名渠道（免鉴权端点）不发凭据；带空值 token 反而可能被上游判 401。
  if (config.anonymous !== true) {
    if (protocol === 'anthropic') {
      headers['x-api-key'] = config.apiKey ?? '';
      headers['anthropic-version'] = '2023-06-01';
    } else {
      headers.authorization = `Bearer ${config.apiKey ?? ''}`;
    }
  }

  const body: Record<string, unknown> = {
    model: config.model,
    messages: request.messages,
  };
  if (request.tools !== undefined) body.tools = request.tools;
  if (protocol === 'anthropic' && request.system !== undefined) body.system = request.system;

  try {
    const response = await fetch(stepTokenCountUrl(config), {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: signal ?? AbortSignal.timeout(TOKEN_COUNT_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const payload: unknown = await response.json();
    if (protocol === 'anthropic') {
      return readPositiveInt((payload as { input_tokens?: unknown }).input_tokens);
    }
    return readPositiveInt((payload as { data?: { total_tokens?: unknown } }).data?.total_tokens);
  } catch {
    // 任何传输 / 解析失败都按「拿不到精确计数」处理，由调用方回退本地估算。
    return null;
  }
}

/**
 * 通过 StepFun tokenizer 统计当前上下文占用。
 *
 * 分段请求都带一个空请求基线，用来剥掉协议外壳；`total` 另发一次完整请求，
 * 因此报出去的数字就是真实请求体量，而不是分段相加的近似。任一段失败即整体回退
 * （返回 null）——半份精确计数混半份估算会比纯估算更难解释。
 */
export async function countContextTokens(options: CountContextTokensOptions): Promise<ContextTokenCounts | null> {
  const { config, system, tools, messages, signal } = options;
  if (!supportsStepTokenCount(config)) {
    // 非 StepFun 渠道不再一律本地估算：OpenAI 家族走 gpt-tokenizer 近似，其它仍返回 null。
    if (supportsOpenAITokenCount(config)) return countOpenAiTokens(options);
    return null;
  }
  if (config.anonymous !== true && (config.apiKey === undefined || config.apiKey === '')) return null;
  if (config.model === '') return null;

  const protocol = protocolOf(config);
  const openAiMessages = protocol === 'openai' ? messagesToOpenAi('', [...messages], true) : [];
  const emptyRequest: TokenCountRequestBody = { messages: [] };
  const systemRequest: TokenCountRequestBody =
    protocol === 'anthropic'
      ? { messages: [], system }
      : { messages: [{ role: 'system', content: system }] };
  const toolsRequest: TokenCountRequestBody =
    protocol === 'anthropic' ? { messages: [], tools: [...tools] } : { messages: [], tools: toolsToOpenAi([...tools]) };
  const messagesRequest: TokenCountRequestBody =
    protocol === 'anthropic' ? { messages: [...messages] } : { messages: openAiMessages };
  const fullRequest: TokenCountRequestBody =
    protocol === 'anthropic'
      ? {
          messages: [...messages],
          ...(system !== '' ? { system } : {}),
          ...(tools.length > 0 ? { tools: [...tools] } : {}),
        }
      : { messages: messagesToOpenAi(system, [...messages], true), ...(tools.length > 0 ? { tools: toolsToOpenAi([...tools]) } : {}) };

  const [empty, systemTokens, toolsTokens, messagesTokens, total] = await Promise.all([
    countOne(config, emptyRequest, signal),
    system === '' ? Promise.resolve(0) : countOne(config, systemRequest, signal),
    tools.length === 0 ? Promise.resolve(0) : countOne(config, toolsRequest, signal),
    messages.length === 0 ? Promise.resolve(0) : countOne(config, messagesRequest, signal),
    countOne(config, fullRequest, signal),
  ]);

  if (empty === null || systemTokens === null || toolsTokens === null || messagesTokens === null || total === null) {
    return null;
  }

  const systemPrompt = Math.max(0, systemTokens - empty);
  const toolTokens = Math.max(0, toolsTokens - empty);
  const messageTokens = Math.max(0, messagesTokens - empty);
  const overhead = Math.max(0, total - systemPrompt - toolTokens - messageTokens);
  return {
    systemPrompt,
    tools: toolTokens,
    messages: messageTokens,
    overhead,
    total,
    source: 'stepfun-tokenizer',
  };
}
