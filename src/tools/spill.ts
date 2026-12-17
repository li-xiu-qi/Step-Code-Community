import { mkdirSync, openSync, closeSync, writeSync, readdirSync, statSync, unlinkSync, rmdirSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { getToolOutputDirs } from './toolOutputDir.js';

/**
 * 溢出存储（Spill Store）：把超长工具结果写到会话隔离的落盘区，上下文中只保留
 * 定位符与取回指引。
 *
 * ## 解决什么问题
 *
 * 工具返回是对话历史的主要增长源。此前的两层处置都不完整：
 * - 各工具自己的入口上限（read 的行窗口、grep 的匹配数上限）把超限部分挡在上下文外，
 *   但挡掉的内容**没有第二份**，模型只能按提示逐段穷举，累积 token 可能超过一次完整读取；
 * - 通用兜底层（`agent/toolResultLimit.ts`）对超长结果做中间截断，被挖掉的中段**直接消失**，
 *   不可恢复。
 *
 * 本模块提供第三层：完整内容落盘，上下文中留「定位符 + 取回指引」，模型需要时用
 * read_file 分页或 grep 检索把内容取回。取回成本从「逐段穷举」降为「按需精确读取」。
 *
 * ## 落盘位置
 *
 * 默认放在 `~/.step-code/projects/<cwd-hash>/spill/`，不在内容目录里留下大文件。
 * 已有 `.step-code/tool-output/` 或 `.step-code/spill/` 的项目视为显式选择项目内存储，
 * `STEP_CODE_TOOL_OUTPUT_DIR` 可统一覆盖两类产物的父目录。会话仍各自放在 spill 下的
 * `session-*` 子目录中；`grep` 允许检索这两个受控工具输出目录，以保持取回指引可用。
 *
 * 落盘尽力而为：目录不可写等失败时降级为「不溢出」（调用方保留原有内联行为），
 * 绝不让磁盘问题把一次成功的工具调用变成失败。
 *
 * ## 与 bash 输出溢出落盘的关系
 *
 * bash 的收集层溢出（`tools/bashOutput.ts`，落在共享根目录的 tool-output/）是**流式**场景：
 * 命令执行途中就要把已收集内容冲进文件，此后每个 chunk 继续追加，且要保证文件是完整
 * 输出而非触顶后的尾巴。本模块服务**结果已成文**的场景：内容在内存里，一次写入。
 * 两者职责不同、文件名模式不同，故不合并目录；清理策略各自独立（见下方保留期）。
 */

/** 单个会话目录内保留的文件数上限：写新文件前把最旧的删到此数以内，防止长会话无限堆积。 */
export const MAX_FILES_PER_SESSION = 50;

/** 保留期（天）：启动时一次性清扫早于此期限的文件。30 天是刻意取的长值——恢复或分叉的旧会话可能仍引用着当时的定位符，删除要让位于可恢复性。 */
export const SPILL_RETENTION_DAYS = 30;

/** 中间省略标记（spill 预览用）：详情由紧随其后的定位符通知承载，标记本身保持最短。 */
export const SPILL_MID_MARKER = '\n\n[... 中部已省略 ...]\n\n';

/** 通知中的稳定短语。通用兜底层靠它识别「这份结果已经溢出不需二次落盘」。 */
export const SPILL_NOTICE_PHRASE = '完整内容已保存到';

/** 取回指引：两条路径都给出，并说明各自适用场景，避免模型只会分页穷举。 */
const RETRIEVAL_HINT =
  '取回方式：用 read_file 读该路径（可配 offset/limit 分页），或用 grep 在该文件里搜关键行。';

/** 一次落盘的结果：模型可见的定位符（绝对路径）与字节数。 */
export interface SpillRef {
  /** 绝对路径。落盘失败时不会出现本对象（save 返回 null）。 */
  path: string;
  /** 写入文件的字节数（UTF-8）。 */
  bytes: number;
}

/** 落盘请求的描述信息：只用于文件名与提示，不参与访问控制。 */
export interface SpillSaveMeta {
  /** 产生溢出的工具名，进文件名，便于用户与模型识别。 */
  tool: string;
  /** 调用方建议的文件名（清洗成单个安全段后使用）；省略时用工具名。 */
  suggestedName?: string;
}

export interface SpillStoreOptions {
  /** 工作目录，spill 根目录的落点。 */
  cwd: string;
  /** 会话 id，决定会话子目录；缺失时退化为进程级目录（跨进程不可恢复，但不报错）。 */
  sessionId?: string;
  /** 覆盖 spill 根目录（测试或显式调用方使用）。 */
  root?: string;
  /** 单会话文件数上限，默认 MAX_FILES_PER_SESSION。 */
  maxFilesPerSession?: number;
  /** 保留期天数，默认 SPILL_RETENTION_DAYS。 */
  retentionDays?: number;
  /** 覆盖时钟（测试用）。 */
  now?: () => Date;
}

/**
 * 把任意字符串清洗成单个文件系统安全段。
 *
 * 工具名来自代码（可信），但 suggestedName 可能来自模型输入，必须当作不可信文本：
 * 去掉路径分隔符与 `..`，只保留 `[A-Za-z0-9._-]`，其余替换为 `_`，并截断到 64 字符。
 * 不追求可逆——文件名只是给人看的提示，内容完整性由文件本身保证。
 */
export function safeSegment(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+/, '').slice(0, 64);
  return cleaned === '' ? 'spill' : cleaned;
}

/** 会话子目录名：sha256(sessionId) 前 12 位。会话 id 不含路径字符，哈希后与文件名规范无关。 */
function sessionDirName(sessionId: string): string {
  return `session-${createHash('sha256').update(sessionId).digest('hex').slice(0, 12)}`;
}

/** 进程内递增序号：与时间戳共同保证同会话内文件名不碰撞。 */
let saveSeq = 0;

/** 每个根目录每进程只清扫一次：清扫是启动级动作，不该在每次落盘时重复付成本。 */
const sweptRoots = new Set<string>();

/** 字节数渲染成人读单位，用于通知与清扫日志。 */
export function humanSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${String(bytes)} 字节`;
}

/**
 * 头尾保留：把超长文本切成「头 + 尾」，供溢出时的内联预览用。
 *
 * 保留头尾而不是只保头：头部是结构信息（文件头、表头、命令回显），尾部是结论
 * （汇总行、报错栈最内层、退出码）。保头尾、挖掉中间，是对模型最友好的一档，
 * 与兜底层的中间截断同一判据（见 agent/toolResultLimit.ts）。
 */
export function retainHeadTail(
  text: string,
  headChars: number,
  tailChars: number,
): { head: string; tail: string; omittedChars: number } {
  if (text.length <= headChars + tailChars) {
    return { head: text, tail: '', omittedChars: 0 };
  }
  const head = text.slice(0, headChars);
  const tail = text.slice(text.length - tailChars);
  return { head, tail, omittedChars: text.length - headChars - tailChars };
}

/**
 * 识别一段文本里是否已带 spill 通知。
 *
 * 通用兜底层用它避免二次落盘：工具自己已经溢出的结果（如 grep 的完整匹配清单），
 * 再撞到兜底上限时不应把同一份内容写第二遍。判据是通知短语而非结构化标记——
 * 识别失败的后果仅是多写一个文件，不影响正确性，故不引入更重的约定。
 */
export function hasSpillNotice(text: string): boolean {
  return text.includes(SPILL_NOTICE_PHRASE);
}

/** 通知参数：omitted 描述内联预览省掉了什么，detail 是附加在定位符前的说明。 */
export interface SpillNoticeOptions {
  /** 内联预览相对完整内容省略了多少，渲染成「已省略 …」。 */
  omitted?: string;
  /** 定位符前的说明，如「共 2000 条匹配」。 */
  detail?: string;
}

/** 渲染定位符通知（不含预览正文，由调用方拼接）。 */
export function formatSpillNotice(ref: SpillRef, opts: SpillNoticeOptions = {}): string {
  const parts: string[] = [];
  if (opts.omitted !== undefined) parts.push(`已省略${opts.omitted}`);
  parts.push(`${SPILL_NOTICE_PHRASE} ${ref.path}（约 ${humanSize(ref.bytes)}${opts.detail !== undefined ? `，${opts.detail}` : ''}）`);
  parts.push(RETRIEVAL_HINT);
  return `[${parts.join('；')}]`;
}

/**
 * 会话隔离的溢出存储。
 *
 * 所有磁盘操作尽力而为：任何失败都让 `save` 返回 null，由调用方保留内联内容。
 * 落盘是优化，不是正确性前提——把一次成功的工具调用变成失败比不溢出糟糕得多。
 */
export class SpillStore {
  readonly root: string;

  private readonly sessionId: string | undefined;
  private readonly maxFilesPerSession: number;
  private readonly retentionDays: number;
  private readonly now: () => Date;

  constructor(opts: SpillStoreOptions) {
    this.sessionId = opts.sessionId;
    this.root = opts.root ?? getToolOutputDirs(opts.cwd).spill;
    this.maxFilesPerSession = opts.maxFilesPerSession ?? MAX_FILES_PER_SESSION;
    this.retentionDays = opts.retentionDays ?? SPILL_RETENTION_DAYS;
    this.now = opts.now ?? ((): Date => new Date());
  }

  /** 会话子目录（不存在则不创建，由 save 时按需创建）。 */
  sessionDir(): string {
    const name =
      this.sessionId !== undefined && this.sessionId !== ''
        ? sessionDirName(this.sessionId)
        : `session-pid-${String(process.pid)}`;
    return join(this.root, name);
  }

  /**
   * 把完整内容写入会话目录，返回定位符。任何失败返回 null（不抛）。
   *
   * 文件名用「时间戳-序号-工具名」：时间戳让人能对着会话时间找到文件，序号保证同毫秒
   * 多次落盘不碰撞，工具名让人与模型一眼看出内容来源。用 `wx` 独占创建，撞名时递增
   * 序号重试，不覆盖既有文件。
   */
  save(content: string, meta: SpillSaveMeta): SpillRef | null {
    if (content === '') return null;
    try {
      this.sweepOnce();
      const dir = this.sessionDir();
      mkdirSync(dir, { recursive: true });
      const stamp = this.now().getTime().toString(36);
      const base = `${stamp}-${safeSegment(meta.suggestedName ?? meta.tool)}.txt`;
      let path = join(dir, base);
      let handle: number | null = null;
      for (let attempt = 0; attempt < 8; attempt++) {
        try {
          handle = openSync(path, 'wx');
          break;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
          saveSeq += 1;
          path = join(dir, `${stamp}-${String(saveSeq)}-${safeSegment(meta.suggestedName ?? meta.tool)}.txt`);
        }
      }
      if (handle === null) return null;
      try {
        const buf = Buffer.from(content, 'utf8');
        writeSync(handle, buf);
        this.pruneSessionDir(dir);
        return { path, bytes: buf.length };
      } finally {
        closeSync(handle);
      }
    } catch {
      // 目录不可写、磁盘满、路径异常：静默降级，调用方保留内联内容
      return null;
    }
  }

  /** 每进程每根目录只跑一次过期清扫（启动级动作，见 sweptRoots）。 */
  private sweepOnce(): void {
    if (sweptRoots.has(this.root)) return;
    sweptRoots.add(this.root);
    try {
      sweepSpillRoot(this.root, this.retentionDays, this.now);
    } catch {
      // 清扫失败不影响本次落盘
    }
  }

  /** 会话目录超出文件数上限时，按 mtime 从旧到新删到上限以内。失败静默忽略。
   *  在写入之后调用，故删「总数 - 上限」个；bash 收集层是同族逻辑但写在写入前，别照抄它的减一。 */
  private pruneSessionDir(dir: string): void {
    try {
      const files = readdirSync(dir)
        .map((n) => {
          const p = join(dir, n);
          try {
            return { p, t: statSync(p).mtimeMs };
          } catch {
            return null;
          }
        })
        .filter((x): x is { p: string; t: number } => x !== null)
        .sort((a, b) => a.t - b.t);
      for (const f of files.slice(0, Math.max(0, files.length - this.maxFilesPerSession))) {
        try {
          unlinkSync(f.p);
        } catch {
          // 被占用或已删除：清理不是关键路径
        }
      }
    } catch {
      // 目录异常：跳过
    }
  }
}

/**
 * 清扫过期 spill 文件：删除 mtime 早于 retentionDays 的文件，并移除因此变空的会话目录。
 *
 * 保留期刻意取长值：会话快照长期驻留，恢复或分叉的旧会话历史里仍带着当时的定位符，
 * 删除要让位于可恢复性。真正防堆积的是单会话文件数上限（见 SpillStore.pruneSessionDir），
 * 保留期只负责回收彻底没人再引用的陈旧文件。
 *
 * 只删本模块命名的 `.txt` 文件与 `session-` 前缀目录：共享根目录下可能存在别的内容，
 * 不按「整个目录删」处理。返回删除的文件数。
 */
export function sweepSpillRoot(root: string, retentionDays: number, now: () => Date = (): Date => new Date()): number {
  if (retentionDays <= 0 || !existsSync(root)) return 0;
  const cutoff = now().getTime() - retentionDays * 24 * 60 * 60 * 1000;
  let removed = 0;
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return 0;
  }
  for (const name of entries) {
    if (!name.startsWith('session-')) continue;
    const dir = join(root, name);
    let files: string[];
    try {
      files = readdirSync(dir);
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.endsWith('.txt')) continue;
      const p = join(dir, f);
      try {
        if (statSync(p).mtimeMs < cutoff) {
          unlinkSync(p);
          removed += 1;
        }
      } catch {
        // 已删除或不可 stat：跳过
      }
    }
    // 目录空了才移除：里面还有在保留期内的文件时不能动
    try {
      if (readdirSync(dir).length === 0) rmdirSync(dir);
    } catch {
      // 非空或删除失败：留下
    }
  }
  return removed;
}

/** 按工具上下文建存储。cwd 必填；sessionId 缺失时退化为进程级目录。 */
export function createSpillStore(ctx: { cwd: string; sessionId?: string }): SpillStore {
  return new SpillStore({ cwd: ctx.cwd, sessionId: ctx.sessionId });
}

/**
 * 通用兜底层的落盘适配器：把「保存完整内容」收敛成一个可选依赖。
 *
 * 兜底层（`capToolResult`）是纯函数、被单测直接调用，不能反向依赖工具上下文；
 * 由调用方（runTurn）按上下文构造本对象传入。save 失败返回 null，兜底层据此
 * 回退到原有的中间截断，行为与没有落盘能力时完全一致。
 */
export interface SpillSaver {
  save(content: string, meta: SpillSaveMeta): SpillRef | null;
}

/** 从工具上下文构造 SpillSaver；ctx 缺 cwd 时返回 undefined（不落盘）。 */
export function spillSaverFromContext(ctx: { cwd?: string; sessionId?: string }): SpillSaver | undefined {
  if (ctx.cwd === undefined || ctx.cwd === '') return undefined;
  const store = createSpillStore({ cwd: ctx.cwd, sessionId: ctx.sessionId });
  return {
    save(content, meta) {
      return store.save(content, meta);
    },
  };
}
