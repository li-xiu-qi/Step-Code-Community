import { z } from 'zod';
import type { RunSubagentFn } from '../agent/subagent/types.js';
import type { ToolAccess } from './access.js';

/** TODO 条目（与 todo_list 工具一致）。 */
export interface TodoItem {
  title: string;
  status: 'pending' | 'in_progress' | 'done';
  /**
   * 依赖的任务序号（1-based，对应清单里的行号）。
   * 声明后渲染层会标注「等待 #N」，模型可据此判断哪些任务可并行、
   * 哪些必须等前置完成。缺省 = 无依赖。
   */
  deps?: number[];
}

/** TODO store：独立存储，不占对话历史。 */
export interface TodoStore {
  items: TodoItem[];
}

/** 工具执行上下文。 */
export interface ToolContext {
  /** 当前工作目录，所有相对路径以此为基准。 */
  cwd: string;
  /** 中断信号。长时间运行的工具应尽力监听它以支持用户取消。 */
  signal?: AbortSignal;
  /** Optional client notification for a foreground tool still executing. */
  onToolActivity?: (toolCallId: string) => void;
  /** Identifies the current tool invocation in client notifications. */
  toolCallId?: string;
  /** StepFun API key，供联网搜索等需要调用平台接口的工具使用。 */
  apiKey?: string;
  /** StepFun API base_url（不带 /v1），供联网搜索拼接端点。 */
  baseUrl?: string;
  /**
   * 联网搜索独立配置（[search] 段，组合根注入）。web_search / web_image_search 按
   * 「专用段 → 通用段 → 主会话 apiKey/baseUrl」的优先级解析 endpoint；缺失时仅走主会话渠道兜底。
   */
  searchConfig?: import('../config/config.js').SearchConfig;
  /** 当前 agent 深度：主 agent = 0（缺省视为 0），子 agent = 1。用于递归防护。 */
  depth?: number;
  /** 子 agent 运行器（由组合根注入）。缺失表示当前上下文不支持派生子 agent。 */
  runSubagent?: RunSubagentFn;
  /** The host handles independently completed subagents and can wake this session. */
  preferBackgroundSubagents?: boolean;
  /** TODO store（共享引用，工具直接改、组合根持久化）。缺失表示当前上下文不支持任务清单。 */
  todos?: TodoStore;
  /** 后台任务管理器（组合根注入）。缺失表示当前上下文不支持后台任务。 */
  background?: import('../agent/background/manager.js').BackgroundManager;
  /** bash 前台超时后自动转后台（来自 [background].bash_auto_background_on_timeout）。缺省视为 true；false 保持超时即杀。 */
  bashAutoBackgroundOnTimeout?: boolean;
  /** skill 注册表（组合根注入，供 skill 激活工具查询）。缺失表示当前上下文不支持技能。 */
  skills?: import('../skill/registry.js').SkillRegistry;
  /** skill 路由清单路径（config.skill_routing_map，可为相对 cwd 的路径）。激活路由 skill 时据此注入子技能块。 */
  skillRoutingMap?: string;
  /** goal 管理器（组合根注入，主 agent 自主目标）。缺失表示当前上下文不支持 goal。 */
  goal?: import('../agent/goal/mode.js').GoalMode;
  /** team 团队模式状态（组合根注入）。缺失表示当前上下文不支持 team。 */
  team?: import('../agent/team/mode.js').TeamMode;
  /** team worker 的任务身份（内部线程化字段）；用于派生邮箱发件人，主协调者缺省。 */
  teamMissionId?: string;
  /** cron 调度器（组合根注入，定时任务）。缺失表示当前上下文不支持定时任务。 */
  cron?: import('../agent/cron/scheduler.js').CronScheduler;
  /**
   * 跨 session 消息队列（组合根注入）。缺失表示当前上下文不支持跨会话投递。
   * 供 session_send / session_inbox 工具读写。
   */
  sessionQueue?: import('../agent/sessionQueue/store.js').SessionQueueStore;
  /** 会话持久化存储（组合根注入）：供 session_list 工具查询本 cwd 的会话列表。缺失则列表工具不可用。 */
  sessionStore?: import('../session/store.js').SessionStore;
  /** 子 agent 会话持久层（组合根注入）：供 subagent_list/subagent_kill/subagent_status 工具查询和管理子 agent。缺失则子 agent 控制工具不可用。 */
  subagentStore?: import('../agent/subagent/store.js').SubagentStore;
  /** 当前会话 id（组合根注入）：跨会话投递时作为发送方记录；缺失则发送方留空。 */
  sessionId?: string;
  /** tool_search 外部工具注册表（组合根注入，懒加载）。缺失表示无可搜索外部工具。 */
  toolSearch?: import('./toolSearch.js').ToolSearchRegistry;
  /** 引用式附件存储（组合根注入）：发 provider 前把消息里的 stepref 图片还原成 base64。缺失表示不做 rehydrate。 */
  attachments?: import('../session/attachments.js').AttachmentStore;
  /** 文件读守护（组合根注入，Stale Guard）。缺失则不做读前检查。 */
  fileGuard?: import('./fileGuard.js').FileGuard;
  /** 向用户提问回调（组合根注入，前台阻塞收集答案）。缺失表示当前上下文不支持提问（如子 agent 无 UI）。 */
  askUser?(req: import('./askUser.js').AskUserRequest): Promise<import('./askUser.js').QuestionAnswers>;
  /** 并行子 agent 与编排原语的并发上限（来自 config.subagent.maxConcurrent）。 */
  subagentMaxConcurrent?: number;
  /** 编排步骤进度回调（组合根注入，供 TUI 步骤面板实时更新）。缺失表示无 UI 消费方。 */
  onWorkflowStep?: (info: import('../agent/events.js').WorkflowStepEvent) => void;
  /**
   * 当前模型的能力标记（来自模型别名 [models.<别名>] capabilities，如 image_in）。
   * 裸模型 / 未命中别名时为 undefined。供 read_media 等多模态工具做能力门控。
   */
  capabilities?: readonly string[];
  /** 当前模型的图片输入长边上限（像素，来自别名 image_max_edge_px）。缺省由 read_media 回退全局保守值 2048。 */
  imageMaxEdgePx?: number;
  /** 当前模型的单图交付字节预算（来自别名 image_budget_bytes）。缺省由 read_media 回退 512KB。 */
  imageBudgetBytes?: number;
  /** 当前模型的单视频交付字节预算（来自别名 video_budget_bytes）。缺省由 read_media 回退 32MB。 */
  videoBudgetBytes?: number;
  /**
   * 当前上下文里已交付给模型的视频块数量（组合根注入的动态查询）。
   * read_media 用它做「单请求视频数上限」门控：端点实测一个视频即上限，第二个
   * 视频进历史会让后续每一轮都被服务端 400 拒掉（2026-09-24 事故），且 degrader
   * 发送前裁剪是静默替换，不如在读的当场就说清楚。缺失表示不统计（子 agent 等
   * 无会话历史的上下文）。
   */
  countVideosInContext?: () => number;
  /** git 自动提交配置（来自 [git] auto_commit）。缺省视为 undefined（不启用）。 */
  gitConfig?: { autoCommit?: boolean };
  /**
   * REPL 等受控嵌套调用入口，由 runTurn 按当前工具调用注入。
   * 白名单、权限 hooks 与结果后处理都在该入口内重走；缺失时工具不得直接绕过它调 executeTool。
   */
  executeNestedTool?(name: string, input: unknown): Promise<ToolResult>;
}

/** 工具结果附带的图片载荷（如 read_media 读图），回灌时内嵌进 tool_result 的 content 块数组。 */
export interface ToolResultImage {
  mediaType: string;
  base64: string;
}

/** 工具结果附带的视频载荷（如 read_media 读视频），回灌时内嵌进 tool_result 的 content 块数组。 */
export interface ToolResultVideo {
  mediaType: string;
  base64: string;
}

/** 工具执行结果。 */
export interface ToolResult {
  /** 返回给模型的文本内容。images 非空时作为块数组的首个 text 块回灌。 */
  content: string;
  /** 是否为错误结果（会以 is_error 回灌给模型）。 */
  isError: boolean;
  /** 导致失败的原始错误对象（内部元数据，不进 wire）：调度层据此识别 429 做重排队。 */
  cause?: unknown;
  /**
   * 机器可读的错误分类（内部元数据，不进 wire）：调度层据此区分"模型编造了不存在的
   * 工具名"与"工具存在但执行失败"。后者可能是合法重试（改参数、临时故障），前者不可
   * 能通过重试解决，需引导模型换工具或在反复出现时终止回合。
   * 当前取值：`UNKNOWN_TOOL`、`TOOL_TIMEOUT`。
   */
  errorCode?: string;
  /**
   * 返回给模型的图片（可选）。非空时 tool_result 的 content 从纯文本升格为块数组
   * [{type:'text'}, ...imageBlocks]（Anthropic.ToolResultBlockParam.content 官方支持内嵌 image）。
   * 不参与 tool_end 事件（UI 只回 text 部分）。
   */
  images?: ToolResultImage[];
  /**
   * 返回给模型的视频（可选）。与 images 同通道升格进 tool_result 块数组；
   * Anthropic 官方类型无 video 块，wire 形态由各协议适配层负责（openai → video_url，
   * anthropic → 同形状 video 扩展块），能力不支持时由投影层换占位文本。
   */
  videos?: ToolResultVideo[];
}

/**
 * 工具定义。用 zod schema 同时承担运行时校验与 JSON Schema 生成（供 Anthropic tools）。
 */
export interface ToolDef<T = unknown> {
  name: string;
  description: string;
  schema: z.ZodType<T>;
  execute(input: T, ctx: ToolContext): Promise<ToolResult>;
  /**
   * 资源访问声明（按入参产出，路径类工具从 input 取 path），供 runTurn 并行调度做冲突判定。
   * 缺省 = all（独占串行）：副作用不可判定的工具不声明即为安全行为。
   */
  access?(input: T, ctx: ToolContext): ToolAccess;
  /**
   * 单次执行时限（毫秒，声明式）。到点即向工具传入的 ctx.signal 发起 abort，并把
   * 结果替换为 errorCode='TOOL_TIMEOUT' 的错误（见 executeTool）。
   *
   * 缺省 = 不设超时：不承诺监听 ctx.signal 的工具强加时限，只会得到「已中断但
   * 实际仍在跑」的假象，故只对真正响应 signal 的工具声明。bash 有自管的前台
   * 超时与自动转后台、monitor 本就设计为长跑，均不声明。
   */
  timeoutMs?: number;
}

export function ok(content: string): ToolResult {
  return { content, isError: false };
}

export function fail(content: string): ToolResult {
  return { content, isError: true };
}

/**
 * 带错误分类的失败结果。`code` 只作内部元数据（不进 wire），供调度层区分失效性质；
 * 文本内容仍是模型唯一可见的反馈。
 */
export function failWithCode(content: string, code: string): ToolResult {
  return { content, isError: true, errorCode: code };
}
