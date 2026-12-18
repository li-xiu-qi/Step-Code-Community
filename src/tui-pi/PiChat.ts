/**
 * PiChat：pi-tui 前端的主控制器。
 *
 * 没有 React hooks，状态是普通字段；改数据后显式 requestRender()，由 pi-tui 逐行 diff。
 * App.tsx 里那批 xxxRef.current（给闭包提供即时值）随之消失，全部退化成普通字段。
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { basename, join } from 'node:path';
import { clearHeartbeat, consumeUngracefulMarker, diagDir, readHeartbeat, writeHeartbeat } from '../lifecycle.js';
import { installConsoleGuard } from '../chat/consoleGuard.js';
import { Container, ProcessTerminal, TuiAltScreen, ScrollView, VStack, matchesKey, getKeybindings } from '@earendil-works/pi-tui';
import type { Component, KeybindingsConfig, SelectItem } from '@earendil-works/pi-tui';
import type { AgentEvent, SubagentProgressEvent, WorkflowStepEvent } from '../agent/events.js';
import type { LoopHooks } from '../agent/hooks.js';
import { composeLoopHooks, type HookEngine } from '../agent/hooks/engine.js';
import { runAgent } from '../agent/loop.js';
import { stored, type StoredMessage } from '../agent/message.js';
import { navigateHistory, initialNavState } from '../session/inputHistory.js';
import { notifyDedupKeyFromOrigin, pendingDeliveredEvents } from '../agent/wirelog.js';

import { buildSettleMessage, decideNotifyRoute, mergeSettleMessages, pendingBatchDeliveredEvents } from '../agent/background/notify.js';
import { shouldDeliverStream, buildStreamMessage, mergeStreamMessages } from '../agent/background/monitorStream.js';
import { startHeapWatch } from './heapWatch.js';
import { supportsTerminalProgress } from './terminalProgress.js';
import { logDebug } from '../utils/logger.js';
import type { StreamEvent } from '../agent/background/manager.js';
import { emitTerminalNotification } from '../agent/background/terminal-notify.js';
import { decide, planModeDenyReason, type PermissionMode } from '../agent/permission/mode.js';
import type { WorkMode } from '../agent/systemPrompt.js';
import { createSubagentRunner } from '../agent/subagent/runner.js';
import { buildAgentRegistry, mergePluginAgents, type PluginAgentSource } from '../agent/subagent/registry.js';
import type { RunSubagentFn } from '../agent/subagent/types.js';
import type { SubagentStore } from '../agent/subagent/store.js';
import type { AgentDefinition } from '../agent/subagent/types.js';
import { BackgroundManager, type BackgroundTask } from '../agent/background/manager.js';
import { CronScheduler } from '../agent/cron/scheduler.js';
import { CronJobStore } from '../agent/cron/store.js';
import { offloadIfNeeded } from '../agent/outputCache.js';
import { matchCommand, type CommandDefinition, loadCommands } from '../agent/commands/loader.js';
import { assembleGoalInject, decideGoalTurn } from '../agent/goal/drive.js';
import { GoalMode, type GoalChangeEvent } from '../agent/goal/mode.js';
import { GoalStore } from '../agent/goal/store.js';
import { initTeam } from '../agent/team/mode.js';
import { TeamMode } from '../agent/team/mode.js';
import { estimateTokens, fullCompact } from '../agent/compaction/compact.js';
import { MEMORY_ONBOARDING_INJECTION, memorySection, scanMemory } from '../agent/memory.js';
import { subagentListing } from '../agent/systemPrompt.js';
import {
  PROVIDER_PRESETS,
  resolveModelEntry,
  saveDefaultModel,
  saveDefaultProvider,
  saveLanguage,
  saveMemoryEnabled,
  type StepCodeConfig,
} from '../config/config.js';
import { getLocale, setLocale, t } from '../i18n.js';
import type { McpManager } from '../mcp/manager.js';
import { formatMcpStatus } from '../mcp/status.js';
import { createProvider } from '../provider/factory.js';
import type { ChatProvider } from '../provider/types.js';
import { resolveCompactionBinding, type CompactionBinding } from '../provider/compaction.js';
import { exportDebugBundle } from '../session/debugBundle.js';
import { deriveTitle, type SessionData, type SessionMeta, type SessionStore } from '../session/store.js';
import { resolveSubmitText } from '../chat/submitText.js';
import { SessionQueueStore } from '../agent/sessionQueue/store.js';
import { sendReadReceipts } from '../agent/sessionQueue/receipt.js';
import { buildQueueInjection } from '../agent/sessionQueue/inject.js';
import { canOverwriteTitle, generateSessionTitle } from '../session/title.js';
import { TerminalTitleWriter } from '../chat/terminalTitle.js';
import { aggregateFromCache, loadUsageCache, refreshUsageCache } from '../session/usageCache.js';
import { aggregateModelUsage, aggregateSubagentUsage, DEFAULT_BUCKET_LIMIT, type UsageTimeBucket } from '../session/usageReport.js';
import { buildSkillUsageReport } from '../session/skillActivationCommand.js';
import { formatSkillUsageReport } from '../chat/skillUsagePanel.js';
import type { WireEvent } from '../agent/wirelog.js';
import { renderSkillActivation, SKILL_LISTING_BUDGET, skillRouteChildrenForConfig, type SkillDefinition, type SkillRegistry } from '../skill/registry.js';
import { skillListingForConfig } from '../skill/routing.js';
import type { ReflectOptions } from '../agent/reflect.js';
import { REFLECT_EMPTY_HISTORY, REFLECT_NO_FINDINGS, runReflect } from '../agent/reflect.js';
import type { DreamOptions } from '../agent/dream.js';
import { runDream } from '../agent/dream.js';
import { expandPluginCommand, type PluginCommand } from '../plugin/manager.js';
import { runPluginCommand } from '../chat/pluginCommand.js';
import { clearDynamicTools } from '../tools/index.js';
import { restoreFile } from '../tools/checkpoint.js';
import { bashTool } from '../tools/bash.js';
import { resolvePath } from '../tools/fsutil.js';
import type { ToolContext } from '../tools/types.js';
import type { DisplayItem, SubagentToolEvent } from '../chat/types.js';
import { busyRoute, helpText, parseSlash } from '../chat/commands.js';
import { resolveProviderTarget } from '../chat/providerSwitch.js';
import { diffConfig, formatConfigChange, planProviderReload, resolveCapabilitiesOnReload, resolveImageLimitsOnReload } from '../chat/reload.js';
import { computeBacktrack, extractUserText, truncateItemsAtLastUser } from '../chat/backtrack.js';
import { clearUndoSnapshots, computeUndo, popUndoSnapshots, pushUndoSnapshot, type UndoSnapshot } from '../chat/undo.js';
import { historyToDisplayItems } from '../chat/historyReplay.js';
import { planTurnEnd } from '../chat/turnEnd.js';
import { formatDuration } from '../chat/duration.js';
import { formatSubagentUsageSection, formatUsageByTime, formatUsageReport } from '../chat/usagePanel.js';
import { formatCacheTtlReport } from '../chat/cacheTtlPanel.js';
import { aggregateCacheTtl } from '../session/cacheTtlReport.js';
import { parseThinkArgs, THINK_CHOICES, thinkLevelsOf, thinkStreamParam, type ThinkOverride } from '../chat/thinkCommand.js';
import { scanFileIndex } from '../chat/fileIndex.js';
import { applyCtrlB } from '../chat/ctrlB.js';
import { versionLine } from '../buildInfo.js';
import {
  collectUndoTurns,
  formatCronJobs,
  formatGoalPanel,
  formatMemoryList,
  formatSessionId,
  formatTaskList,
  formatTeamStatus,
  NOT_WIRED,
  notWiredText,
} from './commandText.js';
import { computeCtrlSSteer } from './steer.js';
import { ChatAutocompleteProvider } from './completion.js';
import { parseSGRMouse } from './mouseEvents.js';
import { clipboardToolHint, readClipboardImage } from '../chat/clipboardImage.js';
import { countHistoryImages, extractImageContent, formatImagePathText, ImageAttachmentStore, recallUserInput } from '../chat/imageAttachment.js';
import { askLine, modelItems, modelTabs, showPicker, agentItems, sessionItems, thinkItems, type PickerOverlay } from './pickers.js';
import { StreamBuffer } from '../chat/streamBuffer.js';
import { appendText, settleThinking } from '../chat/streamReducer.js';
import { generateContextReport } from '../chat/contextReport.js';
import { contextTokenCacheKey } from '../chat/contextTokenCache.js';
import { countContextTokens, type ContextTokenCounts } from '../provider/tokenCount.js';
import { TableHoldback } from '../chat/tableHoldback.js';
import { composeSessionContext, composeSystem } from '../chat/composeSystem.js';
import { toAnthropicTools } from '../tools/index.js';
import { InlineApproval, LineInputPrompt, PlanApproval, QuestionPrompt, type ApprovalOutcome, type PlanOutcome } from './prompts.js';
import type { AskUserRequest, QuestionAnswers } from '../tools/askUser.js';
import { ChatEditor } from './ChatEditor.js';
import { ActivityLine, StatusLine } from './StatusLine.js';
import { Transcript } from './Transcript.js';
import { ChromePanels } from './ChromePanels.js';
import { TasksOverlay } from './TasksOverlay.js';
import { sortAgents, AgentsOverlay } from './AgentsOverlay.js';
import { openProviderManager, runProviderWizard } from './ProviderManager.js';
import { allTodosDone } from '../chat/chromePanels.js';
import { ItemBlock, summarizeInput, SPINNER_FRAME_MS, tickSpinner } from './blocks.js';
import { decodeImage, rehydrateToolImages } from './imageBlock.js';
import { ImagePreviewOverlay } from './ImagePreviewOverlay.js';
import { mouseDebug } from './ChatEditor.js';
import { FILE_LINK_SCHEME, fileUrlToPath, openWithSystem } from './fileLink.js';
import { copyTextToClipboard, revealInFolder } from './pathActions.js';
import { PathActionMenu, type PathAction } from './PathActionMenu.js';
import { openExpandViewer } from './ExpandOverlay.js';
import { c, editorTheme } from './theme.js';

/** PiChat 的构造依赖。 */
export interface PiChatDeps {
  provider: ChatProvider;
  buildSystemPrefix: (mode: WorkMode) => string;
  agentsMd: string;
  skillsRef: { current: SkillRegistry };
  subagentRegistry: Map<string, AgentDefinition>;
  reloadSkills: (force?: boolean) => unknown;
  reloadSubagents?: () => void;
  ctx: ToolContext;
  model: string;
  config: StepCodeConfig;
  initialMode: PermissionMode;
  /** 启动时按 flag > config > session > code 解析好的初始工作模式；缺省回退 session.workMode ?? 'code'。 */
  initialWorkMode?: WorkMode;
  /** Plugin sessionStart 指定的 skill 名列表（启动时自动激活）。 */
  sessionStartSkills?: string[];
  /** 插件贡献的 agent 来源（id + agentDirs）：传给 subagent runner，reload 时也要合入。 */
  pluginAgents?: PluginAgentSource[];
  /** 当前渠道名（config.provider）：/think 门控与 loop 的思考参数判定要用。 */
  providerName?: string;
  /**
   * 恢复会话时已落盘的 delivered 通知幂等键。启动对账据此判断哪些后台任务终态
   * 「已终态但通知没送到」，需要补投。缺省空集（全新会话没有历史通知）。
   */
  resumeDelivered?: ReadonlySet<string>;
  store: SessionStore;
  session: SessionData;
  /** 跨 session 消息队列（组合根注入）：缺失则跨会话投递/收件箱工具不可用，run 启动也不消费队列。 */
  sessionQueue?: SessionQueueStore;
  /** goal 持久化存储（组合根注入）：缺失则 goal 不跨进程持久化，仅在内存存活。 */
  goalStore?: GoalStore;
  maxContextSize: number;
  hookEngineRef: { current: HookEngine | undefined };
  subagentStore: SubagentStore;
  /** MCP 管理器：/mcp 只读状态面板用。未注入时按无配置处理。 */
  mcp?: McpManager;
  /**
   * 重载配置（/reload）。组合根注入：重跑 loadConfig 并换掉模块级 config/ctx/hookEngine 引用，
   * 失败时保证一步不落（旧配置整体保留），这里只负责把结果反馈到界面。
   */
  reloadConfig?: () => { config: StepCodeConfig } | { error: string };
  /** plugin 贡献的命令模板（name 已带 <pluginId>: 前缀）。 */
  pluginCommands?: PluginCommand[];
  /** 已发现的 plugin id 列表（供 /plugin 参数补全）。 */
  pluginIds?: readonly string[];
  configStartupNotice?: string;
}

/** 退出信息：交给 cli 打印 resume 提示。 */
export interface PiChatExit {
  sessionId: string;
  hasContent: boolean;
}

const HINTS = 'Enter 发送 · Esc 中断 · Ctrl+C 退出 · /help 命令';

/**
 * 判定普通用户输入该发给谁：当前对话目标（activeSubagent）非空且不是 `!` bash 时，
 * 输入旁路主 agent 直接 resume 那个子 agent 会话。
 *
 * 导出为纯函数供测试直接调用：路由正确性是这个特性的核心，而 PiChat 是 TUI 类，
 * 构造它才能测路由的代价太高，判定逻辑本身又与状态机无关。
 *
 * `!` 前缀一律本地执行——亲手敲下的 shell 命令这个行为本身就是授权，把它转给子 agent
 * 会改变语义（子 agent 跑的命令不再是用户直接授权的）。
 */
export function routesToActiveSubagent(activeSubagent: string | null, text: string): boolean {
  if (activeSubagent === null) return false;
  if (text.startsWith('!') && text.length > 1) return false;
  return true;
}

/** /compact 保留的最近消息条数（与 fullCompact 的 keepRecent 默认值一致，两处必须同值）。 */
const COMPACT_KEEP_RECENT = 6;

/**
 * Transcript 逐回合折叠参数（OOM 第二道防线，设计文档 `前端设计-pi版/20260818-Transcript逐回合折叠与块释放设计.md`）。
 *
 * - FOLD_KEEP_RECENT_TURNS：折叠后保留的最近完整轮数。30 是基于日常使用中长会话占比与折叠成本权衡的取值。
 * - FOLD_TRIGGER_TURNS：触发闸门。折叠顶部旧块会改行号、可能触发一次全屏重绘+清 scrollback，
 *   故不每回合折——只在 turn 数超过此值时才折一次，把代价摊薄。
 *   迟滞 = FOLD_TRIGGER - FOLD_KEEP：超阈值才折、折完回落到保留数附近，避免每回合都动。
 *   初值 200 过于保守（日常长跑根本到不了，等于空窗，根据实测长会话行数分布下调）：
 *   30+5 保留更多上下文（用户最常回看最近几十轮）的同时，
 *   让折叠在 ~35 轮就必然发生，从源头压住块数组增长。单次只折超出的那几轮，代价很低。
 */
const FOLD_KEEP_RECENT_TURNS = 30;
const FOLD_TRIGGER_TURNS = 35;

/**
 * 子 agent 单卡事件窗口：一个 spawn_agent 卡片运行期间，最多保留最近这么多条子工具事件。
 * 渲染只取最近 3 条，但保留 50 条让流式中能看到更多近期进度；超过即丢弃最旧的。
 * 不设上限的话，一个调几百次工具的子 agent 会让单卡事件数组无界增长，且每次 tool 事件
 * 是 O(n) 的整数组 spread 重建 → 长任务里变成 O(n²)。总调用数由 tool_end 的
 * subagentToolUses 单独落定，不受此窗口影响。
 */
const SUBAGENT_EVENT_CAP = 50;

/**
 * primed 态（双击确认）的超时：Esc 双击回退与 Ctrl+C 双击退出共用同一档。
 * 两处取同值是有意的——用户不该记两个不同的窗口长度。
 */
const PRIMED_TIMEOUT_MS = 5000;
/** 中断后的回退冷静期：中断（Esc/Ctrl+C）后这段时间内 Esc 不触发 backtrack primed。 */
const ABORT_COOLDOWN_MS = 1000;
/**
 * Monitor 按信号唤醒冷却（毫秒）：同一任务两次唤醒的最小间隔。
 *
 * 为什么需要：一次错误爆发（比如 10 秒内 50 条 ERROR）会连续触发闸门，
 * 30 秒冷却保证最多唤醒一次，不会退化成刷屏。心跳和进度条本来就不触发唤醒。
 */
const MONITOR_WAKE_COOLDOWN_MS = 30_000;

/**
 * 视口滚动键位。导出只为可测——这三个键必须跨模态弹层生效，而弹层会抢走焦点，
 * 写在 ChatEditor 里的分支在弹层激活时一个键都收不到（2026-08-30 修）。
 *
 * plain Home/End 绑空数组：留给编辑器做光标导航（行首/行尾），不触发 viewport 滚动。
 * Ctrl+Home/Ctrl+End 与 pi-tui 的 tui.editor.lineStart/lineEnd 同键，全局层先于
 * focused component 处理，等于沿用原来的劫持语义。
 *
 * Ctrl+↓ 半屏滚动也在此表。pi-tui 的 halfPageDown 按 viewportHeight/2 算，与 PageUp/PageDown
 * 同源（都是 viewportHeight − 常量）；原先 ChatEditor 按 terminal.rows/2 算，含 chrome，
 * 于是两个翻页键口径不一致。差值随状态变（空闲约 1 行，忙碌带 chrome/activity 时约 5 行），
 * 方向是向行业标准靠拢：vim/less/浏览器都按可视区算。
 */
export const VIEWPORT_KEYBINDINGS: KeybindingsConfig = {
  'tui.altScreen.top': ['ctrl+home'],
  'tui.altScreen.bottom': ['ctrl+end'],
  'tui.altScreen.previousPrompt': ['ctrl+shift+up', 'ctrl+up'],
  'tui.altScreen.halfPageDown': ['ctrl+down'],
};

export class PiChat {
  private readonly deps: PiChatDeps;
  private readonly tui: TuiAltScreen;
  // 终端 tab 加载动画（OSC 9;4 不确定进度）：进程退出与紧急路径必须
  // 显式置假（库层会写 \x1b]9;4;0 并清 keepalive 定时器），否则动画挂到用户后续命令
  // 的 tab 上。设置与序列发送在库层，此处只做接线与能力探测。
  private readonly terminal: ProcessTerminal;
  /** tab 动画当前是否 active，配支持探测做幂等（重复发同一 state 无谓刷 stdout）。 */
  private terminalProgressActive = false;
  /** 终端是否支持 OSC 9;4。undefined = 未探测，探测一次后缓存。 */
  private terminalProgressSupported: boolean | undefined;
  private readonly transcript = new Transcript();
  private readonly activity = new ActivityLine();
  private readonly status: StatusLine;
  private readonly editor: ChatEditor;
  private readonly completion: ChatAutocompleteProvider;
  /** 输入区容器：选择器内联替换模式时，选择器与 editor 在此互换。 */
  private readonly inputSlot = new Container();

  /**
   * 内联选择器：把 PickerOverlay 挂进 inputSlot 替换 editor，关闭时恢复 editor。
   */
  private async showInlinePicker(
    opts: Omit<Parameters<typeof showPicker>[1], 'container' | 'onRestore'>,
  ): Promise<string | null> {
    return showPicker(this.tui, {
      ...opts,
      container: this.inputSlot,
      onRestore: () => {
        this.inputSlot.addChild(this.editor);
        this.tui.setFocus(this.editor);
      },
    });
  }
  /** 输入框上方的常驻面板：待办清单 + 发送队列预览（无数据时零行）。 */
  private readonly chrome = new ChromePanels();
  /** 流式表格扣留：见 chat/tableHoldback.ts。 */
  private readonly tableHold = new TableHoldback();
  /**
   * Ctrl+S 主动插队的共享数组：handleCtrlS 把队列草稿+输入框文本塞进来，
   * runAgent 在 step 边界取走注入（不等整个 run 结束）。数组就地 splice 清空。
   */
  private readonly activeSteer: string[] = [];
  /** 有 overlay 需要按秒重渲（任务弹层的用时）时置真，由 ticker 读。 */
  private overlayNeedsTick = false;
  private overlayTickCount = 0;
  /** 图片预览浮层句柄（打开时非空，焦点在浮层上）。 */
  private imagePreviewHandle: ReturnType<typeof this.tui.showOverlay> | null = null;
  /** 预览浮层本体：tap 监听在它开着时把 SGR 鼠标直接转给它（库层对 press/release 无条件 consume）。 */
  private imagePreviewOverlay: ImagePreviewOverlay | null = null;
  /** 图片点击的输入 listener 注销函数（exit 时摘，防退出后仍收序列）。 */
  private mouseTapOff: (() => void) | undefined;
  /**
   * per-turn 附带状态快照栈（todos / plan 模式 / prePlanMode）。
   * 这些状态是「整体替换、无历史」的，回退 history 之后无法从现状反推第 N 轮之前的值，
   * 必须在每轮首次改动 history 前压栈。没有它的话 /history 回退只回消息、
   * 待办与 plan 模式停在回退后的现状，界面与历史不自洽。
   */
  private readonly undoStack: UndoSnapshot[] = [];

  /** 自动睡眠巩固：用户对话轮次计数器（每轮 +1，达到 interval 时触发 dream）。 */
  private dreamTurnCount = 0;

  private readonly history: StoredMessage[] = [];
  /** 当前会话的输入导航（正序，末尾最新）；斜杠命令只保留本次运行内的文本。 */
  private readonly promptHistory: string[] = [];
  /** 与 promptHistory 对齐；真实用户消息用于选中时恢复图片，纯命令项为 undefined。 */
  private readonly promptHistoryMessages: Array<StoredMessage | undefined> = [];
  /** prompt history 导航游标。 */
  private navState = initialNavState();
  private session: SessionData;
  /** 运行期可变：/new 与 /fork 换绑到新会话的任务目录。 */
  private background = new BackgroundManager();
  private readonly todos: { items: import('../tools/types.js').TodoStore['items'] } = { items: [] };
  private readonly sessionApprovals = new Set<string>();
  /** 自主目标（会话级）：跨轮持有，active 时回合收尾自动续跑。 */
  private readonly goal = new GoalMode();
  /**
   * 定时任务（**会话级**，不是 cwd 级）。
   *
   * 调度器是纯内存引擎，持久化叠在这一层：create/delete 走 onJobChange 落盘，
   * 触发后 recurring 补写新游标、一次性任务直接清盘。每个 job 打上创建它的 sessionId，
   * 装配层只装回本会话的任务——旧会话的 cron 不能在新会话触发（P0：cron 跨 session 串台）。
   * 切会话（/new、/resume）时经 reloadCron 重绑 sessionId 并重装，否则旧任务残留触发、
   * 新任务被打上陈旧 sessionId 下次加载不到。
   */
  private readonly cronStore: CronJobStore;
  private readonly cron: CronScheduler;
  /** plugin 命令表：`<pluginId>:<name>` → 模板。这些名字不在 SLASH_COMMANDS 里，要单独喂给 parseSlash。 */
  private readonly pluginCommandMap: Map<string, PluginCommand>;
  /** 团队模式（会话级）：档案目录快照随会话落盘。 */
  private readonly team = new TeamMode();
  /**
   * goal 运行期间用户的普通留言。
   *
   * 不进发送队列：队列里的消息会作为独立一轮发出，而 goal 正在自主推进，
   * 插一轮会打断它。这些留言拼进下一个自主轮的注入文本，让模型在继续目标的
   * 同时看到用户的话。
   */
  private steers: string[] = [];
  /**
   * 图片附件池（Alt+V 贴进来的图）。
   *
   * 图片以占位符文本的形式待在输入框里，用户用退格删掉占位符就等于移除那张图，
   * 不需要额外的「取消附件」交互。提交时 extractImageContent 把仍在的占位符
   * 展开成 image block。
   */
  private readonly images = new ImageAttachmentStore();
  /** 本轮 run 给出的续接文本（goal 续跑或 Stop hook 兜底），回合收尾时派发。 */
  private continuation: string | null = null;
  private readonly subagentCounter = { spawned: 0 };
  /** 子 agent 浏览快照：只读查看子会话历史时保存原 transcript，Esc 恢复。null = 不在浏览态。 */
  private subagentBrowsing: { saved: DisplayItem[] } | null = null;
  /**
   * 当前 turn 的 runSubagent 实例（/handoff 用）。每次 runTurn 开头刷新，
   * turn 结束后置 undefined。/handoff 只在非 busy 时可用，busy 时提示等待。
   */
  private currentRunSubagent: RunSubagentFn | undefined;
  /** 当前 turn 的 subagent runner（含 refreshRegistry，供 /agents reload 热刷新）。 */
  private currentSubagentRunner: { run: RunSubagentFn; refreshRegistry: () => void } | undefined;
  /**
   * 本回合运行中的子 agent id 集合（头部计数数据源）。
   *
   * 用 Set 而非裸计数：同一 id 的 end 可能因补发路径重复到达，Set.delete 返回 false
   * 时不动计数，避免扣成负数。回合 finally 无条件清空——中断时 end 事件可能不全。
   */
  private runningSubagentIds = new Set<string>();
  /**
   * handoff 返回栈：每次 /handoff 到新的子会话前，把「当前所在」压栈。
   * /handoff back 弹栈并 resume 那个会话。
   * 与 subagentBrowsing 的区别：那是只读回看，这里是真切换对话对象。
   */
  private readonly handoffStack: string[] = [];
  /**
   * 用户当前所在的会话 id（handoff 意图的落点）。null = 主会话。
   * 每次 /handoff <id> 更新为 id，/handoff back 弹栈后更新为弹出的值。
   */
  private handoffCurrent: string | null = null;
  /**
   * 当前对话目标：非 null 时，用户的普通输入不再发给主 agent，直接 resume 这个子 agent 会话。
   *
   * 与 handoffCurrent 的分工：后者记录「最近一次 handoff 去了哪」，用于 /handoff back 弹栈；
   * 本字段决定「用户下一条消息发给谁」。两者在 /handoff 时同时设为 id，在 /handoff back/main 时
   * 同时清空——绝大多数情况同值，但只有 activeSubagent 真正影响消息路由。
   *
   * 不新建会话模型、不改 spawn/resume/fork 原语：这只是 PiChat 输入路由层的一个旁路开关。
   */
  private activeSubagent: string | null = null;

  private busy = false;
  /** Monitor 按信号唤醒冷却：taskId → 上次唤醒时间戳。防一次错误爆发反复唤醒。 */
  private readonly monitorWakeCooldown = new Map<string, number>();
  /** 运行期可变（/model 切换会重建）：provider 与它绑定的模型 id、别名、上下文窗口。 */
  private provider: ChatProvider;
  private model: string;
  private modelLabel: string;
  private currentAlias: string | undefined;
  private maxContextSize: number;
  private thinkOverride: ThinkOverride | undefined;
  /** 配置里当前的默认模型指针（写回时用来跳过无变化的写入）。 */
  private defaultModelPointer: string | undefined;
  private mode: PermissionMode;
  private workMode: WorkMode;
  private planMode = false;
  /** 进 plan 模式前的权限模式，批准计划后恢复。 */
  private prePlanMode: PermissionMode | null = null;
  /**
   * 用户输入待发队列（FIFO）。真人敲的每一句、busy 时排队的斜杠命令、steer 留言。
   * 与 notifyQueue 分开是因为两者的消费规则不同：用户输入必须逐条按序发出（显式授权，
   * 合并会打乱语义与权限节奏），通知批量一次发完（系统事实陈述，一次看完全部模型才能
   * 判断该读哪个输出）。优先级上通知更靠前——它是用户上一条输入的产物，模型处理新指令
   * 前必须先看到它；见 planTurnEnd 注释。
   */
  private queue: string[] = [];
  /** 系统注入待发队列（后台任务通知）。优先于用户队列投递：批量一次性全部交给模型。 */
  private notifyQueue: string[] = [];

  /** 队列长度（状态栏与常驻面板显示）：用户队列 + 通知队列之和。 */
  private get queueLen(): number {
    return this.queue.length + this.notifyQueue.length;
  }
  private controller: AbortController | null = null;
  private streamBuffer: StreamBuffer;
  /** 自定义命令注册表（.step-code/commands/*.md 加载）。 */
  private readonly commands: CommandDefinition[] = [];
  /**
   * 压缩摘要的 provider 实例缓存（键为别名）。没有这层缓存时每轮 runTurn 与每次 /compact
   * 都会重解绑定并新建一个 SDK 客户端——迁移时漏了它，pi 版一直在做这份无谓工作。
   */
  private readonly compactionProviderCache = new Map<string, ChatProvider>();
  /**
   * `/compact-model` 的会话级覆盖：非 undefined 时优先于 `config.compaction.model`。
   * 不落盘，/new 与重启后回到 config（与 /model 的会话级语义一致）；/reload 重解时保留。
   */
  private compactionModelOverride: string | undefined;
  /** 当前压缩绑定（构造 / reload / compact-model 三处重解，其余地方只读）。 */
  private compactionBinding: CompactionBinding;
  /**
   * 终端 tab 标题写入器（OSC 0）。能力探测只在构造时做一次，不支持的终端后续调用是空操作。
   * 标题口径与会话列表一致（name ?? title ?? cwd 目录名），退出时清空让终端回落自身默认。
   */
  private readonly termTitle: TerminalTitleWriter;
  /** 已尝试过 AI 标题生成的会话 id：每会话只试一次，失败不重试（生成是锦上添花，不值得重试预算）。 */
  private readonly titleGenTried = new Set<string>();
  /**
   * 已落盘 delivered 事件的通知幂等键。写入集中在 persist 补写，本集合防重复写导致
   * wire 日志膨胀；崩溃后对账靠磁盘上的 delivered 事件，不靠这个内存集合。
   */
  private deliveredWritten = new Set<string>();
  /**
   * SessionStart hook 的 stdout。会话创建/恢复后触发一次，拼在 system 尾部（仅本进程生效）。
   * 此前整块没接：hook 配了也不会被执行，用户以为注入了上下文其实是空的。
   * 与 plugin 启动 skill 分开保存，避免异步 hook 晚完成时覆盖同步注入。
   */
  private sessionStartHookContext = '';
  /** plugin 在会话启动时激活的 skill 正文。 */
  private sessionStartPluginContext = '';
  /** 首个模型请求前等待 SessionStart 完成，避免慢 hook 的首轮上下文缺失。 */
  private sessionStartReady: Promise<void> = Promise.resolve();

  private get sessionContext(): string {
    return composeSessionContext(this.sessionStartHookContext, this.sessionStartPluginContext);
  }
  /**
   * 补投通知的正文 → 已装配消息的映射。队列里存的是正文字符串（与用户消息同构，
   * 才能走同一条排空逻辑），但通知消息带 taskId 与 notificationId 幂等键，重新 stored
   * 会丢掉它们。排空时按正文取回原消息，取不到则按普通注入处理。
   */
  private readonly notifyPrepared = new Map<string, StoredMessage>();
  private thinkingAccum = '';
  /** 本次模型尝试的转录区起点下标：attempt_start 时记录，output_blocked 时据此撤回本次尝试的残文。 */
  private attemptStartIndex = 0;
  /** 会话现场出现过内容（置位后不再回落）：退出时是否打印恢复提示的判据之一。 */
  private sawContent = false;
  /** 回合中进度落盘的节流时间戳（persistProgress）。 */
  private lastProgressPersistAt = 0;
  /** thinking 预览尾部留的行数。比 StatusLine.PREVIEW_LINES(3) 多取几行，折行后仍够预览用。 */
  private static readonly PREVIEW_TAIL_LINES = 5;
  /** preview 只传 accum 尾部若干行，避免 Text 组件每 chunk 重折全量串。 */
  private previewTail(accum: string): string {
    return accum.split('\n').slice(-PiChat.PREVIEW_TAIL_LINES).join('\n');
  }
  private baseTokens = 0;
  /**
   * `baseTokens` 覆盖到历史的哪个下标（usage 事件的 measuredLength）。压缩预检要用它
   * 把「真实 usage + 之后新增消息的估算」拼起来；此前这个字段被整个丢掉，预检只能走
   * 纯字符估算（不含 system 与 tools，实测低估一半），单回合纯对话轮于是永远判不出该压缩。
   */
  private measuredLen = 0;
  /**
   * `/context` tokenizer 计数的一槽缓存。键是 system+tools+messages+渠道身份的哈希，
   * 输入不变时重复查看不再触发 StepFun 网络计数或 OpenAI tokenizer 加载。只缓存成功结果；
   * 失败仍返回 null 让报告回退本地估算，下次输入变化或重试可再拿。
   */
  private contextTokenCache: { key: string; counts: ContextTokenCounts } | null = null;
  /** model.usage wire 事件全量累积（/context 报告用，整个 session）。 */
  private recentUsage: Array<{
    totalTokens: number;
    billedTokens: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    estimatedTokens: number;
    frameworkTokens: number;
    stopReason: string;
  }> = [];
  private exitPrimed = false;
  private exitPrimedTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * 退出进行中标志。exit() 与 emergencyStop()/criticalHeapExit() 三条路径都可能是
   * 「用户连按两次 Ctrl+C」或「堆水位致命档恰好撞上用户退出」的叠加入口，没有这个标志时
   * 第二次 exit() 会把已经 stop 的 TUI 再 stop 一次（tui.stop() 幂等但 persist 会重写盘）。
   */
  private exiting = false;
  /**
   * backtrack primed 态：第一次 Esc 进入，第二次 Esc 执行回退，5 秒无操作或按下任意
   * 其他键则解除。与 exitPrimed 同构，两者的提示都画在输入框下方（footerText）。
   */
  private backtrackPrimed = false;
  private backtrackPrimedTimer: ReturnType<typeof setTimeout> | undefined;
  /** `!` bash 命令的卡片序号（id 唯一性用，不持久化）。 */
  private bangCounter = 0;
  /** 最近一次中断（Esc/Ctrl+C）的时间戳：回退冷静期判据。 */
  private lastAbortAt = 0;
  private ticker: ReturnType<typeof setInterval> | undefined;
  /** transcript 的滚动容器：dock 结构下占满剩余高度，滚动条只覆盖转录区。 */
  private transcriptScrollView: ScrollView | undefined;
  /**
   * spinner 独立定时器。与计时器 ticker 解耦：spinner 需要稳帧（约 12fps）才不卡，
   * 而计时器的秒级更新（用时/goal/overlay）没必要跑那么快。共用一条 ticker 时，
   * spinner 帧率被计时器的保守频率拖慢，表现为"卡卡的"。拆开后各自按需跑。
   */
  private spinnerTimer: ReturnType<typeof setInterval> | undefined;
  /** 堆水位看护的停止函数（见 heapWatch.ts：接近上限时预警并留一份快照）。 */
  private stopHeapWatch: (() => void) | undefined;
  private resolveExit: ((info: PiChatExit) => void) | undefined;
  /** 控制台护栏的恢复函数（start 装、exit 拆，职责见 consoleGuard.ts 头注）。 */
  private consoleGuardRestore: (() => void) | undefined;
  /** 护栏拦截计数：前几条原文上屏，之后按节奏汇总，避免转录区变第二个控制台。 */
  private consoleGuardCount = 0;
  /** 周期自愈帧计数：spinner 定时器 200ms 一拍，每 150 拍（30s）强制一次全量重绘。 */
  private healTickCount = 0;
  /** 弹层（审批/计划/提问）激活中：暂停 spinner，用户此时在读弹层，动画只是噪声与无谓重绘。 */
  private promptActive = false;
  /** 判断队列条目是否为后台任务终态通知正文。 */
  private static isNotificationBody(text: string): boolean {
    const trimmed = text.trimStart();
    return trimmed.startsWith('<notification') || trimmed.startsWith('· ⏱ 补投');
  }

  /** 从队列中过滤掉后台任务通知条目（通知未持久化结构化元数据，resume 后无法恢复其 origin，不应跨会话传递）。 */
  private static filterUserMessages(queue: readonly string[]): string[] {
    return queue.filter((text) => !PiChat.isNotificationBody(text));
  }

  constructor(deps: PiChatDeps) {
    this.deps = deps;
    this.session = deps.session;
    this.deps.ctx.sessionId = this.session.id;
    this.provider = deps.provider;
    this.model = deps.model;
    this.maxContextSize = deps.maxContextSize;
    // 恢复会话时 session.model 存的是「别名 ?? 裸 id」，命中别名则按它重建
    const sessionAlias = deps.config.models?.[deps.session.model] !== undefined ? deps.session.model : undefined;
    this.currentAlias = sessionAlias;
    this.modelLabel = (sessionAlias !== undefined ? deps.config.models?.[sessionAlias]?.displayName : undefined) ?? deps.model;
    this.thinkOverride = deps.session.thinkOverride;
    this.defaultModelPointer = deps.config.modelAlias ?? deps.config.model;
    this.mode = deps.initialMode;
    this.workMode = deps.initialWorkMode ?? deps.session.workMode ?? 'code';
    this.planMode = deps.session.planMode ?? false;
    // 待发队列随会话恢复：上次退出时排着队没发出去的内容，接回来等本轮结束照常自动发送。
    // 不在这里立刻起回合——启动这一刻用户可能正要输别的（与后台通知补投同一考虑）。
    // 恢复队列：通知条目缺少持久化结构化元数据（notifyPrepared 不落盘），
    // resume 后会退化为纯文本消息——既丢失 origin 又无法做 delivery 去重，
    // 反复触发无意义的模型轮次。只恢复用户草稿，通知由 reconcileBackground 重新生成。
    const filtered = PiChat.filterUserMessages(deps.session.queue ?? []);
    this.queue = [...filtered];
    this.history = [...deps.session.messages];
    this.rebuildPromptHistory();

    this.terminal = new ProcessTerminal();
    this.tui = new TuiAltScreen(this.terminal, undefined, undefined, {
      mouse: true,
      openUrl: (url) => this.handleUrlClick(url),
    });
    // Home/End 留给编辑器做光标导航（行首/行尾）。
    // Ctrl+Home/Ctrl+End 滚 viewport 顶部/底部，Ctrl+↑ 跳上一个 prompt。
    // 这三个键必须绑在 altScreen 全局层而不是 ChatEditor 里：审批/提问等模态弹层会
    // setFocus 抢走焦点，pi-tui 的键盘只投给 focused component，写在编辑器里的分支
    // 在弹层激活时一个键都收不到（2026-08-30 实测：ask_user 弹出后 Ctrl+End/Ctrl+↑ 静默失效）。
    // plain home/end 仍禁用 viewport 滚动（绑空数组），编辑器光标导航不受影响。
    // 注意 Ctrl+Home/Ctrl+End 与 pi-tui 的 tui.editor.lineStart/lineEnd 同键，全局层
    // 先于 focused component 处理，等于沿用原来的劫持语义。
    getKeybindings().setUserBindings({ ...VIEWPORT_KEYBINDINGS });
    // 内容变短不清屏：开启会让每次折叠/裁剪都清一次 scrollback（实测结论第二条）
    this.tui.setClearOnShrink(false);

    this.status = new StatusLine({
      mode: this.mode,
      workMode: this.workMode,
      planMode: this.planMode,
      model: this.modelLabel,
      thinking: this.thinkOverride,
      busy: false,
      usedTokens: 0,
      maxContextSize: deps.maxContextSize,
      hints: HINTS,
      backgroundCount: 0,
      queueLen: 0,
    });

    this.editor = new ChatEditor(this.tui, editorTheme);
    // 终端鼠标事件：输入框是常态焦点，鼠标序列在 ChatEditor.handleInput 解析后交到这里。
    // 命中转录区里的图片则打开预览浮层（焦点移交浮层，后续鼠标/键盘事件走浮层自己的
    // handleInput，不经过这条路径）。
    this.editor.onTerminalMouse = (ev) => this.handleTerminalMouse(ev);
    // alt-screen 的输入截流：库层 handleViewportInput 把所有 SGR 鼠标序列
    // （press/motion/wheel）无条件 consume，序列到不了 ChatEditor——dock 布局、
    // 焦点、区域登记全都正确，点击预览依然无效（2026-09-29 进程内 harness 实证）。
    // 本 listener 注册于 tui.start() 之前，插入序早于库层的
    // handleViewportInput listener，先执行；**只在命中图片时才 consume**，未命中
    // 与滚轮/释放一律放行——拖选复制与滚动条 hover 是核心交互，不能被预览吃掉。
    // 注意：库层 listener 注册在 TuiAltScreen 构造期，比 beforeTerminalStart 更早，
    // 仅靠注册点拿不到优先序；下面是显式调 Set 迭代序把库层顺延到我们之后。
    const tap = (data: string) => {
      if (this.promptActive) return undefined; // 弹层（askLine/picker/审批）自己的输入优先
      const mouse = parseSGRMouse(data);
      if (mouse === undefined) return undefined;
      // 与 ChatEditor 的 raw 日志分开：空白点击会由视口层消费，本来到不了编辑器。
      // 记录全局路由这一跳，才能用真实 stdin 区分「输入未到」与「合法地无重绘」。
      mouseDebug(`tap=${JSON.stringify(mouse)}`);
      // 预览开着：SGR 鼠标全部转给浮层自己处理。库层 handleViewportInput 对
      // press/release 无条件 consume（wheel 才让行），浮层在正常分发路径上永远收不到
      // 点击；不在这里转发，工具栏按钮、拖拽平移、点卡片外关闭全是死的。
      // 同时这天然挡住了「点卡片后的图片区又开一个新预览」的叠层（旧 handle 泄漏）。
      if (this.imagePreviewOverlay !== null) {
        this.imagePreviewOverlay.handleMouse(mouse);
        return { consume: true };
      }
      if (mouse.kind !== 'press' || mouse.button !== 0) return undefined; // 滚轮/右键/拖拽放行
      const scrollTop = this.transcriptScrollView?.scrollTop ?? 0;
      const hit = this.transcript.imageRegionAt(mouse.row + scrollTop, mouse.col);
      if (hit === undefined) return undefined; // 没点中图：放行给库层（选区/滚动条）
      this.openImagePreview(hit.blockIdx, hit.imgIdx);
      return { consume: true };
    };
    this.mouseTapOff = this.tui.addInputListener(tap);
    // 库层 handleViewportInput 注册于 TuiAltScreen 构造期，插入序早于本
    // listener，SGR 序列会被它先吃掉（点击预览全链路唯一卡点）。
    // TuiBase.addInputListener 只支持尾部插入，这里直接调 Set 迭代序：
    // 把其他 listener 顺延到我们之后，只调顺序不改行为。
    const listeners = (this.tui as unknown as {
      inputListeners?: Set<(data: string) => unknown>;
    }).inputListeners;
    if (listeners !== undefined && listeners.has(tap)) {
      for (const fn of [...listeners]) {
        if (fn !== tap) {
          listeners.delete(fn); // 摘出后再 add 同一引用即移到队尾
          listeners.add(fn);
        }
      }
    }
    // 补全：/命令 与 @文件。models/providers 取启动快照（运行期不变），
    // thinkChoices 含 'off'（关闭思考也是合法档位），文件索引启动后异步回填。
    this.completion = new ChatAutocompleteProvider({
      models: deps.config.models ?? {},
      thinkChoices: [...THINK_CHOICES, 'off'],
      providers: [...Object.keys(PROVIDER_PRESETS), ...Object.keys(deps.config.providers ?? {})],
      pluginIds: [],
    });
    this.editor.setAutocompleteProvider(this.completion);
    this.editor.onSubmit = (text) => {
      void this.onSubmit(text);
    };
    this.editor.onEscapeKey = () => this.onEscape();
    this.editor.onCtrlC = () => this.onCtrlC();
    this.editor.onCtrlS = () => this.handleCtrlS();
    // 任意其他键解除两个 primed 态：不这么做的话，用户按了 Esc 又去打字，5 秒内的
    // 下一次 Esc 会被当成「双击的第二下」，把上一条消息意外回退掉。
    this.editor.onOtherKey = () => {
      this.cancelBacktrackPrimed();
      this.cancelExitPrimed();
      // 输入优先：每收到一个按键立即刷新输入框，不等 16ms throttle。
      // 解决 doRender 长任务阻塞时输入冻结的问题。
      try { (this.tui as any).requestImmediateRender?.(); } catch { /* 兼容旧版 pi-tui */ }
    };
    // 提示符着色跟随 busy。
    // 绑一个读 this.busy 的函数，而不是在 6 处 setBusy 调用点各改一次——那种写法
    // 漏一处就出现「回合在跑但提示符还是灰的」这类状态不同步。
    this.editor.promptStyle = (s) => {
      // bash 模式（! 开头）提示符变色：命令将在本地执行而不是发给模型，这个区别必须一眼可见
      if (this.editor.getText().startsWith('!')) return c.bold(c.accent(s));
      return this.busy ? c.bold(c.warn(s)) : c.bold(c.dim(s));
    };
    // 空输入时的占位文案。busy 那句是行为说明（此时打字会进发送队列而不是立刻发出），
    // 与提示符同样绑成读 this.busy 的函数，两者状态天然一致。
    this.editor.placeholderStyle = (s) => c.dim(s);
    this.editor.placeholderText = () => t(this.busy ? 'input.placeholder.busy' : 'input.placeholder.idle');
    // primed 提示行（Esc 双击回退 / Ctrl+C 双击退出 / bash 模式）。绑成读状态的函数：
    // 两个 primed 各有进入、超时、按键解除三条出口，逐处回写文案必漏。
    // primed 提示只在空闲时显示——busy 态下 Esc 是中断、Ctrl+C 是清空/中断；
    // bash 模式（! 开头）的提示不受此限，busy 时按 Enter 是排队，用户同样需要知道。
    this.editor.footerStyle = (s) => (this.editor.getText().startsWith('!') ? c.dim(s) : c.warn(s));
    this.editor.footerText = () => {
      // bash 模式提示：只要输入以 ! 开头就显示（busy 时也显示——此时按 Enter 是排队）
      if (this.editor.getText().startsWith('!')) return t('input.bangHint');
      // busy 态下，若存在前台任务（子 agent 或 bash 前台），提示 Ctrl+B 可转后台。
      // 不阻塞时（busy 但无前台任务，如 provider 流式输出）不显示——Ctrl+B 没东西可转。
      if (this.busy) {
        if (this.background.listForeground().length > 0) return t('input.ctrlB.hint');
        return '';
      }
      if (this.backtrackPrimed) return t('input.backtrackPrimed');
      if (this.exitPrimed) return t('input.exitPrimed');
      return '';
    };
    // Alt+V 读剪贴板图片。busy 时也允许：只往输入框草稿追加占位符，不碰在跑的回合
    // （提交走排队路径，drain 时统一展开成图）。
    // 只绑 Alt+V：Ctrl+V 在越来越多终端里被送给应用本身，与文本粘贴习惯冲突。
    const attach = (): boolean => {
      void this.attachClipboardImage();
      return true;
    };
    this.editor.onAltV = attach;
    // ↑ 取回队列尾部一条进输入框编辑：busy + 空输入时生效。
    // 发送从头部消费（drainQueue shift），编辑从尾部取回（pop），两个方向不冲突。
    // 系统合成注入（后台通知 / cron / skill 正文）不给取回——正文是给模型看的 XML，
    // 用户改完提交会以真人身份进历史。取回即从 notifyPrepared 摘除。
    this.editor.onUpArrow = () => this.recallQueuedOne();

    // Prompt history navigation（↑/↓ 翻已发送的输入）。
    // 队列取回优先（busy + 空输入时 ↑ 取尾部草稿）；队列空则回退到 prompt 历史。
    // navigateUp/navigateDown 为 Optional Function，当 entries 为空时静默放行（false）。
    this.editor.historyEntries = this.promptHistory;
    const makeNavUp = (): (() => boolean) => {
      return () => {
        const r = navigateHistory(this.promptHistory, this.navState, -1, this.editor.getText());
        if (r.text !== undefined) {
          this.navState = r.state;
          this.recallPromptNavigation(r.state.index, r.text);
          return true;
        }
        return false;
      };
    };
    const makeNavDown = (): (() => boolean) => {
      return () => {
        const r = navigateHistory(this.promptHistory, this.navState, 1, this.editor.getText());
        if (r.text !== undefined) {
          this.navState = r.state;
          this.recallPromptNavigation(r.state.index, r.text);
          return true;
        }
        return false;
      };
    };
    this.editor.navigateUp = makeNavUp();
    this.editor.navigateDown = makeNavDown();
    // Ctrl+B 转后台：busy 且有前台任务时全部 detach（进程继续跑、终态自动通知）；
    // 空闲或无前台任务时返回 null → 不消费按键，交回编辑器。
    this.editor.onCtrlB = () => {
      const detached = applyCtrlB(this.busy, this.background);
      if (detached === null) return false;
      if (detached > 0) {
        this.push({ kind: 'note', text: t('background.detached', { count: detached }) });
        this.syncStatus();
      }
      return true;
    };
    // Ctrl+O 全屏查看器：收集最近 ≤10 条被折叠的工具输出 / 长 thinking，没内容时不消费按键
    this.editor.onCtrlO = () => this.openExpandViewer();
    // Ctrl+G 外部编辑器：把当前输入框内容丢进 $EDITOR 编辑，保存后回填。
    // busy 时也允许——编辑的是草稿，不碰在跑的回合。终端输入框写长 prompt 是痛点，
    // 主流 CLI 编辑器普遍提供此能力。找不到编辑器时返回 false（不消费按键）。
    this.editor.onCtrlG = () => this.openExternalEditor();
    // Ctrl+T 切换待办面板折叠态：与鼠标点标题行/摘要行（step://todo-toggle）同一个
    // toggleTodos，两条入口共用一处实现。返回 true 无条件消费——Ctrl+T 没有其它语义，
    // 放行只会让按键漏到终端。
    this.editor.onCtrlT = () => {
      this.toggleTodoPanel();
      return true;
    };

    // Ctrl+↑ ：跳转到上一个 prompt（在 ChatEditor.handleInput 中直接处理）。
    // cron 装配：到点把 prompt 静默注入跑一轮；isIdle 闸门保证回合进行中不触发
    // （错过的会在下个空闲 tick 合并补投，coalesced 计数进卡片）。
    this.pluginCommandMap = new Map((deps.pluginCommands ?? []).map((c) => [c.name, c]));
    this.cronStore = new CronJobStore(deps.store, () => {
      // 落盘失败只能忽略：TUI 模式下 console.warn 会写进终端，把渲染帧搅乱
    });
    this.cron = new CronScheduler(
      (job, coalesced) => {
        this.push({
          kind: 'cron',
          data: { id: job.id, cron: job.cron, prompt: job.prompt, recurring: job.recurring, coalesced },
        });
        void this.runTurn(job.prompt, { silent: true });
        // 触发时 nextFireAt 已在 tick 内同步推进，这里补写的是新游标
        if (job.recurring) queueMicrotask(() => void this.cronStore.save(this.deps.ctx.cwd, job));
        else void this.cronStore.remove(this.deps.ctx.cwd, job.id);
      },
      () => !this.busy && !this.promptActive,
      this.session.id,
    );
    this.cron.onJobChange = (kind, job) => {
      if (kind === 'create') void this.cronStore.save(this.deps.ctx.cwd, job);
      else void this.cronStore.remove(this.deps.ctx.cwd, job.id);
    };
    // session 隔离：只装回本会话的 cron 任务（构造与切会话都走 reloadCron，避免旧任务串台）
    this.reloadCron();

    // goal 独立持久化恢复：从 GoalStore 加载本会话最近活跃的 goal（已完成的不恢复）
    const persisted = deps.goalStore
      ?.listBySession(this.session.id)
      .filter((r) => r.completed !== true)
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    if (persisted) this.goal.restore(persisted);
    this.goal.setOnChange((ev) => this.onGoalChange(ev));
    // team 恢复是异步的（要校验档案目录还在）：档案被删则静默降级为未激活
    void this.team.restore(deps.session.team).then(() => {
      this.status.setState({ teamActive: this.team.active });
      this.tui.requestRender();
    });
    this.team.setOnChange((active) => {
      this.status.setState({ teamActive: active });
      this.tui.requestRender();
    });

    this.streamBuffer = new StreamBuffer((ev) => this.applyEvent(ev));
    this.commands.push(...loadCommands());
    // 后台任务管理器绑到当前会话。字段初始化只是给个占位实例（无 tasksDir、无回调），
    // 必须在这里绑一次——此前只有 /new、/fork、/resume 调 rebind，于是**启动会话**用的
    // 一直是那个占位实例：任务落盘目录为空、onSettle 没挂，任务跑完悄无声息（实测：
    // 状态栏 bg:1 徽章正常出现，8 秒后终态通知不出现）。
    this.rebindBackground();
    this.compactionBinding = resolveCompactionBinding(deps.config, this.compactionProviderCache);
    this.termTitle = new TerminalTitleWriter(
      process.env,
      process.stdout.isTTY,
      // config 文档声明默认 true（见 TuiConfig.terminalTitle）：未配置时默认把会话标题写进 tab，
      // 用户想关再显式设 [tui] terminalTitle = false。此前兜底写成 false，导致功能默认不启用、
      // rename 后 tab 标题不更新（与文档相反）。
      deps.config.tui?.terminalTitle ?? true,
      (str) => process.stdout.write(str),
    );
    this.syncTerminalTitle();

    // inputSlot 包住 editor：选择器内联模式下，editor 与 PickerOverlay 在此容器内互换，
    // 位置不变
    this.inputSlot.addChild(this.editor);

    // dock 结构：transcript 装进 ScrollView 占满剩余高度，activity/chrome/inputSlot/status
    // 作为固定项贴在底部。挂载方式是显式 ScrollView 加 VStack 再 setLayoutRoot，不是把
    // 各组件平铺给 tui.addChild。
    //
    // 平铺（走 alt-screen 隐式主滚动视口）有两个后果，都在 0.84.4 副本上实测确认过：
    //   ① 滚动条 track 拉满整个视口，thumb 落在第 29-30 行；dock 下只覆盖转录区，
    //      thumb 落在第 17-18 行、track 高 18。库层两边的 paintScrollbar 与
    //      getScrollbarGeometry 逐行一致，差异全部来自应用层挂载方式。
    //   ② scrollToTop 翻历史时 activity/chrome/inputSlot/status 跟着滚出屏幕，输入框消失；
    //      dock 下四项固定不动（实测 scrollToTop 后 INPUT-BOX 在第 26 行、STATUS-LINE
    //      在第 29 行，均在屏内）。
    //
    // minSize 取自各组件的实际最小行高：activity 空闲时 render 返回 []（0 行）、busy 时
    // 1 行加思考预览；chrome 按内容占行；editor 至少 3 行；status 至少 1 行。
    this.transcriptScrollView = new ScrollView(this.transcript, {
      follow: 'end',
      primary: true,
      overscroll: 'chain',
      // 滚动条方案：固定最右一列、整条轨道都画字符、hover 只换字符不换列位、保留目标格
      // 原背景。早期自绘方案（左四分之一块 + hover 扩 2 列）试了四轮都不满意，问题与结论见
      // step-code-product-design/参考资料/TUI与渲染/20260926-*.md。
      scrollbar: 'auto',
      // thumb：白（SGR 37）。静止画 ┃（U+2503 粗竖线），hover/拖拽画 █（全块），
      // 同在字符格内从「线」变「实心」，不做宽度跳变。
      scrollbarStyle: (text: string) => `\x1b[37m${text}\x1b[39m`,
      // 轨道：亮黑（SGR 90）画 │（U+2502 细竖线），整条可见，给 thumb 一个参照。
      scrollbarTrackStyle: (text: string) => `\x1b[90m${text}\x1b[39m`,
    });
    this.tui.setLayoutRoot(
      new VStack([
        { component: this.transcriptScrollView, basis: 0, grow: 1, shrink: 1 },
        { component: this.activity, shrink: 1, minSize: 0 },
        { component: this.chrome, shrink: 1, minSize: 0 },
        { component: this.inputSlot, shrink: 1, minSize: 3 },
        { component: this.status, shrink: 1, minSize: 1 },
      ]),
    );
    this.tui.setFocus(this.editor);
  }

  /** 启动 TUI，返回的 Promise 在退出时 resolve。 */
  start(): Promise<PiChatExit> {
    // 控制台护栏：TUI 存活期接管 console.* 与 stderr 直写（含 Node 运行时 warning），
    // 帧外直写会打破 alt-screen 帧模型的「屏幕只被 diff 写」不变量，被污染的行永远
    // 得不到重写（幽灵帧）。拦截文本节流上屏 + 全量落 diag 日志；exit() 里恢复。
    // vitest 下不装：测试里 PiChat 常被 start 后不 exit（护栏拆不掉会吞掉同 worker
    // 后续文件的 console），且测试运行器自己拥有控制台。
    if (process.env.VITEST === undefined && process.env.VITEST_WORKER_ID === undefined) {
      this.consoleGuardRestore?.();
      this.consoleGuardRestore = installConsoleGuard({
        logPath: join(diagDir(), 'console-guard.log'),
        onText: (text) => {
          this.consoleGuardCount += 1;
          const n = this.consoleGuardCount;
          if (n <= 5 || n % 25 === 0) {
            const oneLine = text.replace(/\s+/g, ' ').slice(0, 160);
            this.push({
              kind: 'note',
              text:
                n <= 5
                  ? `拦截控制台输出：${oneLine}`
                  : `控制台输出已拦截 ${n} 条（详见 ${join(diagDir(), 'console-guard.log')}）`,
            });
          }
        },
      });
    }
    // 欢迎框是第一个条目（新建与 resume 都显示），放 replayHistory 之前，恢复会话时它也在历史回放之上。
    this.transcript.push({
      kind: 'welcome',
      data: { cwd: this.deps.ctx.cwd, sessionId: this.session.id, model: this.modelLabel, version: versionLine() },
    });
    this.replayHistory();
    // 恢复会话时 active goal 被降级为 paused（防重启后无人看着就自动续跑）。
    // 这是静默发生的，不明说用户会以为目标还在推进。
    const resumed = this.goal.get();
    if (resumed !== null && (resumed.status === 'active' || resumed.status === 'paused')) {
      this.push({ kind: 'note', text: `本会话有目标「${resumed.objective}」，已暂停，用 /goal resume 继续` });
    }
    // 恢复的 goal（含 paused）也要挂徽标：只发一条 note 的话，用户滚上去就再看不到目标还在
    this.syncGoalBadge();
    if (this.deps.configStartupNotice !== undefined) {
      this.push({ kind: 'note', text: this.deps.configStartupNotice });
    }
    // 上次运行未正常退出的取证提示（lifecycle 检出，详见 lifecycle.ts 背景）。
    // 这层覆盖的是 crash dump / V8 report 全都抓不到的死法：干净 exit 与被外部杀死。
    const ungraceful = consumeUngracefulMarker(diagDir());
    if (ungraceful !== null) {
      const when = new Date(ungraceful.ts).toLocaleString();
      // 心跳指针：死者若带着会话现场（外部杀死来不及清理），给出可粘贴的恢复命令。
      // pid 必须一致才采用——单文件多实例会互相覆盖，不一致时退回通用提示。
      const hb = readHeartbeat(diagDir());
      const resumeHint =
        hb !== null && hb.pid === ungraceful.pid
          ? `死在半路的会话是 ${hb.sessionId}（${hb.cwd}），恢复命令：step-code -r ${hb.sessionId}`
          : '恢复命令见退出时提示（step-code -r <会话id>）。';
      this.push({
        kind: 'note',
        text: `检测到上次运行（pid ${ungraceful.pid}，${when}）未正常退出：没有留下任何退出记录。` +
          resumeHint +
          '如果是闪退（非手动关窗），请把 ~/.step-code/lifecycle.jsonl 末尾几行发给维护者。',
      });
    }
    // 活跃会话心跳：本进程若被外部杀死，下次启动靠它给出恢复指针。后续每次
    // 回合中落盘（persistProgress）都会刷新（/new 换会话后指针跟着走）。
    writeHeartbeat(diagDir(), { pid: process.pid, sessionId: this.session.id, cwd: this.deps.ctx.cwd });
    // SessionStart hook：会话创建/恢复后触发一次，stdout 注入 system 尾部。
    // notice 出口先挂上，否则 hook 的可见性提示会静默丢（/reload 时也补挂，见 runReload）。
    const engine = this.deps.hookEngineRef.current;
    if (engine !== undefined) {
      engine.setNoticeSink((m) => this.push({ kind: 'note', text: m }));
      this.sessionStartReady = engine.run('SessionStart', {}).then((r) => {
        if (r.stdout !== '') this.sessionStartHookContext = r.stdout;
      }).catch(() => {});
    }
    // Plugin sessionStart skills：自动激活指定 skill 的 SKILL.md 内容
    if (this.deps.sessionStartSkills && this.deps.sessionStartSkills.length > 0) {
      const skillParts: string[] = [];
      for (const name of this.deps.sessionStartSkills) {
        const def = this.deps.skillsRef.current.skills.get(name);
        if (def !== undefined) {
          skillParts.push(renderSkillActivation(def, ''));
        }
      }
      if (skillParts.length > 0) {
        this.sessionStartPluginContext = skillParts.join('\n\n');
      }
    }
    // 启动对账：磁盘上 running 但无活进程的判 lost，已终态而通知未送达的补投。
    // 上个进程崩溃或被强杀时，那批任务的 onSettle 从未触发过，只有这里能捞回来。
    this.reconcileBackground(this.deps.resumeDelivered ?? new Set());
    this.tui.start();
    // 预热模型连接：发送一个最小请求，建立 HTTP 连接池/TLS 握手。
    // 首条真实消息时复用已建立的连接，减少等待时间。失败静默。
    void this.warmupProvider();
    // @ 文件补全的索引：后台扫 cwd，不阻塞首帧。扫完前 @ 补全为空（优雅降级），
    // 失败也降级为空索引，不影响命令补全。
    void scanFileIndex(this.deps.ctx.cwd)
      .then((files) => this.completion.setFiles(files))
      .catch(() => this.completion.setFiles([]));
    // spinner 稳帧：独立 80ms 定时器。只在忙碌且非输入态时推进帧并重渲，
    // 与下方计时器解耦，保证动画不随计时器频率抖动。promptActive 时不转（用户在输入）。
    //
    // 判据用「忙碌 或 有 running 子 agent 卡片」的并集：卡片上的子 agent 进度（spinner 帧、
    // 现算耗时、工具计数）由 blocks.ts 的 spinnerFrame()/subagentStats() 在 render 时按
    // Date.now() 现算，本身不缺状态，缺的是没人按帧触发重绘。旧实现只在 this.busy 时转，
    // 于是出现主回合 spinner 流畅、而 spawn_agent 卡片「很久才动一下」——卡片只能等子 agent
    // 事件（token 累计到一定量才推一次）才重绘，事件稀疏时观感就是卡住。
    //
    // 多个 spinner 定时器不会打爆渲染：pi-tui 的 requestRender 有 renderRequested 合并标志与
    // 16ms 限速（MIN_RENDER_INTERVAL_MS），同一窗口内的请求会并成一次 diff。
    // 节拍取 SPINNER_FRAME_MS（200ms）而非 80ms：慢节拍不与流式 token 渲染抢帧，且尾块
    // 失效频率随之降到 1/5（running 工具卡首列字形取自 spinnerFrame()，帧变一次尾块缓存
    // 失效一次，400 行 transcript 就要重拼一次全量数组）。帧游标由 tickSpinner() 推进，
    // 不从墙钟派生，避免「重渲了但 frame 没变」的空刷帧。
    this.spinnerTimer = setInterval(() => {
      const hasRunningSubagent = this.runningSubagentIds.size > 0;
      // 周期自愈：帧模型「屏幕只被 diff 写」的不变量可能被帧外因素打破（ConPTY 丢
      // 字节、滚动快路径边角），被污染的行在模型里「无变化」、永远不会被重写，表现
      // 为常驻幽灵帧。consoleGuard 堵住帧外直写后，剩下的物理层脱节靠定期强制全量
      // 重绘愈合：模型整屏重盖一次，sync output 包帧，用户无感。30s 一拍，与是否
      // busy 无关（idle 时后台通知一样可能带来污染）。
      this.healTickCount += 1;
      if (this.healTickCount % 150 === 0) this.tui.requestRender(true);
      if (this.promptActive) return;
      if (this.busy) {
        tickSpinner();
        this.activity.tick();
        this.tui.requestRender();
      } else if (hasRunningSubagent) {
        // 主回合已结束但子 agent 仍在跑（后台任务式 spawn）：只刷卡片，不动主 spinner。
        tickSpinner();
        this.tui.requestRender();
      }
    }, SPINNER_FRAME_MS);
    // 不 ref 事件循环：万一将来某条路径漏了 clearInterval，后果从「进程永不退出」降为
    // 「提前几毫秒退」。exit() 仍然显式清，unref 只是防御性兜底。
    this.spinnerTimer.unref?.();
    // 计时器：用时/goal 徽章/任务弹层秒级更新。只需秒级精度，120ms 一拍够用；
    // overlay 每 8 拍（约 1 秒）重渲一次。spinner 不在这里走，已拆给 spinnerTimer。
    this.ticker = setInterval(() => {
      if (this.overlayNeedsTick) {
        this.overlayTickCount += 1;
        if (this.overlayTickCount % 8 === 0) this.tui.requestRender();
      }
      if (!this.busy || this.promptActive) return;
      // viewport 不在底部时不再显示滚动提示——Home/End 已被编辑器占用（文本光标导航），
      // 用户可用 Ctrl+↑ 跳 prompt、Ctrl+↓ 翻页、鼠标滚轮滚动。
      this.activity.setTip('');
      if (this.goal.get() !== null) this.syncGoalBadge();
      this.tui.requestRender();
    }, 120);
    this.ticker.unref?.();
    // 堆水位看护：长会话会持续变重，接近上限前给用户一次「/new 开新会话」的机会，
    // 更高水位时留一份 heap snapshot——崩溃后的堆没法事后检查，只能在崩之前抓。
    // 致命水位（CRITICAL_RATIO）不落 snapshot 直接干净退出：V8 abort 不走 JS handler，
    // 不抢在这一步退出，终端就会被留在 alt-screen + 鼠标上报全开 + raw mode 的污染态。
    this.stopHeapWatch = startHeapWatch({
      notify: (text) => this.push({ kind: 'note', text }),
      dumpDir: join(homedir(), '.step-code'),
      onCritical: () => this.criticalHeapExit(),
    });
    this.tui.requestRender();
    return new Promise<PiChatExit>((resolve) => {
      this.resolveExit = resolve;
    });
  }

  private replayHistory(): void {
    if (this.session.messages.length === 0) return;
    const replay = historyToDisplayItems(this.session.messages, undefined);
    const items = [...replay.items];
    items.push({
      kind: 'note',
      text: `已恢复会话 ${this.session.id}（${replay.totalTurns} 轮 / ${this.session.messages.length} 条消息）`,
    });
    this.transcript.reset(items, replay.foldedTurns);
  }

  // ---------------------------------------------------------------- 数据变更

  private push(item: DisplayItem): void {
    this.transcript.push(item);
    this.tui.requestRender();
  }

  /**
   * tab 加载动画（OSC 9;4）sync：terminal tab 在 agent 跑的时候转圈，停下来消失。
   * 支持的宿主见 supportsTerminalProgress 的判据；tmux 内不发（序列会被吞，需要
   * passthrough 才能出去）。busy 变化必然经过 syncStatus，故同步点挂在它末尾，
   * 幂等由 terminalProgressActive 兜。
   */
  private syncTerminalProgress(): void {
    if (this.terminalProgressSupported === undefined) {
      this.terminalProgressSupported = supportsTerminalProgress(process.env);
    }
    if (!this.terminalProgressSupported) return;
    if (this.terminalProgressActive === this.busy) return;
    this.terminalProgressActive = this.busy;
    this.terminal.setProgress(this.busy);
  }

  private syncStatus(): void {
    const running = this.background.list().filter((t) => t.status === 'running');
    this.status.setState({
      mode: this.mode,
      workMode: this.workMode,
      model: this.modelLabel,
      thinking: this.thinkOverride,
      maxContextSize: this.maxContextSize,
      planMode: this.planMode,
      busy: this.busy,
      queueLen: this.queueLen,
      backgroundCount: running.length,
    });
    this.syncGoalBadge();
    // 常驻面板跟状态同步：todos 由工具改、queue 由排队改，busy 态影响队列取回提示。
    // 只显示用户队列：通知是给模型的 XML 信封，展开给用户看只会得到一堆标签。
    // 通知数量走状态栏 queueLen（与 backgroundCount 并列），不占面板。
    this.chrome.setTodos(this.todos.items);
    this.chrome.setQueue(this.queue);
    this.chrome.setBusy(this.busy);
    // tab 加载动画跟着 busy 走：busy 是所有状态同步的必经点，挂这里不必在每个
    // 置位/复位的调用点各加一行。
    this.syncTerminalProgress();
  }

  /**
   * goal 徽标同步：任何非终态 goal 都显示（含 paused / blocked），按状态着色的圆点常驻。
   * 只在 active 时显示数字会让 paused 的目标从界面消失，用户以为它没了。
   */
  private syncGoalBadge(): void {
    const g = this.goal.get();
    this.status.setState({
      goal:
        g === null
          ? undefined
          : {
              status: g.status,
              turnsUsed: g.turnsUsed,
              turnBudget: g.turnBudget,
              elapsedMs: Math.max(0, Date.now() - g.createdAt),
            },
    });
  }

  /**
   * 打开全屏查看器（Ctrl+O）。收集为空时返回 false（不消费按键），并给一条提示——
   * 折叠提示上写着「Ctrl+O 查看」，按了没反应比没有这个键更糟。
   * 弹层活跃期间（审批/选择器）不开：焦点已被占用，再叠一层会打断正在进行的确认。
   */
  private openExpandViewer(): boolean {
    if (this.promptActive) return false;
    // 打开期间把焦点从编辑器移交给 overlay，关闭时归还——不归还的话按键会掉进空档
    const opened = openExpandViewer(
      this.tui,
      this.transcript.items(),
      (item, width) => ItemBlock.renderExpanded(item, width),
      () => this.tui.setFocus(this.editor),
    );
    if (opened === null) {
      this.push({ kind: 'note', text: '没有可展开的内容（工具输出与思考过程被折叠时才需要展开查看）' });
      return true;
    }
    return true;
  }

  /**
   * 打开 `/tasks` 交互弹层。任务数据每帧现取（运行中任务的用时与输出在变），
   * 1 秒 tick 靠 PiChat 的 ticker 带动重渲。选中任务按 o/Enter 时把它的完整输出
   * 送进全屏查看器——那边已经有滚动与键位，不重复实现第二套。
   */
  private openTasksOverlay(): void {
    if (this.promptActive) return;
    const overlay = new TasksOverlay({
      getTasks: () => this.background.list(),
      stopTask: (id) => {
        const ok = this.background.stop(id);
        this.push({ kind: 'note', text: ok ? `已终止任务 ${id}` : `任务 ${id} 无法终止（可能已结束）` });
        this.syncStatus();
        return ok;
      },
      openOutput: (task) => {
        // 输出全文进转录区：查看器只收集转录区里的条目，这里先落一条 tool 形态的条目
        // 会污染历史，所以直接推 note——用户要的是「看到全文」，不是「多一条工具卡片」
        handle.hide();
        this.overlayNeedsTick = false;
        this.tui.setFocus(this.editor);
        this.push({
          kind: 'note',
          text: `任务 ${task.id}（${task.status}）输出：
${task.output === '' ? '（暂无输出）' : task.output}`,
        });
      },
      requestRender: () => this.tui.requestRender(),
      onClose: () => {
        handle.hide();
        this.overlayNeedsTick = false;
        this.tui.setFocus(this.editor);
        this.tui.requestRender();
      },
    });
    const handle = this.tui.showOverlay(overlay, { width: '90%', maxHeight: '80%', anchor: 'center' });
    handle.focus();
    this.overlayNeedsTick = true;
    this.tui.requestRender();
  }

  /**
   * 终端鼠标事件（输入框焦点态）：左键点击命中转录区里的图片时打开预览浮层。
   *
   * 行换算：dock 布局下转录区贴顶（VStack 第一项 grow:1），屏幕行 + 滚动偏移
   * 即文档行；滚动偏移直接读 PiChat 自己持有的 transcriptScrollView.scrollTop。
   * 只认左键 press：右键/中键留给终端（选区/粘贴），滚轮与拖拽在无预览时
   * 没有可交互对象，静默忽略保持既有行为。
   */
  private handleTerminalMouse(ev: { kind: string; button: number; col: number; row: number }): void {
    if (process.env.STEP_CODE_DEBUG_MOUSE === '1') {
      const top = this.transcriptScrollView?.scrollTop ?? 0;
      const probe = this.transcript.imageRegionAt(ev.row + top, ev.col);
      mouseDebug(`ev=${JSON.stringify(ev)} scrollTop=${top} hit=${probe !== undefined ? `${probe.blockIdx}/${probe.imgIdx}@${probe.startRow}+${probe.spanRows}` : 'none'}`);
    }
    if (ev.kind !== 'press' || ev.button !== 0) return;
    if (this.promptActive || this.imagePreviewHandle !== null) return;
    const scrollTop = this.transcriptScrollView?.scrollTop ?? 0;
    const region = this.transcript.imageRegionAt(ev.row + scrollTop, ev.col);
    if (region === undefined) return;
    this.openImagePreview(region.blockIdx, region.imgIdx);
  }

  /**
   * 打开图片预览浮层：从块上的图片数组取回原图 base64 解码，焦点移交浮层。
   * user 块（贴图）与 tool 块（read_media 等工具结果图）共用同一套区域登记与入口。
   * 尺寸取解码后的真实值（快照里的记录值可能与实际不一致）。
   */
  private openImagePreview(blockIdx: number, imgIdx: number): void {
    if (this.imagePreviewOverlay !== null) return; // 已开着：防叠层（tap 转发期不会走到这，兜底）
    const item = this.transcript.items()[blockIdx];
    if (item === undefined) return;
    let img: { base64: string; mediaType: string } | undefined;
    let filePath: string | undefined;
    if (item.kind === 'user') {
      const picked = item.images?.[imgIdx];
      img = picked;
      filePath = picked?.path;
    } else if (item.kind === 'tool') {
      img = item.images?.[imgIdx];
    }
    if (img === undefined) return;
    const decoded = decodeImage(Buffer.from(img.base64, 'base64'));
    if (decoded === null) return; // 解码失败：转录区里已经是降级文本行，点不到区域
    const close = (): void => {
      this.imagePreviewHandle?.hide();
      this.imagePreviewHandle = null;
      this.imagePreviewOverlay = null;
      this.tui.setFocus(this.editor);
      this.tui.requestRender();
    };
    const overlay = new ImagePreviewOverlay({
      image: decoded,
      meta: {
        mediaType: img.mediaType,
        width: decoded.width,
        height: decoded.height,
        bytes: Buffer.byteLength(img.base64, 'base64'),
        ...(filePath !== undefined ? { path: filePath } : {}),
      },
      close,
      requestRender: () => this.tui.requestRender(),
      viewportRows: () => this.tui.terminal.rows ?? 24,
      openOriginal: () => this.openImageOriginal(img),
    });
    // 浮层组件自己负责 95% 卡片与居中；外层铺满视口，既保留完整高度，也让
    // 组件登记的鼠标坐标与终端坐标同原点，避免两层 95% 偏移造成命中错位。
    this.imagePreviewHandle = this.tui.showOverlay(overlay, { width: '100%', maxHeight: '100%', anchor: 'top-left', margin: 0 });
    this.imagePreviewOverlay = overlay;
    this.imagePreviewHandle.focus();
    this.tui.requestRender();
  }

  /**
   * 「原图」按钮的处理：用系统默认程序打开图片文件。
   *
   * 优先用 attach 时落盘的路径（内容寻址附件仓）；小图（低于 offload 阈值）内联不落盘，
   * 此时先把内存里的 base64 导出到临时目录再打开，与对照实现的临时文件路径策略同效。
   * 打开是 detached 的外部进程，不 await；失败只在转录区打一条 note，不阻断预览。
   */
  private openImageOriginal(img: { base64: string; mediaType: string; path?: string }): void {
    let file = img.path;
    if (file === undefined) {
      try {
        const ext = img.mediaType.split('/')[1] ?? 'png';
        file = join(tmpdir(), `step-code-image-${randomBytes(4).toString('hex')}.${ext}`);
        writeFileSync(file, Buffer.from(img.base64, 'base64'));
      } catch {
        this.push({ kind: 'note', text: '原图导出失败：临时目录不可写' });
        return;
      }
    }
    // start 的第一个空参数是窗口标题占位（cmd 的 quirk），不能省；windowsHide 防
    // 打开图片查看器时闪一个控制台窗口。
    const child = spawn('cmd', ['/c', 'start', '', file], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', () => {
      this.push({ kind: 'note', text: `原图打开失败：${file}` });
    });
    child.unref();
  }

  /**
   * ④ `/agents` 分组面板：当前会话派生的子 agent 总览。
   *
   * 数据源：SubagentStore.list 过滤 parentId === 当前会话 id。运行中子 agent 靠 runner
   * 每轮 saveSnapshot 刷新索引，延迟 ≤ 1 轮。选中后进 browseSubagentSession（只读浏览）。
   */
  private openAgentsOverlay(): void {
    if (this.promptActive) return;
    const sessionId = this.session.id;
    // 先归档超时的待命会话：否则 standby 子会话在列表里无限堆积，
    // 用户看到的是一堆早就不能续聊的僵尸条目。
    const archived = this.deps.subagentStore.archiveStaleStandby(this.deps.ctx.cwd);
    if (archived.length > 0) {
      this.push({ kind: 'note', text: `已归档 ${archived.length} 个超时待命的子 agent` });
    }
    // 数据每帧现取（运行中子 agent 靠 runner 每轮 saveSnapshot 刷新，延迟 ≤ 1 轮）。
    // 走 showInlinePicker 而非自绘浮层：与 /resume 同一套交互（内联挂载、输入过滤、
    // 底部锚定）。浮层在转录区超长时靠屏幕绝对行定位，会飘到边缘并露出历史残边。
    const agents = (): readonly SessionMeta[] =>
      sortAgents(this.deps.subagentStore.list(this.deps.ctx.cwd).filter((m) => m.parentId === sessionId));
    const byId = new Map(this.deps.subagentStore.list(this.deps.ctx.cwd).map((m) => [m.id, m]));
    void this.showInlinePicker({
      title: `子 agent（${agents().length} 个）`,
      items: agentItems(agents()),
      hint: '↑↓ 选择 · Enter 浏览 · 输入过滤 · Esc 关闭',
      onSelectionChange: (item, overlay) => {
        if (item === null) {
          overlay.setSubtitle(undefined);
          return;
        }
        // 详情行只补列表行放不下的两项：id（接管/fork 要敲）与归属（决定 Enter 后能否直连）。
        // 角色/状态/消息数已在列表行，重复一遍只会让这行超过屏宽被截。
        const a = byId.get(item.value);
        if (a === undefined) return;
        const owner = a.owner === 'user' ? c.ok('可接管') : c.dim('只读');
        overlay.setSubtitle(`${c.dim(`id: ${a.id}`)}  ·  ${owner}`);
      },
    }).then((picked) => {
      if (picked === null) return;
      this.browseSubagentSession(picked);
    });
  }

  /**
   * 无参 `/handoff` 的选择器：列出待命中的子 agent，选中即接管对话。
   *
   * 复用 AgentsOverlay 但 Enter 语义换成 handoff——面板是同一个，动作不同。
   * 只列 standby 的会话：一次性子 agent 跑完即归档，列出来也没法续聊。
   */
  private openHandoffPicker(): void {
    if (this.promptActive) return;
    const sessionId = this.session.id;
    // 同一处归档：/agents 与 /handoff 是两个入口，都要在列会话前清一次超时待命，
    // 否则从一个入口进去看不到另一个刚归档掉的。
    const archived = this.deps.subagentStore.archiveStaleStandby(this.deps.ctx.cwd);
    if (archived.length > 0) {
      this.push({ kind: 'note', text: `已归档 ${archived.length} 个超时待命的子 agent` });
    }
    const standby = this.deps.subagentStore
      .list(this.deps.ctx.cwd)
      // 只列用户自己的：主 agent 编排产物选了也会被拦，列出来纯属误导
      .filter((m) => m.parentId === sessionId && m.standby === true && m.owner === 'user');
    if (standby.length === 0) {
      this.push({
        kind: 'note',
        text:
          '没有可直接接管的子 agent。主 agent 派生的子会话是它的编排产物，只能看不能接管；' +
          '要直接对话，先 /fork <id> 复制一条属于你的会话。',
      });
      return;
    }
    if (this.currentRunSubagent === undefined) {
      this.push({ kind: 'error', text: t('cmd.handoff.busy') });
      return;
    }
    const overlay = new AgentsOverlay({
      getAgents: () => standby,
      onBrowse: () => {},
      onHandoff: (id) => {
        handle.hide();
        this.overlayNeedsTick = false;
        this.tui.setFocus(this.editor);
        // 选中即激活：之后普通输入直接发给它，不必再敲 /handoff <id>
        void this.runHandoff(id);
      },
      requestRender: () => this.tui.requestRender(),
      onClose: () => {
        handle.hide();
        this.overlayNeedsTick = false;
        this.tui.setFocus(this.editor);
        this.tui.requestRender();
      },
    });
    const handle = this.tui.showOverlay(overlay, { width: '90%', maxHeight: '80%', anchor: 'center' });
    handle.focus();
    this.overlayNeedsTick = true;
    this.tui.requestRender();
  }

  /**
   * 把子 agent 进度写进属于它的那张 spawn_agent 卡片。
   *
   * 按 ev.id（= tool_use id，runner 在 runTurn 的工具边界由 tu.id 注入）精确归属。
   * 旧实现用 updateLastWhere 找「最后一个运行中的 spawn_agent」作近似：并行时所有
   * 子 agent 的 token/耗时/工具数互相覆盖，只剩一张卡片在动，其余看起来像卡死。
   * 未命中不静默丢弃——落到 updateLastWhere 兜底一次并记日志，避免 id 链路断了又退化成
   * 「进度凭空消失」（两者症状不同，别用一个掩盖另一个）。
   */
  /**
   * 并行状态广播：头部计数 + 逐卡片并行数，一次推给 Transcript。
   *
   * 两个方法职责不同（前者管头部提示行且不递增 structVer，后者管卡片形态且必须递增），
   * 但触发点完全相同——都是「运行中集合变了」。合成一个方法调用，避免将来只改一处
   * 导致头部与卡片形态不一致（那种不一致极难自查：头部说 3 个，卡片还全展开着）。
   */
  private broadcastSubagentParallel(): void {
    const n = this.runningSubagentIds.size;
    this.transcript.setRunningSubagents(n);
    this.transcript.setSubagentParallel(n);
  }

  /**
   * 把子 agent 进度写进属于它的那张 spawn_agent 卡片。
   *
   * 按 ev.id（= tool_use id，runner 在 runTurn 的工具边界由 tu.id 注入）精确归属。
   * 旧实现用 updateLastWhere 找「最后一个运行中的 spawn_agent」作近似：并行时所有
   * 子 agent 的 token/耗时/工具数互相覆盖，只剩一张卡片在动，其余看起来像卡死。
   * 未命中不静默丢弃——落到 updateLastWhere 兜底一次并记日志，避免 id 链路断了又退化成
   * 「进度凭空消失」（两者症状不同，别用一个掩盖另一个）。
   */
  private applySubagentProgress(ev: SubagentProgressEvent): void {
    // 运行中 id 集合：头部计数用 Set 而非裸 ++/--——同一 id 的 end 只应减一次
    // （abort 与正常 return 都会走补发点，runner 的 endSent 幂等挡住 runner 侧重复，
    // 但外部 CLI 分支的兜底路径与事件乱序仍可能让消费方收到重复 end）。
    if (ev.kind === 'start') {
      this.runningSubagentIds.add(ev.id);
      this.broadcastSubagentParallel();
    } else if (ev.kind === 'end' || ev.kind === 'error') {
      if (this.runningSubagentIds.delete(ev.id)) {
        this.broadcastSubagentParallel();
      }
    }
    const patch = (
      apply: (it: Extract<DisplayItem, { kind: 'tool' }>) => Extract<DisplayItem, { kind: 'tool' }>,
    ): void => {
      const hit = this.transcript.updateById(
        ev.id,
        (it) => apply(it as Extract<DisplayItem, { kind: 'tool' }>),
      );
      if (!hit) {
        // id 未命中：卡片可能已被折叠成摘要或尚在 forming。兜底到最后一个 running 卡片，
        // 宁可将就归属也不要吞掉进度。记一条 debug，便于区分「归属错了」与「根本没进度」。
        logDebug(`子 agent 进度未按 id 命中卡片（id=${ev.id}），已退化为就近归属`);
        this.transcript.updateLastWhere(
          (it) => it.kind === 'tool' && it.name === 'spawn_agent' && it.status === 'running',
          (it) => apply(it as Extract<DisplayItem, { kind: 'tool' }>),
        );
      }
      this.tui.requestRender();
    };
    if (ev.kind === 'start') {
      // 把解析后的真实角色名（含默认 general）与显示描述盖到卡片上——tool_start 处只抄
      // 模型入参里的 subagent_type，模型省略该参数时卡片没有类型标识，分不清 explore/general。
      patch((it) => ({ ...it, subagentType: ev.subagentType, description: ev.description }));
      return;
    }
    if (ev.kind === 'tool') {
      patch((it) => ({ ...it, subagentToolEvents: [...(it.subagentToolEvents ?? []), { name: ev.name, status: 'running' } as SubagentToolEvent].slice(-SUBAGENT_EVENT_CAP) }));
      return;
    }
    if (ev.kind === 'tool_end') {
      patch((it) => {
        const events = [...(it.subagentToolEvents ?? [])];
        // 从后往前找同名的运行中项收尾（同一工具可能被连续调用多次）
        for (let i = events.length - 1; i >= 0; i--) {
          if (events[i]!.name === ev.name && events[i]!.status === 'running') {
            events[i] = { name: ev.name, status: ev.isError ? 'error' : 'ok' };
            break;
          }
        }
        return { ...it, subagentToolEvents: events.slice(-SUBAGENT_EVENT_CAP) };
      });
      return;
    }
    if (ev.kind === 'usage') {
      patch((it) => ({ ...it, subagentTokens: ev.tokens }));
      return;
    }
    if (ev.kind === 'end') {
      patch((it) => ({ ...it, subagentToolUses: ev.toolUses, subagentDurationMs: ev.durationMs }));
    }
  }

  /**
   * dynamic_workflow 阶段进度写进最近一条运行中的 dynamic_workflow 条目。
   * phase 事件只有 title（index 为哨兵 -1），所以按 title 追加：新 title 追加一个阶段，
   * 同时把前一个阶段标 done——脚本里 phase() 是顺序推进的，后一个开始即前一个结束。
   */
  private applyWorkflowStep(info: WorkflowStepEvent): void {
    if (info.kind !== 'phase' || info.title === undefined || info.title === '') return;
    const title = info.title;
    this.transcript.updateLastWhere(
      (it) => it.kind === 'tool' && it.name === 'dynamic_workflow' && it.status === 'running',
      (it) => {
        const tool = it as Extract<DisplayItem, { kind: 'tool' }>;
        const panel = tool.dynamicWorkflow ?? { name: summarizeInput(tool.input) || 'workflow', phases: [] };
        if (panel.phases.some((ph) => ph.title === title)) return tool;
        const phases = panel.phases.map((ph) => (ph.status === 'running' ? { ...ph, status: 'done' as const } : ph));
        phases.push({ title, status: 'running' });
        return { ...tool, dynamicWorkflow: { ...panel, phases } };
      },
    );
    this.tui.requestRender();
  }

  /** `/provider` 无参：渠道管理弹层。选中已有渠道即按它切换（走既有 runProvider 解析路径）。 */
  private async openProviderManagerOverlay(): Promise<void> {
    if (this.promptActive) return;
    const res = await openProviderManager(this.tui, this.deps.config, (text) => this.push({ kind: 'note', text }));
    this.tui.setFocus(this.editor);
    if (res.kind === 'switch' && res.target !== undefined) this.runProvider(res.target);
  }

  /** `/provider add`：新增渠道向导（写盘走 appendProviderConfig，带备份与回滚）。 */
  private async openProviderWizard(): Promise<void> {
    if (this.promptActive) return;
    await runProviderWizard(this.tui, this.deps.config, (text) => this.push({ kind: 'note', text }));
    this.tui.setFocus(this.editor);
    this.tui.requestRender();
  }

  /**
   * 用户队列变更的唯一出口：改内存 → 落 wire 事件 → 刷状态栏与常驻面板。
   *
   * 不允许各处直接改 `this.queue`：变更点（busy 时排队、排队的斜杠命令、Esc 取回时清空、
   * 回合末消费剩余），任一处漏落盘就会出现「界面显示 N 条、重启后变 M 条」。走 wire 事件
   * 而不是只等 persist 的理由见 wirelog 里 queue.update 的说明：排队发生在 busy 期间，
   * 而 persist 集中在回合边界。
   *
   * 通知队列不走这里（见 updateNotifyQueue）：它不进持久化的 session.queue，也不该让
   * 用户的队列计数被系统通知撑大——但状态栏仍要显示总量，所以两边都要刷 syncStatus。
   */
  private updateQueue(next: readonly string[]): void {
    this.queue = [...next];
    this.appendWire({
      type: 'queue.update',
      ts: new Date().toISOString(),
      queue: next.length > 0 ? [...next] : undefined,
    });
    this.syncStatus();
  }

  /**
   * 通知队列变更出口：只刷内存与状态栏，不落 wire、不进 session.queue。
   *
   * 通知由运行时动态生成（onBackgroundSettle / reconcileBackground），其 origin 元数据
   * （notifyPrepared）不落盘，跨会话没有意义；持久化后的补投去重靠 session.notificationBodies
   * 而不是 queue.update 事件，所以这里不需要 wire 轨迹。
   */
  private updateNotifyQueue(next: readonly string[]): void {
    this.notifyQueue = [...next];
    this.syncStatus();
  }

  /**
   * 回合中进度落盘（1s 节流）。persist 此前只在回合末调用，崩溃会丢掉整轮的
   * 工具执行轨迹——2026-10-03 实测：一轮跑 3.5 分钟、14 次工具调用、10 次模型
   * 请求，进程死亡后 session.json 里这轮只有用户输入一条消息，wire 里只有
   * tool.settle 遥测（无消息正文），恢复时中间过程全部不可重建。
   * wire 尾段重放 + closeDanglingToolUse 闭合悬空 tool_use 的设施早就备好，
   * 缺的只是回合中真正调 persist。节流防 subagent 密集 tool_end 下的写盘抖动。
   */
  private persistProgress(): void {
    const now = Date.now();
    if (now - this.lastProgressPersistAt < 1000) return;
    this.lastProgressPersistAt = now;
    this.persist();
    // 心跳跟着落盘节流走：会话切换（/new、resume）后指针自动指向新会话
    writeHeartbeat(diagDir(), { pid: process.pid, sessionId: this.session.id, cwd: this.deps.ctx.cwd });
  }

  /** 持久化。顺序不变量：先 appendFull 再 save（wireSeq 游标一致性）。 */
  private persist(): void {
    this.session.messages = this.history;
    // 退出恢复提示的粘滞位在这里置位：persist 是所有消息入史后的必经检查点
    // （回合末、回合中 persistProgress、命令处理），history 有过内容即标记，
    // 后续 /new / /clear 清空也不回落——进程内「会话现场有过内容」这个事实不变。
    if (this.history.length > 0) this.sawContent = true;
    this.session.todos = [...this.todos.items];
    this.session.mode = this.mode;
    this.session.workMode = this.workMode;
    this.session.model = this.currentAlias ?? this.model;
    this.session.thinkOverride = this.thinkOverride;
    this.session.planMode = this.planMode;
    // 持久化只存用户草稿：通知条目携带 XML 正文但无结构化元数据（notifyPrepared 不落盘），
    // resume 后会退化为纯文本用户消息，既丢失 origin 又会触发无意义的模型轮次。
    // 通知由运行时动态生成（reconcileBackground / onBackgroundSettle），不跨会话传递。
    const userMessages = PiChat.filterUserMessages(this.queue);
    this.session.queue = userMessages.length > 0 ? userMessages : undefined;
    // 记录持久化的后台通知正文，供 resume 后 reconcileBackground 做补投去重。
    // 只保留最近 24 小时内的 body（ISO 时间戳 + 正文），过期条目不参与去重。
    const now = new Date().toISOString();
    const bodies = [...this.notifyPrepared.values()]
      .map((m) => {
        const body = typeof m.message.content === 'string' ? m.message.content : '';
        return { body, ts: now };
      })
      .filter((x) => x.body !== '');
    // 合并已有 notificationBodies，去掉 24h 过期条目
    const cutoff = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const prevBodies = (this.session.notificationBodies as { body: string; ts: string }[] | undefined) ?? [];
    const merged = [...prevBodies.filter((x) => x.ts >= cutoff), ...bodies];
    this.session.notificationBodies = merged;
    // goal 独立持久化：不再写入 session 快照，改存 GoalStore（无 goal 时不写）
    const goalSnap = this.goal.snapshot();
    if (goalSnap && this.deps.goalStore) {
      const ok = this.deps.goalStore.save(
        { ...goalSnap, lastSessionId: this.session.id },
        goalSnap.updatedAt, // 乐观锁：若另一 session 在此期间改过 goal，save 拒绝并返回 false
      );
      if (ok) {
        // save() 内部把 updatedAt 设为 Date.now()，同步回内存让下次乐观锁有正确的基线
        this.goal.touchUpdatedAt(Date.now());
      }
      // 冲突时不抛：乐观锁失败 = 另一 session 抢先写入，本 session 快照过期，下次 persist 会重试
    }
    this.session.team = this.team.snapshot() ?? undefined;
    try {
      // 顺序是不变量：先 appendFull 后 save。save() 把当前 wire 事件数写进快照当
      // 检查点游标；顺序颠倒会让快照 messages 比游标超前，resume 重放尾段事件时把
      // 已在快照里的消息再追加一次。
      this.deps.store.appendFull(this.session.cwd, this.session.id, this.history);
      // delivered 事件在此统一补写：通知消息本体随 appendFull 落盘的同一时刻写送达事件，
      // 两者同生共死——崩溃只可能丢「都还没写」的，对账会正确补投；不允许出现
      // 「事件已落盘、消息没落盘」的中间态（那会让对账误判已送达而丢掉补投机会）。
      const pendingDelivered = pendingDeliveredEvents(this.history, this.deliveredWritten, new Date().toISOString());
      if (pendingDelivered.length > 0) {
        this.deps.store.appendWire(this.session.cwd, this.session.id, pendingDelivered);
      }
      this.deps.store.save(this.session);
    } catch {
      // 持久化失败不打断会话
    }
  }

  /**
   * 追加一条 wire 事件到当前会话的事件日志。
   *
   * 这条日志不是「另一份历史备份」：`/usage` 的 token 统计、`/export-debug-zip` 的
   * 调试包、会话重放都只读它，而 `appendFull` 落的快照里没有 usage 与状态变更。
   * 所以凡是改动会话前提的动作（权限模式、plan、思考深度、压缩应用）都要落一条，
   * 否则那些命令拿到的是空数据（M4 之前 pi 版就是这个状态）。
   */
  private appendWire(event: WireEvent): void {
    try {
      this.deps.store.appendWire(this.session.cwd, this.session.id, [event]);
    } catch {
      // 持久化失败不打断会话
    }
    // 追踪最近的 model.usage 事件，供 /context 报告展示真实 API token 数据
    if (event.type === 'model.usage') {
      this.recentUsage.push({
        totalTokens: event.totalTokens,
        billedTokens: event.billedTokens,
        inputTokens: event.inputTokens ?? 0,
        outputTokens: event.outputTokens ?? 0,
        cacheReadTokens: event.cacheReadTokens ?? 0,
        cacheCreationTokens: event.cacheCreationTokens ?? 0,
        estimatedTokens: event.estimatedTokens,
        frameworkTokens: event.frameworkTokens,
        stopReason: event.stopReason,
      });
    }
    // 内存泄漏根因修复（2026-08-17）：compaction（自动 + 手动）只压缩 this.history，
    // 原来从不重建 Transcript——blocks 数组持续累积 ItemBlock（各持 cachedLines + Markdown
    // 实例），history 反复压回 ~79 条但渲染快照不解绑，4GB 堆全活对象、会话才 240KB 即此因。
    // context.apply_compaction 到达时 this.history 已被 replaceMessages 原地改成压缩后
    // （同一引用），据此重建转录块，旧块失去引用即被 GC。仅 full 压缩发此事件（micro
    // 不发），且 compaction 只在回合边界、无在途条目，重建安全。
    if (event.type === 'context.apply_compaction') {
      this.releaseCompactedPromptMessages();
      this.transcript.reset(historyToDisplayItems(this.history, undefined).items);
    }
  }

  // ---------------------------------------------------------------- 输入路由

  /**
   * Esc 三态：
   *   1. 审批/弹层激活时由弹层自己消费，走不到这里；
   *   2. busy → 中断当前回合；
   *   3. 空闲 + 队列非空 → 取回队列内容进输入框。
   * 返回 true 表示已消费。
   */
  /**
   * ↑ 取回队列尾部一条进输入框编辑（busy + 空输入时 ChatEditor.onUpArrow 调用）。
   * pop 队尾（发送从头部 shift 消费，编辑从尾部 pop 取回，两方向不冲突）。
   *
   * 只看用户队列：通知走独立队列，与用户输入物理隔离后这里不再需要 notifyPrepared
   * 反查。旧实现二者混在一个 queue 里，必须靠「正文是不是通知」来跳过系统注入。
   * 取回成功返回 true，队列空返回 false（让 ↑ 下传）。
   */
  /** 切换/恢复会话后从结构化历史重建方向键导航，不在重建阶段登记图片。 */
  private rebuildPromptHistory(): void {
    this.promptHistory.length = 0;
    this.promptHistoryMessages.length = 0;
    for (const msg of this.history) {
      if (msg.origin.kind !== 'user') continue;
      // 这里只给导航器一个文本槽位；真正选中时才 rehydrate，避免启动就把所有历史图读进内存。
      this.promptHistory.push(extractUserText(msg));
      this.promptHistoryMessages.push(msg);
    }
    this.navState = initialNavState();
  }

  /** 压缩删除旧消息后同步释放导航持有的结构化引用，文本导航与待发队列不受影响。 */
  private releaseCompactedPromptMessages(): void {
    const live = new Set(this.history.map((msg) => msg.id));
    for (let i = 0; i < this.promptHistoryMessages.length; i += 1) {
      const msg = this.promptHistoryMessages[i];
      if (msg !== undefined && !live.has(msg.id)) this.promptHistoryMessages[i] = undefined;
    }
  }

  /** 方向键选中真实消息时走与 /history 相同的图片恢复；翻回草稿则原样恢复文本。 */
  private recallPromptNavigation(index: number, fallback: string): void {
    const msg = index >= 0 ? this.promptHistoryMessages[index] : undefined;
    if (msg !== undefined) this.recallInputFromMessage(msg);
    else this.editor.setText(fallback);
  }

  private recallQueuedOne(): boolean {
    if (!this.busy || this.editor.getText() !== '' || this.queue.length === 0) return false;
    const recalled = this.queue[this.queue.length - 1]!;
    this.updateQueue(this.queue.slice(0, -1));
    this.editor.setText(recalled);
    return true;
  }

  private onEscape(): boolean {
    // 子 agent 浏览态：Esc 退出浏览返回主会话现场
    if (this.subagentBrowsing !== null) {
      this.exitSubagentBrowse();
      return true;
    }
    if (this.busy) {
      this.abortTurn();
      return true;
    }
    // 用户队列与通知队列分别清空，二者语义不同：用户草稿倒回输入框，通知丢弃（即送达）。
    // 旧实现二者混在一个 queue 里，靠 notifyPrepared.has 反查区分；现在物理隔离，直接按队列取。
    if (this.queue.length > 0 || this.notifyQueue.length > 0) {
      const drafts = [...this.queue];
      const droppedBodies = [...this.notifyQueue];
    // 被丢弃的通知不再补投，所以在此显式落盘 delivered 事件（丢弃即送达）——它们的消息
    // 本体永远不会进 history，走不到 persist 的统一补写，不落盘就会在下次对账时重复投递。
    for (const body of droppedBodies) {
      const o = this.notifyPrepared.get(body)?.origin;
      if (o?.kind !== 'background_task' || o.notificationId === undefined) continue;
      const key = notifyDedupKeyFromOrigin(o.taskId, o.notificationId);
      if (this.deliveredWritten.has(key)) continue;
      this.deliveredWritten.add(key);
      this.appendWire({
        type: 'background.notify_delivered',
        ts: new Date().toISOString(),
        taskId: o.taskId ?? '',
        status: /^task:.+:([a-z]+)$/.exec(o.notificationId)?.[1] ?? '',
        notificationId: o.notificationId,
      });
    }
    this.updateQueue([]);
    this.updateNotifyQueue([]);
    for (const body of droppedBodies) this.notifyPrepared.delete(body);
    const cur = this.editor.getText();
    const merged = drafts.join('\n');
    if (merged !== '') this.editor.setText(cur === '' ? merged : `${cur}\n${merged}`);
    this.push({
      kind: 'note',
      text:
        droppedBodies.length > 0
          ? `已把排队消息取回输入框（另丢弃 ${droppedBodies.length} 条系统注入）`
          : '已把排队消息取回输入框',
    });
    this.syncStatus();
    return true;
  }
    // 队列空 + 输入框空 + 有可回退的 user 消息：双击 Esc 回退编辑上一条
    if (this.editor.getText() === '' && computeBacktrack(this.history) !== null) {
      // 中断冷静期：刚按 Esc/Ctrl+C 中断完回合的 1s 内，连按 Esc 多半是「确认停了没」，
      // 不该被当成回退意图（参照成熟实现的 rewind 冷静期）。
      if (Date.now() - this.lastAbortAt < ABORT_COOLDOWN_MS) return true;
      if (this.backtrackPrimed) this.performBacktrack();
      else this.enterBacktrackPrimed();
      return true;
    }
    return false;
  }

  /** 进入 backtrack primed：5 秒无第二次 Esc 自动解除。 */
  private enterBacktrackPrimed(): void {
    this.backtrackPrimed = true;
    if (this.backtrackPrimedTimer !== undefined) clearTimeout(this.backtrackPrimedTimer);
    this.backtrackPrimedTimer = setTimeout(() => {
      this.backtrackPrimed = false;
      this.backtrackPrimedTimer = undefined;
      // 超时解除必须主动重绘：没有按键事件驱动这一帧，不请求的话提示行会一直挂在屏幕上
      this.tui.requestRender();
    }, PRIMED_TIMEOUT_MS);
    this.backtrackPrimedTimer.unref?.();
    this.tui.requestRender();
  }

  /** 解除 backtrack primed（第二次 Esc 执行前、或按下任意其他键时）。 */
  private cancelBacktrackPrimed(): void {
    if (!this.backtrackPrimed) return;
    this.backtrackPrimed = false;
    if (this.backtrackPrimedTimer !== undefined) {
      clearTimeout(this.backtrackPrimedTimer);
      this.backtrackPrimedTimer = undefined;
    }
    this.tui.requestRender();
  }

  /** 解除 exit primed（按下任意非 Ctrl+C 键时）。 */
  private cancelExitPrimed(): void {
    if (!this.exitPrimed) return;
    this.exitPrimed = false;
    if (this.exitPrimedTimer !== undefined) {
      clearTimeout(this.exitPrimedTimer);
      this.exitPrimedTimer = undefined;
    }
    this.tui.requestRender();
  }

  /**
   * 第二次 Esc：回滚最近一条 user 消息及其之后的全部历史，转录区同步截断，
   * 消息文本 prefill 回输入框。
   *
   * 历史与转录区必须一起截断：只改 history 会让屏幕上还留着已被回滚的问答，用户以为
   * 模型还记得那一轮。两个纯函数（computeBacktrack / truncateItemsAtLastUser）迁移时
   * 就在 chat/ 里躺着，一直没有调用点。
   */
  /** 把历史里的完整用户输入放回编辑器；图片恢复原附件，缺失时明确报数。 */
  private recallInputFromMessage(msg: StoredMessage): void {
    const recalled = recallUserInput(msg.message.content, this.images, this.deps.store.attachments, this.session.cwd);
    this.editor.setText(recalled.text);
    if (recalled.missingImageCount > 0) {
      this.push({ kind: 'error', text: t('app.image.recallMissing', { count: recalled.missingImageCount }) });
    }
  }

  private performBacktrack(): void {
    this.cancelBacktrackPrimed();
    const result = computeBacktrack(this.history);
    if (result === null) return;
    const cut = this.history[result.history.length];
    this.history.length = 0;
    this.history.push(...result.history);
    this.transcript.reset(truncateItemsAtLastUser(this.transcript.items()));
    // 回滚后的历史要落盘，否则重启又把已撤销的那轮读回来
    this.persist();
    if (cut !== undefined) this.recallInputFromMessage(cut);
    else this.editor.setText(result.prefill);
    // 用量基准跟着回退：不重算的话状态栏还显示回滚前的 context 占用
    this.measuredLen = Math.min(this.measuredLen, this.history.length);
    this.syncStatus();
    this.tui.requestRender();
  }

  /**
   * Ctrl+C 三态：busy 且输入框有内容 → 先清空；busy 且空 → 中断；
   * 空闲首次 → 清空 + primed（5 秒内再按退出）；空闲已 primed → 退出。
   */
  private onCtrlC(): boolean {
    if (this.busy) {
      if (this.editor.getText() !== '') {
        this.editor.setText('');
        this.tui.requestRender();
        return true;
      }
      this.abortTurn();
      return true;
    }
    if (this.exitPrimed) {
      this.exit();
      return true;
    }
    if (this.editor.getText() !== '') this.editor.setText('');
    this.exitPrimed = true;
    // 提示走输入框下方的瞬时行，不进转录区：note 会永久留在历史里，用户翻回去看到一堆
    // 「再按一次 Ctrl+C 退出」的残骸，而当下那条早滚上去看不见了。
    this.exitPrimedTimer = setTimeout(() => {
      this.exitPrimed = false;
      this.exitPrimedTimer = undefined;
      this.tui.requestRender();
    }, PRIMED_TIMEOUT_MS);
    this.exitPrimedTimer.unref?.();
    this.tui.requestRender();
    return true;
  }

  /**
   * 切换待办面板折叠态。两条入口共用：Ctrl+T 与 OSC 8 点击（step://todo-toggle）。
   * 面板是 dock 常驻项，render 无缓存，requestRender 一次即生效；不碰 transcript，
   * 所以不会打断滚动位置或在途回合。
   */
  private toggleTodoPanel(): void {
    this.chrome.toggleTodos();
    this.tui.requestRender();
  }

  /**
   * OSC 8 超链接点击回调。两条 scheme：
   * - step://todo-toggle：待办面板标题行/折叠摘要行，切换折叠态
   * - step://turn/N：某轮 prompt 行，将该轮文本载入输入框
   */
  private handleUrlClick(url: string): void {
    // 待办面板折叠/展开。面板是 dock 的常驻项，点一下只重渲染 chrome 就够，
    // 不需要动 transcript——但 chrome 的 render 无缓存，requestRender 一次即生效。
    if (url === 'step://todo-toggle') {
      this.toggleTodoPanel();
      return;
    }
    const m = url.match(/^step:\/\/turn\/(\d+)$/);
    if (m) {
      const targetTurn = parseInt(m[1], 10);
      if (Number.isNaN(targetTurn)) return;
      // 在转录区找对应轮次的用户消息
      const item = this.transcript.items().find(
        (it) => it.kind === 'user' && it.turnNum === targetTurn,
      );
      if (item === undefined) return;
      const text = 'text' in item ? (item as { text: string }).text : '';
      if (text === '') return;
      this.editor.setText(text);
      // 滚动到输入框位置（输入框在底部），让用户看到已载入的 prompt
      this.tui.scrollToBottom();
      this.tui.flash(`已载入第 ${targetTurn} 轮输入（Enter 发送 · Esc 取消）`, 2000);
      this.tui.requestRender();
      return;
    }
    // step-file: 链接：单击不直接打开，弹动作菜单（打开 / 在文件夹中显示 / 复制路径）
    // ——点击意图有三种，直接打开会把「复制路径」这类需求压掉。菜单用完即走，
    // 不留在转录区。载荷是原始展示路径（可能相对），按会话 cwd 解析。
    if (url.startsWith(FILE_LINK_SCHEME)) {
      const path = fileUrlToPath(url, this.session.cwd);
      if (path === undefined) {
        this.tui.flash('链接路径无法解析', 2000);
        this.tui.requestRender();
        return;
      }
      this.openPathActionMenu(path, isDirectoryPath(path));
      return;
    }
    // http(s)：终端里唯一该有浏览器语义的 scheme，其余一律丢弃（urlGuard
    // 同思路：模型输出可塑形链接，未登记 scheme 不产生动作）。
    if (/^https?:\/\//i.test(url)) {
      const ok = openWithSystem(url, false);
      this.tui.flash(ok ? '已请求在浏览器中打开' : '打开失败', 2000);
      this.tui.requestRender();
    }
  }

  /**
   * 路径动作菜单：单击 step-file: 链接后弹出。
   *
   * 落位走 showPrompt 内联替换输入区，与 ask_user / 工具审批同一条挂载路径，
   * 出现在对话最底部、状态栏之上，不遮挡历史消息，焦点也离手更近。
   * 此前走 showOverlay(anchor:'top-center')，菜单悬在转录区顶部。
   * 菜单是一次性交互，不进转录区，结算时 showPrompt 统一恢复 editor。
   */
  private openPathActionMenu(path: string, isDir: boolean): void {
    if (this.promptActive) return;
    const name = basename(path);
    void this.showPrompt<void>((settle) => {
      const runAction = (action: PathAction): void => {
        settle();
        if (action === 'copy') {
          // OSC 52 写剪贴板：终端收到与否无法回传，flash 只表示已写入终端
          copyTextToClipboard(path, (data) => this.tui.terminal.write(data));
          this.tui.flash(t('pathAction.copied'), 2000);
          return;
        }
        const ok = action === 'reveal' ? revealInFolder(path, isDir) : openWithSystem(path, isDir);
        const key =
          action === 'reveal'
            ? ok
              ? 'pathAction.revealed'
              : 'pathAction.revealFailed'
            : ok
              ? 'pathAction.opened'
              : 'pathAction.openFailed';
        this.tui.flash(t(key, { name }), 2000);
      };
      return new PathActionMenu({
        path,
        isDir,
        onAction: runAction,
        onCancel: settle,
        requestRender: () => this.tui.requestRender(),
      });
    });
  }

  /**
   * 同步终端 tab 标题：口径与会话列表一致（name 优先，其次 title），
   * 两者都没有时用 cwd 文件夹名（新会话的初始标题，AI 标题生成后再覆盖）。
   * 每个切换会话 / 生成标题 / rename 的挂点都调一次；不支持的终端在 writer 内部空操作。
   */
  private syncTerminalTitle(): void {
    const s = this.session;
    const display =
      (s.name !== undefined && s.name.trim() !== '' ? s.name.trim() : undefined) ??
      (s.title !== undefined && s.title.trim() !== '' ? s.title.trim() : undefined) ??
      basename(s.cwd);
    const before = this.termTitle.current();
    this.termTitle.set(display);
    // set 只在文本变化时写（去重）；但终端标题是控制台级共享属性，外部进程
    // （前台继承 tty 的 CLI、shell 提示符钩子、崩溃后残留）改过之后，文本没变
    // 不等于终端显示的还是我们的——内容未变时补一次 reassert 夺回，已变化时
    // set 刚写过不需要重复。用户实证：标题时不时跳成 C 盘路径后不再恢复。
    if (this.termTitle.current() === before) this.termTitle.reassert();
  }

  /**
   * 会话标题 AI 生成：第一轮回答后异步触发一次（fire-and-forget，不阻塞回合收尾）。
   * 覆盖纪律见 session/title.ts——用户 rename 过、或标题被外部改过的会话不动。
   *
   * 迁移时整块漏掉了，pi 版此前所有会话的标题都停在 deriveTitle 的首句截断上。
   */
  private maybeGenerateTitle(): void {
    const sess = this.session;
    if (this.titleGenTried.has(sess.id)) return;
    if (!canOverwriteTitle(sess, deriveTitle(sess.messages))) return;
    this.titleGenTried.add(sess.id);
    void (async () => {
      const generated = await generateSessionTitle(this.provider, this.history, {});
      if (generated === undefined) return;
      // 写回前重新加载再判一次：生成期间用户可能已 rename 或改过标题
      const latest = this.deps.store.load(sess.cwd, sess.id);
      if (latest === null) return;
      if (!canOverwriteTitle(latest, deriveTitle(latest.messages))) return;
      this.deps.store.updateTitle(sess.cwd, sess.id, generated);
      // 只在会话未被切走时同步 tab（生成是 fire-and-forget，期间可能 /new 或 /resume）
      if (this.session.id === sess.id) {
        this.session.title = generated;
        this.syncTerminalTitle();
      }
    })();
  }

  /**
   * `/compact-model`：会话级切换压缩摘要模型。
   *
   * 三态：无参弹选择器（与 `/model` 对齐）、`reset` 清除覆盖、带参直接切换。
   * 覆盖不落盘——与 `/model` 同口径，持久化靠 config.toml 加热重载。
   */
  private runCompactModel(arg: string): void {
    // reset：清除覆盖按 config 重解。缓存不清——键是别名，重解同别名复用实例
    if (arg === 'reset') {
      if (this.compactionModelOverride === undefined) {
        this.push({ kind: 'note', text: t('app.compactModel.noOverride') });
        return;
      }
      this.compactionModelOverride = undefined;
      this.compactionBinding = resolveCompactionBinding(this.deps.config, this.compactionProviderCache);
      this.push({ kind: 'note', text: t('app.compactModel.resetDone') });
      return;
    }
    this.applyCompactModel(arg);
  }

  /** 应用压缩模型覆盖（别名切换逻辑，picker 与命令行共用）。 */
  private applyCompactModel(arg: string): void {
    this.compactionModelOverride = arg;
    const binding = resolveCompactionBinding(this.deps.config, this.compactionProviderCache, arg);
    this.compactionBinding = binding;
    if (binding.provider !== undefined) {
      this.push({ kind: 'note', text: t('app.compactModel.switchedAlias', { name: arg, model: binding.model ?? arg }) });
    } else if (binding.model !== undefined) {
      this.push({ kind: 'note', text: t('app.compactModel.switchedBare', { model: binding.model }) });
    } else {
      // 别名渠道构造失败 → 空绑定 = 跟随主会话模型，不能说「切换成功」。
      // 覆盖保留（与 config 里配了坏别名的行为一致），reset 可清除。
      this.push({ kind: 'note', text: t('app.compactModel.fallback', { name: arg }) });
    }
  }

  /** 压缩模型选择器：与 /model 同款 picker，当前压缩模型标 ●。 */
  private async pickCompactModel(): Promise<void> {
    const items = modelItems(this.deps.config, this.compactionModelOverride ?? this.deps.config.compaction.model);
    if (items.length === 0) {
      this.push({ kind: 'note', text: '配置里没有 [models.*] 别名，先用 /compact-model <模型 id> 直切' });
      return;
    }
    const tabs = modelTabs(this.deps.config);
    const picked = await this.showInlinePicker({
      title: '选择压缩模型',
      items,
      hint: '↑↓ 选择 · Enter 确认 · 输入过滤 · Esc 取消',
      tabs,
      itemsForTab: (tabId) => modelItems(this.deps.config, this.compactionModelOverride ?? this.deps.config.compaction.model, tabId),
    });
    if (picked !== null) this.applyCompactModel(picked);
  }

  /**
   * Ctrl+S 主动插队：把队列里的用户草稿（系统注入除外）与输入框文本塞进 activeSteer，
   * runAgent 在下一个 step 边界取走注入——比队列机制快一个「等 run 结束」。
   * 空闲或无可插队内容时也消费按键（Ctrl+S 在历史终端上是 XOFF 流控键，不能漏出去）。
   */
  private handleCtrlS(): boolean {
    if (!this.busy) return true;
    // 系统注入（后台通知信封/cron prompt 等）留在队列走原机制，不插队——那些是给模型
    // 看的结构化正文，和用户插话的时序语义不同
    const { steer, rest, clearEditor } = computeCtrlSSteer(this.queue, this.notifyPrepared, this.editor.getText());
    if (steer.length === 0) {
      this.push({ kind: 'note', text: t('input.ctrlS.nothing') });
      return true;
    }
    this.activeSteer.push(...steer);
    if (clearEditor) this.editor.setText('');
    this.updateQueue(rest);
    this.push({
      kind: 'note',
      text: t('input.ctrlS.steered', { count: steer.length }),
    });
    this.tui.requestRender();
    return true;
  }

  /**
   * 中断当前回合。中断的意图是「停」，所以 active goal 一并暂停并丢弃待派发的续接——
   * 不暂停的话回合收尾点（finishTurn 的 submit-continuation 分支）会把续接又发出去，
   * 用户按了 Esc 却停不下来的反向 bug。Esc 必须既暂停 goal 又中止当前回合，/goal resume 恢复。
   */
  private abortTurn(): void {
    this.lastAbortAt = Date.now();
    if (this.goal.get()?.status === 'active') {
      this.goal.update('paused');
      this.continuation = null;
      this.syncGoalBadge();
    }
    this.controller?.abort();
  }

  /**
   * 紧急停止：恢复终端模式 + 终止在途后台任务 + 复位 tab 标题。
   *
   * SIGHUP / stdout EIO / 未捕获异常 / 未处理拒绝四条路径共用。那些场景下 persist、
   * 通知等写操作都可能抛 EIO 形成写循环占满 CPU，所以这里不做 persist，只做「不写盘
   * 也不写终端」的清理：杀子进程不产生 IO，与该约束不冲突。
   *
   * 为什么必须杀后台任务：Windows 没有 Job Object，spawn 时 detached 为 false，父退
   * 子不退。后台 bash/monitor 的 stdio 是 pipe 且带 data 监听器，是 ref 住事件循环的
   * 句柄，不杀则 Node 退不干净；孙进程（python/node）更会变孤儿继续写盘，
   * manager.ts:281-283 记过同类事故。崩溃退出路径必须先杀跟踪到的脱离子进程，再走
   * 终端复位与退出。
   *
   * 标题复位：上一轮只补了 tui.stop()，termTitle.reset() 从没进过这条路径，四条紧急
   * 路径退出后标签页一定残留成 step 加会话名。enabled 为 false 时 reset 是空操作。
   *
   * 每步独立 try/catch：终端已死时任一步都可能抛，不许异常冒泡到 handler 外面。
   */
  emergencyStop(): void {
    // tab 加载动画先清：stop() 之后终端序列写不出去，动画会挂到用户后续命令的 tab 上。
    // 幂等：未 active 时 setProgress(false) 也要写（不发则状态未知），代价是一条 8 字节序列。
    try {
      this.terminal.setProgress(false);
      this.terminalProgressActive = false;
    } catch {
      // 终端已死，动画本就无从显示
    }
    try {
      this.tui.stop();
    } catch {
      // 终端已死时 stop 自己也可能抛。但 TuiBase.stop() 自身没有 try/catch，
      // beforeTerminalStop 一抛，后面的 2004l / 1049l / ?7h / \x1b[0m / ?25h 全丢，
      // 而上面的 catch 会把这件事静默吞掉。补一段最小复位串做应用层自保：重复写
      // 1049l 是幂等的，没有副作用。
      try {
        process.stdout.write(
          '\x1b[?1049l\x1b[?1006l\x1b[?1004l\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[?7h\x1b[0m\x1b[?25h',
        );
      } catch {
        // 终端确实死了，写也会抛，无处可做
      }
    }
    try {
      this.background.shutdown();
    } catch {
      // 杀进程是 best-effort，单个任务失败不应阻塞其余清理
    }
    try {
      this.termTitle.reset();
    } catch {
      // 同上
    }
  }

  /**
   * 堆水位致命档的出口。V8 撞堆上限是 C++ 层直接 abort，JS 的 uncaughtException handler
   * 一个都不跑，终端会被留在 alt-screen + 鼠标上报全开 + raw mode 的污染态（症状与判据见
   * heapWatch.ts 的 CRITICAL_RATIO 注释）。所以在 abort 之前抢一次干净退出：清理与 exit()
   * 同一套（persist / 杀后台 / 复位标题 / tui.stop()），另外先把在途回合 abort 掉，
   * 避免退出过程又被流式回调拖住。幂等由 exiting 标志保证。
   */
  private criticalHeapExit(): void {
    if (this.exiting) return;
    this.exiting = true;
    try {
      this.abortTurn();
    } catch {
      // abort 失败不阻断退出：终端状态恢复优先于回合收尾
    }
    this.exit();
  }

  private exit(): void {
    // 三个调用点（双击 Ctrl+C / /exit / criticalHeapExit）都是终态退出，不存在
    // 「退出后还要继续用同一个 PiChat」的路径，所以重复进入直接返回：
    // 否则会把已经 stop 的 TUI 再 stop 一次、persist 再写一遍盘。
    if (this.exiting) return;
    this.exiting = true;
    if (this.exitPrimedTimer !== undefined) clearTimeout(this.exitPrimedTimer);
    // backtrack 的定时器同样要清：未清的 setTimeout 会让 node 事件循环多挂 5 秒才退
    if (this.backtrackPrimedTimer !== undefined) clearTimeout(this.backtrackPrimedTimer);
    if (this.ticker !== undefined) clearInterval(this.ticker);
    if (this.spinnerTimer !== undefined) clearInterval(this.spinnerTimer);
    this.mouseTapOff?.(); // 图片点击 listener 摘除（退出后不再解析终端序列）
    this.mouseTapOff = undefined;
    this.stopHeapWatch?.();
    this.cron.stop();
    // 在途后台任务必须在这里终止。shutdown() 会置空四个回灌回调（否则旧任务 settle
    // 继续往已 stop 的 TUI push，并经 terminal-notify 直接写 BEL/OSC 9 污染已恢复的
    // 终端）、清两个 pending 队列、对每个 running 任务杀进程树。少了这一步，stdio 管道
    // ref 住事件循环，resolveExit 之后进程挂住，用户看到 shell 不返回；孙进程在
    // Windows 上还会变孤儿继续写盘。/new、/resume、/fork 三条切会话路径本来就调它，
    // 退出路径漏了。
    try {
      this.background.shutdown();
    } catch {
      // 终止失败不阻断退出：终端状态恢复优先于杀进程
    }
    // persist 单独包住。它自己的 try 只覆盖 store IO，goal.snapshot()/team.snapshot()
    // 在保护外；任一处抛异常都会跳过下面的标题复位与 tui.stop()，一次退出同时泄漏
    // alt-screen 和 tab 标题，那正是本轮要消除的故障形态。
    try {
      this.persist();
    } catch {
      // 落盘失败不阻断退出
    }
    // tab 标题清空，让终端回落自身默认（不清会残留到用户后续的其它命令上）
    this.termTitle.reset();
    // tab 加载动画同样清（OSC 9;4;0 由库层写，顺带清它的 keepalive 定时器）
    try {
      this.terminal.setProgress(false);
      this.terminalProgressActive = false;
    } catch {
      // 终端已死，动画本就无从显示
    }
    this.tui.stop();
    // 控制台护栏在 TUI 停掉后立刻恢复：之后的输出（退出统计、shell 提示）要走真出口
    this.consoleGuardRestore?.();
    this.consoleGuardRestore = undefined;
    // 干净退出清除心跳：残留心跳 + 无 exit 记录 = 被外部杀死，下次启动要拿它给恢复指针
    clearHeartbeat(diagDir(), process.pid);
    this.resolveExit?.({ sessionId: this.session.id, hasContent: this.history.length > 0 || this.sawContent });
    this.resolveExit = undefined;
  }

  // ---------------------------------------------------------------- 提交

  private async onSubmit(raw: string): Promise<void> {
    // 粘贴占位符先还原为原文：pi-tui Editor 把大段粘贴折叠成标记，getText 拿到的是折叠形态，
    // 直接发出去模型只会看到「[pasted 120 lines]」这种标记而不是内容。
    // 逻辑在 chat/submitText.ts，可单测（内联时变异测试测不到，曾把 getExpandedText 改成
    // getText 而测试全绿）。
    let text = resolveSubmitText(this.editor, raw);
    this.editor.setText('');
    this.navState = initialNavState();
    if (text === '') return;
    // 浏览子 agent 历史时输入了新内容：先退出浏览恢复主会话视图，再正常发送。
    // 静默恢复（不 push note）——用户刚看完子会话，追问一句话就该直接进主会话上下文。
    if (this.subagentBrowsing !== null) {
      this.transcript.reset(this.subagentBrowsing.saved);
      this.subagentBrowsing = null;
      this.tui.requestRender();
    }
    const isBang = text.startsWith('!') && text.length > 1;
    // 历史隔离：shell 命令不进提示词历史（↑ 取回的是对话草稿，不是一次性命令）
    if (!isBang) {
      // 导航统一走当前会话的 promptHistory，不再同时写父类 Editor 的全局历史。
      // 两套历史并存会让 /new 后的 ↑ 回落到旧会话原始占位符。
      this.promptHistory.push(text);
      this.promptHistoryMessages.push(undefined);
    }

    if (text.startsWith('/')) {
      await this.handleSlash(text);
      return;
    }
    // 自定义命令匹配（不区分自然语言或斜杠前缀）
    const matchedCmd = matchCommand(text, this.commands);
    if (matchedCmd !== null) {
      if (matchedCmd.type === 'pipeline') {
        this.push({ kind: 'note', text: `▶ ${matchedCmd.name}：${matchedCmd.description}` });
        await this.runPipelineCommand(matchedCmd, text);
        return;
      }
      if (matchedCmd.type === 'skill') {
        this.push({ kind: 'note', text: `▶ ${matchedCmd.name}：${matchedCmd.description}` });
        await this.runSkillCommand(matchedCmd, text);
        return;
      }
      // prompt 类型：注入命令正文作为上下文
      this.push({ kind: 'note', text: `▶ ${matchedCmd.name}：${matchedCmd.description}` });
      const contextPrefix = `<command:${matchedCmd.name}>\n${matchedCmd.body}\n</command:${matchedCmd.name}>\n\n`;
      text = contextPrefix + text;
    }
    if (this.busy) {
      // goal 自主推进期间的普通留言走 steer，不进队列：队列消息会作为独立一轮发出，
      // 那样会打断目标推进。steer 拼进下一个自主轮的注入文本，模型继续目标的同时看到留言。
      // bash 命令（! 开头）除外——它是本地执行，不能当留言拼给模型，照常排队。
      if (!isBang && this.goal.get()?.status === 'active') {
        this.steers.push(text);
        this.push({ kind: 'note', text: '已记下，会在目标的下一轮里一起看到' });
        return;
      }
      // busy 时提交进队列，回合收尾自动续发
      this.updateQueue([...this.queue, text]);
      this.push({ kind: 'note', text: `已排队（${this.queue.length} 条），回合结束后自动发送` });
      return;
    }
    await this.dispatchText(text);
  }

  /** 普通文本的统一执行路径：`!` 前缀走本地 shell，其余走模型回合。 */
  private async dispatchText(text: string): Promise<void> {
    if (text.startsWith('!') && text.length > 1) {
      await this.runBangCommand(text.slice(1).trim());
      return;
    }
    // 当前对话目标是子 agent 时，普通输入旁路主 agent 直接 resume 那个子会话。
    // 切过去就留在那里，不必每次敲 /handoff——这是与一次性 handoff 的核心区别。
    if (this.routesToActiveSubagent(text)) {
      await this.runActiveSubagentTurn(text);
      return;
    }
    await this.runTurn(text);
  }

  /**
   * 当前对话目标是否为子 agent（普通输入应旁路主 agent）。
   */
  private routesToActiveSubagent(text: string): boolean {
    return routesToActiveSubagent(this.activeSubagent, text);
  }

  /**
   * 把用户输入直接投给当前激活的子 agent 会话（绕过主 agent）。
   *
   * 与 /handoff 走同一条 resume 原语，区别只在触发方式：/handoff 是一次性调用（跑完即回主会话），
   * 本方法由普通输入触发且不清 activeSubagent，所以可以连续对话。
   */
  private async runActiveSubagentTurn(text: string): Promise<void> {
    const id = this.activeSubagent;
    if (id === null) return;
    if (this.busy) {
      this.updateQueue([...this.queue, text]);
      this.push({ kind: 'note', text: `已排队（${this.queue.length} 条），回合结束后自动发送` });
      return;
    }
    if (this.currentRunSubagent === undefined) {
      this.push({ kind: 'error', text: t('cmd.handoff.busy') });
      return;
    }
    this.transcript.push({ kind: 'user', text: `→ ${id}：${text}` });
    this.tui.requestRender();
    try {
      const result = await this.currentRunSubagent({
        subagentType: 'general',
        description: `talk to ${id}`,
        prompt: text,
        depth: 0,
        resume: id,
      });
      this.push({ kind: 'note', text: result.summary, boundary: true });
    } catch (e) {
      this.push({ kind: 'error', text: `与子 agent ${id} 对话失败：${(e as Error).message}` });
    }
  }

  /**
   * `!` bash 输入模式：用户自己敲的命令直接本地执行，输出进转录区并注入上下文。
   *
   * 不过审批——亲手敲下命令这个行为本身就是授权（与模型发起 bash 调用是两回事）。
   * 执行复用 bashTool.execute：shell 解析（Git Bash/WSL/PowerShell 回退链）、超时上限、
   * 输出截断与模型侧完全一致，不另起一套语义。
   * 注入上下文用 bash-input/bash-output 标签包裹：模型在后续回合里看得到这条命令
   * 和它的输出（「我刚跑了 X，结果是 Y」），而不是一段凭空出现的文本。
   */
  private async runBangCommand(command: string): Promise<void> {
    if (command === '') return;
    this.transcript.push({ kind: 'user', text: `! ${command}` });
    this.transcript.push({ kind: 'tool', id: `bang-${++this.bangCounter}`, name: 'bash', input: { command }, status: 'running' });
    this.tui.requestRender();
    let result: { content: string; isError: boolean };
    try {
      result = await bashTool.execute({ command }, this.deps.ctx);
    } catch (e) {
      result = { content: (e as Error).message, isError: true };
    }
    this.transcript.updateLastWhere(
      (it) => it.kind === 'tool' && it.id === `bang-${this.bangCounter}`,
      (it) => {
        const toolItem = it as Extract<DisplayItem, { kind: 'tool' }>;
        const cachedPath = offloadIfNeeded('bash', result.content);
        return {
          ...toolItem,
          status: result.isError ? ('error' as const) : ('ok' as const),
          result: cachedPath !== undefined ? undefined : result.content,
          resultFile: cachedPath,
          resultSize: result.content.length,
        };
      },
    );
    this.history.push(
      stored(
        {
          role: 'user',
          content: `<bash-input>${command}</bash-input>\n<bash-output>\n${result.content}\n</bash-output>`,
        },
        { kind: 'user' },
      ),
    );
    this.persist();
    this.tui.requestRender();
  }

  /**
   * 斜杠命令入口：解析 → busy 分流 → 执行。
   *
   * 命令名与别名表复用 `SLASH_COMMANDS`（`src/chat/commands.ts` 是纯逻辑，不 import react），
   * 两版共用一张表，命令集与别名不会漂移。`busyRoute` 决定回合进行中是即时执行还是排队到回合边界。
   */
  private async handleSlash(raw: string): Promise<void> {
    // plugin 命令名（<pluginId>:<cmd>）不在 SLASH_COMMANDS 里，要作为额外名字集喂进去，
    // 否则会被判成未知命令
    const parsed = parseSlash(raw, new Set(this.pluginCommandMap.keys()));
    if (parsed === null) return; // 调用方已判过前缀，这里只是类型收窄
    const { name, args } = parsed;
    if (name === '') {
      const typed = raw.trim().split(/\s+/)[0] ?? '';
      this.push({ kind: 'note', text: `未知命令：${typed}（/help 看清单）` });
      return;
    }
    if (this.busy && busyRoute(name, args) === 'queue') {
      this.updateQueue([...this.queue, raw.trim()]);
      this.push({
        kind: 'note',
        text: `/${name} 会改动本回合的前提，已排队（${this.queue.length} 条），回合结束后执行`,
      });
      return;
    }
    await this.runCommand(name, args);
  }

  /** 执行一条已解析的命令。busy 分流已在 handleSlash 完成，这里不再判 busy（除耗时命令自身的互斥）。 */
  private async runCommand(name: string, args: string): Promise<void> {
    switch (name) {
      case 'exit':
        this.exit();
        return;

      case 'help':
        this.push({ kind: 'note', text: this.helpBody() });
        return;

      case 'clear':
        // 清屏但保留会话历史：转录区清空 + 强制整屏重绘（这是唯一主动接受全量重绘的地方）
        this.transcript.reset([]);
        // 头部计数一并归零：卡片已从屏幕消失，残留「并行运行 N 个」会指向不存在的东西。
        // 回合若仍在跑，后续 start/end 事件会把计数重新填回来，不会丢。
        this.runningSubagentIds.clear();
        this.broadcastSubagentParallel();
        this.tui.invalidate();
        this.tui.renderNow(true);
        return;

      case 'new':
        this.newSession();
        return;

      case 'fork':
        this.forkSession();
        return;

      case 'model':
        if (args === '') await this.pickModel();
        else this.applyModel(args);
        return;

      case 'resume':
        if (args === '') await this.pickSession();
        else this.resumeSession(args);
        return;

      case 'id':
        this.push({ kind: 'note', text: formatSessionId(this.session) });
        return;

      case 'rename': {
        // 内联单行输入（showPrompt 挂载），与审批三桥同一条路径；预填当前名，改几个字即可。
        const name = await this.showPrompt<string | null>(
          (settle) =>
            new LineInputPrompt(
              t('session.rename.title'),
              (v) => settle(v),
              () => this.tui.requestRender(),
              { initial: this.session.name ?? '', hint: t('session.rename.hint') },
            ),
        );
        if (name === null) return; // Esc 取消
        const trimmed = name.trim();
        const ok = this.deps.store.rename(this.deps.ctx.cwd, this.session.id, trimmed);
        if (ok) {
          if (trimmed === '') delete this.session.name;
          else this.session.name = trimmed;
          this.syncTerminalTitle();
          this.push({ kind: 'note', text: trimmed === '' ? t('session.rename.cleared') : t('session.rename.success', { name: trimmed }) });
        } else {
          this.push({ kind: 'error', text: t('session.rename.failed') });
        }
        return;
      }

      case 'think':
        await this.runThink(args);
        return;

      case 'plan':
        this.togglePlanMode();
        return;

      case 'permission':
        if (args === 'manual' || args === 'auto' || args === 'yolo') this.changeMode(args);
        else this.push({ kind: 'note', text: `当前权限模式：${this.mode}（可用 manual / auto / yolo）` });
        return;

      case 'mode':
        this.changeWorkMode(args);
        return;

      case 'yolo':
        this.changeMode('yolo');
        return;

      case 'auto':
        this.changeMode('auto');
        return;

      case 'lang':
        this.setLang(args.toLowerCase());
        return;

      case 'mcp':
        this.push({
          kind: 'note',
          text:
            this.deps.mcp !== undefined
              ? formatMcpStatus(this.deps.mcp)
              : '没有配置 MCP 服务器（~/.step-code/mcp.json）',
        });
        return;

      case 'usage': {
        const usageArgs = parseUsageArgs(args);
        void this.showUsage(usageArgs.all, usageArgs.bucket, usageArgs.limit);
        return;
      }

      case 'cache':
        void this.showCacheTtl(args.trim() === 'global');
        return;

      case 'context':
        void this.showContextReport();
        return;

      case 'heapdump':
        this.runHeapDump();
        return;

      case 'tasks':
        // 无参进交互弹层；带参（如 /tasks list）退化为纯文本，脚本化场景仍可用
        if (args.trim() === '') this.openTasksOverlay();
        else this.push({ kind: 'note', text: formatTaskList(this.background.list(), Date.now()) });
        return;

      case 'memory':
        this.runMemory(args.toLowerCase());
        return;

      case 'restore':
        this.runRestore(args);
        return;

      case 'run':
        await this.runShellCommand(args);
        return;

      case 'compact':
        await this.runCompact();
        return;

      case 'heapdump':
        await this.runHeapdump();
        return;

      case 'export-debug-zip':
        // all 子命令：把子 agent 全量日志也打进去（默认不打，见 runExportDebugZip 注释）
        await this.runExportDebugZip(args.trim() === 'all');
        return;

      case 'goal':
        this.runGoal(args);
        return;

      case 'loop':
        this.push({ kind: 'note', text: formatCronJobs(this.cron.list()) });
        return;

      case 'skill':
        await this.runSkill(args);
        return;

      case 'agents':
        // reload 子命令：热刷新，其余进弹层
        if (args.trim() !== 'reload' && !args.startsWith('reload ')) {
          this.openAgentsOverlay();
          return;
        }
        this.push({ kind: 'note', text: this.refreshSubagentTemplates() });
        return;

      case 'reflect':
        await this.runReflectCommand();
        return;

      case 'dream':
        await this.runDreamCommand(args);
        return;

      case 'plugin':
        // 管理命令的子命令分发在 pluginCommand.ts，这里只展示它返回的文本
        this.push({ kind: 'note', text: runPluginCommand(args) });
        return;

      case 'provider':
        this.runProvider(args);
        return;

      case 'reload':
        this.runReload();
        return;

      case 'compact-model':
        if (args.trim() === '') await this.pickCompactModel();
        else this.runCompactModel(args.trim());
        return;

      case 'history':
        await this.runHistory(args);
        return;

      case 'team':
        await this.runTeam(args);
        return;

      case 'super':
        await this.runSuperCommand(args);
        return;

      case 'handoff':
        await this.runHandoff(args);
        return;

      default: {
        // plugin 命令：模板里的 $ARGUMENTS 展开后当作用户消息静默提交（同 /skill 激活路径）
        const cmd = this.pluginCommandMap.get(name);
        if (cmd !== undefined) {
          this.push({ kind: 'note', text: `已调用 plugin 命令 ${cmd.name}` });
          await this.runTurn(expandPluginCommand(cmd.content, args), { silent: true });
          return;
        }
        this.push({
          kind: 'note',
          text: NOT_WIRED.has(name) ? notWiredText(name) : `/${name} 尚未实现`,
        });
      }
    }
  }

  /** /help 正文：共用注册表生成命令清单，末尾补 pi 版特有的键位与未接线说明。 */
  private helpBody(): string {
    const lines = [
      helpText(),
      '',
      '快捷键：Enter 发送 · Shift+Enter 换行 · Esc 中断/取回队列 · Ctrl+C 退出 · Tab 补全',
      '输入 ! 开头的行会在本地执行 shell 命令（输出注入上下文），Ctrl+S 把队列与草稿插队给运行中的回合',
      '　　　　Alt+V 贴剪贴板图片 · Ctrl+O 展开工具输出与思考 · Ctrl+B 前台任务转后台',
      '　　　　Ctrl+T 折叠/展开待办面板（也可点击面板标题行）',
    ];
    // 空集合时不打这一行：全部接线后还挂个空提示，看起来像功能残缺
    if (NOT_WIRED.size > 0) lines.push(`pi 版尚未接线：${[...NOT_WIRED].map((n) => '/' + n).join(' ')}`);
    return lines.join('\n');
  }

  /**
   * 读剪贴板图片并把占位符追加到输入框。
   *
   * 不弹「正在读取」的中间态：读图通常几十毫秒（Windows 冷启动 PowerShell 可能到 1-2 秒），
   * 但那条 note 会在剪贴板无图时变成纯噪音——用户按一下就看到「正在读取…没有图片」两连击。
   * 改为只在终态给一条明确提示。耗时过长时的反馈由状态栏承担，不占用对话区。
   *
   * 失败给三级诊断而不是一句「没有图片」：缺平台工具（Windows 无 PowerShell、
   * macOS 无 pngpaste）与「剪贴板里确实没图」是两回事，用户按了没反应时需要
   * 知道该装工具还是该重新复制。中间那级把剪贴板实际有哪些格式打出来，
   * 下次失败可直接定位。
   */
  private async attachClipboardImage(): Promise<void> {
    const { image, formats } = await readClipboardImage();
    if (image === null) {
      const hint = clipboardToolHint();
      if (hint !== null) {
        this.push({ kind: 'note', text: hint });
      } else if (formats !== null && formats !== '' && formats !== '<empty>') {
        const shown = formats.length > 200 ? `${formats.slice(0, 200)}…` : formats;
        this.push({ kind: 'note', text: t('app.image.noneFormats', { formats: shown }) });
      } else {
        this.push({ kind: 'note', text: t('app.image.none') });
      }
      return;
    }
    // 粘贴即落盘：贴图字节同步 offload 进附件仓（内容寻址、去重），路径记在附件上。
    // 提交时把它写进模型侧文本，模型被要求「用工具重读图」时有真坐标可调，不用翻磁盘
    // （2026-09-13 会话实测：没有路径时模型搜了六轮目录才撞见 attachments/）。
    // 失败不阻断：落盘失败（磁盘满等）时无路径，图片照常内联发送。
    let imagePath: string | undefined;
    try {
      imagePath = this.deps.store.attachments.pathFor(this.session.cwd, image.base64, image.mediaType);
    } catch {
      imagePath = undefined;
    }
    const att = this.images.add(image.base64, image.mediaType, image.width, image.height, imagePath);
    const cur = this.editor.getText();
    this.editor.setText((cur === '' || cur.endsWith(' ') ? cur : `${cur} `) + att.placeholder);
    // 附加成功要有明确回执：占位符插进输入框这一下容易被忽略，尤其贴第二张时
    // 光看输入框分不清有没有生效。计数取 store 的实际张数。
    this.push({ kind: 'note', text: t('app.image.attached', { count: this.images.size() }) });
    this.tui.requestRender();
  }

  // ---------------------------------------------------------------- goal 与 team

  /**
   * goal 生命周期事件的落地：消息流打标记、徽标更新、事件落盘、快照持久化。
   *
   * 数字（轮数、用时）取自快照而不是重新计算：完成事件里 goal 已被清除，
   * 此时回查 GoalMode 拿到的是 null。
   */
  private onGoalChange(ev: GoalChangeEvent): void {
    const g = ev.goal;
    if (ev.type === 'completed') {
      this.status.setState({ goal: undefined });
      this.push({
        kind: 'note',
        text:
          `目标完成${g.terminalReason !== undefined ? `（${g.terminalReason}）` : ''}` +
          ` · 共 ${g.turnsUsed} 轮 · ${formatDuration(Math.max(0, Date.now() - g.createdAt))}`,
      });
      this.appendWire({ type: 'goal.update', ts: new Date().toISOString(), goal: undefined });
      // 已完成 goal 不再在内存中（snapshot 返回 null），需独立落盘到 GoalStore 留审计
      if (this.deps.goalStore) {
        const ok = this.deps.goalStore.save(
          { ...g, lastSessionId: this.session.id, completed: true },
          g.updatedAt, // 乐观锁：同 persist() 路径
        );
        // 已完成 goal 已从内存清除，无 touchUpdatedAt 可调；冲突时磁盘上保留更旧但完整的审计记录
        void ok;
      }
      this.persist();
      return;
    }
    this.syncGoalBadge();
    if (ev.type === 'created') {
      this.push({ kind: 'note', text: `已设定目标：${g.objective}` });
    } else {
      const suffix = g.terminalReason !== undefined ? `（${g.terminalReason}）` : '';
      this.push({ kind: 'note', text: `目标状态：${g.status}${suffix}` });
    }
    this.appendWire({ type: 'goal.update', ts: new Date().toISOString(), goal: { ...g } });
    this.persist();
  }

  /** /goal：无参看状态，pause / resume / cancel 改状态。创建目标由模型调 create_goal 工具。 */
  private runGoal(args: string): void {
    const sub = args.toLowerCase();
    const g = this.goal.get();
    if (sub === '' || sub === 'status') {
      if (g === null) this.push({ kind: 'note', text: '当前没有自主目标（说清要达成什么，我会用 create_goal 设定）' });
      else this.push({ kind: 'note', text: formatGoalPanel(g, Date.now()) });
      return;
    }
    if (sub === 'pause' || sub === 'resume' || sub === 'cancel') {
      if (g === null) {
        this.push({ kind: 'note', text: '当前没有自主目标' });
        return;
      }
      try {
        if (sub === 'pause') this.goal.update('paused');
        else if (sub === 'resume') this.goal.update('active');
        else this.goal.update('complete', '用户取消');
      } catch (e) {
        this.push({ kind: 'error', text: (e as Error).message });
      }
      return;
    }
    this.push({ kind: 'note', text: '用法：/goal（看状态） · /goal pause · /goal resume · /goal cancel' });
  }

  /** /team：init / status / exit / teardown。目录与 git 操作是异步的，逐个 await 后回报。 */
  private async runTeam(args: string): Promise<void> {
    const parts = args.split(/\s+/).filter((x) => x !== '');
    const sub = (parts[0] ?? '').toLowerCase();
    const flag = (name: string): string | undefined => {
      const i = parts.indexOf(name);
      return i >= 0 ? parts[i + 1] : undefined;
    };
    try {
      if (sub === 'init') {
        const { store, created, base } = await initTeam(this.deps.ctx.cwd, flag('--dir'), flag('--repo'), flag('--base'));
        this.team.activate(store);
        this.persist();
        this.push({
          kind: 'note',
          text:
            `${created ? '团队模式已初始化' : '团队模式已就绪（沿用已有档案）'}\n` +
            `基准分支 ${base} · 档案目录 ${store.dir} · 仓库 ${store.repoRoot}`,
        });
        return;
      }
      if (sub === 'status') {
        if (!this.team.active) {
          this.push({ kind: 'note', text: '团队模式未激活（用 /team init 初始化）' });
          return;
        }
        const store = this.team.getStore();
        const state = await store.load();
        this.push({ kind: 'note', text: formatTeamStatus(state.base, store.dir, state.missions) });
        return;
      }
      if (sub === 'exit') {
        // 先落关闭标记（防 resume 复活），标记失败不阻塞：exit 是硬退出通道
        try {
          await this.team.getStore().markClosed();
        } catch {
          // 未激活或档案损坏：照常退出
        }
        this.team.deactivate();
        this.persist();
        this.push({ kind: 'note', text: '已退出团队模式（档案目录保留）' });
        return;
      }
      if (sub === 'teardown') {
        if (!this.team.active) {
          this.push({ kind: 'note', text: '团队模式未激活' });
          return;
        }
        const { removed, kept } = await this.team.getStore().teardown(parts.includes('force'));
        this.team.deactivate();
        this.persist();
        this.push({
          kind: 'note',
          text: `已清理 ${removed.length} 个工作间${kept.length > 0 ? `\n保留：${kept.join('、')}` : ''}`,
        });
        return;
      }
      this.push({ kind: 'note', text: '用法：/team init [--dir 路径] [--repo 路径] [--base 分支] · /team status · /team exit · /team teardown [force]' });
    } catch (e) {
      this.push({ kind: 'error', text: (e as Error).message });
    }
  }

  /**
   * /super: Super Agent 全局调度与 Worker Fleet 大盘。
   * 支持 /super status 查看活跃舰队，/super spawn <任务> 派发，/super inspect <id> 查看指定任务。
   */
  private async runSuperCommand(args: string): Promise<void> {
    const parts = args.split(/\s+/).filter((x) => x !== '');
    const sub = (parts[0] ?? '').toLowerCase();
    const rest = parts.slice(1).join(' ').trim();
    const cwd = this.deps.ctx.cwd;
    const allAgents = this.deps.subagentStore.list(cwd);
    const activeWorkers = allAgents.filter((m) => m.status === 'running');

    if (sub === 'spawn') {
      if (!rest) {
        this.push({ kind: 'note', text: '用法：/super spawn <任务目标描述>' });
        return;
      }
      this.push({ kind: 'note', text: `[Super Agent] 正在派发任务并创建后台 Worker: ${rest}` });
      await this.runTurn(`请使用 invoke_subagent 创建后台独立工兵处理以下任务，保持主控轻量：\n${rest}`);
      return;
    }

    if (sub === 'inspect') {
      if (!rest) {
        this.push({ kind: 'note', text: '用法：/super inspect <worker-id>' });
        return;
      }
      const target = allAgents.find((m) => m.id === rest || m.id.startsWith(rest));
      if (!target) {
        this.push({ kind: 'note', text: `未找到 Worker: ${rest}` });
        return;
      }
      this.browseSubagentSession(target.id);
      return;
    }

    // 默认或 status/fleet：展示 Super Agent 大盘与 Worker Fleet
    const lines: string[] = [
      c.bold('★ Super Agent 全局多任务调度总控'),
      `${c.dim('主控模式：')}常驻路由与全局编排 · 前后台解耦`,
      `${c.dim('工作空间：')}${cwd}`,
      '',
      c.bold(`[ACTIVE_WORKER_FLEET] 当前活跃工兵: ${activeWorkers.length} / 总计: ${allAgents.length}`),
    ];

    if (allAgents.length === 0) {
      lines.push(c.dim('  暂无 Worker 会话。使用 /super spawn <任务> 派发第一个后台任务。'));
    } else {
      const displayList = sortAgents(allAgents).slice(0, 8);
      for (const agent of displayList) {
        const mark = agent.status === 'running' ? c.warn('● [running]') : agent.status === 'done' ? c.ok('✓ [done]') : agent.status === 'error' ? c.error('✗ [error]') : c.dim('· [idle]');
        const name = agent.name ?? agent.title ?? agent.id.slice(0, 8);
        const msgs = `${agent.messageCount ?? 0} 条消息`;
        lines.push(`  ${mark} ${c.accent(name)} (${agent.id.slice(0, 8)}) · ${msgs}`);
      }
      if (allAgents.length > 8) {
        lines.push(c.dim(`  ... 另有 ${allAgents.length - 8} 个 Worker 会话（输入 /agents 查看完整列表）`));
      }
    }

    lines.push('');
    lines.push(c.dim('快捷操作：/super spawn <任务> 派发 · /super inspect <id> 检视 · /agents 列表 · /handoff 切换'));
    this.push({ kind: 'note', text: lines.join('\n') });
  }

  /**
   * /handoff <id> [instruction] 与 /handoff back：直接 resume 一个子 agent 会话。
   * 不等主 agent 响应，比让主 agent 代调 resume 更可靠（不污染主 agent 上下文）。
   * runSubagent 实例存在 currentRunSubagent 字段里，turn 期间有效。
   *
   * 返回栈跟踪的是「用户声明过的 handoff 意图」，不是真实的模式切换——
   * TUI 的会话对象始终是主会话，handoff 只是从它发起的 resume 调用。
   * 栈的意义是让 /handoff back 能回到「上次所在的会话」。
   *
   * 与「当前对话目标」（activeSubagent）的关系：/handoff <id> 同时压栈并激活该子 agent，
   * 于是用户的普通输入会直接续聊它；/handoff main 只解除激活回主会话，不动栈；
   * /handoff back 先解除激活，再弹栈 resume 到上一个 handoff 目标。
   */
  private async runHandoff(args: string): Promise<void> {
    const parts = args.split(/\s+/).filter((x) => x !== '');
    const id = parts[0] ?? '';
    // /handoff main：解除激活，用户后续输入回到主 agent。不动返回栈——
    // 栈记录的是「去过哪」，main 只回答「现在跟谁说话」，两者是不同的问题。
    if (id === 'main') {
      if (this.activeSubagent === null) {
        this.push({ kind: 'note', text: '当前就在主会话，无需返回' });
        return;
      }
      const prev = this.activeSubagent;
      this.activeSubagent = null;
      this.handoffCurrent = null;
      this.syncSubagentTargetBadge();
      this.push({ kind: 'note', text: `▶ 已离开子 agent ${prev}，后续输入发回主会话` });
      return;
    }
    // /handoff back：先离开当前子 agent，再弹栈 resume 上一次的来源会话。
    // 栈空说明从未 handoff 过，当前就在主会话，无栈可弹。
    if (id === 'back') {
      this.activeSubagent = null;
      this.syncSubagentTargetBadge();
      const prev = this.handoffStack.pop();
      if (prev === undefined) {
        this.push({ kind: 'note', text: '从未 handoff 过，当前就在主会话（栈空）' });
        return;
      }
      if (prev === '') {
        // 栈底是主会话标记：TUI 本来就在主会话上，不需要 resume
        this.handoffCurrent = null;
        this.push({ kind: 'note', text: '▶ 已返回主会话' });
        return;
      }
      if (this.currentRunSubagent === undefined) {
        this.push({ kind: 'error', text: t('cmd.handoff.busy') });
        return;
      }
      this.handoffCurrent = prev;
      // 弹栈目标是另一个子 agent 时重新激活它，用户的普通输入继续走它
      this.activeSubagent = prev;
      this.syncSubagentTargetBadge();
      this.push({ kind: 'note', text: `▶ handoff back → ${prev}` });
      try {
        const result = await this.currentRunSubagent({
          subagentType: 'general',
          description: `handoff back to ${prev}`,
          prompt: '继续',
          depth: 0,
          resume: prev,
        });
        this.push({ kind: 'note', text: result.summary, boundary: true });
      } catch (e) {
        this.push({ kind: 'error', text: `handoff back 失败：${(e as Error).message}` });
      }
      return;
    }
    if (id === '') {
      // 无参时列出待命中的子 agent 让用户选。让用户复制 sub-01a7f3 这种 id 去敲，
      // 比直接说「让那个 agent 继续」还麻烦——选择器才是对的入口。
      this.openHandoffPicker();
      return;
    }
    if (this.currentRunSubagent === undefined) {
      this.push({ kind: 'error', text: t('cmd.handoff.busy') });
      return;
    }
    // 归属拦截：主 agent 编排产物只读。那是它工作流的中间产物，闯进去改方向会让
    // 主 agent 后续读到的历史不是它自己安排的那段工作。要直连先自己 fork 一条——
    // 那个动作本身就是「我知道我在另起一条线」的声明。
    if (!this.deps.subagentStore.isUserOwned(this.deps.ctx.cwd, id)) {
      this.push({
        kind: 'note',
        text:
          `子 agent ${id} 是主 agent 的编排产物，只能看不能接管。` +
          `要直接对话，先 /fork ${id} 复制一条属于你的会话（历史全量带走），再 /handoff 那条。`,
      });
      return;
    }
    const instruction = parts.slice(1).join(' ');
    const prompt = instruction === '' ? '继续' : instruction;
    // 把当前所在会话压栈作为返回点（null = 主会话，压空串标记）
    this.handoffStack.push(this.handoffCurrent ?? '');
    this.handoffCurrent = id;
    // 激活该子 agent：此后用户的普通输入直接 resume 它，不再过主 agent。
    // 要退出用 /handoff back|main。
    this.activeSubagent = id;
    this.syncSubagentTargetBadge();
    this.push({ kind: 'note', text: `▶ handoff → ${id}：${prompt}` });
    try {
      const result = await this.currentRunSubagent({
        subagentType: 'general',
        description: `handoff to ${id}`,
        prompt,
        depth: 0,
        resume: id,
      });
      this.push({ kind: 'note', text: result.summary, boundary: true });
    } catch (e) {
      this.push({ kind: 'error', text: `handoff 失败：${(e as Error).message}` });
    }
  }

  /**
   * 把当前对话目标同步到底栏徽标。
   *
   * 未激活时传 undefined 而不是 null：StatusState 里 subagentTarget 是可选字段，
   * undefined 表示「不显示徽标」，与传 null 在渲染层同效但语义更准。
   */
  private syncSubagentTargetBadge(): void {
    this.status.setState({
      subagentTarget: this.activeSubagent === null ? undefined : this.activeSubagent,
    });
  }

  // ---------------------------------------------------------------- 渠道 / 配置重载 / 对话回退

  /**
   * /provider：无参或 list 列渠道，带 id 切换。
   *
   * 不做渠道向导（`/provider add` 是多步表单，属独立交互块）；
   * 无参也不开管理面板，直接给只读清单，比弹一个只能看的面板更直接。
   */
  private runProvider(args: string): void {
    const arg = args.trim();
    if (arg === 'add' || arg.startsWith('add ')) {
      void this.openProviderWizard();
      return;
    }
    if (arg === '') {
      // 无参进交互弹层（查看 + 切换 + 删除 + 新增入口）；list 仍走纯文本
      void this.openProviderManagerOverlay();
      return;
    }
    if (arg === 'list') {
      const providers = this.deps.config.providers ?? {};
      const models = this.deps.config.models ?? {};
      const lines = [`当前服务商：${this.deps.config.provider} · 内置预设：${Object.keys(PROVIDER_PRESETS).join(' / ')}`];
      const ids = Object.keys(providers);
      if (ids.length === 0) lines.push('没有自定义渠道（[providers] 段为空）');
      for (const id of ids) {
        const channel = providers[id]!;
        const aliases = Object.entries(models)
          .filter(([, entry]) => entry.provider === id)
          .map(([alias]) => alias);
        lines.push(
          `  ${id} · ${channel.type} · ${channel.baseUrl ?? '默认地址'} · ${aliases.length} 个别名` +
            (aliases.length > 0 ? `（${aliases.join(', ')}）` : ''),
        );
      }
      this.push({ kind: 'note', text: lines.join('\n') });
      return;
    }
    // 解析顺序：自定义渠道 id > 内置预设名 > 报错列可用
    const target = resolveProviderTarget(this.deps.config, arg);
    switch (target.kind) {
      case 'alias':
        // 渠道选定后按它的首个别名切模型（别名承载渠道、窗口、能力整组绑定）
        this.applyModel(target.alias);
        try {
          saveDefaultProvider(target.providerId, this.deps.config.provider === target.providerId ? undefined : this.deps.config.provider);
        } catch (e) {
          this.push({ kind: 'note', text: `渠道写回配置失败：${(e as Error).message}（本次切换已生效）` });
        }
        return;
      case 'noAlias':
        this.push({ kind: 'note', text: `渠道 ${target.providerId} 下没有任何模型别名，先在 [models] 里加一个` });
        return;
      case 'preset':
        this.applyPreset(target.name);
        return;
      case 'unknown':
        this.push({ kind: 'note', text: `没有渠道或预设叫 ${arg}。可用：${target.available.join(' / ')}` });
        return;
    }
  }

  /** 按内置预设重建 provider。预设不带别名绑定，所以要断开别名与能力标记。 */
  private applyPreset(name: string): void {
    const preset = PROVIDER_PRESETS[name];
    if (preset === undefined) {
      this.push({ kind: 'note', text: `没有内置预设叫 ${name}。可用：${Object.keys(PROVIDER_PRESETS).join(' / ')}` });
      return;
    }
    const nextModel = preset.model ?? this.model;
    try {
      this.provider = createProvider({
        ...this.deps.config,
        provider: name,
        baseUrl: preset.baseUrl ?? this.deps.config.baseUrl,
        model: nextModel,
      });
    } catch (e) {
      this.push({ kind: 'error', text: `切换渠道失败：${(e as Error).message}` });
      return;
    }
    // provider 按预设重建后不再代表别名绑定（渠道与模型都可能变），断开别名记录与能力标记
    this.currentAlias = undefined;
    this.deps.ctx.capabilities = undefined;
    this.deps.ctx.imageMaxEdgePx = undefined;
    this.deps.ctx.imageBudgetBytes = undefined;
    this.deps.ctx.videoBudgetBytes = undefined;
    this.model = nextModel;
    this.modelLabel = nextModel;
    this.syncStatus();
    this.persist();
    this.push({
      kind: 'note',
      text: `已切到 ${name}${preset.model !== undefined ? `，模型 ${nextModel}` : '，模型保持不变'}`,
    });
  }

  /**
   * /reload：重跑配置加载，把变更应用到运行期。
   *
   * 这一层是薄壳：失败时的原子性由组合根的 reloadConfig 保证（抛错则旧配置整体保留）。
   * 会话级状态（模型、权限模式）不被覆盖，配置级绑定（能力标记、图片限额、搜索配置、
   * 压缩绑定）按新值刷新。
   */
  private runReload(): boolean {
    const reload = this.deps.reloadConfig;
    if (reload === undefined) {
      this.push({ kind: 'note', text: '当前进程没有注入配置重载入口' });
      return false;
    }
    const prev = this.deps.config;
    const result = reload();
    if ('error' in result) {
      this.push({ kind: 'error', text: `重载失败：${result.error}（旧配置保持生效）` });
      return false;
    }
    const next = result.config;
    this.deps.config = next;
    // 能力与图片限额是配置级绑定：本轮才加上的能力（如 image_in）要即时生效，
    // 且与 provider 是否重建无关，不能被下面的 unchanged 短路跳过
    this.deps.ctx.capabilities = resolveCapabilitiesOnReload(next, this.currentAlias ?? null);
    const limits = resolveImageLimitsOnReload(next, this.currentAlias ?? null);
    this.deps.ctx.imageMaxEdgePx = limits.imageMaxEdgePx;
    this.deps.ctx.imageBudgetBytes = limits.imageBudgetBytes;
    this.deps.ctx.videoBudgetBytes = limits.videoBudgetBytes;
    this.deps.ctx.searchConfig = next.search;
    // 压缩绑定按新配置重解；会话级覆盖（/compact-model）保留——它是用户这次会话的显式选择，
    // 不该被一次 /reload 悄悄抹掉。provider 缓存不清：键是别名，同别名重解直接复用实例。
    this.compactionBinding = resolveCompactionBinding(next, this.compactionProviderCache, this.compactionModelOverride);
    // provider 重建决策：别名仍在按新配置重建；别名被删或重建失败则沿用旧 provider
    const plan = planProviderReload(prev, next, this.model, this.currentAlias ?? null);
    let providerNote = '';
    if (plan.kind === 'rebuild') {
      this.provider = plan.provider;
      this.model = plan.model;
      this.modelLabel = plan.modelLabel;
      this.maxContextSize = plan.maxContextSize;
      this.status.setState({ maxContextSize: plan.maxContextSize });
      this.persist();
      providerNote = 'provider 已按新配置重建';
    } else if (plan.reason === 'aliasRemoved') {
      providerNote = `别名 ${plan.alias ?? ''} 已从配置里删除，本会话继续用当前 provider`;
    } else if (plan.reason === 'aliasInvalid') {
      providerNote = `别名 ${plan.alias ?? ''} 无法解析，本会话继续用当前 provider`;
    } else if (plan.reason === 'buildFailed') {
      providerNote = `provider 重建失败：${plan.message ?? ''}，继续用旧实例`;
    }
    // maxContextSize 变化是配置级绑定：即使 provider 无需重建（如只改了 max_context_size 或
    // 其他非模型参数），也要刷新状态栏显示，否则用户改完 config.toml 后重载还是旧值。
    if (this.maxContextSize !== next.maxContextSize) {
      this.maxContextSize = next.maxContextSize;
      this.status.setState({ maxContextSize: next.maxContextSize });
    }
    const nextLang = next.language ?? 'zh';
    if (nextLang !== getLocale()) setLocale(nextLang);
    // 新 hookEngine 换了引用，notice 出口要补挂，否则 hook 的可见性提示会静默丢
    this.deps.hookEngineRef.current?.setNoticeSink((m) => this.push({ kind: 'note', text: m }));
    const changes = diffConfig(prev, next);
    const subagentNote = this.refreshSubagentTemplates();
    if (changes.length === 0 && providerNote === '' && subagentNote.includes('没有活跃')) {
      this.push({ kind: 'note', text: '配置没有变化' });
    } else {
      const lines = changes.map((c) => formatConfigChange(c) + (c.restart === true ? '（需重启生效）' : ''));
      if (providerNote !== '') lines.push(providerNote);
      if (!subagentNote.includes('没有活跃')) lines.push(subagentNote);
      this.push({ kind: 'note', text: `配置已重载：\n${lines.join('\n')}` });
    }
    this.syncStatus();
    this.tui.requestRender();
    return true;
  }

  /**
   * 刷新 subagent 模板：重新扫描磁盘上的 .step-code/agents/*.md，
   * 合并 plugin agents，更新 deps.subagentRegistry。
   * /agents reload 与 /reload 共用，避免两处逻辑漂移。
   * 没有活跃 turn 时返回提示（下次 turn 会自动读取），不抛错。
   */
  private refreshSubagentTemplates(): string {
    if (this.currentSubagentRunner === undefined) {
      return '当前没有活跃的 turn，下次 turn 会自动读取最新模板';
    }
    this.currentSubagentRunner.refreshRegistry();
    const fresh = buildAgentRegistry(this.deps.ctx.cwd);
    if (this.deps.pluginAgents !== undefined && this.deps.pluginAgents.length > 0) {
      mergePluginAgents(fresh, this.deps.pluginAgents);
    }
    this.deps.subagentRegistry.clear();
    for (const [k, v] of fresh) this.deps.subagentRegistry.set(k, v);
    return `子 agent 模板已热刷新，共 ${this.deps.subagentRegistry.size} 个角色`;
  }

  /**
   * /history：回看本会话的用户输入，回退到指定轮之前。
   *
   * 只动对话（历史与转录区），不碰文件改动——文件级回滚是 /restore，两者互补。
   * 轮次切割与截断点由 computeUndo 算（纯函数，两版共用），这一层只落副作用。
   *
   * 一处限制：没有把 todos 与计划模式一起回滚到那轮之前的快照栈，故附带状态保持现状。
   */
  private async runHistory(args: string): Promise<void> {
    if (this.busy) {
      this.push({ kind: 'note', text: '回合进行中不能回退，先 Esc 中断' });
      return;
    }
    const turns = collectUndoTurns(this.history);
    if (turns.length === 0) {
      this.push({ kind: 'note', text: '本会话还没有可回退的输入' });
      return;
    }
    const arg = args.trim();
    let n: number;
    if (arg === '') {
      // Tab = 只把那条输入取回输入框，不动历史：
      // 「我想改一版重发」与「我要撤销这段对话」是两件事，只给 Enter 会逼用户先撤销
      let recallOnly: StoredMessage | null = null;
      const picked = await this.showInlinePicker({
        title: '回退到哪一条输入之前',
        items: turns.map((t) => ({
          value: String(t.turns),
          label: t.label === '' ? '（空输入）' : t.label,
          description: t.turns === 1 ? '撤销最近 1 轮' : `撤销最近 ${t.turns} 轮`,
        })),
        hint: '↑↓ 选择 · Enter 回退 · Tab 仅取回文本 · Esc 取消',
        onKey: (data, selected) => {
          if (!matchesKey(data, 'tab') || selected === null) return false;
          const turn = turns.find((t) => String(t.turns) === selected.value);
          if (turn !== undefined) recallOnly = turn.message;
          return true;
        },
      });
      if (recallOnly !== null) {
        this.recallInputFromMessage(recallOnly);
        this.push({ kind: 'note', text: '已把那条输入取回输入框（历史未改动）' });
        this.tui.requestRender();
        return;
      }
      if (picked === null) return;
      n = Number(picked);
    } else {
      n = Number(arg);
      if (!Number.isInteger(n) || n < 1) {
        this.push({ kind: 'note', text: `用法：/history [轮数]（不带参数列出全部 ${turns.length} 条输入）` });
        return;
      }
    }
    const result = computeUndo(this.history, n);
    if (result === null) {
      this.push({ kind: 'note', text: `没有那么多轮可撤销（本会话共 ${turns.length} 轮）` });
      return;
    }
    // 被撤销的最早那条消息正好在截断点上（computeUndo 从 user 消息处切）
    const cut = this.history[result.history.length];
    const removed = this.history.length - result.history.length;
    this.history.length = 0;
    this.history.push(...result.history);
    // 附带状态回滚：todos 与 plan 模式无法从 history 反推，弹快照栈恢复。
    // 栈里没有对应快照（会话恢复后、压缩后）时保持现状——回退消息仍然成立，
    // 只是待办与 plan 停在当前值，note 里说明这一点，不静默。
    const snap = popUndoSnapshots(this.undoStack, result.removedTurns);
    let sideEffects = '';
    if (snap !== undefined) {
      this.todos.items = [...snap.todos];
      this.planMode = snap.planMode;
      this.prePlanMode = snap.prePlanMode;
      this.chrome.setTodos(this.todos.items);
      sideEffects = '，待办与 plan 模式已同步回滚';
    } else if (this.todos.items.length > 0 || this.planMode) {
      sideEffects = '（没有那几轮的状态快照，待办与 plan 模式保持现状）';
    }
    // token 回落：截断点之后没有真实 usage 可覆盖，基准归零后按截断结果重估，
    // 下一条真实 usage 再校正（与 /resume 同口径）
    this.baseTokens = 0;
    this.status.setState({ usedTokens: 0 });
    this.persist();
    const replay = historyToDisplayItems(this.history, undefined);
    this.transcript.reset(
      [
        ...replay.items,
        {
          kind: 'note',
          text: `已撤销最近 ${result.removedTurns} 轮，丢弃 ${removed} 条消息${sideEffects}（文件改动不受影响，回滚文件用 /restore）`,
        },
      ],
      replay.foldedTurns,
    );
    // 被撤销的那条完整输入放回编辑器，方便改一版重发（含图片，不用截断后的列表摘要）。
    if (cut !== undefined) this.recallInputFromMessage(cut);
    this.syncStatus();
    this.tui.invalidate();
    this.tui.renderNow(true);
  }

  // ---------------------------------------------------------------- 技能 / 子 agent / 反思

  /**
   * /skill：无参开选择器，`reload` 强制重扫，带参激活。
   *
   * 激活的形态与模型自己调 skill 工具一致：把展开后的技能正文静默注入跑一轮。
   * 不显示成用户消息，否则转录区会出现一大段用户没打过的文本。
   */
  private async runSkill(args: string): Promise<void> {
    const registry = this.deps.skillsRef.current;
    if (args === 'usage' || args === 'usage global') {
      const scope = args === 'usage global' ? 'global' : 'cwd';
      this.push({ kind: 'note', text: t('app.skillUsage.indexing', { scope: t(`app.skillUsage.scope.${scope}`) }) });
      const report = await buildSkillUsageReport({
        cwd: this.deps.ctx.cwd,
        scope,
        registry,
        listingBudget: this.deps.config.skillListingBudget ?? SKILL_LISTING_BUDGET,
      });
      this.push({ kind: 'note', text: formatSkillUsageReport(report) });
      return;
    }
    if (args.startsWith('usage ')) {
      this.push({ kind: 'note', text: '用法：/skill usage [global]' });
      return;
    }
    const names = [...registry.skills.keys()];
    if (args === '') {
      if (names.length === 0) {
        this.push({ kind: 'note', text: '没有发现任何技能（放到 .step-code/skills/ 或 ~/.step-code/skills/）' });
        return;
      }
      const picked = await this.showInlinePicker({
        title: '激活技能',
        items: [...registry.skills.values()].map((d) => ({
          value: d.name,
          label: d.name,
          description: d.description ?? '',
        })),
        hint: '↑↓ 选择 · Enter 激活 · 输入过滤 · Esc 取消',
      });
      if (picked === null) return;
      await this.activateSkill(picked, '');
      return;
    }
    // reload 子命令优先于同名技能激活
    if (args === 'reload' || args.startsWith('reload ')) {
      const diff = this.deps.reloadSkills(true) as
        | { added: string[]; removed: string[]; changed: string[] }
        | null
        | undefined;
      const total = diff == null ? 0 : diff.added.length + diff.removed.length + diff.changed.length;
      if (total === 0) {
        this.push({ kind: 'note', text: '技能目录没有变化' });
      } else {
        const fmt = (xs: string[]): string => (xs.length > 0 ? xs.join('、') : '—');
        this.push({
          kind: 'note',
          text: `技能已重扫：新增 ${fmt(diff!.added)} · 移除 ${fmt(diff!.removed)} · 变更 ${fmt(diff!.changed)}`,
        });
      }
      const conflicts = this.deps.skillsRef.current.conflicts ?? [];
      if (conflicts.length > 0) {
        this.push({
          kind: 'note',
          text:
            '同名技能冲突（前者生效）：\n' +
            conflicts.map((c) => `  ${c.name}：${c.winner.dir} 覆盖 ${c.overridden.map((o) => o.dir).join('、')}`).join('\n'),
        });
      }
      return;
    }
    const spaceIdx = args.search(/\s/);
    const name = spaceIdx === -1 ? args : args.slice(0, spaceIdx);
    const rest = spaceIdx === -1 ? '' : args.slice(spaceIdx + 1).trim();
    await this.activateSkill(name, rest);
  }

  private async activateSkill(name: string, args: string): Promise<void> {
    const def = this.deps.skillsRef.current.skills.get(name);
    if (def === undefined) {
      const names = [...this.deps.skillsRef.current.skills.keys()];
      this.push({
        kind: 'note',
        text: `没有名为 ${name} 的技能。可用：${names.length > 0 ? names.join('、') : '（无）'}`,
      });
      return;
    }
    this.push({ kind: 'note', text: `已激活技能 ${def.name}` });
    await this.runTurn(renderSkillActivation(def, args, this.routeChildrenFor(def.name)), { silent: true });
  }

  /** 按 skill_routing_map 取某个路由 skill 的直接子技能定义；没有路由清单时返回空。 */
  private routeChildrenFor(name: string): SkillDefinition[] {
    const names = skillRouteChildrenForConfig(
      { skillRoutingMap: this.deps.ctx.skillRoutingMap },
      this.deps.ctx.cwd,
      name,
    );
    return names
      .map((child) => this.deps.skillsRef.current.skills.get(child))
      .filter((s): s is SkillDefinition => s !== undefined);
  }

  /**
   * 子 agent 会话下钻（只读浏览）：把子会话历史载入 Transcript，Esc 退出恢复原现场。
   *
   * 与 resumeSession 的根本区别：不动 this.session / this.history / 持久化，只替换 Transcript
   * 的显示内容。浏览前保存当前 transcript items（items() 每次 map 出新数组，引用安全），
   * Esc 或发送消息时恢复。这让用户能在 TUI 内直接回看子 agent 做了什么，不必退出复制 CLI 命令。
   */
  private browseSubagentSession(subId: string): void {
    if (this.subagentBrowsing !== null) return; // 已在浏览态，不嵌套
    const cwd = this.deps.ctx.cwd;
    const messages = this.deps.subagentStore.loadFull(cwd, subId);
    if (messages.length === 0) {
      this.push({ kind: 'note', text: `子会话 ${subId} 没有历史记录` });
      return;
    }
    const meta = this.deps.subagentStore.list(cwd).find((m) => m.id === subId);
    const replay = historyToDisplayItems(messages, undefined);
    const label = meta?.name ?? meta?.title ?? subId.slice(0, 8);
    // 保存当前视图快照（浅拷贝 DisplayItem 数组，reset 后旧数组不受影响）
    this.subagentBrowsing = { saved: this.transcript.items() };
    const items: DisplayItem[] = [
      { kind: 'note', text: `正在浏览子 agent 会话「${label}」(${replay.totalTurns} 轮) — Esc 返回主会话` },
      ...replay.items,
    ];
    this.transcript.reset(items, replay.foldedTurns);
    this.tui.requestRender();
  }

  /** 退出子 agent 浏览：恢复保存的 transcript 快照。 */
  private exitSubagentBrowse(): void {
    if (this.subagentBrowsing === null) return;
    this.transcript.reset(this.subagentBrowsing.saved);
    this.subagentBrowsing = null;
    this.tui.requestRender();
    this.push({ kind: 'note', text: '已退出子 agent 浏览，返回主会话' });
  }

  /**
   * Skill 命令分发器：激活命令中指定的 skill，注入 body + skill 内容。
   */
  private async runSkillCommand(cmd: CommandDefinition, _raw: string): Promise<void> {
    // 收集要激活的 skill 名称：handler 字段或 skills 列表
    const skillNames: string[] = [];
    if (cmd.handler) skillNames.push(cmd.handler);
    if (cmd.skills) skillNames.push(...cmd.skills);

    if (skillNames.length === 0) {
      // 无指定 skill，退化为 prompt 注入
      const contextPrefix = `<command:${cmd.name}>\n${cmd.body}\n</command:${cmd.name}>\n\n`;
      await this.runTurn(contextPrefix + cmd.description, { silent: true });
      return;
    }

    // 依次激活每个 skill，注入 SKILL.md 内容
    const parts: string[] = [];
    if (cmd.body) parts.push(`<command:${cmd.name}>\n${cmd.body}\n</command:${cmd.name}>`);

    for (const name of skillNames) {
      const def = this.deps.skillsRef.current.skills.get(name);
      if (def !== undefined) {
        parts.push(renderSkillActivation(def, '', this.routeChildrenFor(def.name)));
      }
    }

    const injected = parts.join('\n\n');
    await this.runTurn(injected, { silent: true });
  }

  /**
   * Pipeline 命令分发器：按 handler 名查找处理器，传入命令定义和用户输入。
   */
  private async runPipelineCommand(cmd: CommandDefinition, _raw: string): Promise<void> {
    switch (cmd.handler) {
      case 'runReflect':
        await this.runReflectWithCommand(cmd);
        break;
      default:
        this.push({ kind: 'error', text: `未知的 pipeline 处理器: ${cmd.handler ?? '(none)'}` });
    }
  }

  /**
   * 从 pipeline 命令 body 中解析 map/reduce 两段 prompt。
   * 约定：`## Reduce` 标题之前是 map prompt，之后是 reduce prompt。
   * 无分隔时整段作为 map prompt，reduce 用默认。
   */
  private parsePipelineBody(body: string): { map: string; reduce?: string } {
    const idx = body.search(/^## [Rr]educe/m);
    if (idx < 0) return { map: body };
    return {
      map: body.slice(0, idx).trim(),
      reduce: body.slice(idx).replace(/^## [Rr]educe\s*/m, '').trim(),
    };
  }

  /**
   * /reflect：对本会话历史提炼方法论清单。
   *
   * 读的是不受压缩触碰的全量日志，旧会话或未落盘时回退内存历史。产出同步注入会话流，
   * 否则用户说「记住第 2 条」时模型上下文里没有这份清单，两段动作就断开了。
   */
  private async runReflectCommand(): Promise<void> {
    // 查找已加载的 reflect 命令（如有），用其自定义 prompt
    const reflectCmd = this.commands.find((c) => c.name === 'reflect');
    if (reflectCmd) {
      await this.runReflectWithCommand(reflectCmd);
      return;
    }
    // 回退：无命令文件时用默认 prompt
    await this.runReflectWithCommand(undefined);
  }

  /**
   * 核心 reflect 执行逻辑：从命令定义（或默认）取 prompt，跑 map-reduce。
   */
  private async runReflectWithCommand(cmd: CommandDefinition | undefined): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.activity.setBusy(true);
    this.activity.setTip('提炼经验');
    this.syncStatus();
    this.push({ kind: 'note', text: '正在回顾本会话历史…' });
    try {
      const full = this.deps.store.loadFull(this.session.cwd, this.session.id);
      const source = full.length > 0 ? full : this.history;
      // 从命令定义取自定义 prompt 和参数
      const reflectOpts: ReflectOptions = {};
      if (cmd) {
        const { map, reduce } = this.parsePipelineBody(cmd.body);
        reflectOpts.mapPrompt = map;
        if (reduce) reflectOpts.reducePrompt = reduce;
        if (cmd.params?.['maxTokensPerSegment'] !== undefined) {
          reflectOpts.maxTokensPerSegment = Number(cmd.params['maxTokensPerSegment']);
        }
        if (cmd.params?.['maxSegments'] !== undefined) {
          reflectOpts.maxSegments = Number(cmd.params['maxSegments']);
        }
      }
      const text = await runReflect(this.provider, source, reflectOpts);
      this.push({ kind: 'note', text: `基于 ${source.length} 条消息的回顾：\n\n${text}` });
      if (text !== REFLECT_EMPTY_HISTORY && text !== REFLECT_NO_FINDINGS) {
        this.history.push(
          stored(
            {
              role: 'user',
              content:
                '以下是 /reflect 对本次会话历史提炼的方法论清单（用户刚在界面上看过）。' +
                '如果用户从中挑选条目让你沉淀（如「记住第 2 条」），按记忆机制写入对应目录；' +
                '用户没有此类要求时不需要主动写。\n\n' +
                text,
            },
            { kind: 'injection' },
          ),
        );
        this.persist();
      }
    } catch (e) {
      this.push({ kind: 'error', text: `回顾失败：${(e as Error).message}` });
    } finally {
      this.busy = false;
      this.activity.setBusy(false);
      this.activity.setTip('');
      this.syncStatus();
      this.tui.requestRender();
    }
  }

  /**
   * /dream：被动触发的睡眠巩固。
   *
   * 与 /reflect 的区别：reflect 产出文本清单给人看，dream 直接落地到 memory/skill store。
   *
   * 用法：
   *   /dream              — 巩固当前 session，直接写入
   *   /dream --dry-run    — 只预览，不写入
   *   /dream --global     — 跨 session 巩固（读取当前 cwd 下所有 session）
   */
  private async runDreamCommand(args: string): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.activity.setBusy(true);
    this.activity.setTip('睡眠巩固');
    this.syncStatus();

    const dryRun = args.includes('--dry-run');
    const global = args.includes('--global');

    this.push({ kind: 'note', text: dryRun ? '正在预览巩固结果（dry-run）…' : '正在睡眠巩固…' });
    try {
      // 收集消息源
      let source: StoredMessage[];
      if (global) {
        // 跨 session：读取当前 cwd 下所有 session 的全量历史
        const allFiles = this.deps.store.list(this.session.cwd);
        source = allFiles.flatMap((s: { id: string }) => this.deps.store.loadFull(this.session.cwd, s.id));
      } else {
        const full = this.deps.store.loadFull(this.session.cwd, this.session.id);
        source = full.length > 0 ? full : this.history;
      }

      if (source.length === 0) {
        this.push({ kind: 'note', text: '（没有可巩固的对话历史。）' });
        return;
      }

      // 构建 dream 选项
      const dreamOpts: DreamOptions = {
        dryRun,
        memoryDir: join(this.session.cwd, '.step-code', 'memory'),
        skillDir: join(this.session.cwd, '.step-code', 'skills'),
        globalMemoryDir: join(homedir(), '.step-code', 'memory'),
      };

      // 从 config 读取 dream 设置（如模型覆盖）
      const dreamCfg = this.deps.config?.dream;
      if (dreamCfg?.model) dreamOpts.model = dreamCfg.model;
      if (dreamCfg?.maxTokensPerSegment) dreamOpts.maxTokensPerSegment = dreamCfg.maxTokensPerSegment;
      if (dreamCfg?.maxSegments) dreamOpts.maxSegments = dreamCfg.maxSegments;

      const { message, written } = await runDream(this.provider, source, dreamOpts);

      this.push({ kind: 'note', text: message });

      // 如果不是 dry-run 且有写入，注入一条简短的 system note 到历史
      if (!dryRun && written.length > 0) {
        this.history.push(
          stored(
            {
              role: 'user',
              content:
                '[系统] 睡眠巩固已完成，以下文件已自动更新：\n' +
                written.map((p) => `- ${p}`).join('\n') +
                '\n无需用户介入，这是后台巩固的自动产出。',
            },
            { kind: 'injection' },
          ),
        );
        this.persist();
      }
    } catch (e) {
      this.push({ kind: 'error', text: `巩固失败：${(e as Error).message}` });
    } finally {
      this.busy = false;
      this.activity.setBusy(false);
      this.activity.setTip('');
      this.syncStatus();
      this.tui.requestRender();
    }
  }

  /**
   * 自动睡眠巩固：idle 时检查是否需要后台触发 dream。
   *
   * 触发条件：
   * 1. config.dream.enabled === true（用户 opt-in）
   * 2. dreamTurnCount >= config.dream.interval（默认 5 轮）
   *
   * 触发后重置计数器，后台异步执行，不阻塞前台。
   */
  private async maybeAutoDream(): Promise<void> {
    const dreamCfg = this.deps.config?.dream;
    if (!dreamCfg?.enabled) return;

    this.dreamTurnCount++;
    const interval = dreamCfg.interval ?? 5;
    if (interval > 0 && this.dreamTurnCount < interval) return;
    this.dreamTurnCount = 0;

    // 后台异步执行，不阻塞前台
    const source = this.deps.store.loadFull(this.session.cwd, this.session.id);
    if (source.length === 0) return;

    const dreamOpts: DreamOptions = {
      memoryDir: join(this.session.cwd, '.step-code', 'memory'),
      skillDir: join(this.session.cwd, '.step-code', 'skills'),
      globalMemoryDir: join(homedir(), '.step-code', 'memory'),
    };
    if (dreamCfg.model) dreamOpts.model = dreamCfg.model;
    if (dreamCfg.maxTokensPerSegment) dreamOpts.maxTokensPerSegment = dreamCfg.maxTokensPerSegment;
    if (dreamCfg.maxSegments) dreamOpts.maxSegments = dreamCfg.maxSegments;

    // 后台执行：fire-and-forget
    void (async () => {
      try {
        const { written } = await runDream(this.provider, source, dreamOpts);
        if (written.length > 0) {
          this.push({ kind: 'note', text: `💤 后台巩固：${written.length} 个文件已更新。` });
          this.tui.requestRender();
        }
      } catch (e) {
        this.push({ kind: 'error', text: `后台巩固失败：${(e as Error).message}` });
        this.tui.requestRender();
      }
    })();
  }

  // ---------------------------------------------------------------- 状态类命令

  /** 权限模式切换：内存态 + 状态栏 + 落盘，并落一条 wire 事件（重放时要能还原当时的模式）。 */
  private changeMode(mode: PermissionMode): void {
    this.mode = mode;
    // plan 模式下改权限模式：plan 的只读约束优先，这里只改底模式，退出 plan 后生效
    this.syncStatus();
    this.persist();
    this.appendWire({ type: 'permission.set_mode', ts: new Date().toISOString(), mode });
    this.push({ kind: 'note', text: `权限模式：${mode}` });
  }

  private changeWorkMode(arg: string): void {
    const next = arg.trim().toLowerCase();
    if (next === 'code' || next === 'writing') {
      this.workMode = next;
      // 下一轮 composeSystem 经 buildSystemPrefix(this.workMode) 取新前缀，无需重建 provider。
      // 与 /permission 一致不回写 config.toml：常驻默认须由用户显式编辑 work_mode。
      this.syncStatus();
      this.persist();
      this.push({
        kind: 'note',
        text: t('app.workMode.switched', { mode: this.workMode, label: t(`cmd.mode.mode.${this.workMode}`) }),
      });
      return;
    }
    this.push({
      kind: 'note',
      text: t('app.workMode.current', { mode: this.workMode, label: t(`cmd.mode.mode.${this.workMode}`) }),
    });
  }

  private togglePlanMode(): void {
    if (this.planMode) {
      this.planMode = false;
      if (this.prePlanMode !== null) {
        this.mode = this.prePlanMode;
        this.prePlanMode = null;
      }
      this.push({ kind: 'note', text: '已退出计划模式' });
    } else {
      this.prePlanMode = this.mode;
      this.planMode = true;
      this.push({ kind: 'note', text: '已进入计划模式：只做只读调查，方案想清楚后用 exit_plan_mode 提交' });
    }
    this.syncStatus();
    this.persist();
    this.appendWire({ type: 'plan_mode.set', ts: new Date().toISOString(), enabled: this.planMode });
  }

  private async runThink(args: string): Promise<void> {
    if (args === '') {
      await this.pickThink();
      return;
    }
    const parsed = parseThinkArgs(args);
    if (parsed.kind === 'invalid') {
      this.push({ kind: 'note', text: `未知的思考档位：${parsed.name}（可用 low / medium / high / off）` });
      return;
    }
    if (parsed.kind === 'show') {
      this.push({ kind: 'note', text: `当前思考深度：${this.thinkOverride ?? '跟随配置默认'}` });
      return;
    }
    this.applyThink(parsed.override);
  }

  /** 语言切换：进程内 locale + 配置落盘。pi 版无整树重渲，改完主动重绘一次即可。 */
  private setLang(arg: string): void {
    if (arg === '') {
      this.push({ kind: 'note', text: `当前语言：${getLocale()}（可用 zh / en）` });
      return;
    }
    if (arg !== 'zh' && arg !== 'en') {
      this.push({ kind: 'note', text: '用法：/lang zh 或 /lang en' });
      return;
    }
    setLocale(arg);
    try {
      saveLanguage(arg);
    } catch {
      // 持久化失败只影响下次启动的默认语言，本次切换仍生效
    }
    // 状态栏与提示条的文案在下一帧重取
    this.syncStatus();
    this.tui.requestRender();
    this.push({ kind: 'note', text: `语言已切换：${arg}` });
  }

  /**
   * token 用量统计。数据源是已落盘的 model.usage wire 事件，不碰会话状态。
   * --all 的范围只到当前 cwd：跨目录会把别的项目的会话读进来。
   *
   * bucket 非空时切时间维度（-d/-w/-m）：范围固定本目录全部会话
   * （与 --all 同源），呈现从「按模型」换成「按时间」。取数走增量缓存
   * （usageCache），不逐文件全量扫——本机实测全量 parse 22.4 秒，
   * 缓存路径日常在百毫秒级。limit 为回看的桶数，缺省取各粒度默认值。
   */
  private async showUsage(wantAll: boolean, bucket?: UsageTimeBucket, limit?: number): Promise<void> {
    try {
      if (bucket !== undefined) {
        // 用 listWireSessionIds 而非 list：后者按 .json 快照列举，会漏掉有事件日志但没走到 save 的会话
        const ids = this.deps.store.listWireSessionIds(this.deps.ctx.cwd);
        const existing = await loadUsageCache(this.deps.ctx.cwd);
        if (ids.length > 0 && Object.keys(existing.files).length === 0) {
          // 首次：缓存未建，全量合并要几十秒。先说明再等，避免看起来像卡死。
          this.push({ kind: 'note', text: '正在建立用量索引（首次约需几十秒，之后即时）…' });
        }
        const cache = await refreshUsageCache(this.deps.ctx.cwd);
        this.push({
          kind: 'note',
          text: formatUsageByTime(
            aggregateFromCache(cache, bucket, limit ?? DEFAULT_BUCKET_LIMIT[bucket]),
            bucket,
            `本目录全部会话（${ids.length} 个）`,
          ),
        });
        return;
      }
      if (wantAll) {
        // 用 listWireSessionIds 而非 list：后者按 .json 快照列举，会漏掉有事件日志但没走到 save 的会话
        const ids = this.deps.store.listWireSessionIds(this.deps.ctx.cwd);
        const events = ids.flatMap((id) => this.deps.store.loadWire(this.deps.ctx.cwd, id));
        this.push({
          kind: 'note',
          text: formatUsageReport(aggregateModelUsage(events), `本目录全部会话（${ids.length} 个）`),
        });
        const subAll = formatSubagentUsageSection(aggregateSubagentUsage(events));
        if (subAll !== null) this.push({ kind: 'note', text: subAll });
      } else {
        const events = this.deps.store.loadWire(this.session.cwd, this.session.id);
        this.push({ kind: 'note', text: formatUsageReport(aggregateModelUsage(events), `会话 ${this.session.id}`) });
        const subOne = formatSubagentUsageSection(aggregateSubagentUsage(events));
        if (subOne !== null) this.push({ kind: 'note', text: subOne });
      }
    } catch (e) {
      this.push({ kind: 'error', text: `读取用量失败：${(e as Error).message}` });
    }
  }

  /**
   * `/cache [global]`：按模型展示缓存存活率曲线，用来反推各厂商的缓存能活多久。
   *
   * 与 `/usage` 的区别：`/usage` 回答「花了多少」，这里回答「为什么某一轮全量重传了」。
   * 后者才是钱漏掉的地方——冷启动轮只占 4.5%，却吃掉 70.7% 的总成本。
   *
   * 为什么只扫本目录而不像命令行那样扫全部会话桶：TUI 里读的是 store 已索引的
   * wire，跨桶要走文件系统全扫，代价与收益不成比例。要看全量用 `step cache global`。
   */
  private async showCacheTtl(global: boolean): Promise<void> {
    try {
      const cwd = this.deps.ctx.cwd;
      const ids = this.deps.store.listWireSessionIds(cwd);
      const events = ids.flatMap((id) => this.deps.store.loadWire(cwd, id));
      const models = aggregateCacheTtl(events);
      this.push({
        kind: 'note',
        text: formatCacheTtlReport({
          version: 1,
          scope: 'cwd',
          generatedAt: new Date().toISOString(),
          sessions: ids.length,
          turns: models.reduce((a, m) => a + m.turns, 0),
          models,
        }),
      });
      if (global) {
        this.push({
          kind: 'note',
          text: '跨全部会话桶的统计请用命令行：step cache global',
        });
      }
    } catch (e) {
      this.push({ kind: 'error', text: `读取缓存统计失败：${(e as Error).message}` });
    }
  }

  /** `/context` 命令：显示当前上下文窗口的 token 分解。tokenizer 计数需要网络往返，故走异步。 */
  private async showContextReport(): Promise<void> {    this.push({ kind: 'note', text: '正在统计上下文 token…' });
    try {
      const text = await this.buildContextReport();
      this.push({ kind: 'note', text });
    } catch (e) {
      this.push({ kind: 'error', text: `上下文分析失败：${(e as Error).message}` });
    }
  }

  private async buildContextReport(): Promise<string> {
    try {
      const skills = skillListingForConfig(this.deps.skillsRef.current, this.deps.config, this.deps.ctx.cwd);
      const subagents = subagentListing([...this.deps.subagentRegistry.values()]);
      const memory = this.deps.config.memory?.enabled === true
        ? memorySection(scanMemory(this.deps.ctx.cwd))
        : '';
      const system = composeSystem({
        prefix: this.deps.buildSystemPrefix(this.workMode),
        skills,
        subagents,
        agentsMd: this.deps.agentsMd,
        memory,
        sessionContext: this.sessionContext,
      });
      const tools = toAnthropicTools();
      const cacheMessages = this.history.map((m) => m.message);
      // tokenizer 精确计数：与真实请求同构；失败/非 StepFun 端点返回 null，报告回退本地估算。
      // 同一份上下文重复查看时命中一槽缓存，避免重复付 StepFun 网络计数或 OpenAI BPE 加载成本。
      const cacheKey = contextTokenCacheKey({
        config: this.deps.config,
        system,
        tools,
        messages: cacheMessages,
      });
      const cached = this.contextTokenCache;
      const tokenCounts = cached !== null && cached.key === cacheKey
        ? cached.counts
        : await countContextTokens({
            config: this.deps.config,
            system,
            tools,
            messages: cacheMessages,
          });
      if (tokenCounts !== null && (cached === null || cached.key !== cacheKey)) {
        this.contextTokenCache = { key: cacheKey, counts: tokenCounts };
      }
      const report = generateContextReport({
        prefix: this.deps.buildSystemPrefix(this.workMode),
        skills,
        subagents,
        agentsMd: this.deps.agentsMd,
        memory,
        sessionContext: this.sessionContext,
        messages: this.history,
        maxContextSize: this.maxContextSize,
        reserveTokens: this.deps.config.compaction.reservedTokens,
        system,
        tools,
        tokenCounts,
      });
      // 追加真实 API token 数据（来自 model.usage wire 事件）
      if (this.recentUsage.length > 0) {
        return report + '\n\n' + this.buildRealUsageSection();
      }
      return report;
    } catch (e) {
      return `上下文分析失败：${(e as Error).message}`;
    }
  }

  /**
   * /heapdump：导出 V8 堆快照到诊断目录。
   *
   * 用途：用户反馈内存异常时，让用户手动触发一次堆快照，事后用 Chrome DevTools
   * 或 v8.getHeapSnapshot 分析。快照文件动辄几百 MB，落在 ~/.step-code/ 而不是
   * 工作目录。
   *
   * 与崩溃时的自动 heapsnapshot 区别：那个只在撞堆上限时触发（--heapsnapshot-near-heap-limit），
   * 这个让用户在任意时刻手动触发，适合「感觉变慢了但没崩」的场景。
   */
  private runHeapDump(): void {
    void (async () => {
      try {
        const v8 = await import('node:v8');
        const path = await import('node:path');
        const { diagDir } = await import('../lifecycle.js');
        const dir = diagDir();
        const file = path.join(dir, `heapdump-${Date.now()}.heapsnapshot`);
        const heap = v8.default.getHeapStatistics();
        const usedMB = (heap.used_heap_size / 1024 / 1024).toFixed(1);
        const limitMB = (heap.heap_size_limit / 1024 / 1024).toFixed(0);
        this.push({
          kind: 'note',
          text: `正在导出堆快照（当前堆 ${usedMB}MB / 上限 ${limitMB}MB）…\n目标：${file}`,
        });
        v8.default.writeHeapSnapshot(file);
        this.push({
          kind: 'note',
          text: `堆快照已导出：${file}\n用 Chrome DevTools → Memory → Load 打开分析。`,
        });
      } catch (e) {
        this.push({ kind: 'note', text: `堆快照导出失败：${(e as Error).message}` });
      }
    })();
  }

  /** 基于最近 model.usage 事件生成真实 API token 数据段。 */
  private buildRealUsageSection(): string {
    const usages = this.recentUsage;
    const latest = usages[usages.length - 1]!;
    const totalTurns = usages.length;
    const sumInput = usages.reduce((s, u) => s + u.inputTokens, 0);
    const sumOutput = usages.reduce((s, u) => s + u.outputTokens, 0);
    const sumCacheRead = usages.reduce((s, u) => s + u.cacheReadTokens, 0);
    const sumBilled = usages.reduce((s, u) => s + u.billedTokens, 0);
    const sumTotal = usages.reduce((s, u) => s + u.totalTokens, 0);
    const avgFramework = usages.reduce((s, u) => s + u.frameworkTokens, 0) / totalTurns;
    const avgEst = usages.reduce((s, u) => s + u.estimatedTokens, 0) / totalTurns;
    const cacheHitRate = sumTotal > 0 ? (sumCacheRead / sumTotal * 100) : 0;
    const billedPct = sumTotal > 0 ? (sumBilled / sumTotal * 100) : 0;
    const savings = sumBilled > 0 ? (sumTotal / sumBilled) : 0;

    const lines: string[] = [];
    lines.push('真实 API token 数据（最近 ' + totalTurns + ' 轮）');
    lines.push('');
    lines.push('  总 totalTokens:  ' + sumTotal.toLocaleString('en-US'));
    lines.push('  总 billedTokens: ' + sumBilled.toLocaleString('en-US') + ' (' + billedPct.toFixed(1) + '%)');
    lines.push('  缓存命中率:     ' + cacheHitRate.toFixed(1) + '%');
    lines.push('  缓存节省倍数:   ' + savings.toFixed(1) + 'x');
    lines.push('');
    lines.push('  平均每轮组成:');
    const avgTotal = sumTotal / totalTurns;
    lines.push('    framework (静态):  ' + Math.round(avgFramework).toLocaleString('en-US') + '  (' + (avgFramework / avgTotal * 100).toFixed(1) + '%)');
    lines.push('    对话历史 (动态):  ' + Math.round(avgEst).toLocaleString('en-US') + '  (' + (avgEst / avgTotal * 100).toFixed(1) + '%)');
    lines.push('    本轮 input:       ' + Math.round(sumInput / totalTurns).toLocaleString('en-US'));
    lines.push('    本轮 output:      ' + Math.round(sumOutput / totalTurns).toLocaleString('en-US'));
    lines.push('');

    // 最新一轮快照
    lines.push('  最新一轮:');
    lines.push('    total=' + latest.totalTokens.toLocaleString('en-US')
      + '  input=' + latest.inputTokens.toLocaleString('en-US')
      + '  output=' + latest.outputTokens.toLocaleString('en-US')
      + '  cacheRead=' + latest.cacheReadTokens.toLocaleString('en-US')
      + '  billed=' + latest.billedTokens.toLocaleString('en-US'));
    lines.push('');

    // 浪费模式
    const warnings: string[] = [];
    if (latest.cacheReadTokens === 0 && latest.totalTokens > 10000) {
      warnings.push('  最新一轮缓存未命中（冷启动），全部 token 按计费');
    }
    const largeOutputs = usages.filter(u => u.outputTokens > 2000);
    if (largeOutputs.length > 0) {
      warnings.push('  大输出轮次: ' + largeOutputs.length + ' 轮 output > 2000 tokens');
    }
    const largeInputs = usages.filter(u => u.inputTokens > 5000);
    if (largeInputs.length > 0) {
      warnings.push('  大输入轮次: ' + largeInputs.length + ' 轮 input > 5000 tokens（可能是大量工具返回）');
    }
    if (avgFramework / avgTotal > 0.5) {
      warnings.push('  framework 占比过高 (' + (avgFramework / avgTotal * 100).toFixed(0) + '%)，短会话摊不薄静态开销');
    }
    if (warnings.length > 0) {
      lines.push('  浪费提示:');
      for (const w of warnings) lines.push(w);
    } else {
      lines.push('  未检测到明显浪费模式');
    }

    return lines.join('\n');
  }

  private runMemory(arg: string): void {
    const enabled = this.deps.config.memory?.enabled === true;
    if (arg === 'on' || arg === 'off') {
      const next = arg === 'on';
      if (enabled === next) {
        this.push({ kind: 'note', text: next ? '记忆功能已经是开启状态' : '记忆功能已经是关闭状态' });
        return;
      }
      this.deps.config.memory = { enabled: next };
      try {
        saveMemoryEnabled(next);
      } catch {
        // 持久化失败只影响下次启动，本次切换已在内存生效
      }
      if (next) {
        // 中途开启的回看引导：注入消息流，agent 下一轮补沉淀本次会话的遗留观察
        this.history.push(stored({ role: 'user', content: MEMORY_ONBOARDING_INJECTION }, { kind: 'injection' }));
      }
      this.persist();
      this.push({ kind: 'note', text: next ? '记忆功能已开启' : '记忆功能已关闭' });
      return;
    }
    if (arg !== '') {
      this.push({ kind: 'note', text: '用法：/memory（列清单） · /memory on · /memory off' });
      return;
    }
    this.push({ kind: 'note', text: formatMemoryList(this.deps.ctx.cwd, enabled, Date.now()) });
  }

  /**
   * 文件级 checkpoint 回滚：edit_file/write_file 写前已备份原内容，这里按 cwd 找最近备份写回。
   * 与对话级回退是两件事（这个只动文件，不动对话历史）。
   */
  private runRestore(arg: string): void {
    if (arg === '') {
      this.push({ kind: 'note', text: '用法：/restore <文件路径>（回滚到本次会话修改前的内容）' });
      return;
    }
    const abs = resolvePath(this.deps.ctx.cwd, arg);
    const res = restoreFile(this.deps.ctx.cwd, abs);
    if (res.ok) this.push({ kind: 'note', text: `已回滚：${arg}` });
    else this.push({ kind: 'error', text: `回滚失败：${res.reason}` });
  }

  /**
   * /run <命令>：在 cwd 下执行命令，输出展示并注入对话上下文。
   * AI 下一轮对话时能在 transcript 里看到输出，据此继续分析/修复。
   * 超时 60s，输出截断到 4KB。
   */
  private async runShellCommand(command: string): Promise<void> {
    if (command === '') {
      this.push({ kind: 'note', text: '用法：/run <命令>（执行命令，输出回传进对话上下文）' });
      return;
    }
    this.push({ kind: 'note', text: `⚡ /run: ${command}` });
    const previousController = this.controller;
    const wasBusy = this.busy;
    const controller = previousController ?? new AbortController();
    if (!wasBusy) {
      this.controller = controller;
      this.busy = true;
      this.activity.setBusy(true);
      this.syncStatus();
      this.tui.requestRender();
    }
    let output = '';
    let isError = false;
    try {
      // 复用 bash 的 shell 解析与中断链；保留 /run 的 60 秒超时，不自动转后台。
      const result = await bashTool.execute(
        { command, timeout: 60 },
        { ...this.deps.ctx, signal: controller.signal, bashAutoBackgroundOnTimeout: false },
      );
      output = result.content;
      isError = result.isError;
    } catch (e) {
      output = (e as Error).message;
      isError = true;
    } finally {
      if (!wasBusy) {
        this.controller = previousController;
        this.busy = false;
        this.activity.setBusy(false);
        this.syncStatus();
        this.tui.requestRender();
      }
    }
    const len = output.length;
    const trimmed = len > 4000 ? output.slice(0, 4000) + '\n…（输出过长已截断）' : output;
    // 注入对话上下文：下一轮 AI 能看到输出
    const injected = `[用户通过 /run 执行的命令]\n$ ${command}\n${trimmed}`;
    this.history.push(stored({ role: 'user', content: injected }, { kind: 'user_verbatim' }));
    this.persist();
    this.push({ kind: 'note', text: `${isError ? '命令执行失败' : '命令执行完成'}（${len} 字节输出，已注入对话上下文）` });
    // /run 自己占用了 busy 时负责完整收尾；嵌在既有回合里则由外层回合统一收尾。
    if (!wasBusy) await this.finishTurn();
  }

  /** 预热模型连接：发送最小请求建立 HTTP 连接池。失败静默。 */
  private async warmupProvider(): Promise<void> {
    try {
      const stream = this.provider.stream({
        system: 'Reply "ok".',
        tools: [],
        messages: [{ role: 'user', content: 'hi' }],
      });
      // 消费几个事件建立连接，不需要等完整响应
      for await (const _ of stream) break;
      await stream.finalMessage();
    } catch {
      // 预热失败静默：可能是模型不可用，但不影响后续正常对话
    }
  }

  // ---------------------------------------------------------------- 会话生命周期命令

  /**
   * 开新会话：清历史与派生状态，换绑后台任务目录。
   *
   * 「换绑」不是可选的收尾：BackgroundManager 的落盘目录按会话 id 定，不换绑就把新
   * 会话的任务写进旧会话目录。旧管理器在途任务属于旧会话，不迁移。
   */
  private newSession(): void {
    this.persist();
    // /new 的产品语义是「热启动开新会话」：等价于重启进程再开会话，所以新会话必须吃
    // 磁盘上的最新配置，而不是进程启动时的旧快照。重载放在 persist 之后、清 history 之前：
    // 旧会话的落盘内容不受新配置影响，runReload 自己 push 的 note 会随下方 history 清空
    // 一起抹掉（成功即静默），失败时旧配置原子保留，错误在末尾补一条，不静默吞。
    const reloadOk = this.runReload();
    this.history.length = 0;
    // 快照栈跨会话无意义（historyLen 对不上新会话），换会话即清
    clearUndoSnapshots(this.undoStack);
    this.todos.items = [];
    this.subagentCounter.spawned = 0;
    this.sessionApprovals.clear();
    this.images.clear();
    // 新会话 model 存别名（同 persist 口径），避免真实 id 被启动时的别名反查误判
    this.session = this.deps.store.create(this.deps.ctx.cwd, this.currentAlias ?? this.model);
    this.deps.ctx.sessionId = this.session.id;
    this.rebuildPromptHistory();
    // 队列不跨会话：与 fork 同理，排队内容属于上一个会话的现场（已由开头 persist 保住）。
    // 直接赋值不走 updateQueue，避免给新会话日志记一条凭空的「清空」。
    this.queue = [];
    this.notifyQueue = [];
    this.notifyPrepared.clear();
    this.rebindBackground();
    // cron 与 compactionModelOverride 都是内存态、跨会话无意义：不重载 cron，旧会话任务会在新会话
    // 触发（P0 同源）；不重置 override，新会话压缩会用错模型。二者都不落盘，切会话必须手动处理。
    this.reloadCron();
    this.compactionModelOverride = undefined;
    this.planMode = false;
    this.prePlanMode = null;
    this.thinkOverride = undefined;
    // 新会话不继承 goal 与 team（两者都是会话级状态，随会话落盘）
    this.goal.restore(null);
    this.team.deactivate();
    this.steers = [];
    this.continuation = null;
    this.status.setState({ goal: undefined, teamActive: false });
    // context 用量归零：history 已清空，但基准仍是上一会话的值，不重置会继续显示旧占用
    this.baseTokens = 0;
    this.status.setState({ usedTokens: 0 });
    // 新会话 history 为空 → transcript 首条补 welcome 块（logo + 工作目录/会话/模型/版本），
    // 再跟一条「已开始新会话」note。此前只 reset 成 note，welcome 直接消失（空时 staticEntries
    // 会把 WelcomeBox 作为首条常驻）。resume 过来的会话 history 非空，
    // 不补 welcome（会话内容本身已是上文）。welcome 数据结构与 start() 构造首条保持一致。
    const items: DisplayItem[] =
      this.history.length === 0
        ? [
            { kind: 'welcome', data: { cwd: this.deps.ctx.cwd, sessionId: this.session.id, model: this.modelLabel, version: versionLine() } },
            { kind: 'note', text: `已开始新会话 ${this.session.id}` },
          ]
        : [{ kind: 'note', text: `已开始新会话 ${this.session.id}` }];
    this.transcript.reset(items);
    if (!reloadOk) {
      this.push({ kind: 'error', text: '配置重载失败，新会话沿用旧配置（详情见上方重载报错）' });
    }
    this.syncStatus();
    this.syncTerminalTitle();
    // 与 /clear、resumeSession 对齐：newSession 也走 invalidate + renderNow，
    // 否则只 requestRender 的话，pi-tui 差分渲染可能判定「无变化」跳过重绘，
    // 导致新会话的 welcome 块不显示（2026-08-19 用户报告）。
    this.tui.invalidate();
    this.tui.renderNow(true);
  }

  /** 从当前最新点整会话复制：新 id + forkedFrom 记谱系，源会话不动。 */
  forkSession(): void {
    this.persist();
    const src = this.session;
    const forked = this.deps.store.create(this.deps.ctx.cwd, this.currentAlias ?? this.model);
    forked.forkedFrom = src.id;
    // 快照栈不随 fork 走：副本是新会话，回退到分叉点之前没有意义
    clearUndoSnapshots(this.undoStack);
    // 断开引用：新会话的消息用独立拷贝，否则两个会话共享同一数组，后续追加会串台
    const copied = this.history.map((m) => ({ ...m }));
    this.history.length = 0;
    this.history.push(...copied);
    forked.messages = this.history;
    forked.todos = [...this.todos.items];
    // fork 保留 thinkOverride 与 plan（是同一现场的延续），但不继承审批白名单（新会话重新问）、
    // 也不继承 goal 与 team（自主目标与团队协调属于源会话的运行现场）
    this.sessionApprovals.clear();
    this.goal.restore(null);
    this.team.deactivate();
    this.images.clear();
    this.status.setState({ goal: undefined, teamActive: false });
    this.session = forked;
    this.deps.ctx.sessionId = this.session.id;
    this.rebuildPromptHistory();
    // 队列不随 fork 走：排队内容是用户对源会话说的话，副本继承会让同一批消息在两个
    // 会话各发一次。源会话的队列已由函数开头那次 persist 保住，这里只清内存。
    // 直接赋值不走 updateQueue——此刻日志已是副本的，落一条 queue.update 等于在副本
    // 历史上凭空记一次「清空」。
    this.queue = [];
    this.notifyQueue = [];
    this.notifyPrepared.clear();
    // 旧后台管理器的在途任务属于源会话：先整体终止并断开结算回调，防止 settle 回灌到 fork 会话。
    const oldBg = this.background;
    this.rebindBackground();
    oldBg.shutdown();
    // cron 与 compactionModelOverride 都是内存态：fork 是新 sessionId，cron 不重建则旧 sessionId
    // 任务残留 tick 触发（P0）；override 不重置会串走。
    this.reloadCron();
    this.compactionModelOverride = undefined;
    this.persist();
    this.push({
      kind: 'note',
      text: `已分叉：${src.id} → ${forked.id}（${this.history.length} 条消息）`,
    });
    this.syncStatus();
    this.syncTerminalTitle();
  }

  /**
   * 后台任务对账。两个调用点：启动时（`start`）与切会话后（`resumeSession`）。
   *
   * 对账要解决的是**通知的跨进程丢失**：任务在上个进程里跑完，`onSettle` 触发过一次
   * 就不会再触发；上个进程若崩溃或被强杀，那次通知就永久丢了。`reconcile` 拿磁盘上的
   * 任务状态与已落盘的 delivered 幂等键比对，捞出「已终态但没送达」的那批补投。
   *
   * lost 的 team worker 额外标 blocked：worker 进程没了、任务却还挂在 active，
   * 团队状态机会一直等它。fire-and-forget，不阻塞恢复流程。
   */
  private reconcileBackground(delivered: ReadonlySet<string>): void {
    let result: ReturnType<BackgroundManager['reconcile']>;
    try {
      result = this.background.reconcile(delivered);
    } catch {
      return; // 对账失败不该挡住会话启动
    }
    // 恢复会话时已持久化的通知正文（带时间戳），去重 + 24h 过期过滤。
    const cutoff = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const persistedBodies = (this.session.notificationBodies as { body: string; ts: string }[] | undefined) ?? [];
    const persistedHashes = new Set(
      persistedBodies
        .filter((x) => x.ts >= cutoff)
        .map((x) => x.body),
    );
    for (const task of result.lost) {
      const m = /^team·([A-Z]\d+)(?:#(\d+))?\s/.exec(task.command);
      if (m === null) continue;
      const missionId = m[1]!;
      const attempt = m[2] === undefined ? undefined : Number(m[2]);
      void (async (): Promise<void> => {
        try {
          if (!this.team.active) return;
          const store = this.team.getStore();
          const state = await store.load();
          const mission = state.missions.find((x) => x.id === missionId);
          if (mission === undefined || mission.status !== 'active') return;
          if (attempt === undefined && (mission.attempt ?? 0) > 0) return; // 旧版无代次标签，不阻塞新 attempt
          if (attempt !== undefined) await store.setStatusIfAttempt(missionId, attempt, 'blocked');
          else await store.setStatus(missionId, 'blocked');
        } catch {
          // 静默跳过：团队档案可能已被删
        }
      })();
    }
    const redelivered: string[] = [];
    const redeliverCount = result.redeliver.length;
    // 按终态归类输出摘要
    const completed = result.redeliver.filter((t) => t.status === 'completed');
    const failed = result.redeliver.filter((t) => t.status === 'failed');
    const killed = result.redeliver.filter((t) => t.status === 'killed');
    const lost = result.redeliver.filter((t) => t.status === 'lost');
    const other = result.redeliver.filter(
      (t) => !['completed', 'failed', 'killed', 'lost'].includes(t.status),
    );

    // 折叠成一条聚合 note（避免 60 条刷屏）
    const parts: string[] = [];
    if (completed.length > 0)
      parts.push(
        `${completed.length} 个已完成（${completed.map((t) => t.id.slice(0, 8)).join(', ')}）`,
      );
    if (failed.length > 0)
      parts.push(
        `${failed.length} 个失败（${failed.map((t) => t.id.slice(0, 8)).join(', ')}）`,
      );
    if (killed.length > 0)
      parts.push(
        `${killed.length} 个被终止（${killed.map((t) => t.id.slice(0, 8)).join(', ')}）`,
      );
    if (lost.length > 0)
      parts.push(
        `${lost.length} 个已失联（${lost.map((t) => t.id.slice(0, 8)).join(', ')}）`,
      );
    if (other.length > 0)
      parts.push(
        `${other.length} 个其他状态（${other.map((t) => t.id.slice(0, 8)).join(', ')}）`,
      );
    if (parts.length > 0) {
      this.push({
        kind: 'note',
        text: `⏱ 离开期间 ${redeliverCount} 个后台任务有更新：${parts.join('；')}（/tasks 查看详情）`,
      });
    }

    // 去重：通知队列里已有的正文不再补投。去重键同时覆盖三处——notifyQueue（待投）、
    // notifyPrepared 中已存在但未落盘的运行时通知，以及已持久化到 session.notificationBodies
    // 的通知（防止 resume 后反复补投）。
    const existingKeys = new Set([
      ...this.notifyQueue,
      ...this.notifyPrepared.keys(),
      ...persistedHashes,
    ]);
    for (const task of result.redeliver) {
      const msg = buildSettleMessage(task, { startsPromptTurn: true });
      const body = typeof msg.message.content === 'string' ? msg.message.content : '';
      if (existingKeys.has(body)) continue; // 已有，跳过
      this.notifyPrepared.set(body, msg);
      redelivered.push(body);
    }
    // 补投通知进 notifyQueue（不与用户输入共享队列）：由 finishTurn 批量投给模型。
    // 这是 resume 场景下通知闭环的关键：通知不仅展示给用户，也要让模型看到。
    // 批量投递让 resume 后 N 条补投 = 1 个回合，而不是 N 个回合。
    if (redelivered.length > 0) this.updateNotifyQueue([...this.notifyQueue, ...redelivered]);
  }

  /** 后台任务管理器换绑当前会话（任务落盘目录随会话 id 走）。 */
  private rebindBackground(): void {
    const prev = this.background;
    this.background = new BackgroundManager(10, {
      taskTimeoutS: this.deps.config.background?.bashTaskTimeoutS ?? 600,
      tasksDir: this.deps.store.tasksDirFor(this.session.cwd, this.session.id),
      onSettleEvent: (task) => this.appendWire({ type: 'background.task_settle', ts: new Date().toISOString(), task }),
      onSettle: (task) => this.onBackgroundSettle(task),
      // Monitor 流式事件：UI 侧只展示（转录区一条 note），是否投给模型由 onStreamFilter 闸门决定。
      // 展示与投递分开是因为两者消费规则不同——用户始终要看得到，模型只在值得时看。
      onStream: (taskId, text, description) => this.onMonitorStream(taskId, text, description),
      onStreamFilter: (_taskId, text) => shouldDeliverStream(text),
    });
    // 旧管理器的在途任务属于上个会话，必须先整体终止并断开结算回调，否则它们 settle 时
    // 回调经捕获的 this 回灌到新会话（污染转录 / 误报通知 / 注入模型上下文），与 cron
    // 跨 session 串台同源。rebind 只换引用不终止是这条泄露的结构前提。
    prev.shutdown();
  }

  /**
   * 按当前 sessionId 重载 cron 任务表。构造、/new、/resume 三处都要调用。
   *
   * 切会话时必须做，否则两类 P0 同源泄露：
   * - 旧任务留在内存，tick 到点照常 onFire → 旧会话定时任务在新会话触发；
   * - 新会话 create 的任务被打上陈旧 sessionId，下次启动按新 sessionId 过滤加载不到。
   * rebindSession 清空内存表并换 sessionId，再 restore 只装回本会话自己的任务。
   */
  private reloadCron(): number {
    this.cron.rebindSession(this.session.id);
    const allJobs = this.cronStore.load(this.deps.ctx.cwd);
    const myJobs = allJobs.filter((j) => j.sessionId === this.session.id);
    const staleIds = this.cron.restore(myJobs);
    for (const id of staleIds) void this.cronStore.remove(this.deps.ctx.cwd, id);
    return myJobs.length;
  }

  /**
   * 后台任务到达终态。三件事，与 `onSettleEvent`（只写事件日志）分工不同：
   *
   * 1. 转录区一条 note——用户可读格式，无论后续是否注入模型都要有；
   * 2. 终端通知（铃响 / 桌面通知），独立于 notifyOnComplete：用户切走终端也能感知；
   * 3. 按 busy 分流注入。空闲时取出全部待投递通知各自独立提交、唤醒新回合；
   *    busy 时什么都不做——通知已在管理器的待投递队列里，`runAgent` 会在回合边界
   *    flush 进 messages（模型下一回合即可见，不等整个循环结束）。
   *
   * 这整条链路迁移时漏了（只挂了 onSettleEvent），后台任务因此变成「发出去就忘」：
   * 完成后既无提示也不注入，用户只能自己去 /tasks 翻。
   */
  private onBackgroundSettle(task: BackgroundTask): void {
    this.push({
      kind: 'note',
      text: t('background.settled', {
        id: task.id,
        status: t(`background.status.${task.status}`),
        command: task.command,
      }),
    });
    this.syncStatus();
    if (this.deps.config.background?.notifyTerminal !== false) {
      const statusLabel = t(`background.status.${task.status}`);
      emitTerminalNotification(`后台任务 ${task.id} ${statusLabel}：${task.command}`);
    }
    // notifyOnComplete=false 只提示不注入。待投递队列要清掉，否则回合边界 flush 又注进去了
    if (this.deps.config.background?.notifyOnComplete === false) {
      this.background.drainSettled();
      this.updateNotifyQueue([]);
      return;
    }
    // 收集本批终态通知，按路由分流。
    //
    // idle（submit）：本回合已结束，直接开一个新回合投这批通知。批量在 submitNotificationBatch
    //   里合成一条，不在这里合成——idle 路径下批次可能只有一条，合成逻辑统一放一处。
    // busy（enqueue）：本轮还在跑，通知不能此刻直投。进 notifyQueue 由 finishTurn 批量投。
    //   旧实现逐条 push 进 queue，与用户输入抢槽位，且 N 条 = N 个回合。
    const settledList = this.background.drainSettled();
    const bodies: string[] = [];
    for (const settled of settledList) {
      const msg = buildSettleMessage(settled, { startsPromptTurn: decideNotifyRoute(this.busy) === 'submit' });
      const body = typeof msg.message.content === 'string' ? msg.message.content : '';
      this.notifyPrepared.set(body, msg);
      bodies.push(body);
    }
    if (bodies.length === 0) return;
    if (decideNotifyRoute(this.busy) === 'submit') {
      this.updateNotifyQueue([]);
      const preparedList = bodies
        .map((b) => this.notifyPrepared.get(b))
        .filter((m): m is StoredMessage => m !== undefined);
      for (const b of bodies) this.notifyPrepared.delete(b);
      // void 而非 await：onBackgroundSettle 是 settle 回调（同步签名），不能挂 async。
      // 批量合成与落盘都在 submitNotificationBatch 内同步完成，只有模型调用是异步的。
      if (preparedList.length > 0) void this.submitNotificationBatch(preparedList);
    } else {
      this.updateNotifyQueue([...this.notifyQueue, ...bodies]);
    }
  }

  /**
   * Monitor 流式事件到达（200ms 一批，行缓冲器合并后产出）。
   *
   * busy 时只展示不唤醒：注入在 runAgent 的 step 边界（loop.ts），语义上等价于
   * 「在两个工具调用之间读取」：不打断正在执行的工具。
   *
   * idle 时按信号唤醒：闸门放行的批次（含告警词 / 进程退出）触发新回合，心跳不触发。
   * 冷却 30 秒防一次错误爆发反复唤醒。唤醒后事件进 drainStreamEvents 队列，
   * 由 loop.ts step 边界注入。
   *
   * 与 onBackgroundSettle 的分工：settle 是「任务结束了」（一次性，要收尾），这个是「过程中
   * 发生了某件事」（持续多批，多数不值得惊动用户）。所以 settle 响铃，这个不响。
   */
  private onMonitorStream(taskId: string, text: string, description: string): void {
    // 找已有的 monitor 块，没有则新建（默认折叠，显示最后一批摘要）
    const found = this.transcript.updateMonitor(taskId, (it) => {
      it.batches.push(text);
      // 只保留最近 20 批，防长时间监听内存膨胀（全文在磁盘 output.log）
      if (it.batches.length > 20) it.batches.splice(0, it.batches.length - 20);
    });
    if (!found) {
      this.transcript.push({ kind: 'monitor', taskId, description, batches: [text], collapsed: true });
    }
    this.syncStatus();

    // idle 时按信号唤醒：只在闸门放行（值得投递给模型）且过了冷却期时触发
    if (!this.busy && shouldDeliverStream(text)) {
      const now = Date.now();
      const last = this.monitorWakeCooldown.get(taskId) ?? 0;
      if (now - last >= MONITOR_WAKE_COOLDOWN_MS) {
        this.monitorWakeCooldown.set(taskId, now);
        // 取出队列里的待投递事件，唤醒新回合。
        // 不走 submitNotificationBatch：那里面跑 mergeSettleMessages，会把多条合成一条
        // notification-batch 并写 background.notify_delivered——那是终态通知的去重机制，
        // 流式事件的 notificationId 是 task:<id>:monitor_stream，套进去正则不匹配，
        // 且 resume 对账会把这些当补投对象。直接 runTurn 更干净。
        const events = this.background.drainStreamEvents();
        if (events.length > 0) {
          void this.submitMonitorStreamBatch(events);
        }
      }
    }
  }

  /**
   * 批量投递 Monitor 流式事件，唤醒新回合。
   *
   * 与 submitNotificationBatch 的分工：后者走终态通知的去重与合成机制
   * （mergeSettleMessages + background.notify_delivered），流式事件不参与 resume
   * 补投（对账按终态任务走，stream 队列不落盘），也不该合成——每条事件有独立价值。
   * 这里直接合成一条提交，不写 delivered 事件。
   */
  private async submitMonitorStreamBatch(events: readonly StreamEvent[]): Promise<void> {
    if (events.length === 0) return;
    const msgs = events.map((ev) =>
      buildStreamMessage(ev.taskId, ev.body, ev.description, { startsPromptTurn: true }),
    );
    // 单条直接发，多条合成一条：一次唤醒只占一个回合，避免 N 批 = N 次模型调用。
    const merged = msgs.length === 1 ? msgs[0]! : mergeStreamMessages(msgs);
    const body = typeof merged.message.content === 'string' ? merged.message.content : '';
    await this.runTurn(body, { silent: true, prepared: merged });
  }

  // ---------------------------------------------------------------- 耗时命令

  /**
   * 上下文压缩。要等一次完整摘要请求（长历史可达数十秒），因此挂上 controller 让 Esc
   * 能中断——复用回合中断的同一通道，Esc 的三态优先级自动适用。
   */
  private async runCompact(): Promise<void> {
    if (this.busy) return;
    // 短历史直接挡在门外：fullCompact 对 length - keepRecent <= 1 的输入原样返回同引用，
    // 与「摘要请求失败」走同一出口，但这次一次请求都没发过——文案不应指向不存在的失败。这里先判长度，给准确原因。
    if (this.history.length - COMPACT_KEEP_RECENT <= 1) {
      this.push({
        kind: 'note',
        text: `历史只有 ${this.history.length} 条消息，最近 ${COMPACT_KEEP_RECENT} 条要原样保留，没有可压缩的部分`,
      });
      return;
    }
    const before = estimateTokens(this.history);
    this.busy = true;
    const controller = new AbortController();
    this.controller = controller;
    this.activity.setBusy(true);
    this.activity.setTip('压缩上下文');
    this.syncStatus();
    this.push({ kind: 'note', text: '正在压缩上下文…' });
    try {
      const compaction = this.compactionBinding;
      // 压缩请求使用父会话的 system prompt + tools → 前缀同构 → 命中 prompt cache
      const compactionSystem = composeSystem({
        prefix: this.deps.buildSystemPrefix(this.workMode),
        skills: skillListingForConfig(this.deps.skillsRef.current, this.deps.config, this.deps.ctx.cwd),
        subagents: subagentListing([...this.deps.subagentRegistry.values()]),
        agentsMd: this.deps.agentsMd,
        memory: this.deps.config.memory?.enabled === true ? memorySection(scanMemory(this.deps.ctx.cwd)) : '',
        sessionContext: this.sessionContext,
      });
      const compacted = await fullCompact(
        compaction.provider ?? this.provider,
        this.history,
        COMPACT_KEEP_RECENT,
        this.todos.items,
        compaction.model,
        {
          maxTokens: this.deps.config.compaction.userMessageMaxTokens,
          headTokens: this.deps.config.compaction.userMessageHeadTokens,
        },
        controller.signal,
        undefined,
        compactionSystem,
        toAnthropicTools(), // 全量工具（PiChat 默认不限制，与 turn 一致）
      );
      if (controller.signal.aborted) {
        this.push({ kind: 'note', text: '压缩已中断，历史未改动' });
      } else if (compacted !== this.history) {
        this.history.length = 0;
        this.history.push(...compacted);
        // 压缩重写了历史，旧快照的 historyLen 全部失效
        clearUndoSnapshots(this.undoStack);
        this.appendWire({ type: 'context.apply_compaction', ts: new Date().toISOString(), messages: [...compacted] });
        const after = estimateTokens(this.history);
        // 状态栏 context 用量立即回落：after 是压缩后全量估算，基准必须一起更新，
        // 否则后续重算会用回压缩前的真实 usage，看起来像没压。
        this.baseTokens = after;
        this.status.setState({ usedTokens: after });
        this.persist();
        // after >= before 的情况真实存在：摘要本身要占 token，短对话下它可能比被替换的
        // 摘要本身要占 token，短对话下它可能比被替换的原文更长（Y 比 X 大）。分开说，并给出真正能腾空间的动作。
        if (after < before) {
          this.push({ kind: 'note', text: `已压缩：${before} → ${after} tokens（省 ${before - after}）` });
        } else {
          this.push({
            kind: 'note',
            text: `已压缩，但摘要比原历史更长（${before} → ${after} tokens）。短对话压缩通常没收益，要彻底腾出窗口用 /new`,
          });
        }
      } else {
        // 同引用返回 = 未压缩（摘要请求失败或质量闸门拦截）。不能打「已压缩：X → X」，
        // 相同数字会被读成压缩成功。
        this.push({ kind: 'note', text: '这次没有压缩（摘要请求失败或未通过质量闸门），历史未改动' });
      }
    } catch (e) {
      // 中断走 note 而非 error：用户主动取消不是故障
      if (controller.signal.aborted) this.push({ kind: 'note', text: '压缩已中断，历史未改动' });
      else this.push({ kind: 'error', text: `压缩失败：${(e as Error).message}` });
    } finally {
      this.busy = false;
      this.activity.setBusy(false);
      this.activity.setTip('');
      if (this.controller === controller) this.controller = null;
      this.syncStatus();
      this.tui.requestRender();
      await this.finishTurn();
    }
  }

  private async runExportDebugZip(includeSubagents = false): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.syncStatus();
    this.push({ kind: 'note', text: '正在打包调试信息…' });
    try {
      const { zipPath, files } = await exportDebugBundle({
        store: this.deps.store,
        cwd: this.session.cwd,
        sessionId: this.session.id,
        model: this.model,
        subagentStore: this.deps.subagentStore,
        includeSubagents,
      });
      this.push({
        kind: 'note',
        text: `已导出：${zipPath}\n含：${files.join('、')}\n发出前请自查内容（已做基础脱敏，但仍可能含路径与代码片段）`,
      });
    } catch (e) {
      this.push({ kind: 'error', text: `导出失败：${(e as Error).message}` });
    } finally {
      this.busy = false;
      this.syncStatus();
      this.tui.requestRender();
    }
  }

  /** 手动生成 V8 堆快照供内存泄漏排查（/heapdump）。 */
  private async runHeapdump(): Promise<void> {
    const v8 = await import('node:v8');
    const path = await import('node:path');
    const life = await import('../lifecycle.js');
    const dir = life.diagDir();
    const filename = `heap-${Date.now()}-${process.pid}.heapsnapshot`;
    const fullPath = path.join(dir, filename);
    const m = process.memoryUsage();
    this.push({
      kind: 'note',
      text: `正在写入堆快照（当前已用堆 heapUsed: ${Math.round(m.heapUsed / 1048576)}MB / 总堆 heapTotal: ${Math.round(m.heapTotal / 1048576)}MB）…`,
    });
    this.tui.requestRender();
    try {
      const actualPath = v8.writeHeapSnapshot(fullPath);
      this.push({
        kind: 'note',
        text: `✓ 堆快照写入成功：${actualPath || fullPath}\n可在 Chrome 打开 chrome://inspect 点击 "Open dedicated DevTools for Node" -> 进入 Memory 面板加载此文件排查 Retained Size。`,
      });
    } catch (e) {
      this.push({ kind: 'error', text: `生成堆快照失败：${(e as Error).message}` });
    }
    this.tui.requestRender();
  }

  /**
   * 回合收尾的统一出口：决定下一步是发队首消息、走 goal 续接，还是就此空闲。
   *
   * 决策交给 `planTurnEnd`（纯函数，两版共用），它钉住的是「队列优先于续接」——
   * 反过来会让 goal 这类高频续接把用户排队的消息饿死。这一层只落副作用。
   */
  private async finishTurn(): Promise<void> {
    const goalActive = this.goal.get()?.status === 'active';
    // OOM 第二道防线：每回合边界折叠超闸门的旧块为摘要（折旧轮 tool/thinking，保留对话骨架）。
    // 仅在 turn 数超 FOLD_TRIGGER_TURNS 时触发（低频安全阀，避免每回合全屏重绘代价）。
    this.transcript.foldOldTurns(FOLD_KEEP_RECENT_TURNS, FOLD_TRIGGER_TURNS);
    // 清单全部完成即清空：待办面板是「还有什么没做」的提示，全绿之后继续常驻只是占行。
    // 有未完成项则跨回合保留。
    if (allTodosDone(this.todos.items)) this.todos.items = [];
    const plan = planTurnEnd({
      continuation: this.continuation,
      goalActive,
      queue: this.queue,
      notifyQueue: this.notifyQueue,
      hasPendingPrompt: this.promptActive,
    });
    this.updateQueue(plan.queueRemainder);
    if (plan.action === 'idle') {
      // 自动睡眠巩固：idle 时检查是否需要后台触发 dream
      void this.maybeAutoDream();
      // 标题夺回：标题是控制台级共享属性，运行期可能被外部进程改掉（Ctrl+G 外部
      // 编辑器、外部 CLI、崩溃后 shell 提示符），而 syncTerminalTitle 只在
      // rename/new/fork/resume/标题生成这几个点触发，被改走后要等到下一次这类事件
      // 才恢复。回合彻底回到 idle 是天然的 re-assert 点；writer 内部对重复内容去重，
      // 标题没被抢走时一条序列都不发。
      this.syncTerminalTitle();
      // 回合边界自愈：与 spinner 定时器的 30s 周期自愈同源——回合是输出最密集的时段，
      // 物理层脱节若发生大概率发生在回合内，回到 idle 这一刻整屏重盖一次，把可能
      // 存在的幽灵帧在用户开始读屏之前抹掉。
      this.tui.requestRender(true);
      return;
    }
    if (plan.action === 'submit-queue') {
      const text = plan.text ?? '';
      // 队列里可能混着排队的斜杠命令（busyRoute 判为 queue 的那些）
      if (text.startsWith('/')) await this.handleSlash(text);
      else await this.dispatchText(text);
      return;
    }
    if (plan.action === 'submit-notify') {
      // 批量投通知：N 条终态通知合成一条提交，而不是 N 次模型调用。
      // 旧实现逐条发，3 天会话 resume 后 98 条补投 = 98 个回合，且每个回合模型都可能起新
      // 后台任务、新任务 settle 又往队列里加——队列自我生长，表现为 resume 后 queue 滚雪球。
      //
      // 逐条身份的保留：delivered 事件仍按 notificationId 逐条落盘（补投去重要的是那个键），
      // 只是提交时机合并，模型的 undo / 压缩边界按整批算。
      const bodies = plan.notifyBatch;
      const preparedList = bodies
        .map((b) => this.notifyPrepared.get(b))
        .filter((m): m is StoredMessage => m !== undefined);
      for (const b of bodies) this.notifyPrepared.delete(b);
      this.updateNotifyQueue([]);
      if (preparedList.length > 0) await this.submitNotificationBatch(preparedList);
      return;
    }
    // submit-continuation：goal 仍 active 时把 steer 留言拼进注入文本；
    // goal 已结束（assemble 返回 null）退化为原始续接文本，对应 Stop hook 的续行兜底。
    const raw = this.continuation ?? '';
    this.continuation = null;
    // 计轮落在这里：注入真的发出去了才算一轮（闸门只裁决不记账，见 shouldContinueAfterStop）
    let text: string | null = null;
    if (goalActive) {
      this.goal.incrementTurn();
      this.syncGoalBadge();
      text = assembleGoalInject(this.goal, raw, this.steers.splice(0));
    }
    await this.runTurn(text ?? raw, { silent: true });
  }

  /**
   * 批量投递后台任务终态通知：N 条合成一条提交给模型，而不是 N 次模型调用。
   *
   * 为什么合成一条：旧实现逐条发，3 天会话 resume 后 98 条补投 = 98 个回合。每个回合模型
   * 都会回应，回应又可能起新后台任务，新任务 settle 又往队列里加——队列自我生长。
   * 合成一条后，通知之间不再隔着模型回合，队列也没有了自激的土壤。
   *
   * 合成与 delivered 事件都在纯函数里（mergeSettleMessages / pendingBatchDeliveredEvents），
   * 可单测；这里只落副作用。逐条身份靠 delivered 事件与幂等键保留，与合成时机无关。
   */
  private async submitNotificationBatch(preparedList: readonly StoredMessage[]): Promise<void> {
    if (preparedList.length === 0) return;
    const merged = mergeSettleMessages(preparedList);
    for (const ev of pendingBatchDeliveredEvents(preparedList, this.deliveredWritten)) {
      const key = notifyDedupKeyFromOrigin(ev.taskId, ev.notificationId);
      this.deliveredWritten.add(key);
      this.appendWire({
        type: 'background.notify_delivered',
        ts: new Date().toISOString(),
        taskId: ev.taskId,
        status: ev.status,
        notificationId: ev.notificationId,
      });
    }
    const body = typeof merged.message.content === 'string' ? merged.message.content : '';
    await this.runTurn(body, { silent: true, prepared: merged });
  }

  // ---------------------------------------------------------------- 模型与会话切换

  /**
   * 按别名或裸 id 切换模型。别名命中则按合并配置重建 provider（别名承载渠道、窗口、
   * 显示名、能力标记整组绑定）；未命中按裸 id 处理，只改模型参数不动 provider。
   * persistDefault=false 用于 /resume：恢复旧会话是回到那个现场，不该悄悄改全局默认。
   */
  private applyModel(arg: string, opts?: { persistDefault?: boolean }): void {
    const persistPointer = (): void => {
      if (opts?.persistDefault === false) return;
      try {
        saveDefaultModel(arg, this.defaultModelPointer);
        this.defaultModelPointer = arg;
      } catch (e) {
        this.push({ kind: 'note', text: `默认模型写回配置失败：${(e as Error).message}（本次切换已生效）` });
      }
    };
    const resolved = resolveModelEntry(this.deps.config, arg);
    if (resolved === null) {
      this.currentAlias = undefined;
      this.deps.ctx.capabilities = undefined;
      this.deps.ctx.imageMaxEdgePx = undefined;
      this.deps.ctx.imageBudgetBytes = undefined;
      this.deps.ctx.videoBudgetBytes = undefined;
      this.model = arg;
      this.modelLabel = arg;
      // 换模型后旧 usage 基准失效：不同模型对同一份历史的分词与计费都不同，
      // 沿用旧值会让压缩预检按上一个模型的尺度判新模型的上下文（loop.ts 的
      // 信封校验是第二道防线，这里主动清掉才是根治——状态栏也不该继续显示旧模型的数）。
      // 清零后首回合退回估算，下一条真实 usage 立刻校正。
      this.baseTokens = 0;
      this.measuredLen = 0;
      this.status.setState({ usedTokens: 0 });
      this.syncStatus();
      this.persist();
      persistPointer();
      this.push({ kind: 'note', text: `已切换模型：${arg}` });
      return;
    }
    try {
      this.provider = createProvider(resolved);
    } catch (e) {
      this.push({ kind: 'error', text: `切换模型失败：${(e as Error).message}` });
      return;
    }
    this.currentAlias = arg;
    this.deps.ctx.capabilities = resolved.capabilities;
    this.deps.ctx.imageMaxEdgePx = resolved.imageMaxEdgePx;
    this.deps.ctx.imageBudgetBytes = resolved.imageBudgetBytes;
    this.deps.ctx.videoBudgetBytes = resolved.videoBudgetBytes;
    this.model = resolved.model;
    this.modelLabel = this.deps.config.models?.[arg]?.displayName ?? resolved.model;
    this.maxContextSize = resolved.maxContextSize;
    // 换模型后旧 usage 基准失效（理由同上面未解析分支）：新模型的分词表与计费口径都不同，
    // 沿用旧 baseTokens 会让压缩预检与状态栏都按上一个模型的尺度判新模型的上下文。
    this.baseTokens = 0;
    this.measuredLen = 0;
    this.status.setState({ usedTokens: 0 });
    this.syncStatus();
    this.persist();
    persistPointer();
    this.push({ kind: 'note', text: `已切换到 ${arg}（${resolved.model}）` });
    // 切到显式声明不收图（-image_in）的模型且历史含图时提醒：图片以占位文本投影，
    // 原图保留，切回多模态模型即恢复。
    if (resolved.capabilities?.includes('-image_in') === true) {
      const n = countHistoryImages(this.history);
      if (n > 0) this.push({ kind: 'note', text: t('app.model.noImageInHint', { count: n }) });
    }
  }

  /** 恢复指定会话：重建历史与转录区，模型跟随该会话当初的选择。 */
  private resumeSession(id: string): void {
    // 走 store.resume 而不是 load：resume = 快照检查点 + 事件日志尾段重放，多做三件
    // load 做不到的事——补上检查点之后的非消息状态变更、闭合末尾悬空 tool_use（不闭合
    // 会让下一轮请求因「tool_use 没有配对的 tool_result」被协议拒绝）、给出已送达通知的
    // 幂等键集合供后台任务对账。启动路径（cli.ts）一直走 resume，应用内 /resume 此前
    // 还停在 load，两条恢复路径行为不一致，这里对齐。
    const r = this.deps.store.resume(this.deps.ctx.cwd, id);
    if (r === null) {
      this.push({ kind: 'note', text: `没找到会话 ${id}` });
      return;
    }
    const data = r.session;
    this.persist();
    this.images.clear();
    this.session = data;
    this.deps.ctx.sessionId = this.session.id;
    this.history.length = 0;
    this.history.push(...data.messages.map((m) => ({ ...m })));
    this.rebuildPromptHistory();
    if (r.closedDanglingToolUse) {
      this.push({
        kind: 'note',
        text: `恢复时闭合了 ${r.closedToolUseIds.length} 个未完成的工具调用（合成错误结果，不假装成功）`,
      });
    }
    // 快照栈属于上一个会话的运行现场，切会话即清（否则回退会按错的 historyLen 截断）
    clearUndoSnapshots(this.undoStack);
    // 上个会话经 tool_search 加载的动态工具同样属于那个现场：不清会泄漏到恢复后的会话，
    // 模型看得见一个本轮没人搜过的工具。
    clearDynamicTools();
    this.mode = data.mode ?? this.mode;
    this.workMode = data.workMode ?? this.workMode;
    this.planMode = data.planMode ?? false;
    this.thinkOverride = data.thinkOverride;
    // 待办清单随会话落盘却从不恢复：不补会让 resume 串到残留的源会话 todos。
    this.todos.items = [...(data.todos ?? [])];
    // compactionModelOverride 不落盘：resume 到别的会话必须重置，否则新会话压缩用错模型。
    this.compactionModelOverride = undefined;
    // 队列跟着目标会话走：当前会话排着的队属于旧现场，切过去要换成目标会话自己的。
    // 直接赋值不落 wire 事件——此刻 this.session 已经是新会话，落事件会把「恢复」这个
    // 读取动作记成新会话的一次队列变更。
    const restoredQueue = [...(data.queue ?? [])];
    // 过滤通知条目：同构造函数恢复路径的考虑——通知元数据不落盘，resume 后会退化为纯文本。
    this.queue = PiChat.filterUserMessages(restoredQueue);
    this.notifyQueue = [];
    this.notifyPrepared.clear();
    // goal 跟着目标会话恢复：从 GoalStore 按目标 sessionId 加载最近的活跃 goal（已完成的不恢复）。
    const targetGoal = this.deps.goalStore
      ?.listBySession(data.id)
      .filter((r) => r.completed !== true)
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    this.goal.restore(targetGoal ?? null);
    void this.team.restore(data.team).then(() => {
      this.status.setState({ teamActive: this.team.active });
      this.tui.requestRender();
    });
    this.steers = [];
    this.continuation = null;
    const resumedGoal = this.goal.get();
    this.syncGoalBadge();
    if (data.model !== '' && data.model !== this.currentAlias) {
      this.applyModel(data.model, { persistDefault: false });
    }
    // 换绑：tasksDir 由 session.id 算出，恢复到别的会话后不换绑，新起的后台任务会写进
    // 上一个会话的任务目录（这里原先只有下面那句对账，注释写着「换绑后」而实际没换过）。
    this.rebindBackground();
    // cron 跟着目标会话走：旧会话的任务属旧现场，必须清空重装本会话自己的（同 newSession）。
    const restoredCronCount = this.reloadCron();
    // 换绑后立刻对账：这批任务的 onSettle 属于上个会话，本会话从未触发过。
    // 切会话即换了 delivered 集合的作用域，内存里那份属于旧会话，清掉重来。
    this.deliveredWritten = new Set(r.deliveredNotifications);
    this.reconcileBackground(this.deliveredWritten);
    const replay = historyToDisplayItems(data.messages, undefined);
    // 恢复感知：告诉用户 resume 后挂了多少队列消息与定时任务——此前静默换绑，用户根本不知道
    const restoredParts: string[] = [];
    if (restoredQueue.length > 0) restoredParts.push(`${restoredQueue.length} 条排队消息`);
    if (restoredCronCount > 0) restoredParts.push(`${restoredCronCount} 个定时任务`);
    const restoredHint = restoredParts.length > 0 ? `\n恢复了${restoredParts.join('、')}（切走后保留，回来继续）` : '';
    this.transcript.reset(
      [
        ...replay.items,
        {
          kind: 'note',
          text:
            `已切换到会话 ${data.id}（${replay.totalTurns} 轮 / ${data.messages.length} 条消息）` +
            (resumedGoal !== null ? `
该会话有目标「${resumedGoal.objective}」，已暂停，用 /goal resume 继续` : '') +
            restoredHint,
        },
      ],
      replay.foldedTurns,
    );
    this.syncStatus();
    this.syncTerminalTitle();
    this.tui.invalidate();
    this.tui.renderNow(true);
    // resume 后如果 queue 非空，自动开始 drain 排队消息。
    // 不区分 goal 状态：planTurnEnd 已保证"队列优先于续接"，
    // drain 不会干扰 goal，反而会让 queue 里的消息（含后台任务补投通知）在回合间隙被消费。
    if (restoredQueue.length > 0) {
      void this.finishTurn();
    }
  }

  private async pickModel(): Promise<void> {
    const items = modelItems(this.deps.config, this.currentAlias);
    if (items.length === 0) {
      this.push({ kind: 'note', text: '配置里没有 [models.*] 别名，先用 /model <模型 id> 直切' });
      return;
    }
    const tabs = modelTabs(this.deps.config);
    const hasHistory = this.history.some((m) => m.origin.kind === "user" || m.origin.kind === "user_verbatim" || m.origin.kind === "assistant");
    const picked = await this.showInlinePicker({
      title: t('modelPicker.title'),
      items,
      hint:
        tabs.length > 1
          ? '↑↓ 选择 · Enter 确认 · Shift+Enter 仅本会话 · Tab 切渠道 · 输入过滤 · Esc 取消'
          : '↑↓ 选择 · Enter 确认 · Shift+Enter 仅本会话 · 输入过滤 · Esc 取消',
      subtitle: hasHistory ? t('modelPicker.cacheWarning') : undefined,
      tabs,
      itemsForTab: (tabId) => modelItems(this.deps.config, this.currentAlias, tabId),
      // Shift+Enter = 仅本会话生效，不写回默认模型指针
      onShiftSelect: (value) => this.applyModel(value, { persistDefault: false }),
    });
    if (picked !== null) this.applyModel(picked);
  }

  /**
   * 会话选择器。除恢复之外还有三件事：
   * d 删除（二次确认，当前会话不可删）、r 重命名（行内单行输入）、
   * 子 agent 会话作为只读分组列在末尾——它们不能被恢复成主会话，选中只提示。
   */
  private async pickSession(): Promise<void> {
    const all = this.deps.store.list(this.deps.ctx.cwd);
    const mains = all.filter((m) => m.parentId === undefined);
    const subs = all.filter((m) => m.parentId !== undefined);
    if (mains.length === 0 && subs.length === 0) {
      this.push({ kind: 'note', text: '本目录还没有历史会话' });
      return;
    }
    // 分页：初始只展示前 PAGE_SIZE 条主会话，避免千级会话下 picker 构建卡顿。
    // 子会话区一次性全展示（通常很少）。
    const PAGE_SIZE = 50;
    let shownMains = Math.min(PAGE_SIZE, mains.length);
    const buildItems = (mainCount: number): SelectItem[] => {
      const items = sessionItems(mains.slice(0, mainCount), Date.now(), this.session.id).map((it) => ({
        ...it,
        label: it.label,
      }));
      if (subs.length > 0) {
        items.push({ value: '__sub_header__', label: '── 子 agent 会话（只读）──', description: '' });
        for (const it of sessionItems(subs)) items.push({ ...it, value: `sub:${it.value}`, label: `  ${it.label}` });
      }
      return items;
    };
    const rebuild = (): SelectItem[] => buildItems(mains.length);

    const picked = await this.showInlinePicker({
      title: '恢复会话',
      items: buildItems(shownMains),
      hint: '↑↓ 选择 · Enter 恢复 · Delete 删除 · r 重命名 · 输入过滤 · Esc 取消 (滚动加载更多)',
      onLoadMore: (_currentCount: number) => {
        if (shownMains >= mains.length) return null;
        const next = Math.min(shownMains + PAGE_SIZE, mains.length);
        const newItems = sessionItems(mains.slice(shownMains, next), Date.now(), this.session.id).map((it) => ({
          ...it,
          label: it.label,
        }));
        shownMains = next;
        return newItems;
      },
      onKey: (data, selected, overlay) => {
        if (selected === null) return false;
        const id = selected.value;
        const filterEmpty = overlay.getFilter() === '';
        if (id === '__sub_header__') return matchesKey(data, 'delete') || (data === 'r' && filterEmpty);
        if (id.startsWith('sub:')) {
          return matchesKey(data, 'delete') || (data === 'r' && filterEmpty);
        }
        // 删除走 Delete 键（不再占用裸 d，d 还给搜索框）
        if (matchesKey(data, 'delete') || (data === 'd' && filterEmpty)) {
          if (id === this.session.id) {
            this.push({ kind: 'note', text: '不能删除当前会话（先 /new 或切到别的会话）' });
            return true;
          }
          void this.confirmDeleteSession(id, overlay, rebuild);
          return true;
        }
        // 重命名仅在过滤为空时触发（r 还给搜索框）
        if (data === 'r' && filterEmpty) {
          void this.renameSessionInline(id, overlay, rebuild);
          return true;
        }
        return false;
      },
    });
    if (picked === null) return;
    if (picked === '__sub_header__') return;
    if (picked.startsWith('sub:')) {
      this.browseSubagentSession(picked.slice(4));
      return;
    }
    this.resumeSession(picked);
  }

  /** 删除会话：先问一句再删（删除不可逆，且列表里相邻两行差一个字符很容易点错）。 */
  private async confirmDeleteSession(
    id: string,
    overlay: PickerOverlay,
    rebuild: () => SelectItem[],
  ): Promise<void> {
    const answer = await askLine(this.tui, `删除会话 ${id}？输入 y 确认（其它任意键取消）`);
    if (answer !== null && answer.trim().toLowerCase() === 'y') {
      const ok = this.deps.store.delete(this.deps.ctx.cwd, id);
      this.push({ kind: 'note', text: ok ? `已删除会话 ${id}` : `删除失败：${id}` });
      overlay.setItems(rebuild());
    }
    this.tui.setFocus(overlay);
    this.tui.requestRender();
  }

  /** 重命名会话：行内单行输入，空串视为取消（清名字请用 store 层，不在这里给隐式语义）。 */
  private async renameSessionInline(
    id: string,
    overlay: PickerOverlay,
    rebuild: () => SelectItem[],
  ): Promise<void> {
    // 拿当前名字作预填：用户改几个字即可，不用凭记忆全名重打。store.list 读索引，开销可忽略。
    const meta = this.deps.store.list(this.deps.ctx.cwd).find((m) => m.id === id);
    const currentName = meta?.name ?? meta?.title ?? id.slice(0, 8);
    const name = await askLine(
      this.tui,
      `会话「${currentName}」的新名字`,
      meta?.name ?? '', // 预填自定义名；无自定义名时为空（用户从头输入）
      '留空清除自定义名 · Enter 确认 · Esc 取消',
    );
    if (name === null) return; // Esc 取消
    const trimmed = name.trim();
    if (trimmed === '') {
      // 留空 = 清除自定义名，回落自动标题（store.rename 内部 delete data.name）
      const ok = this.deps.store.rename(this.deps.ctx.cwd, id, '');
      this.push({ kind: 'note', text: ok ? `已清除「${currentName}」的自定义名（回落自动标题）` : `操作失败：${id}` });
    } else {
      const ok = this.deps.store.rename(this.deps.ctx.cwd, id, trimmed);
      this.push({ kind: 'note', text: ok ? `已重命名为「${trimmed}」` : `重命名失败：${id}` });
      // 改的是当前会话时 tab 标题跟着变（name 优先于 title）
      if (ok && id === this.session.id) {
        this.session.name = trimmed;
        this.syncTerminalTitle();
      }
    }
    overlay.setItems(rebuild());
    this.tui.setFocus(overlay);
    this.tui.requestRender();
  }

  private async pickThink(): Promise<void> {
    const hasHistory = this.history.some((m) => m.origin.kind === "user" || m.origin.kind === "user_verbatim" || m.origin.kind === "assistant");
    const picked = await this.showInlinePicker({
      title: t('thinkPicker.title'),
      items: thinkItems(this.thinkOverride),
      hint: '↑↓ 选择 · Enter 确认 · Esc 取消',
      subtitle: hasHistory ? t('app.think.cacheWarning') : undefined,
    });
    if (picked === null) return;
    this.applyThink(picked === '__default__' ? undefined : picked);
  }

  /** 应用会话级思考深度覆盖。undefined = 回落配置默认。 */
  private applyThink(override: ThinkOverride | undefined): void {
    this.thinkOverride = override;
    this.syncStatus();
    this.persist();
    this.appendWire({ type: 'think.set', ts: new Date().toISOString(), override });
    this.push({
      kind: 'note',
      text: override === undefined ? '思考深度改为跟随配置默认' : `思考深度：${override}`,
    });
  }

  // ---------------------------------------------------------------- 回合执行

  private buildHooks(): LoopHooks {
    const base: LoopHooks = {
      /**
       * goal 续跑的轮级驱动薄壳：裁决交给 decideGoalTurn，副作用（计轮、标 blocked）
       * 在这一层落定。返回续接描述后由 runAgent 产 continuation 事件，回合收尾时派发下一轮。
       */
      shouldContinueAfterStop: () => {
        const d = decideGoalTurn(this.goal);
        if (d.kind === 'stop') return null;
        if (d.kind === 'blocked') {
          this.goal.update('blocked', d.budget === 'turns' ? '轮次预算用尽' : 'token 预算用尽');
          this.push({
            kind: 'note',
            text: d.budget === 'turns' ? '目标已达轮次预算上限，停在这里等你决定' : '目标已达 token 预算上限，停在这里等你决定',
          });
          return null;
        }
        // 计轮不在这里：闸门只裁决不记账。注入要到 finishTurn 的 submit-continuation
        // 分支才真的发出去，中途被中断/被队列抢先时若已计轮，turnsUsed 就虚高
        // （同源修法）。
        return { inject: d.inject };
      },
      authorizeToolCall: async (req) => {
        // plan 模式守卫：写与执行一律拒（exit_plan_mode 例外，走下方确认）
        if (this.planMode) {
          const deny = planModeDenyReason(req.name);
          if (deny !== null) return { decision: 'deny', reason: deny };
        }
        // exit_plan_mode：展示计划请用户确认，批准后退出 plan 并恢复原权限模式
        if (req.name === 'exit_plan_mode') {
          const plan = typeof (req.input as { plan?: unknown } | null)?.plan === 'string' ? (req.input as { plan: string }).plan : '';
          const { approved, feedback } = await this.askPlanApproval(plan);
          if (approved) {
            this.planMode = false;
            if (this.prePlanMode !== null) {
              this.mode = this.prePlanMode;
              this.prePlanMode = null;
            }
            this.syncStatus();
            this.persist();
            this.push({ kind: 'note', text: '计划已批准，退出计划模式开始执行' });
            return { decision: 'allow' };
          }
          return {
            decision: 'deny',
            reason:
              feedback !== undefined
                ? `用户拒绝了该计划，修订意见：${feedback}
请据此修订后再次用 exit_plan_mode 提交。`
                : '用户拒绝了该计划。请根据反馈修订计划后再次用 exit_plan_mode 提交，或向用户询问如何调整。',
          };
        }
        const d = decide(req.name, this.mode, this.sessionApprovals);
        if (d === 'allow') return { decision: 'allow' };
        const outcome = await this.askApproval(req.name, req.input);
        if (outcome.kind === 'allow') {
          // 允许并附言：权限通道只能回 decision，附言排队为回合后的跟进消息送达模型
          // （它不影响这次执行，影响的是后续行为，如「下次先跑测试再改」）。
          if (outcome.feedback !== undefined && outcome.feedback !== '') {
            this.updateQueue([...this.queue, `（批准 ${req.name} 时附言）${outcome.feedback}`]);
            this.push({ kind: 'note', text: '已批准，附言会在本轮结束后发给模型' });
          }
          return { decision: 'allow' };
        }
        if (outcome.kind === 'allow-session') {
          this.sessionApprovals.add(req.name);
          return { decision: 'allow' };
        }
        return {
          decision: 'deny',
          reason:
            outcome.feedback !== undefined && outcome.feedback !== ''
              ? `用户拒绝了这次调用，反馈：${outcome.feedback}`
              : '用户拒绝了这次工具调用。请换一种方式，或先询问用户。',
        };
      },
    };
    const engine = this.deps.hookEngineRef.current;
    return engine === undefined ? base : composeLoopHooks(engine, base);
  }

  /**
   * 弹层挂载的统一路径：审批三桥（工具审批 / 计划确认 / 提问）共用一个内联挂载。
   * 审批是独占的（promptActive 防重复）。
   *
   * 落位方式：内联替换输入区（editor replacement），与内联选择器同一条路径——
   * 把交互块挂进 inputSlot 替换 editor，出现在对话最底部、状态栏之上，不遮挡历史消息；
   * 结算时恢复 editor。此前走 tui.showOverlay(anchor:'center') 浮层，会盖住两侧消息历史。
   */
  private showPrompt<T>(make: (settle: (value: T) => void) => Component): Promise<T> {
    return new Promise<T>((resolve) => {
      const block = make((value) => {
        this.promptActive = false;
        this.activity.setTip('');
        this.inputSlot.clear();
        this.inputSlot.addChild(this.editor);
        this.tui.setFocus(this.editor);
        this.tui.requestRender();
        resolve(value);
      });
      this.promptActive = true;
      this.activity.setTip('等待你确认');
      this.inputSlot.clear();
      this.inputSlot.addChild(block);
      this.tui.setFocus(block);
      this.tui.requestRender();
    });
  }

  private askApproval(name: string, input: unknown): Promise<ApprovalOutcome> {
    return this.showPrompt<ApprovalOutcome>(
      (settle) => new InlineApproval(name, input, () => this.tui.requestRender(), settle),
    );
  }

  private askPlanApproval(plan: string): Promise<PlanOutcome> {
    return this.showPrompt<PlanOutcome>(
      (settle) => new PlanApproval(plan, () => this.tui.requestRender(), settle),
    );
  }

  private askUserQuestion(req: AskUserRequest): Promise<QuestionAnswers> {
    return this.showPrompt<QuestionAnswers>(
      (settle) => new QuestionPrompt(req, () => this.tui.requestRender(), settle),
    );
  }

  /**
   * 跑一轮。
   *
   * silent=true 用于 goal 续接与 Stop hook 续行：这类文本是系统生成的注入，
   * 不该在转录区显示成用户说的话（显示出来会让人以为自己发过这段），
   * 但仍要作为 user 消息进历史，否则模型看不到续接指令。
   */
  private async runTurn(
    text: string,
    opts?: {
      silent?: boolean;
      /**
       * 已装配好的 user 消息，直接进 history 而不是由本方法 stored() 一个新的。
       * 后台任务通知走这条：`buildSettleMessage` 产出的消息带 kind='background_task'、
       * taskId 与 notificationId（补投幂等键），重新 stored 会退化成 kind='injection'
       * 并丢掉幂等键，崩溃后对账就会重复投递同一条通知。
       */
      prepared?: StoredMessage;
    },
  ): Promise<void> {
    // 跨 session 队列消费：run 启动的第一件事是 drain 本会话的待投递消息并注入历史。
    // 落盘消息先于本次输入进入历史——agent 先看到「别的会话发来的」再处理用户本条。
    // 用 injection 类来源标记：不计入轮次计数、不进 undo 快照，与 goal/cron 静默注入一致。
    // silent 续跑也 drain：goal 驱动的每轮启动都检查队列，空闲 goal 会话借此自动接力。
    if (this.deps.sessionQueue !== undefined) {
      const pending = this.deps.sessionQueue.drain(this.session.id);
      for (const m of pending) {
        // 回执：让投递方知道这条被读到了。逻辑在 sessionQueue/receipt.ts（可单测——
        // 内联在 PiChat 里时，把「回执不再产生回执」改成 if (true) 制造递归，测试全绿）。
        for (const r of sendReadReceipts(this.session.id, [m], this.deps.sessionQueue)) {
          // 回执关系落 wire 供审计：跨会话交接断了时，能查出是哪一条没送达。
          this.appendWire({
            type: 'session.queue_receipt',
            ts: new Date().toISOString(),
            messageId: r.messageId,
            receiptId: r.receiptId,
            to: r.to,
          });
        }
        const body = `[跨会话消息 · 来自会话 ${m.from}]\n${m.text}`;
        const qMsg = buildQueueInjection(m);
        this.history.push(qMsg);
        this.appendWire({ type: 'context.append_message', ts: qMsg.ts, message: qMsg });
        if (opts?.silent !== true) {
          this.push({ kind: 'user', text: body });
        }
      }
    }
    // 图片占位符 → image content block。没有图片时 content 就是原文本（走旧路径），
    // 转录区显示的是折叠掉占位符的正文，不把 base64 摊到屏幕上。
    const extracted = extractImageContent(text, this.images);
    if (extracted.staleImageIds.length > 0) {
      this.push({ kind: 'error', text: t('app.image.stale', { count: extracted.staleImageIds.length }) });
      return;
    }
    // 能力拦截：当前模型显式声明不收图（capabilities 含 -image_in）时带图提交直接拦下——
    // 防新图被投影层静默占位、用户误以为模型看到了图。
    // 必须在压栈之前拦：拦下后本轮等于没发生，压了栈就会给 /history 留一个空快照。
    if (extracted.imageCount > 0 && this.deps.ctx.capabilities?.includes('-image_in') === true) {
      this.push({ kind: 'error', text: t('app.image.modelNoImageIn', { count: extracted.imageCount }) });
      return;
    }
    // 附带状态快照：在首次改动 history 之前压栈。silent 注入（goal 续接、cron、技能正文）
    // 不是用户的一轮输入，不压栈——否则 /history 的「撤销 N 轮」与快照栈深度错位。
    if (opts?.silent !== true) {
      pushUndoSnapshot(this.undoStack, {
        historyLen: this.history.length,
        todos: [...this.todos.items],
        planMode: this.planMode,
        prePlanMode: this.prePlanMode,
      });
    }
    if (opts?.silent !== true) {
      const attachments =
        extracted.imageCount > 0
          ? this.images
              .activeIds(text)
              .map((id) => this.images.get(id))
              .filter((a): a is NonNullable<typeof a> => a !== undefined)
          : [];
      this.push({
        kind: 'user',
        text: extracted.imageCount > 0 ? `${extracted.displayText} [${extracted.imageCount} 张图]` : text,
        ...(attachments.length > 0 ? { images: attachments } : {}),
      });
    }
    // 贴图路径告知模型：粘贴时已 offload 到附件仓（内容寻址），把绝对路径附在发给
    // 模型的文本尾部，每图一行。没有它，模型被要求「用工具重读图」时对位置一无所知，
    // 只能翻磁盘（2026-09-13 会话实测：六轮搜索才靠 ls 撞见 attachments/）。
    // 路径只进模型侧文本不进 displayText（转录区不见路径噪声）。
    // 小图内联未落盘或落盘失败时附件无路径，不追加。
    if (extracted.imageCount > 0 && Array.isArray(extracted.content)) {
      const paths = this.images
        .activeIds(text)
        .map((id) => this.images.get(id))
        .filter((a): a is NonNullable<typeof a> => a !== undefined)
        .map((a) => a.path)
        .filter((p): p is string => p !== undefined);
      if (paths.length > 0) {
        const pathText = formatImagePathText(paths);
        if (pathText !== undefined) extracted.content.push({ type: 'text', text: pathText });
      }
    }
    const userMsg = opts?.prepared ??
      stored({ role: 'user', content: extracted.content }, { kind: opts?.silent === true ? 'injection' : 'user' });
    this.history.push(userMsg);
    // 用户输入立即持久化：防进程在模型响应期间闪退（OOM/未捕获异常）时输入丢失
    this.appendWire({ type: 'context.append_message', ts: userMsg.ts, message: userMsg });

    this.busy = true;
    this.activity.setBusy(true);
    this.syncStatus();
    this.tui.requestRender();

    const controller = new AbortController();
    this.controller = controller;
    const hooks = this.buildHooks();
    const compaction = this.compactionBinding;
    const subagentRunner = createSubagentRunner({
      provider: this.provider,
      cwd: this.deps.ctx.cwd,
      pluginAgents: this.deps.pluginAgents,
      apiKey: this.deps.ctx.apiKey,
      baseUrl: this.deps.ctx.baseUrl,
      capabilities: this.deps.ctx.capabilities,
      // 媒体限额随主控透传：迁移时漏了这三项，子 agent 一直按内置缺省处理图片/视频
      imageMaxEdgePx: this.deps.ctx.imageMaxEdgePx,
      imageBudgetBytes: this.deps.ctx.imageBudgetBytes,
      videoBudgetBytes: this.deps.ctx.videoBudgetBytes,
      config: this.deps.config,
      hooks,
      maxDepth: this.deps.config.subagent.maxDepth,
      maxStepsDefault: this.deps.config.subagent.maxSteps,
      subagentMaxConcurrent: this.deps.config.subagent.maxConcurrent,
      subagentTimeoutMs: this.deps.config.subagent.timeoutS > 0 ? this.deps.config.subagent.timeoutS * 1000 : undefined,
      // 子 agent 的请求级异常落盘：不传则它内部的 retry / error 在 wire 里毫无踪迹，
      // 出问题时只能看到「零 assistant 输出」而无法归因（2026-09-10 water18-0910 实证）。
      onWireEvent: (event: import('../agent/wirelog.js').WireEvent) => this.appendWire(event),
      userMessageBudget: {
        maxTokens: this.deps.config.compaction.userMessageMaxTokens,
        headTokens: this.deps.config.compaction.userMessageHeadTokens,
      },
      compaction: {
        maxContextSize: this.maxContextSize,
        triggerRatio: this.deps.config.compaction.triggerRatio,
        reservedTokens: this.deps.config.compaction.reservedTokens,
        blockRatio: this.deps.config.compaction.blockRatio,
        maxCompactionPerTurn: this.deps.config.compaction.maxCompactionPerTurn,
          preserveThinking: this.deps.config.compaction.preserveThinking,
      },
      compactionModel: compaction.model,
      compactionProvider: compaction.provider,
      sessionCounter: this.subagentCounter,
      parentSessionId: this.session.id,
      skills: this.deps.skillsRef.current,
      agentsMd: this.deps.agentsMd,
      subagentStore: this.deps.subagentStore,
      // 子 agent 进度直接写进那条 spawn_agent 工具卡片——差分渲染下条目内嵌就是实时面板
      onEvent: (_id, ev) => {
        if (ev.kind === 'start') this.activity.setTip(`子 agent ${ev.subagentType}：${ev.description}`);
        if (ev.kind === 'end') this.activity.setTip('');
        this.applySubagentProgress(ev);
      },
    });
    this.currentSubagentRunner = subagentRunner;
    this.currentRunSubagent = subagentRunner.run;

    // system 逐轮组装（composeSystem 定段序：低频内容在前，保住 prompt 缓存前缀）。
    // memory 段仅开启时注入，每轮现扫目录——条目数小、开销可忽略，换来的是 agent 自己
    // 写完文件后下一轮即被索引到。这一段与 sessionContext 都曾整块漏掉，见 composeSystem 注释。
    // SessionStart 仍异步执行，不挡 TUI 首帧；但首个模型请求必须等它落地，
    // 否则慢 hook 场景下首轮 system 会缺上下文。
    await this.sessionStartReady;

    const system = composeSystem({
      prefix: this.deps.buildSystemPrefix(this.workMode),
      skills: skillListingForConfig(this.deps.skillsRef.current, this.deps.config, this.deps.ctx.cwd),
      subagents: subagentListing([...this.deps.subagentRegistry.values()]),
      agentsMd: this.deps.agentsMd,
      memory: this.deps.config.memory?.enabled === true ? memorySection(scanMemory(this.deps.ctx.cwd)) : '',
      sessionContext: this.sessionContext,
    });

    try {
      for await (const ev of runAgent({
        provider: this.provider,
        system,
        ctx: {
          ...this.deps.ctx,
          skills: this.deps.skillsRef.current,
          signal: controller.signal,
          depth: 0,
          runSubagent: subagentRunner.run,
          // dynamic_workflow 的阶段进度：phase 事件按 title 追加（index 是哨兵 -1，
          // 阶段在运行时才知道，不能按 index 定位），同样挂在工具卡片上。
          onWorkflowStep: (info) => this.applyWorkflowStep(info),
          todos: this.todos,
          background: this.background,
          goal: this.goal,
          team: this.team,
          cron: this.cron,
          // 跨 session 队列：供 session_send/session_inbox 工具读写；未注入时工具返回不支持。
          sessionQueue: this.deps.sessionQueue,
          // 会话持久化存储：供 session_list 工具查询本 cwd 会话列表（query/limit 过滤，防上下文爆炸）。
          sessionStore: this.deps.store,
          // 子 agent 会话持久层：供 subagent_list/subagent_kill/subagent_status 工具查询和管理子 agent。
          subagentStore: this.deps.subagentStore,
          // 当前会话 id：跨会话投递时作为发送方记录。
          sessionId: this.session.id,
          askUser: (req) => this.askUserQuestion(req),
          // 子 agent 并发上限：不传会退到 runTurn.ts 里的硬编码 4，与 [subagent] max_concurrent 脱节
          subagentMaxConcurrent: this.deps.config.subagent.maxConcurrent,
        },
        messages: this.history,
        signal: controller.signal,
        hooks,
        model: this.model,
        thinking: thinkStreamParam(this.thinkOverride, thinkLevelsOf(this.deps.config.thinking)),
        compaction: {
          maxContextSize: this.maxContextSize,
          triggerRatio: this.deps.config.compaction.triggerRatio,
          reservedTokens: this.deps.config.compaction.reservedTokens,
          blockRatio: this.deps.config.compaction.blockRatio,
          maxCompactionPerTurn: this.deps.config.compaction.maxCompactionPerTurn,
          preserveThinking: this.deps.config.compaction.preserveThinking,
        },
        compactionModel: compaction.model,
        compactionProvider: compaction.provider,
        // /think 门控据此判定当前渠道支不支持思考参数
        providerName: this.deps.providerName,
        // 把状态栏的真实 usage 基准交给压缩预检。基准为 0（全新会话尚无真实 usage）时不传：
        // 让 runAgent 走估算路径，那条路径会补上框架侧开销；传 0 会被当成「已测量」而丢掉补偿。
        // 不传 envelope：调用方无法知道 loop 内部算指纹用的工具集，让 loop 按「无法判断即沿用」
        // 处理。真正的跨模型防护在 applyModel 清基准（那里知道切换发生了）。
        initialUsage: this.baseTokens > 0 ? { total: this.baseTokens, measuredLength: this.measuredLen } : undefined,
        userMessageBudget: {
          maxTokens: this.deps.config.compaction.userMessageMaxTokens,
          headTokens: this.deps.config.compaction.userMessageHeadTokens,
        },
        // 不传等于 0，而 0 在 loop.ts 里就是「关闭自动续写」——正文被 max_tokens 截断后
        // 不再自动续写，用户只看到半截回答。默认 3。
        maxAutoContinues: this.deps.config.continuation?.maxAutoContinues,
        todos: this.todos.items,
        injectBackgroundNotifications: true,
        steerQueue: this.activeSteer,
        onWireEvent: (event) => this.appendWire(event),
      })) {
        this.streamBuffer.ingest(ev);
      }
    } catch (e) {
      this.streamBuffer.drain();
      this.applyEvent({ type: 'error', message: (e as Error).message });
    } finally {
      this.streamBuffer.drain();
      this.currentRunSubagent = undefined;
      // 头部计数收尾：无论正常结束、中断还是异常，运行中集合必须清空。
      // 否则下次 /new 或 resume 会继承上一轮的数字——用户看到「并行运行 3 个子 agent」
      // 而实际一个都没在跑。中断时 end 事件可能没发全，靠此处兜底而非靠计数自减。
      if (this.runningSubagentIds.size > 0) {
        this.runningSubagentIds.clear();
        this.broadcastSubagentParallel();
      }
      // 收尾兜底：残留的思考必须在本回合内落块。
      //
      // drain() 只是把 StreamBuffer 的缓冲吐给 applyEvent，而 thinking_delta 在 applyEvent
      // 里只累积进 thinkingAccum、不落块——落块靠的是「下一个内容流事件」触发 settle。
      // 于是当本回合最后一批事件就是思考时（模型只吐思考就结束、流在思考中途断开、
      // 生成器早退没发 turn_done/aborted），accum 会滞留到下一轮：下一轮首个 text 事件
      // 才 settle，那一刻转录区末块已经是新一轮的 user 消息，思考块因此落在新输入之后。
      // 用户看到的现象就是上一轮的思考泄漏到这一轮、输出顺序错乱。
      //
      // 放在 drain() 之后：drain 会把缓冲里最后那截 thinking_delta 也喂进 accum，
      // 顺序反了就会漏掉那一截。
      if (settleThinking(this.transcript, this.thinkingAccum)) {
        this.thinkingAccum = '';
        this.activity.setThinking(false);
      }
      this.controller = null;
      // steer 兜底：run 结束（end_turn/出错）而循环没走到 step 边界时，activeSteer 里
      // 的插话不会被消费——倒回队列头部按正常队列机制续发，用户的话不丢不错位。
      if (this.activeSteer.length > 0) {
        this.updateQueue([...this.activeSteer.splice(0), ...this.queue]);
        this.push({ kind: 'note', text: '插话没赶上本轮（回合已结束），已转回队列', boundary: true });
      }
      this.busy = false;
      this.activity.setBusy(false);
      this.activity.setTip('');
      this.syncStatus();
      this.persist();
      // 会话标题 AI 生成：首轮回答后触发一次，fire-and-forget 不阻塞收尾
      this.maybeGenerateTitle();
      this.tui.requestRender();
      // 队列续发：回合收尾后自动发下一条。
      // 队列里可能混着排队的斜杠命令（busyRoute 判为 queue 的那些），
      // 统一走 drainQueue 分流，否则命令会被当成普通消息发给模型。
      await this.finishTurn();
    }
  }

  // ---------------------------------------------------------------- 事件应用

  /** AgentEvent → 转录区变更。 */
  private applyEvent(ev: AgentEvent): void {
    if (ev.type === 'thinking_start') {
      this.activity.setThinking(true);
      this.tui.requestRender();
      return;
    }
    if (ev.type === 'thinking_delta') {
      this.thinkingAccum += ev.text;
      this.activity.addOutputChars(ev.text.length);
      // preview 只传尾部窗口，而非全量 accum：Text 组件 setText 后会重新折行整个串，
      // 若 accum 随每 chunk 线性增长，累计重折成本是 O(N²)——长思考（几百 chunk）下这是
      // 卡顿与内存尖峰的同源压力。preview 只需尾部 N 行，传尾部即可，让 Text 始终处理有界串。
      // accum 本身仍全量保留（回合结束落成 thinking 定稿块、进 compaction 都需要完整文本）。
      this.activity.setThinking(true, this.previewTail(this.thinkingAccum));
      this.tui.requestRender();
      return;
    }
    // 内容流事件到来 = 思考段结束：已累积的思考落成定稿块，保证 thinking 块永远排在
    // 同一段正文之前。usage 例外——它是状态数字不是内容流，回合尾部才发，让它切断思考段
    // 会把一段完整思考劈成前后两块（顺序看着还对，但块数与内容边界都错了）。
    if (ev.type === 'usage') {
      this.baseTokens = ev.totalTokens;
      if (ev.measuredLength !== undefined) this.measuredLen = ev.measuredLength;
      if (ev.outputTokens !== undefined) this.activity.addOutputTokens(ev.outputTokens);
      this.status.setState({ usedTokens: this.baseTokens });
      this.tui.requestRender();
      return;
    }
    this.activity.setThinking(false);
    if (settleThinking(this.transcript, this.thinkingAccum)) this.thinkingAccum = '';
    if (ev.type === 'thinking_end') {
      this.tui.requestRender();
      return;
    }

    // 表格扣留的放行点：任何非正文事件都是文本流边界，扣留内容先落地再处理事件。
    if (ev.type !== 'text' && this.tableHold.active) {
      const rest = this.tableHold.flush();
      if (rest !== '') appendText(this.transcript, rest);
    }
    switch (ev.type) {
      case 'attempt_start':
        // 本次模型响应的起点：记录转录区块数作为边界。内部标记，无可见内容、不重绘。
        this.attemptStartIndex = this.transcript.size();
        this.activity.endToolActivity();
        // 回合中落盘：此刻上一批 tool_result 已全部进 history，烧下一次模型请求前存盘
        this.persistProgress();
        break;
      case 'output_blocked': {
        // PreOutput 拦截：撤回本次尝试已上屏的全部产出（thinking + 正文），
        // 否则违规正文留在屏幕上、拦截提示反而排在它之后。再提示重出。
        this.transcript.retractFrom(this.attemptStartIndex);
        this.transcript.push({ kind: 'note', text: ev.message, boundary: true });
        this.tui.requestRender();
        break;
      }
      case 'text': {
        this.activity.addOutputChars(ev.text.length);
        // 经表格扣留层：疑似 pipe-table 起点之后的内容扣到表格结束再落地，
        // 消除流式表格逐行重排列宽的闪跳（详见 chat/tableHoldback.ts）。
        const visible = this.tableHold.feed(ev.text);
        if (visible !== '') appendText(this.transcript, visible);
        break;
      }
      case 'tool_forming': {
        this.activity.noteToolActivity();
        // 模型开始流式吐参数就挂卡（成形中），不等参数 JSON 完整——填掉参数流的等待空窗。
        this.transcript.push({
          kind: 'tool',
          id: ev.id,
          name: ev.name,
          input: {},
          status: 'running',
          startedAt: Date.now(),
          forming: true,
          partialArgs: '',
        });
        break;
      }
      case 'tool_args_delta': {
        this.activity.noteToolActivity();
        this.transcript.updateLastWhere(
          (it) => it.kind === 'tool' && it.id === ev.id,
          (it) => {
            const t = it as Extract<DisplayItem, { kind: 'tool' }>;
            return { ...t, partialArgs: (t.partialArgs ?? '') + ev.partialJson };
          },
        );
        break;
      }
      case 'tool_start': {
        this.activity.noteToolActivity(ev.name);
        // 成形卡转正：tool_forming 挂的卡就地填实参数、清 forming 态。
        // id 匹配不上时（OpenAI 首帧缺 id 的 synthetic id）按同名成形卡兜底。
        const reconciled = this.transcript.updateLastWhere(
          (it) => it.kind === 'tool' && it.forming === true && (it.id === ev.id || it.name === ev.name),
          (it) => ({ ...(it as Extract<DisplayItem, { kind: 'tool' }>), input: ev.input, forming: undefined, partialArgs: undefined }),
        );
        if (reconciled) break;
        const toolItem: Extract<DisplayItem, { kind: 'tool' }> = {
          kind: 'tool',
          id: ev.id,
          name: ev.name,
          input: ev.input,
          status: 'running',
          startedAt: Date.now(),
        };
        // spawn_agent：把角色名和任务简述写进条目，卡片可直接显示
        if (ev.name === 'spawn_agent') {
          const inp = ev.input as Record<string, unknown> | null;
          if (inp !== null) {
            // 模型省略 subagent_type 时默认 'general'（与 spawnAgent 工具实现同款默认），
            // 否则卡片没有类型标识，用户分不清 explore/general。
            const st = typeof inp.subagent_type === 'string' ? inp.subagent_type : 'general';
            const desc = typeof inp.description === 'string' ? inp.description : undefined;
            if (st !== undefined || desc !== undefined) {
              toolItem.subagentType = st;
              toolItem.description = desc;
            }
          }
        }
        this.transcript.push(toolItem);
        break;
      }
      case 'tool_end':
        this.activity.endToolActivity();
        this.transcript.updateLastWhere(
          (it) => it.kind === 'tool' && it.id === ev.id,
          (it) => {
            const toolItem = it as Extract<DisplayItem, { kind: 'tool' }>;
            const result = ev.result ?? '';
            const cachedPath = offloadIfNeeded(toolItem.name, result);
            // read_media 等回传的图片保留在条目上：转录区渲染缩略图、点击进预览
            // （与 user 贴图同一套机制）。base64 已被 offloadMedia 换成 stepref 附件
            // 指针，先还原成真 base64 再挂（UI 渲染层不认指针，2026-09-28 真机
            // 截图里那行「[图片无法渲染：image/png]」就是这条）；历史回放不带
            // （快照无 base64），老会话不受影响。
            const imageCount = ev.images?.length ?? 0;
            const uiImages =
              imageCount > 0
                ? rehydrateToolImages(ev.images, this.deps.store.attachments, this.session.cwd)
                : undefined;
            const nextItem: Extract<DisplayItem, { kind: 'tool' }> = {
              ...toolItem,
              status: ev.isError ? 'error' : 'ok',
              result: cachedPath !== undefined ? undefined : result,
              resultFile: cachedPath,
              resultSize: result.length,
              ...(uiImages !== undefined ? { images: uiImages } : {}),
            };
            // loop 执行轨迹落盘：崩溃后 resume 靠 tool.settle 重建「崩前最后执行到哪几个
            // 工具」。此前 wire 只落消息完成类事件，半截回合的痕迹全在内存 transcript 里，
            // 进程一死就没了（2026-09-28 实测：dynamic_workflow 长任务闪退后，wire 里
            // 469 条事件 tool 轨迹为 0）。对齐 dsh-TUI「session log 是唯一真相源」原则：
            // 执行轨迹而非只终态消息必须可重放。
            const startedAt = toolItem.startedAt;
            this.appendWire({
              type: 'tool.settle',
              ts: new Date().toISOString(),
              id: ev.id,
              name: toolItem.name,
              isError: ev.isError,
              resultBytes: result.length,
              ...(startedAt !== undefined ? { durationMs: Math.max(0, Date.now() - startedAt) } : {}),
              ...(cachedPath !== undefined ? { resultFile: cachedPath } : {}),
            });
            return nextItem;
          },
        );
        // todo_list 工具改的是 this.todos，面板要跟着刷；其它工具走这一路开销是两次赋值
        this.chrome.setTodos(this.todos.items);
        // 回合中落盘：工具结算一个存一个。assistant 的 tool_use 消息此时已在 history
        // （result 消息要等本批收齐才进），崩溃留下悬空 tool_use 由 resume 的
        // closeDanglingToolUse 合成错误结果闭合，是已有且测试过的路径。
        this.persistProgress();
        break;
      case 'retry':
      case 'notice':
        this.transcript.push({ kind: 'note', text: ev.message, boundary: true });
        break;
      case 'thinking_downgrade':
        this.transcript.push({ kind: 'note', text: `思考预算耗尽，已自动降到 ${ev.toLevel} 档`, boundary: true });
        break;
      case 'thinking_loop':
        this.transcript.push({ kind: 'note', text: '检测到思考流循环，已注入提示重试', boundary: true });
        break;
      case 'thinking_recover':
        this.transcript.push({ kind: 'note', text: '模型只输出了思考，正基于前序分析直接作答', boundary: true });
        break;
      case 'aborted':
        // 成形中的工具卡等不到 tool_start 了（参数没吐完就断了），逐个收尾为已中断，
        // 否则永远停在 running 态。
        while (
          this.transcript.updateLastWhere(
            (it) => it.kind === 'tool' && it.forming === true,
            (it) => ({
              ...(it as Extract<DisplayItem, { kind: 'tool' }>),
              status: 'error' as const,
              forming: undefined,
              partialArgs: undefined,
              result: '参数流式期间被中断',
            }),
          )
        ) {
          // updateLastWhere 每次只收尾最后一个匹配项，循环到没有成形卡为止
        }
        // steer 残留倒进队列头部：中断后按队列机制续发，用户留言不凭空消失
        if (this.steers.length > 0) this.updateQueue([...this.steers.splice(0), ...this.queue]);
        // 去重：连续 abort 只推一条通知（末尾已存在 abort 通知则跳过），避免队列消耗过程中
        // 每条消息触发一次通知形成瀑布（实测 61 条队列 → 61 条通知刷屏）。
        // 队列剩余数由状态栏 queue:N 实时反映，转录区只需提示「发生了中断」，不须逐条计数。
        const last = this.transcript.items().at(-1);
        const isDuplicateAbort = last !== undefined && last.kind === 'note' && last.text.startsWith('已中断');
        if (!isDuplicateAbort) {
          this.transcript.push({
            kind: 'note',
            text: this.queueLen > 0 ? `已中断，队列中 ${this.queueLen} 条将继续发送` : '已中断',
            boundary: true,
          });
        }
        break;
      case 'error':
        this.transcript.push({ kind: 'error', text: ev.message });
        break;
      case 'continuation':
        // 续接文本先存下来，回合收尾时按「队列优先于续接」的顺序派发（见 drainQueue）
        this.continuation = ev.inject;
        break;
      case 'turn_done':
        break;
      default:
        break;
    }
    this.tui.requestRender();
  }

  /** 测试用：暴露组件树根（FakeTerminal 下断言渲染输出）。 */
  rootComponents(): Component[] {
    return [this.transcript, this.activity, this.editor, this.status];
  }

  /**
   * Ctrl+G：拉起外部编辑器编辑当前输入框内容。
   *
   * 流程：
   * 1. 把当前输入框文本写入临时文件
   * 2. this.tui.stop() 恢复终端
   * 3. spawnSync 启动编辑器（阻塞等待退出）
   * 4. 读回文件内容，setText 回输入框
   * 5. this.tui.start() 重新进入 raw mode
   * 6. 清理临时文件
   *
   * 编辑器选择优先级：$VISUAL > $EDITOR > 平台 fallback
   * GUI 编辑器需要 --wait 标志才能阻塞；终端类编辑器天然阻塞。
   *
   * 返回 true 表示已消费（编辑器成功启动并回读）；false 表示无法启动。
   */
  openExternalEditor(): boolean {
    const text = this.editor.getText();
    const tmpFile = join(tmpdir(), `step-code-prompt-${Date.now()}.md`);
    try {
      writeFileSync(tmpFile, text, 'utf8');
    } catch {
      return false;
    }

    // 选编辑器：$VISUAL 优先（Unix 惯例），其次 $EDITOR，最后平台 fallback
    const editor = process.env['VISUAL'] ?? process.env['EDITOR'] ?? null;
    let cmd: string;
    let args: string[];
    if (editor !== null && editor.trim() !== '') {
      // 用户配置的编辑器，直接信任（支持复合命令如 "code --wait"）
      const parts = this.parseEditorCommand(editor, tmpFile);
      cmd = parts.cmd;
      args = parts.args;
    } else {
      // 平台 fallback：Windows 优先 code --wait（如果有 VS Code），其次 notepad
      // macOS/Linux 优先 vi（一定能找到）
      if (process.platform === 'win32') {
        const codePath = this.findVSCode();
        if (codePath !== null) {
          cmd = codePath;
          args = ['--wait', tmpFile];
        } else {
          cmd = 'notepad';
          args = [tmpFile];
        }
      } else {
        cmd = process.env['TERM'] !== undefined ? 'vi' : 'vi';
        args = [tmpFile];
      }
    }

    // 停止 TUI：恢复终端到正常模式，否则编辑器的 UI 会画在 pi-tui 的 raw mode 上面
    this.tui.stop();
    try {
      const result = spawnSync(cmd, args, {
        stdio: 'inherit', // 编辑器直接用 stdin/stdout/stderr
        windowsHide: false, // Windows 上 notepad 需要可见窗口
      });
      if (result.status !== 0 && result.error === undefined) {
        // 编辑器非零退出（如 notepad 用户点了取消/关闭）——这不算失败，读回可能的内容
      }
    } finally {
      // 无论成功失败都要重启 TUI
      this.tui.start();
    }

    // 标题夺回：编辑器是 spawnSync + stdio inherit，直接吃这个 tty。vi 之类会自己写
    // OSC 0 设标题，GUI 编辑器改不动标题但 tui.stop() 那个窗口里 shell 也可能趁虚
    // 设一下。刚跑完这几百毫秒标题归属说不准，强制重宣告一次。用 reassert 而非 set
    // 是为了绕过「内容没变就不写」的去重——这条路径标题确实被抢过。
    this.termTitle.reassert();

    // 读回文件内容
    try {
      if (existsSync(tmpFile)) {
        const newText = readFileSync(tmpFile, 'utf8');
        this.editor.setText(newText);
      }
    } catch {
      // 读回失败不阻塞——用户的原始输入还在输入框里
    } finally {
      // 清理临时文件
      try {
        if (existsSync(tmpFile)) unlinkSync(tmpFile);
      } catch {
        // 清理失败不阻塞
      }
    }

    this.tui.requestRender();
    return true;
  }

  /**
   * 解析 $EDITOR 环境变量。
   * 支持简单命令（"vim"）和带参数命令（"code --wait"）。
   * 将文件路径追加为最后一个参数。
   */
  private parseEditorCommand(editor: string, filePath: string): { cmd: string; args: string[] } {
    const trimmed = editor.trim();
    if (trimmed === '') return { cmd: 'vi', args: [filePath] };
    // 简单处理：按空格分割，第一个是命令，剩下是参数
    const parts = trimmed.split(/\s+/);
    const cmd = parts[0]!;
    const args = [...parts.slice(1), filePath];
    return { cmd, args };
  }

  /**
   * 查找 VS Code 路径（Windows 上 `code` 不在 PATH 里时需要补全路径）。
   * 检查 VS Code 的标准安装位置。
   */
  private findVSCode(): string | null {
    if (process.platform !== 'win32') return null;
    const candidates = [
      join(homedir(), 'AppData', 'Local', 'Programs', 'Microsoft VS Code', 'bin', 'code.cmd'),
      'code', // 也许在 PATH 里
    ];
    for (const c of candidates) {
      try {
        // 用 where 命令检查 code 是否可用
        const result = spawnSync('where', [c], { stdio: 'ignore' });
        if (result.status === 0) return c;
      } catch {
        // ignore
      }
    }
    return null;
  }
}

/**
 * 判定路径是否为目录（决定 Windows 下走 cmd start 还是 Shell COM）。
 * 不存在或不可 stat 一律按文件处理：交给 start 时其内部会再解析，
 * 假目录不会误触 COM 路径（COM 对不存在路径同样报错，二者失败等价）。
 */
function isDirectoryPath(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 解析 `/usage` 的参数。
 *
 * bucket 取单字符短参（-d/-w/-m）为主，同时收全拼与 --day 式长参：
 * 短参是给「每天敲一次」的快手用法，长参留给写进脚本或记不清短参的时刻。
 * 纯数字 token 是回看的桶数（`/usage -m 6` 看 6 个月），缺省取各粒度
 * 默认值（日 14 / 周 8 / 月 2）。
 *
 * --all 仍保留原语义（按模型汇总本目录全部会话），但指定了 bucket 时
 * 范围自动就是全部会话——单会话跨不过时间分桶，按会话出时间表没有意义。
 */
function parseUsageArgs(args: string): { all: boolean; bucket?: UsageTimeBucket; limit?: number } {
  const tokens = args.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const all = tokens.includes('--all');
  const BUCKET_ALIASES: Readonly<Record<string, UsageTimeBucket>> = {
    '-d': 'day',
    '--day': 'day',
    day: 'day',
    '-w': 'week',
    '--week': 'week',
    week: 'week',
    '-m': 'month',
    '--month': 'month',
    month: 'month',
  };
  let bucket: UsageTimeBucket | undefined;
  let limit: number | undefined;
  for (const tok of tokens) {
    const b = BUCKET_ALIASES[tok];
    if (b !== undefined) {
      bucket = b;
      continue;
    }
    const n = Number(tok);
    // 正整数才当回看量；上限 365 天，防手滑把上限打上天后渲染几百行
    if (Number.isInteger(n) && n > 0) limit = Math.min(n, 365);
  }
  if (bucket !== undefined) return { all: true, bucket, limit };
  return { all, limit: undefined };
}

export { c as piColors };
