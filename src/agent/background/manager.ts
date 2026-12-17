import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { notifyDedupKey } from '../wirelog.js';
import { notificationIdFor } from './notify.js';
import { createMonitorBatcher, MONITOR_FLUSH_MS } from './monitorBatcher.js';
import { OutputFrameFilter, type OutputSnapshot } from '../../tools/bashOutput.js';

/** 后台任务状态。 */
export type TaskStatus = 'running' | 'completed' | 'failed' | 'killed';

/**
 * 对账恢复专属的终态：磁盘 running 但进程已不存在（任务随旧进程一起死掉）。
 * 不进 TaskStatus 联合、也不进内存任务列表：现有消费点（UI 样式表 `Record<TaskStatus, …>`、
 * 状态过滤）不该被一个只有 resume 路径才会产生的状态强制扩散。lost 任务只存在于
 * meta.json 与 reconcile 返回值里（展示层如何呈现 lost 由 UI 侧另行感知）。
 */
export type LostTask = Omit<BackgroundTask, 'status'> & { status: 'lost' };

/** 前台任务等待方的释放原因：用户主动转后台 / 前台超时自动转后台 / 任务到达终态。 */
export type ForegroundReleaseReason = 'detached' | 'timeout_detached' | 'terminal';

export interface BackgroundTask {
  id: string;
  command: string;
  status: TaskStatus;
  /** 退出码（完成后）。 */
  exitCode?: number;
  startedAt: string;
  endedAt?: string;
  /** 合并输出（stdout+stderr，尾部，内存只留一部分）。 */
  output: string;
  /** 任务类别：process=bash 进程（start/adopt）；subagent/workflow=后台 async 任务（startTask）。 */
  kind?: 'process' | 'subagent' | 'workflow';
  /** 子 agent 类型（general/explore 等），仅 kind=subagent 时有值。 */
  agentType?: string;
  /** 来源 agent id（子 agent 任务通知路由用，进 XML 信封的 agent_id 属性）。 */
  agentId?: string;
  /** 进程 pid（仅 process 类任务；resume 对账时用于存活判定）。 */
  pid?: number;
  /** 完整输出落盘路径（<tasksDir>/<id>/output.log；配置了 tasksDir 才有）。内存 output 只是非权威尾部。 */
  outputPath?: string;
  /** 落盘输出当前字节数（进 XML 信封的 bytes 属性）。 */
  outputBytes?: number;
  /** 落盘输出是否触发过滚动截断（超 maxOutputFileBytes 保护）。 */
  outputTruncated?: boolean;
  /** 历史总产出字节数（含被截断省略的；outputBytes 只是当前文件大小）。 */
  outputTotalBytes?: number;
  /**
   * 输出是否确定完整。三态，与 OutputSnapshot.outputComplete 同构：
   * true=执行侧发了完成帧；false=明确报中断；undefined=不知道（本地命令、未接入的路径）。
   * 不可折叠成两态，理由见 bashOutput.ts 的 OutputSnapshot 注释。
   */
  outputComplete?: boolean;
}

interface Internal extends BackgroundTask {
  proc?: ChildProcess;
  /** 后台超时定时器（armed 时存在，终态时清除）。 */
  timer?: NodeJS.Timeout;
  /** onSettle 是否已触发（同一任务只通知一次）。 */
  settled?: boolean;
  /** 进程是否已退出（区分 SIGTERM 宽限期内是否需补 SIGKILL）。 */
  exited?: boolean;
  /** 抑制终态通知（task_stop 亲手杀的任务不再发通知，防噪音）。 */
  suppressNotify?: boolean;
  /** 前台任务标志：registerForeground 登记时显式为 false，detach 转后台后翻 true；未设置视为后台。 */
  detached?: boolean;
  /** 前台等待方的释放信号：仅前台任务存在，detach 或终态时 resolve。 */
  foregroundRelease?: { promise: Promise<ForegroundReleaseReason>; resolve: (r: ForegroundReleaseReason) => void };
  /** 前台命令的部分输出取值器：前台期间输出由调用方收集，detach/终态时才读当前值。 */
  getPartialOutput?: () => string;
  /**
   * 前台命令的收集器快照取值器（可选）：比 getPartialOutput 多带输出完整性标记。
   * 未提供时完整性保持 undefined（不知道），不猜。
   */
  getPartialSnapshot?: () => Pick<OutputSnapshot, 'outputComplete'>;
  /** async 任务的终止钩子（无进程可杀时由 stop/超时调用，如中断子 agent 的 AbortController）。 */
  onStop?: () => void;
  /** 输出是否经 takeOver 流式落盘（区分进程类与 async 类：后者终态时一次性写入 output.log）。 */
  streamed?: boolean;
  /**
   * 流式监听任务（Monitor）：stdout 按行切分、200ms 窗口内合并为一批事件经 onStream 投递。
   * 与普通后台任务共用进程管理，差别只在输出消费方式——普通任务累积到 settle 时一次性发，
   * Monitor 运行中持续发多批。存活期由 timeout 或 persistent 决定。
   */
  monitor?: boolean;
  /** Monitor 的描述（显示在事件通知里）。 */
  monitorDescription?: string;
  /** Monitor 的行缓冲器与 flush 定时器（仅 monitor 任务存在）。 */
  batcher?: ReturnType<typeof createMonitorBatcher>;
  monitorTimer?: NodeJS.Timeout;
}

/** 一次待投递的 Monitor 流式事件（投递契约见 buildStreamMessage）。 */
export interface StreamEvent {
  taskId: string;
  body: string;
  description: string;
}

/** 后台任务管理器选项。 */
export interface BackgroundManagerOptions {
  /** 后台任务超时秒数：>0 时启动即武装，到期先 SIGTERM 后 SIGKILL；0/缺省 = 不限。 */
  taskTimeoutS?: number;
  /** 终态回调（完成/失败/被停），每个任务只触发一次。 */
  onSettle?: (t: BackgroundTask) => void;
  /**
   * 终态事件钩（事件日志 background.task_settle 落盘用）：在 settle 内、通知抑制判定之前触发，
   * 含被抑制通知的任务（task_stop 亲手杀的）——审计与重放要的是「到达终态」这个事实，与是否通知无关。
   */
  onSettleEvent?: (t: BackgroundTask) => void;
  /**
   * 流式监听事件（Monitor）：stdout 按行切分、200ms 窗口内合并后调用。
   * 与 onSettle 的区别：onSettle 终态一次性，这个运行中持续多批。
   * 不设则 Monitor 退化为普通后台任务（输出照常累积，但不推事件），
   * 用于不支持流式通道的宿主（-p 模式等）。
   */
  onStream?: (taskId: string, text: string, description: string) => void;
  /** 流式事件投递闸门：返回 false 时该批不入待投递队列（仍在磁盘累积，task_output 可查）。 */
  onStreamFilter?: (taskId: string, text: string, description: string) => boolean;
  /**
   * 任务持久化目录（<sessionDir>.tasks）：配置后每个任务落盘 <tasksDir>/<id>/meta.json +
   * output.log，内存态降级为非权威。缺省 = 纯内存（进程退出任务全丢，resume 无法对账）。
   */
  tasksDir?: string;
  /**
   * output.log 磁盘上限（字节）：超过即滚动截断、保留尾部一半。缺省 32 MB。
   * 内存截断防 RAM，磁盘截断防磁盘写满——2026-08-10 事故：失控 python REPL 死循环
   * 3 天写 287 GB 把 C 盘归零、pagefile 无法扩展致 V8 FatalOOM。测试可注入小值。
   */
  maxOutputFileBytes?: number;
  /**
   * resume 对账发现 lost 任务时同步调用（reconcile 是同步方法，回调须同步返回，不得 await）。
   */
  onLost?: (lost: LostTask) => void;
  /**
   * 进程终止实现（缺省 terminateProcTree）。存在只为可测：超时路径是「先 SIGTERM，
   * 宽限期后补 SIGKILL」，而中间夹着 settle() 把 task.proc 清空，句柄必须提前捞进闭包
   * 才不会让进程变孤儿。没有这个缝，这条时序只能靠读源码保证。
   */
  killProc?: (proc: ChildProcess | undefined, signal: NodeJS.Signals) => void;
}

const MAX_OUTPUT_BYTES = 64 * 1024; // 内存只留 64KB 尾部
/**
 * Monitor 流式事件待投递队列的字符预算。
 *
 * 为什么按字符而不按批次数：队列的最终去向是模型上下文，而上下文是按字符计费的。
 * 200 批 × 3000 字符 = 600KB，一次 step 边界注入就能把上下文打爆——批次数是间接指标，
 * 字符数才是真正要守住的东西。32KB ≈ 10 批，够模型看清「这段时间发生了什么」，
 * 又不至于挤掉它自己的推理空间。
 *
 * 为什么要有上限：step 边界是唯一的消费点。模型正在跑一个 5 分钟的工具调用时，
 * 200ms 一批的 monitor 无人 drain，会一直堆到工具返回——那一刻全部灌进上下文。
 * 更常见的是用户起了 monitor 然后不发新指令，事件无人消费，队列无限生长。
 *
 * 满时丢最旧的一批：监控语境下「最近发生了什么」比「最早发生了什么」有价值，
 * 且每批只是 3000 字符内的摘要，全文仍在磁盘 output.log，task_output 随时可查。
 */
const STREAM_QUEUE_MAX_CHARS = 32 * 1024;
/** output.log 磁盘上限缺省值（32 MB）。 */
const DEFAULT_MAX_OUTPUT_FILE_BYTES = 32 * 1024 * 1024;
/** SIGTERM 后的宽限期（ms），未退出再 SIGKILL 强杀。 */
const KILL_GRACE_MS = 2000;
/**
 * 进程退出后 stdio 排空窗口的双闸阈值（ms）。
 *
 * 为什么需要：Node 的 `close` 要等 stdout/stderr 管道**全部写端**关闭才触发，孙进程继承
 * 了写端时 `close` 与流的 `end` 都可能永不触发，「等 end 齐了再结算」会永久挂起。
 * 为什么是双闸而不是单个固定延时：孙进程可能在退出后还在往管道里写（`cmd &`、ssh 起远端
 * 进程），固定延时会在输出还没排空时就切掉。空闲闸让「仍在出输出」的命令排空完，
 * 硬上限防「输出一直不停」把窗口拖无限长。
 *
 * 空闲闸取 1000ms 而不是更短的值，理由是实测的到达间隔分布加上全负载下的调度抖动。孙进程继承管道写端后，
 * 每次 echo 都要等 Node 端读走管道才返回，于是输出节奏被管道吞吐压慢：同一组 6 行输出，
 * 直接跑子 shell 约 85ms 全部产出，经管道降到约 185ms 一行（首两行仍挤在 2ms 内）。
 * 间隔中位数 ~185ms，若阈值取 250ms 只留 26% 余量，一次调度抖动就越界被判为已排空，
 * 表现为「孙进程还在写，任务却已结算并把尾部输出丢掉」。500ms 对 185ms 有 2.7 倍余量，
 * 但 2026-10-28 全量测试里仍出现一次间隔被拖过 500ms，导致 6 个 tick 只收 1 个。
 * 1000ms 把余量提到 5.4 倍，覆盖 CI 与全量测试的调度抖动；代价只是真正空闲的命令多等 500ms，
 * 而这类命令的输出早已停止，多等的代价可忽略。
 */
const DRAIN_IDLE_MS = 1_000;
// 高负载下子进程与定时器都可能被调度延后；2s 实测会截掉本来不到 1s 的逻辑输出。
// 5s 仍是有界硬上限，同时给 CI/全量测试的调度抖动留出余量。
const DRAIN_MAX_MS = 5_000;

/** 排空阈值对外暴露，供 bash.ts 前台路径复用：两条路径必须用同一组值，否则同一命令在转后台前后截断行为不一致。 */
export { DRAIN_IDLE_MS, DRAIN_MAX_MS };

/**
 * 往待投递队列里加一批事件，超预算时从队首丢最旧的一批。
 *
 * 抽成纯函数是为了可测：内联在 flushMonitor 里时，那段 while 循环只能靠真机灌 8 分钟
 * 才碰得到一次，等于没有测试。预算按字符而不是批次数，理由见 STREAM_QUEUE_MAX_CHARS。
 *
 * 返回同一数组的引用（原地修改），调用方直接持有即可。
 */
export function enqueueStreamEvent(
  queue: StreamEvent[],
  event: StreamEvent,
  maxChars: number,
): StreamEvent[] {
  queue.push(event);
  let chars = 0;
  for (const ev of queue) chars += ev.body.length;
  while (queue.length > 1 && chars > maxChars) {
    const dropped = queue.shift();
    if (dropped !== undefined) chars -= dropped.body.length;
  }
  return queue;
}

/** 起流式监听任务时的选项（Monitor 专用）。 */
export interface MonitorStartOpts {
  monitor?: boolean;
  /** 显示在事件通知里的描述。 */
  monitorDescription?: string;
  /**
   * 监听超时（秒）。<=0 或省略 = 不武装，活到命令退出或 task_stop。
   * 普通后台任务不走这里（用全局 taskTimeoutS），只有 monitor 显式给。
   */
  timeoutS?: number;
}

/**
 * 进程退出后的 stdio 排空窗口。
 *
 * 背景：Node 的 `close` 事件要等 stdout/stderr 管道**全部写端**关闭才触发。命令用 `&` 起了
 * 常驻进程、或 ssh 起的远端进程持有 channel 时，孙进程继承了管道写端，`close` 与流的
 * `end` 都可能永不触发。所以「等 end/close 齐了再结算」会永久挂起，必须给排空一个有界窗口。
 *
 * 双闸语义：退出后给一段有界窗口，空闲判为已排空、到硬上限无条件收。
 * 这个形状与多家同类实现的共同选择一致（退出后空闲阈值 + 硬上限双闸），不是本项目独创。
 * - **空闲闸**：距上次收到数据超过 `idleMs` 判为已排空，触发 giveUp；每次 `poke()` 重武装。
 *   仍在出输出的命令不会被提前切掉。
 * - **硬上限**：`maxMs` 到点无条件触发 giveUp，不可重武装。防「输出一直不停」把窗口拖无限长。
 *
 * 两个定时器都 `unref`：非交互模式下遗留定时器不应挂住 node 进程。
 * 窗口只在 `open()` 之后生效；`poke()` 在未 open 时是空操作（前台阶段的 data 不该续命）。
 */
export function createDrainWindow(opts: {
  idleMs: number;
  maxMs: number;
  onGiveUp: () => void;
}): { open: () => void; poke: () => void; clear: () => void } {
  let idleTimer: NodeJS.Timeout | undefined;
  let maxTimer: NodeJS.Timeout | undefined;
  let open = false;
  const giveUp = (): void => {
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    if (maxTimer !== undefined) clearTimeout(maxTimer);
    idleTimer = maxTimer = undefined;
    open = false;
    opts.onGiveUp();
  };
  return {
    open: () => {
      if (open) return;
      open = true;
      idleTimer = setTimeout(giveUp, opts.idleMs);
      idleTimer.unref?.();
      maxTimer = setTimeout(giveUp, opts.maxMs);
      maxTimer.unref?.();
    },
    poke: () => {
      // 只续空闲闸，不续硬上限：输出一直来时要能在 maxMs 收住
      if (!open || idleTimer === undefined) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(giveUp, opts.idleMs);
      idleTimer.unref?.();
    },
    clear: () => {
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      if (maxTimer !== undefined) clearTimeout(maxTimer);
      idleTimer = maxTimer = undefined;
      open = false;
    },
  };
}

/**
 * 终止进程及其整棵子树（best-effort，不抛错）。
 * Windows：taskkill /T 杀整棵树——单 kill 只杀 Git Bash 包装层，python/node 孙进程会变孤儿
 * 继续跑（2026-08-10 事故：任务标 killed 后孙进程又写了 24 GB）。
 * POSIX：杀进程组（依赖 spawn 时 detached:true 建立独立组），失败回退单 pid。
 */
export function terminateProcTree(proc: ChildProcess | undefined, signal: NodeJS.Signals = 'SIGTERM'): void {
  if (proc === undefined || proc.pid === undefined) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).unref();
    } catch {
      // best-effort
    }
    return;
  }
  try {
    process.kill(-proc.pid, signal);
  } catch {
    try {
      proc.kill(signal);
    } catch {
      // best-effort
    }
  }
}
let counter = 0;

function nextId(): string {
  counter += 1;
  return `t${Date.now().toString(36)}-${counter}`;
}

/**
 * 后台任务管理器（最小面设计）：
 * 启动即返回 task_id 不阻塞；记录状态与输出尾部；终态后可供 task_list/task_output/task_stop 查询。
 * 终态一方面经 onSettle 回调上报（TUI 提示 / -p 收集），一方面入待投递队列，
 * 由 runAgent 在回合边界 drain 注入会话（或组合根兜底投递），模型无需轮询。
 */
export class BackgroundManager {
  private readonly tasks = new Map<string, Internal>();
  private readonly options: BackgroundManagerOptions;
  /** 已终态、待投递给会话的任务（runAgent 回合边界 drain 注入；抑制通知的任务不入队）。 */
  private readonly pendingSettled: BackgroundTask[] = [];
  /** Monitor 流式事件待投递队列：由 runAgent 的 step 边界 drain（priority:"next" 语义）。 */
  private readonly pendingStream: StreamEvent[] = [];
  /** 等待任务终态的 resolve 回调（waitFor 用，settle 时唤醒）。 */
  private readonly waiters = new Map<string, (task: BackgroundTask) => void>();
  /**
   * 已整体关停：此后 flush 一律不再产出事件。
   * 单靠置空 onStreamFilter 不够——filter 为 undefined 的语义是「不过滤」，也就是照常入队，
   * 所以 kill 触发的 onExit 强制 flush 仍会往 queue 里塞一条，跨会话回灌。
   */
  private closed = false;

  constructor(private readonly maxRunning: number = 10, options: BackgroundManagerOptions = {}) {
    this.options = options;
  }

  // ---------- 任务持久化（meta.json + output.log；全部 best-effort，磁盘故障不影响任务生命周期） ----------

  private taskDir(task: Internal): string | undefined {
    const base = this.options.tasksDir;
    return base === undefined ? undefined : join(base, task.id);
  }

  /** 注册时初始化落盘：建任务目录、写 running 态 meta、登记 outputPath。 */
  private initPersistence(task: Internal): void {
    const dir = this.taskDir(task);
    if (dir === undefined) return;
    try {
      mkdirSync(dir, { recursive: true });
      task.outputPath = join(dir, 'output.log');
      task.outputBytes = Buffer.byteLength(task.output, 'utf8');
      task.outputTotalBytes = task.outputBytes;
      if (task.output !== '') appendFileSync(task.outputPath, task.output, 'utf8');
      this.persistMeta(task);
    } catch {
      // 持久化失败不阻断任务启动
    }
  }

  /** 写 meta.json（覆盖写，内容小无需原子换名；终态写是最后一次）。suppressNotify 一并落盘：
   *  被抑制的终态任务（task_stop 亲手杀的）resume 对账时不参与补投。 */
  private persistMeta(task: Internal): void {
    const dir = this.taskDir(task);
    if (dir === undefined) return;
    try {
      mkdirSync(dir, { recursive: true });
      const meta = { ...this.toPublic(task), suppressNotify: task.suppressNotify === true || undefined };
      writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');
    } catch {
      // best-effort
    }
  }

  /** 追加输出到 output.log 并累计字节数（内存 output 仍只留尾部；磁盘留权威尾部，超上限滚动截断）。 */
  private persistOutputChunk(task: Internal, chunk: string): void {
    if (task.outputPath === undefined) return;
    try {
      const max = this.options.maxOutputFileBytes ?? DEFAULT_MAX_OUTPUT_FILE_BYTES;
      const keep = Math.max(1, Math.floor(max / 2));
      let buf: Buffer = Buffer.from(chunk, 'utf8');
      task.outputTotalBytes = (task.outputTotalBytes ?? task.outputBytes ?? 0) + buf.length;
      // 单 chunk 就可能超保留量（pipe data chunk 可达 64KB）：自身先截尾，否则追加后必然又超限
      if (buf.length > keep) {
        buf = buf.subarray(buf.length - keep);
        task.outputTruncated = true;
        const note = Buffer.from(
          `\n[... step-code 滚动截断：单批输出超保留量，仅留尾部 ${keep} 字节 ...]\n`,
          'utf8',
        );
        buf = Buffer.concat([note, buf]);
      }
      if ((task.outputBytes ?? 0) + buf.length > max) {
        // 滚动截断：保留尾部一半，头部留截断标记行（含省略量与总产出，打开文件即可见）
        let existing: Buffer = Buffer.alloc(0);
        try {
          existing = readFileSync(task.outputPath);
        } catch {
          // 读失败按空处理
        }
        const tail = existing.subarray(Math.max(0, existing.length - keep));
        const marker =
          `\n[... step-code 滚动截断：已省略前 ${(task.outputTotalBytes ?? 0) - tail.length} 字节` +
          `（总产出 ${task.outputTotalBytes} 字节）。单任务 output.log 上限 ${max} 字节，` +
          `防失控进程写满磁盘；需完整输出请让命令自行重定向到文件 ...]\n`;
        writeFileSync(task.outputPath, Buffer.concat([Buffer.from(marker, 'utf8'), tail]));
        task.outputTruncated = true;
        task.outputBytes = Buffer.byteLength(marker, 'utf8') + tail.length;
      }
      appendFileSync(task.outputPath, buf);
      task.outputBytes = (task.outputBytes ?? 0) + buf.length;
    } catch {
      // best-effort
    }
  }

  /** 读取磁盘上某任务 output.log 的尾部（resume 对账时回填内存非权威尾部）。 */
  private readOutputTail(outputPath: string): { output: string; outputBytes: number } {
    let fd: number | undefined;
    try {
      // 只读末尾固定窗口，避免 resume 时把每个大日志完整读进内存并阻塞事件循环。
      fd = openSync(outputPath, 'r');
      const size = fstatSync(fd).size;
      // 多读 4 字节用于补齐被窗口切开的 UTF-8 字符，仍有明确上限。
      const length = Math.min(size, MAX_OUTPUT_BYTES + 4);
      const buf = Buffer.alloc(length);
      if (length > 0) readSync(fd, buf, 0, length, size - length);
      let text = buf.toString('utf8');
      if (length < size) text = text.replace(/^\uFFFD+/, '');
      return {
        output: text.length > MAX_OUTPUT_BYTES ? text.slice(text.length - MAX_OUTPUT_BYTES) : text,
        outputBytes: size,
      };
    } catch {
      return { output: '', outputBytes: 0 };
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* best-effort */ }
      }
    }
  }

  activeCount(): number {
    let n = 0;
    for (const t of this.tasks.values()) if (t.status === 'running') n++;
    return n;
  }

  /** 启动前快速容量检查；登记入口仍会复查，覆盖检查后的并发竞争。 */
  hasCapacity(): boolean {
    return this.activeCount() < this.maxRunning;
  }

  /**
   * 起一个后台 async 任务（如后台子 agent）。立即返回 task id，完成/失败自动置终态。
   * run 可传 Promise 或任务工厂；工厂在并发名额预留成功后才调用，避免拒绝注册时先启动孤立任务。
   * opts.onStop 为终止钩子：async 任务无进程可杀，stop/超时经它传达终止（如中断子 agent）。
   * 不传则 task_stop 只能标记状态、无法真正中止执行中的任务。
   */
  startTask(
    label: string,
    run: Promise<{ output: string; ok: boolean }> | (() => Promise<{ output: string; ok: boolean }>),
    onDone?: (t: BackgroundTask) => void,
    meta?: { kind: 'subagent' | 'workflow'; agentType?: string },
    opts?: { onStop?: () => void },
  ): string {
    return this.registerAsyncTask(label, run, false, onDone, meta, opts);
  }

  /**
   * 登记一个前台运行的 async 任务（如前台子 agent），供用户主动转后台。
   * 与 startTask 的差异：detached=false（出现在 listForeground，不计入后台徽章）、
   * 终态通知被抑制（正常跑完由工具结果自身报告）、启动时不武装后台超时（detach 时才武装）。
   * opts.onStop 为终止钩子：async 任务无进程可杀，stop/超时经它传达终止（如中断子 agent）。
   * 超并发上限抛错（调用方据此退化为不支持后台的行为）。
   */
  startForegroundTask(
    label: string,
    run: Promise<{ output: string; ok: boolean }> | (() => Promise<{ output: string; ok: boolean }>),
    meta: { kind: 'subagent' | 'workflow'; agentType?: string },
    opts?: { onStop?: () => void },
  ): string {
    return this.registerAsyncTask(label, run, true, undefined, meta, opts);
  }

  /** startTask 与 startForegroundTask 的共用登记逻辑：foreground 区分前台/后台形态。 */
  private registerAsyncTask(
    label: string,
    run: Promise<{ output: string; ok: boolean }> | (() => Promise<{ output: string; ok: boolean }>),
    foreground: boolean,
    onDone?: (t: BackgroundTask) => void,
    meta?: { kind: 'subagent' | 'workflow'; agentType?: string },
    opts?: { onStop?: () => void },
  ): string {
    if (this.activeCount() >= this.maxRunning) {
      throw new Error(`后台任务已达上限（${this.maxRunning}），请先等待或停止部分任务。`);
    }
    const id = nextId();
    let foregroundRelease: Internal['foregroundRelease'];
    if (foreground) {
      let resolveRelease!: (r: ForegroundReleaseReason) => void;
      const promise = new Promise<ForegroundReleaseReason>((res) => {
        resolveRelease = res;
      });
      foregroundRelease = { promise, resolve: resolveRelease };
    }
    const task: Internal = {
      id,
      command: label,
      status: 'running',
      startedAt: new Date().toISOString(),
      output: '',
      kind: meta?.kind,
      agentType: meta?.agentType,
      detached: foreground ? false : undefined,
      suppressNotify: foreground ? true : undefined,
      foregroundRelease,
      onStop: opts?.onStop,
    };
    this.tasks.set(id, task);
    let promise: Promise<{ output: string; ok: boolean }>;
    try {
      // 工厂在名额登记后才调用：maxRunning 拒绝时不会先创建孤立子 agent。
      promise = typeof run === 'function' ? run() : run;
    } catch (e) {
      this.tasks.delete(id);
      throw e;
    }
    this.initPersistence(task);
    if (!foreground) this.armTimeout(task);
    void promise
      .then((r) => {
        // 已被超时/停止置终态时，迟到的 promise 结果不再覆盖
        if (task.status !== 'running') return;
        task.output = r.output;
        task.status = r.ok ? 'completed' : 'failed';
      })
      .catch((e) => {
        if (task.status !== 'running') return;
        task.output = `任务异常：${(e as Error).message}`;
        task.status = 'failed';
      })
      .finally(() => {
        if (task.endedAt === undefined) task.endedAt = new Date().toISOString();
        if (task.output.length > MAX_OUTPUT_BYTES) {
          task.output = task.output.slice(task.output.length - MAX_OUTPUT_BYTES);
        }
        this.settle(task);
        onDone?.(task);
      });
    return id;
  }

  /** 起一个后台进程。超并发上限抛错。返回 task id。 */
  start(
    command: string,
    shellCmd: string,
    shellArgs: string[],
    cwd: string,
    opts?: MonitorStartOpts,
  ): string {
    if (shellCmd === '') {
      throw new Error('无可用 shell 解释器，无法启动后台命令（Windows 上请安装 Git Bash 或设置 STEP_SHELL_PATH）。');
    }
    if (this.activeCount() >= this.maxRunning) {
      throw new Error(`后台任务已达上限（${this.maxRunning}），请先等待或停止部分任务。`);
    }
    const proc = spawn(shellCmd, shellArgs, {
      cwd,
      // stdin 接空设备立即 EOF：agent 没有向运行中任务喂 stdin 的通道，默认 pipe 永不关闭
      // 只会让读 stdin 的命令挂起或死循环（2026-08-10 事故诱因：python REPL 等不到 EOF）。
      stdio: ['ignore', 'pipe', 'pipe'],
      // POSIX 独立进程组：终止时 kill(-pid) 杀整组，防孙进程逃逸。
      // Windows 不需要 detached（杀树靠 taskkill /T），且要避免新 console 窗口问题。
      detached: process.platform !== 'win32',
    });
    return this.adopt(command, proc, '', opts);
  }

  /**
   * 收养一个已在运行的进程为后台任务（前台超时转后台用）。
   * initialOutput 为收养前已收集的部分输出；收养后输出继续追加、后台超时重新武装。
   */
  adopt(command: string, proc: ChildProcess, initialOutput: string, opts?: MonitorStartOpts): string {
    if (this.activeCount() >= this.maxRunning) {
      throw new Error(`后台任务已达上限（${this.maxRunning}），请先等待或停止部分任务。`);
    }
    const id = nextId();
    const task: Internal = {
      id,
      command,
      status: 'running',
      startedAt: new Date().toISOString(),
      kind: 'process',
      pid: proc.pid,
      output:
        initialOutput.length > MAX_OUTPUT_BYTES
          ? initialOutput.slice(initialOutput.length - MAX_OUTPUT_BYTES)
          : initialOutput,
      proc,
      monitor: opts?.monitor === true,
      monitorDescription: opts?.monitorDescription,
    };
    this.tasks.set(id, task);
    this.initPersistence(task);
    this.takeOver(task, proc);
    // Monitor 的超时由调用方经 timeoutS 显式给：它默认要活到会话结束（persistent），
    // 不能用后台任务默认超时去砍。persistent 场景 timeoutS<=0 = 不武装，靠 task_stop 收。
    const monS = opts?.monitor === true ? opts?.timeoutS : undefined;
    if (monS === undefined) this.armTimeout(task);
    else if (monS > 0) this.armTimeoutFor(task, monS);
    return id;
  }

  /**
   * 登记一个前台运行的进程（启动即登记，供用户主动转后台）。
   * 不接管输出监听、不武装后台超时：前台期间输出收集与计时归调用方，
   * detach 时才以 getPartialOutput() 当前值为起点接管。终态通知被抑制——
   * 正常跑完的前台命令由工具结果自身报告，不再走后台通知。
   * 超并发上限抛错（调用方据此退化为不支持后台的行为）。
   */
  registerForeground(
    command: string,
    proc: ChildProcess,
    getPartialOutput: () => string,
    getPartialSnapshot?: () => Pick<OutputSnapshot, 'outputComplete'>,
  ): string {
    if (this.activeCount() >= this.maxRunning) {
      throw new Error(`后台任务已达上限（${this.maxRunning}），请先等待或停止部分任务。`);
    }
    const id = nextId();
    let resolveRelease!: (r: ForegroundReleaseReason) => void;
    const promise = new Promise<ForegroundReleaseReason>((res) => {
      resolveRelease = res;
    });
    const task: Internal = {
      id,
      command,
      status: 'running',
      startedAt: new Date().toISOString(),
      kind: 'process',
      pid: proc.pid,
      output: '',
      proc,
      detached: false,
      suppressNotify: true,
      foregroundRelease: { promise, resolve: resolveRelease },
      getPartialOutput,
      getPartialSnapshot,
    };
    this.tasks.set(id, task);
    this.initPersistence(task);
    return id;
  }

  /**
   * 把前台任务转为后台：翻 detached 标志、解除通知抑制、以当前部分输出为起点接管
   * 进程监听（进程类任务）、武装后台超时、释放前台等待方。viaTimeout 标记来源
   * （用户主动 / 前台超时），供等待方措辞。任务不存在、已终态或不是前台任务时
   * 返回 false（no-op）。async 任务（子 agent 等）无进程可接管，跳过监听接管。
   */
  detach(id: string, viaTimeout: boolean = false): boolean {
    const task = this.tasks.get(id);
    if (task === undefined || task.status !== 'running') return false;
    const release = task.foregroundRelease;
    if (release === undefined) return false;
    task.detached = true;
    task.suppressNotify = false;
    const partial = task.getPartialOutput?.() ?? '';
    task.output =
      partial.length > MAX_OUTPUT_BYTES ? partial.slice(partial.length - MAX_OUTPUT_BYTES) : partial;
    // 前台期间未流式落盘的部分输出，detach 接管时一次性补写 output.log
    if (task.streamed !== true && task.output !== '') this.persistOutputChunk(task, task.output);
    task.foregroundRelease = undefined;
    if (task.proc !== undefined) this.takeOver(task, task.proc);
    this.armTimeout(task);
    release.resolve(viaTimeout ? 'timeout_detached' : 'detached');
    return true;
  }

  /**
   * 等待前台任务被转后台或到达终态。无释放信号（已转后台 / 已终态 / 任务不存在）
   * 时立即返回 'terminal'。
   */
  waitForegroundRelease(id: string): Promise<ForegroundReleaseReason> {
    const task = this.tasks.get(id);
    return task?.foregroundRelease?.promise ?? Promise.resolve('terminal');
  }

  /**
   * 前台命令结束（进程 close/error）时由调用方上报：静默置终态（前台任务抑制
   * 终态通知）并释放前台等待方。已转后台的任务由 takeOver 的监听负责终态，跳过。
   */
  settleForeground(id: string, exitCode: number | null, error?: string): void {
    const task = this.tasks.get(id);
    if (task === undefined || task.status !== 'running' || task.detached !== false) return;
    task.exited = true;
    const partial = task.getPartialOutput?.() ?? '';
    task.output =
      partial.length > MAX_OUTPUT_BYTES ? partial.slice(partial.length - MAX_OUTPUT_BYTES) : partial;
    if (error !== undefined) {
      task.status = 'failed';
      task.output += `\n[进程错误：${error}]`;
    } else {
      task.status = exitCode === 0 ? 'completed' : 'failed';
      task.exitCode = exitCode ?? undefined;
    }
    task.endedAt = new Date().toISOString();
    // 输出完整性：调用方给了快照取值器才拿得到，否则保持 undefined（不知道，不是不完整）
    const snap = task.getPartialSnapshot?.();
    if (snap?.outputComplete !== undefined) task.outputComplete = snap.outputComplete;
    this.settle(task);
  }

  /** 当前可转后台的前台任务（running 且未 detach），按启动时间倒序。 */
  listForeground(): BackgroundTask[] {
    return [...this.tasks.values()]
      .filter((t) => t.detached === false && t.status === 'running')
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .map((t) => this.toPublic(t));
  }

  /**
   * 宿主是否接了流式事件通道。工具据此决定起 monitor 还是报错退化——
   * 不接时输出照常累积（task_output 可查），只是中途不推事件。
   */
  supportsStream(): boolean {
    return this.options.onStream !== undefined;
  }

  /** 任务是否已脱离前台（已转后台 / 不存在 / 已终态均视为脱离，调用方据此不误杀进程）。 */
  isDetached(id: string): boolean {
    const t = this.tasks.get(id);
    return t === undefined || t.detached !== false || t.status !== 'running';
  }

  /** 后台运行中任务数（不含未 detach 的前台任务，供状态栏徽章使用）。 */
  activeBackgroundCount(): number {
    let n = 0;
    for (const t of this.tasks.values()) if (t.status === 'running' && t.detached !== false) n++;
    return n;
  }

  /** 接管进程输出收集与终态监听（adopt 注册时 / detach 前台任务时调用）。 */
  private takeOver(task: Internal, proc: ChildProcess): void {
    // 完成帧的剥离走共享 helper：前台收集器与这里必须认同一套规则，
    // 否则会出现「某些路径认得帧、某些不认得」，而那种漂移极难查。
    const frameFilter = new OutputFrameFilter();
    const append = (chunk: Buffer): void => {
      const text = frameFilter.push(chunk.toString('utf8'));
      if (frameFilter.sawComplete === true) task.outputComplete = true;
      if (text === '') return;
      task.streamed = true;
      task.output += text;
      if (task.output.length > MAX_OUTPUT_BYTES) {
        task.output = task.output.slice(task.output.length - MAX_OUTPUT_BYTES);
      }
      // 磁盘 output.log 是权威全量，内存只是尾部
      this.persistOutputChunk(task, text);
      // 流式监听：额外按行切分喂给缓冲器，到点合成一批推事件。
      // 与上面的累积互不影响——累积供 task_output 事后查，缓冲供实时推。
      if (task.monitor === true && this.options.onStream !== undefined) {
        this.feedMonitor(task, text);
      }
    };
    proc.stdout?.on('data', append);
    proc.stderr?.on('data', append);
    let stdoutEnded = false;
    let stderrEnded = false;
    /** exit + stdout end + stderr end 齐了才 settle：管道被孙进程持有时 close 不来，靠这里兜底。 */
    const maybeSettle = (): void => {
      if (!task.exited || !stdoutEnded || !stderrEnded) return;
      if (task.status !== 'running') return;
      task.status = (task.exitCode ?? 0) === 0 ? 'completed' : 'failed';
      if (task.monitor === true) this.flushMonitor(task, true);
      this.settle(task);
    };
    // exit 之后 stdio 可能还有孙进程写来的数据在排空。等 end/close 会永久挂起（管道写端被
    // 孙进程持有时它们永不触发），所以给排空一个有界窗口：持续有输出就续等，硬上限强制收。
    const drain = createDrainWindow({
      idleMs: DRAIN_IDLE_MS,
      maxMs: DRAIN_MAX_MS,
      onGiveUp: () => {
        stdoutEnded = true;
        stderrEnded = true;
        maybeSettle();
      },
    });
    proc.stdout?.on('data', () => { drain.poke(); });
    proc.stderr?.on('data', () => { drain.poke(); });
    proc.stdout?.on('end', () => { stdoutEnded = true; maybeSettle(); });
    proc.stderr?.on('end', () => { stderrEnded = true; maybeSettle(); });
    proc.on('error', (err) => {
      if (task.status === 'running') {
        task.status = 'failed';
        task.endedAt = new Date().toISOString();
        task.output += `\n[进程错误：${err.message}]`;
      }
      if (task.monitor === true) this.flushMonitor(task, true);
      this.settle(task);
    });
    // exit 事件在进程退出时立即触发（不等管道关闭）。
    // close 要等 stdout/stderr 管道全部写端关闭——
    // 若命令用 & 起了常驻进程且它继承了管道写端，close 永远不来。
    // exit 后：等 stdout/stderr end（正常路径）或排空窗口到点（管道被孙进程持有）再结算。
    proc.on('exit', (code) => {
      task.exited = true;
      if (task.status === 'running') {
        task.exitCode = code ?? undefined;
        task.endedAt = new Date().toISOString();
      }
      // 正常路径：等 stdout/stderr end 后 maybeSettle 触发
      maybeSettle();
      // 兜底：管道被孙进程持有时 stdout/stderr end 不会来，排空窗口到点强制结算
      drain.open();
    });
    proc.on('close', (code) => {
      task.exited = true;
      drain.clear();
      if (task.status === 'running') {
        task.status = code === 0 ? 'completed' : 'failed';
        if (task.exitCode === undefined) task.exitCode = code ?? undefined;
        if (task.endedAt === undefined) task.endedAt = new Date().toISOString();
      }
      // 退出前把残余半行也发出去：进程最后一行常常不带换行符
      if (task.monitor === true) this.flushMonitor(task, true);
      this.settle(task);
    });
    // 接管可能发生在进程退出**之后**（前台超时转后台：bash 早已 exit，监听器现在才挂）。
    // 此时上面的 onExit 永远不会再触发，排空窗口也就永远不武装——任务只能等孙进程自己结束、
    // 管道自然 close 才结算，表现为「进程早死了，任务却还要再等几秒」。
    // 所以接管时补一次出口检查：已退出就按退出记账，管道已排空直接结算，没排空则武装窗口。
    // 判据用宽松比较：真实 ChildProcess 未退出时 exitCode/signalCode 是 null，而注入的假进程
    // 可能两个字段都没有（undefined）。若用 !== 会把假进程误判成已退出，进而让 terminate 的
    // SIGKILL 兜底（守卫 task.exited !== true）被永久跳过，温和终止失败的进程就此变孤儿。
    if (proc.exitCode != null || proc.signalCode != null) {
      task.exited = true;
      if (task.status === 'running' && task.exitCode === undefined) {
        task.exitCode = proc.exitCode ?? undefined;
        task.endedAt = new Date().toISOString();
      }
      // 管道已读到 EOF 说明输出排空完毕，无需再等窗口：直接置 end 标志触发结算。
      // readableEnded 为假说明孙进程还持有写端，此时才需要排空窗口兜底。
      if (proc.stdout !== null && proc.stdout.readableEnded) stdoutEnded = true;
      if (proc.stderr !== null && proc.stderr.readableEnded) stderrEnded = true;
      maybeSettle();
      if (task.status === 'running') drain.open();
    }
  }

  /**
   * 喂一块输出给 Monitor 缓冲器，并（在需要时）起一个 200ms 后的 flush。
   * 定时器只在从无到有时起：已有窗口在跑就不重置，避免高频 push 让 flush 永远不来。
   */
  private feedMonitor(task: Internal, text: string): void {
    if (task.batcher === undefined) task.batcher = createMonitorBatcher();
    const started = task.batcher.push(text);
    if (started && task.monitorTimer === undefined) {
      task.monitorTimer = setTimeout(() => {
        task.monitorTimer = undefined;
        this.flushMonitor(task, false);
      }, MONITOR_FLUSH_MS);
      task.monitorTimer.unref?.();
    }
  }

  /** flush 一批 Monitor 事件并投递。force 用于进程退出/被杀，把残余半行也发出去。 */
  private flushMonitor(task: Internal, force: boolean): void {
    if (task.monitorTimer !== undefined) {
      clearTimeout(task.monitorTimer);
      task.monitorTimer = undefined;
    }
    if (task.batcher === undefined) return;
    // 关停后残余 flush（kill 触发的强制 flush、已排队的定时器）不再产出任何事件。
    if (this.closed) {
      task.batcher.flush(true); // 丢掉缓冲，别留内存
      return;
    }
    const body = task.batcher.flush(force);
    if (body === null) return;
    const description = task.monitorDescription ?? task.command;
    // 宿主 UI 先消费（转录区展示），与是否投给模型无关——用户要看得到。
    this.options.onStream?.(task.id, body, description);
    // 闸门：噪声批次不进待投递队列。磁盘 output.log 照常累积，task_output 事后仍可查全文。
    if (this.options.onStreamFilter !== undefined && !this.options.onStreamFilter(task.id, body, description)) {
      return;
    }
    // 入待投递队列而非直接注入：消费方是 runAgent 的 step 边界（drainStreamEvents），
    // 语义上等价于「在两个工具调用之间读取」：不打断
    // 正在执行的工具。直接在这里注入会逼出一个模型回合，200ms 一批等于每 200ms 烧一次
    // prompt cache，与 settle 通知走 step 边界的既有设计一致。
    // 队列本身有字符预算（STREAM_QUEUE_MAX_CHARS）：长时间刷屏时保住最近的事件而非无限堆积。
    // 超预算丢最旧：见 enqueueStreamEvent 注释。批量注入会把整个队列一次性灌进
    // 模型上下文，预算必须按字符守，不是按条数。
    enqueueStreamEvent(this.pendingStream, { taskId: task.id, body, description }, STREAM_QUEUE_MAX_CHARS);
  }

  /** 武装后台超时：到期终止（先 SIGTERM，宽限期后未退出补 SIGKILL）。taskTimeoutS<=0 时不武装。 */
  private armTimeout(task: Internal): void {
    const s = this.options.taskTimeoutS ?? 0;
    if (s <= 0) return;
    task.timer = setTimeout(() => {
      this.terminate(task, `后台任务超时（${s}s），已终止`);
    }, s * 1000);
    // 不阻止进程退出（非交互模式下遗留定时器不应挂住进程）
    task.timer.unref?.();
  }

  /** 用显式秒数武装超时（Monitor 用：它的默认预期是活到会话结束，不能用全局默认值砍）。 */
  private armTimeoutFor(task: Internal, seconds: number): void {
    task.timer = setTimeout(() => {
      this.terminate(task, `监听超时（${seconds}s），已终止`);
    }, seconds * 1000);
    task.timer.unref?.();
  }

  /** 终止进程（走可注入实现，缺省 terminateProcTree）。 */
  private kill(proc: ChildProcess | undefined, signal: NodeJS.Signals): void {
    (this.options.killProc ?? terminateProcTree)(proc, signal);
  }

  /** 终止运行中任务（超时路径）：附注原因，先温和后强杀，置终态并触发 onSettle。 */
  private terminate(task: Internal, note: string): void {
    if (task.status !== 'running') return;
    if (note !== '') task.output += `${task.output === '' ? '' : '\n'}[${note}]`;
    // 句柄先捞进局部变量：下面的 settle() 会把 task.proc 清空（终态释放重引用），
    // 而 SIGKILL 兜底在宽限期之后才执行，那时读 task.proc 只会拿到 undefined，
    // 温和终止没成功的进程就此变成孤儿。
    const proc = task.proc;
    this.kill(proc, 'SIGTERM');
    task.onStop?.();
    const force = setTimeout(() => {
      if (task.exited !== true) this.kill(proc, 'SIGKILL');
    }, KILL_GRACE_MS);
    force.unref?.();
    task.status = 'killed';
    task.endedAt = new Date().toISOString();
    // 终止前把残余输出发出去：被 kill 的监听任务，死前最后一行往往是关键信息
    if (task.monitor === true) this.flushMonitor(task, true);
    this.settle(task);
  }

  /** 终态回调：每个任务只触发一次，顺带清理超时定时器。被抑制（task_stop）的任务跳过通知与入队。 */
  private settle(task: Internal): void {
    if (task.settled === true || task.status === 'running') return;
    task.settled = true;
    // 终态也是一种释放：前台等待方（若有）不能再悬挂
    task.foregroundRelease?.resolve('terminal');
    task.foregroundRelease = undefined;
    if (task.timer !== undefined) {
      clearTimeout(task.timer);
      task.timer = undefined;
    }
    // 终态落盘：async 任务的输出此前未经流式通道，此刻一次性写入 output.log；meta 写最终态。
    // 被抑制（task_stop）的任务同样落盘（meta 带 suppressNotify，对账时不补投）。
    if (task.streamed !== true && task.output !== '') this.persistOutputChunk(task, task.output);
    this.persistMeta(task);
    // 终态即释放重引用：条目本身要留着（task_list / task_output 还读它，元数据几百字节），
    // 但这些字段各自连着一整片对象图，留下来就是纯泄漏：
    // - onStop 捕获子 agent 的 AbortController，控制器持有 signal 上注册的全部 abort 监听器，
    //   而子 agent 跑一趟会注册一批（每次 provider fetch、每个工具调用），那些闭包各自捕获
    //   请求缓冲与消息数组 → 一条 tasks → onStop → controller → signal → listeners → 子 agent
    //   整份上下文的链在任务结束后依然完整；
    // - proc 是已退出进程的 ChildProcess 句柄，连着 stdout/stderr 的内部缓冲；
    // - getPartialOutput 捕获前台命令调用方的收集缓冲。
    // stop() 在 status !== 'running' 时直接返回，终态后这些字段再无读取方。
    // 2026-08-16 的 4GB OOM 就是这条链：29 个后台子 agent，会话文件才 240KB。
    task.onStop = undefined;
    task.proc = undefined;
    task.getPartialOutput = undefined;
    task.getPartialSnapshot = undefined;
    // 唤醒等待者（waitFor）：无论是否抑制通知，等待方都应收到结果
    const waiter = this.waiters.get(task.id);
    if (waiter !== undefined) {
      this.waiters.delete(task.id);
      waiter(this.toPublic(task));
    }
    // 终态事件先走审计通道（含被抑制任务），再走通知通道
    this.options.onSettleEvent?.(this.toPublic(task));
    if (task.suppressNotify === true) return;
    this.pendingSettled.push(task);
    this.options.onSettle?.(task);
  }

  /** 标记任务抑制终态通知（task_stop 调用时设置；对未终态任务生效，已终态任务无操作必要）。 */
  suppressNotification(id: string): void {
    const t = this.tasks.get(id);
    if (t !== undefined) t.suppressNotify = true;
  }

  /** 取走全部待投递的终态任务（清空队列），供 runAgent 回合边界注入或组合根兜底投递。 */
  drainSettled(): BackgroundTask[] {
    return this.pendingSettled.splice(0);
  }

  /**
   * 取走全部待投递的 Monitor 流式事件（清空队列），供 runAgent step 边界注入。
   *
   * 与 drainSettled 同一条路径的原因：两者都是「系统事实的实时陈述」，都不该打断正在
   * 执行的工具。settle 通知走的是回合边界（drainSettled 在 loop.ts 每个 iter 开头），
   * 流式事件同样在那里 drain 即可——一个 monitor 跑几分钟只会产生十几批，回合边界
   * 足够密，不需要第三条队列。新建独立队列的唯一差别是「每批唤醒一个回合」，那正是
   * 设计文档 3.5 里说的「流式事件要即时」，但即时在这里的代价是 200ms 一次模型调用。
   */
  drainStreamEvents(): StreamEvent[] {
    return this.pendingStream.splice(0);
  }

  /**
   * resume 对账：磁盘任务状态与进程实况对齐（恢复流程的第 4 步，由调用方在重放完成后触发）。
   * - 磁盘 running 但无存活进程（进程类 pid 已死；async 类重启即死）→ meta 标记 lost 并列入待通知；
   * - 磁盘终态（含此前已标记的 lost）但通知未送达（按幂等键比对 delivered 集合，集合由
   *   事件日志重放回填）→ 列入补投；
   * - meta 带 suppressNotify 的（task_stop 亲手杀的）不参与补投；
   * - 已在内存中的任务（本进程仍活着的）跳过；
   * - 进程类 pid 仍存活（罕见的父死子存）保持 running 不动：无法重新接管输出监听，
   *   但贸然标 lost 会谎报一个其实还活着的任务。
   * lost 任务不进内存列表（LostTask 与 BackgroundTask 不同型，见类型注释）；终态任务登记进
   * 内存列表（task_list/task_output 可见）。通知装配与投递由调用方负责
   * （buildSettleMessage + 事件日志写 background.notify_delivered）。
   */
  reconcile(delivered: ReadonlySet<string>, onUnattachedProcess?: () => void): { lost: LostTask[]; redeliver: (BackgroundTask | LostTask)[] } {
    const result: { lost: LostTask[]; redeliver: (BackgroundTask | LostTask)[] } = { lost: [], redeliver: [] };
    const base = this.options.tasksDir;
    if (base === undefined || !existsSync(base)) return result;
    let entries: string[];
    try {
      entries = readdirSync(base);
    } catch {
      return result;
    }
    for (const id of entries) {
      if (this.tasks.has(id)) continue;
      let meta: (Omit<BackgroundTask, 'status'> & { status: TaskStatus | 'lost'; suppressNotify?: boolean }) | undefined;
      try {
        meta = JSON.parse(readFileSync(join(base, id, 'meta.json'), 'utf8')) as typeof meta;
      } catch {
        continue; // 无 meta 或损坏：跳过
      }
      if (meta === undefined || typeof meta.status !== 'string') continue;
      // 存活进程无需读取日志：恢复先做便宜的存活判定，后续接管/终态路径再更新输出。
      if (meta.status === 'running' && this.isAlive({ ...meta, id, status: 'running' } as Internal)) {
        onUnattachedProcess?.();
        continue;
      }
      const outputPath = meta.outputPath ?? join(base, id, 'output.log');
      const tail = existsSync(outputPath)
        ? this.readOutputTail(outputPath)
        : { output: meta.output ?? '', outputBytes: meta.outputBytes ?? 0 };
      const base_fields = {
        ...meta,
        id,
        output: tail.output,
        outputPath,
        outputBytes: tail.outputBytes,
      };
      if (meta.status === 'running') {
        if (this.isAlive({ ...base_fields, status: 'running' })) {
          onUnattachedProcess?.();
          continue;
        }
        // 标记 lost：只写 meta.json 与返回值，不进内存任务列表
        const lost: LostTask = { ...base_fields, status: 'lost', endedAt: new Date().toISOString() };
        try {
          writeFileSync(
            join(base, id, 'meta.json'),
            JSON.stringify({ ...lost, suppressNotify: meta.suppressNotify === true || undefined }, null, 2),
            'utf8',
          );
        } catch {
          // best-effort
        }
        result.lost.push(lost);
        this.options.onLost?.(lost);
        if (meta.suppressNotify !== true) result.redeliver.push(lost);
        continue;
      }
      if (meta.status === 'lost') {
        const lost: LostTask = { ...base_fields, status: 'lost' };
        if (meta.suppressNotify !== true && !delivered.has(notifyDedupKey(id, 'lost', `task:${id}:lost`))) {
          result.redeliver.push(lost);
        }
        continue;
      }
      // 终态任务登记进内存列表（task_list/task_output 可见），settled 标记防重复触发 settle 通道
      const task: Internal = {
        ...base_fields,
        status: meta.status,
        settled: true,
        suppressNotify: meta.suppressNotify,
      };
      this.tasks.set(id, task);
      if (task.suppressNotify === true) continue;
      if (!delivered.has(notifyDedupKey(task.id, task.status, notificationIdFor(task)))) {
        result.redeliver.push(this.toPublic(task));
      }
    }
    return result;
  }

  /** 进程类任务存活判定：无 pid（async 类）重启即死；有 pid 用 kill(pid, 0) 探测。 */
  private isAlive(task: Internal): boolean {
    if (task.kind !== 'process' || task.pid === undefined) return false;
    try {
      process.kill(task.pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 等待指定后台任务终态（completed / failed / killed）。
   * 已终态则立即返回；运行中则挂起直到 settle 唤醒。
   * signal 用于支持用户取消（Esc/Ctrl+C）。
   *
   * maxWaitMs 给单次等待封顶：到点仍 running 时返回**当前快照**（状态还是 running，
   * 不是终态也不是失败），让调用方能区分「等到了结果」与「等超时了、任务还在跑」。
   * 这与后台任务的绝对超时（[background].bash_task_timeout_s）是两条独立的链：
   * 后者决定任务何时被 kill，前者只决定这次调用何时返回。命令让子进程永不退出时
   * （如 ssh 起远端常驻进程、远端持有 channel 使 ssh 不返回），后者永不触发，
   * 调用方会无限期阻塞——所以封顶必须长在这里。
   * 超时后 waiters 条目被摘除：任务后续 settle 时该回调已无消费方，摘除只是避免常驻。
   */
  waitFor(id: string, signal?: AbortSignal, maxWaitMs?: number): Promise<BackgroundTask | null> {
    const task = this.tasks.get(id);
    if (task === undefined) return Promise.resolve(null);
    if (task.status !== 'running') return Promise.resolve(this.toPublic(task));
    return new Promise<BackgroundTask | null>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        this.waiters.delete(id);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = (): void => {
        cleanup();
        resolve(null);
      };
      if (signal?.aborted) return resolve(null);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (maxWaitMs !== undefined && maxWaitMs > 0) {
        timer = setTimeout(() => {
          cleanup();
          const t = this.tasks.get(id);
          resolve(t === undefined ? null : this.toPublic(t));
        }, maxWaitMs);
        // 不阻止进程退出：非交互模式下遗留定时器不应挂住 node
        timer.unref?.();
      }
      this.waiters.set(id, (t) => {
        cleanup();
        resolve(t);
      });
    });
  }

  get(id: string): BackgroundTask | undefined {
    const task = this.tasks.get(id);
    return task === undefined ? undefined : this.toPublic(task);
  }

  list(): BackgroundTask[] {
    return [...this.tasks.values()].map((t) => this.toPublic(t));
  }

  /** 剥掉内部字段（进程句柄 / 定时器 / 释放信号等），输出公开任务视图。 */
  private toPublic(t: Internal): BackgroundTask {
    const {
      proc: _p,
      timer: _t,
      settled: _s,
      exited: _e,
      suppressNotify: _n,
      detached: _d,
      foregroundRelease: _f,
      getPartialOutput: _g,
      getPartialSnapshot: _gs,
      onStop: _o,
      ...rest
    } = t;
    return rest;
  }

  /** 终止任务。返回是否成功终止；与超时路径共用 SIGTERM → 宽限 → SIGKILL。 */
  stop(id: string): boolean {
    const t = this.tasks.get(id);
    if (t === undefined || t.status !== 'running') return false;
    this.terminate(t, '');
    return true;
  }

  /**
   * 切会话 / 退出时整体终止：置空结算回调 + 终止全部在途任务 + 清空待投递队列。
   *
   * 为什么必须先置空回调再杀任务：rebindBackground 只换 this.background 引用、不终止旧
   * 管理器，旧管理器的在途任务 settle 时回调经捕获的 PiChat this 回灌到新 session——污染
   * 新会话的转录 note、误报终端通知、把旧任务结果 silent 注入新回合（污染模型上下文）。
   * 这正是 cron 跨 session 串台的 P0 同源泄露（cwd 维度存储 + sessionless 的回调触发）。
   * 先置空 onSettle/onSettleEvent，后续 stop() 触发的 settle 全部短路，零回灌。
   * 每个任务也补清 onStop/proc/getPartialOutput/getPartialSnapshot，防 4GB OOM（终态后这些字段无读取方）。
   */
  shutdown(): void {
    this.closed = true; // 必须最先置位：下面的 stop() 会触发 onExit → 强制 flush
    this.options.onSettle = undefined;
    this.options.onSettleEvent = undefined;
    // 流式两个回调同样置空：onStream 驱动宿主 UI，onStreamFilter 决定是否入投递队列。
    // 留着的后果与 onSettle 同源——旧 monitor 继续 flush，事件经捕获的宿主 this 回灌新会话。
    this.options.onStream = undefined;
    this.options.onStreamFilter = undefined;
    this.pendingStream.length = 0;
    for (const t of this.tasks.values()) {
      if (t.status === 'running') this.stop(t.id); // kill proc + onStop 中止 async + settle（回调已空，零回灌）
    }
    this.pendingSettled.length = 0;
  }
}
