/**
 * Tool 执行失败的类型化分类与提示策略。
 *
 * 解决的问题：tool 执行失败（尤其 bash/run_command 类）此前只有通用的
 * 「工具 X 执行异常：{message}」回灌，没有按失败原因分类。模型收到通用错误后
 * 往往盲目重试同一命令，浪费轮次。
 *
 * 分类依据（按优先级）：
 * 1. ToolResult.errorCode（工具层已标记的结构化分类，最可靠）
 * 2. Error.code（Node.js 系统错误码：ENOENT/EACCES/EPERM/ETIMEDOUT）
 * 3. exit code + stderr 文本模式匹配（bash 类工具的非零退出）
 * 4. Error.message 文本模式匹配（兜底）
 *
 * 每类失败对应明确的提示策略：
 * - 可自愈（self-healable）：错误已回灌上下文，模型同回合自动换写法，不结束回合
 * - 不可自愈（not-self-healable）：明确停止并给针对性手动动作
 */

/** 失败类型枚举。 */
export type ToolFailureType =
  | 'command_not_found'    // 命令不存在（ENOENT / "command not found" / exit 127）
  | 'permission_denied'    // 权限拒绝（EACCES/EPERM / "Permission denied" / exit 126）
  | 'syntax_error'         // 语法或解析错误（可自愈：模型换写法重试）
  | 'timeout'              // 执行超时（ETIMEDOUT / TOOL_TIMEOUT）
  | 'file_not_found'       // 目标文件/目录不存在（ENOENT on specific path）
  | 'rate_limited'         // 限流（429，已有重试机制，此处仅标记）
  | 'unknown'              // 无法分类的通用错误

/** 提示策略。 */
export interface ToolFailureAdvice {
  /** 失败类型。 */
  type: ToolFailureType;
  /** 是否可自愈（模型同回合自动换写法，不结束回合）。 */
  selfHealable: boolean;
  /** i18n key 前缀（如 'toolFail.commandNotFound'）。 */
  i18nPrefix: string;
}

/** 失败类型 → 提示策略映射表。 */
const FAILURE_ADVICE: Record<ToolFailureType, ToolFailureAdvice> = {
  command_not_found: {
    type: 'command_not_found',
    selfHealable: false,
    i18nPrefix: 'toolFail.commandNotFound',
  },
  permission_denied: {
    type: 'permission_denied',
    selfHealable: false,
    i18nPrefix: 'toolFail.permissionDenied',
  },
  syntax_error: {
    type: 'syntax_error',
    selfHealable: true,
    i18nPrefix: 'toolFail.syntaxError',
  },
  timeout: {
    type: 'timeout',
    selfHealable: false,
    i18nPrefix: 'toolFail.timeout',
  },
  file_not_found: {
    type: 'file_not_found',
    selfHealable: true,
    i18nPrefix: 'toolFail.fileNotFound',
  },
  rate_limited: {
    type: 'rate_limited',
    selfHealable: true,
    i18nPrefix: 'toolFail.rateLimited',
  },
  unknown: {
    type: 'unknown',
    selfHealable: true,
    i18nPrefix: 'toolFail.unknown',
  },
};

/** Node.js 系统错误码 → 失败类型。 */
const ERRNO_MAP: Record<string, ToolFailureType> = {
  ENOENT: 'file_not_found',       // 可能是命令不存在或文件不存在，由后续 stderr 模式细化
  EACCES: 'permission_denied',
  EPERM: 'permission_denied',
  ETIMEDOUT: 'timeout',
  ESRCH: 'command_not_found',
};

/** stderr 文本模式 → 失败类型（按优先级排序，先匹配的赢）。 */
const STDERR_PATTERNS: Array<{ pattern: RegExp; type: ToolFailureType }> = [
  // 命令不存在（必须在 ENOENT 之后检查，因为 ENOENT 也可能是文件不存在）
  { pattern: /command not found|is not recognized as an internal or external command|no such file or directory.*command/i, type: 'command_not_found' },
  { pattern: /Permission denied|Access is denied|Operation not permitted/i, type: 'permission_denied' },
  { pattern: /SyntaxError|ParseError|Unexpected token|Invalid argument|Bad substitution/i, type: 'syntax_error' },
  { pattern: /timed? ?out|ETIMEDOUT/i, type: 'timeout' },
  { pattern: /No such file or directory|ENOENT/i, type: 'file_not_found' },
];

/** exit code → 失败类型（bash 约定）。 */
const EXIT_CODE_MAP: Record<number, ToolFailureType> = {
  126: 'permission_denied',   // 命令 found 但不可执行
  127: 'command_not_found',   // 命令 not found
};

/**
 * 从 ToolResult 的 errorCode 字段识别失败类型。
 * 工具层已标记的结构化分类最可靠，优先使用。
 */
function classifyByErrorCode(errorCode: string | undefined): ToolFailureType | undefined {
  if (errorCode === undefined) return undefined;
  if (errorCode === 'TOOL_TIMEOUT') return 'timeout';
  if (errorCode === 'UNKNOWN_TOOL') return 'command_not_found';
  if (errorCode === 'PERMISSION_DENIED') return 'permission_denied';
  if (errorCode === 'COMMAND_NOT_FOUND') return 'command_not_found';
  return undefined;
}

/**
 * 从 Error 对象的 code 字段识别失败类型。
 * Node.js 系统错误码（ENOENT/EACCES 等）是 spawn 层直接给出的。
 */
function classifyByErrno(err: unknown): ToolFailureType | undefined {
  if (err === null || typeof err !== 'object') return undefined;
  const code = (err as { code?: string }).code;
  if (code === undefined) return undefined;
  return ERRNO_MAP[code];
}

/**
 * 从 stderr 文本和 exit code 识别失败类型。
 * 用于 bash 类工具：fail() 已经把 stderr 和退出码拼进 content，
 * 这里从 content 里解析。
 */
function classifyByStderrAndExitCode(content: string, exitCode?: number): ToolFailureType {
  // 先查 exit code（bash 约定，最可靠）
  if (exitCode !== undefined && EXIT_CODE_MAP[exitCode] !== undefined) {
    return EXIT_CODE_MAP[exitCode]!;
  }
  // 再查 stderr 文本模式
  for (const { pattern, type } of STDERR_PATTERNS) {
    if (pattern.test(content)) return type;
  }
  // 从 content 里提取退出码（格式：[退出码：N]）
  const exitMatch = /\[退出码：(\d+)\]/.exec(content);
  if (exitMatch !== null) {
    const code = Number(exitMatch[1]);
    if (EXIT_CODE_MAP[code] !== undefined) return EXIT_CODE_MAP[code]!;
  }
  return 'unknown';
}

/**
 * 分类 tool 执行失败。
 *
 * @param errorCode ToolResult.errorCode（工具层标记的结构化分类）
 * @param cause ToolResult.cause（原始错误对象，可能是 Error with .code）
 * @param content ToolResult.content（回灌给模型的文本，含 stderr 和退出码）
 * @returns 失败类型 + 提示策略
 */
export function classifyToolFailure(
  errorCode: string | undefined,
  cause: unknown,
  content: string,
): ToolFailureAdvice {
  // 1. errorCode（最可靠）
  const byCode = classifyByErrorCode(errorCode);
  if (byCode !== undefined) return FAILURE_ADVICE[byCode];

  // 2. Error.code（Node.js 系统错误码）
  const byErrno = classifyByErrno(cause);
  if (byErrno !== undefined) {
    // ENOENT 歧义：可能是命令不存在或文件不存在，用 stderr 细化
    if (byErrno === 'file_not_found') {
      const refined = classifyByStderrAndExitCode(content);
      if (refined === 'command_not_found') return FAILURE_ADVICE.command_not_found;
    }
    return FAILURE_ADVICE[byErrno];
  }

  // 3. stderr 文本 + exit code 模式匹配
  const byStderr = classifyByStderrAndExitCode(content);
  return FAILURE_ADVICE[byStderr];
}

/**
 * 生成 tool 失败的提示文本（回灌给模型）。
 *
 * 三要素：是什么（诊断）+ 为什么（归因）+ 怎么办（具体动作）。
 * 可自愈的：提示模型同回合换写法，不结束回合。
 * 不可自愈的：提示模型停止并给手动动作。
 *
 * @param advice 分类结果
 * @param toolName 工具名
 * @param originalError 原始错误内容（stderr / message）
 * @returns 提示文本
 */
export function buildToolFailurePrompt(
  advice: ToolFailureAdvice,
  toolName: string,
  originalError: string,
): string {
  const parts: string[] = [];

  // 诊断：是什么
  parts.push(`[工具失败：${toolName}]`);

  // 归因 + 动作：为什么 + 怎么办
  switch (advice.type) {
    case 'command_not_found':
      parts.push('命令不存在。检查命令名是否正确、是否已安装、是否在 PATH 中。');
      parts.push('动作：确认命令已安装后用绝对路径调用，或改用系统中已存在的等价命令。');
      break;
    case 'permission_denied':
      parts.push('权限拒绝。当前用户无权执行此操作。');
      parts.push('动作：检查文件/目录权限，或改用有权限的路径。不要重复尝试同一命令。');
      break;
    case 'syntax_error':
      parts.push('语法或参数错误。错误已回灌，请分析后换一种写法重试。');
      break;
    case 'timeout':
      parts.push('执行超时。命令可能陷入死循环或等待输入。');
      parts.push('动作：检查命令是否有无限循环或交互式提示，加超时参数或改用非交互模式。不要原样重试。');
      break;
    case 'file_not_found':
      parts.push('目标文件或目录不存在。');
      parts.push('动作：先用 list_dir 或 glob 确认路径，再用正确路径重试。');
      break;
    case 'rate_limited':
      parts.push('触发限流。系统已自动重试，请等待或降低请求频率。');
      break;
    default:
      parts.push('执行失败。请分析错误信息后调整参数或换一种方式。');
      break;
  }

  // 附原始错误（截断防过长）
  const truncated = originalError.length > 500 ? originalError.slice(0, 500) + '…' : originalError;
  parts.push(`\n原始错误：${truncated}`);

  return parts.join('\n');
}
