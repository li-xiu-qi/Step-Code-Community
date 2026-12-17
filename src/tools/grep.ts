import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { z } from 'zod';
import { resolvePath } from './fsutil.js';
import { fail, ok, type ToolDef } from './types.js';
import { looksBinaryByHead, scanLinesStreaming, MAX_LINE_BYTES } from './grepScan.js';
import { createSpillStore, formatSpillNotice } from './spill.js';
import { isPathWithin, isToolOutputPath } from './toolOutputDir.js';

const schema = z.object({
  pattern: z.string().describe('要搜索的正则表达式（JavaScript 语法）。'),
  path: z.string().optional().describe('搜索根目录或单个文件路径，默认当前工作目录。'),
  ignore_case: z.boolean().optional().describe('是否忽略大小写。默认 false。'),
});

const IGNORE_DIRS = new Set(['node_modules', '.git', 'dist', '.next', 'build', '.cache']);
const MAX_FILES = 3000;
/** 内联上限：超过此数只把前 MAX_MATCHES 条给模型，其余走 spill 落盘。 */
const MAX_MATCHES = 200;
/**
 * 收集上限：匹配数超过内联上限后继续扫描，最多收集这么多条写进 spill 文件。
 *
 * 这是把「匹配数上限」从**停止扫描**改为**停止内联**的代价换来的：旧实在这里 break，
 * 匹配密集的搜索（在大仓库里搜一个常见符号）几十毫秒就返回，但 200 条之后的匹配彻底消失，
 * 模型只能靠缩小 pattern 反复穷举。现在扫描继续到收集上限，完整结果落盘、按需取回。
 *
 * 扫描成本不会失控：遍历本身受 MAX_FILES 约束，且匹配稀少的搜索（最常见的情形）本来就要走完整棵树，
 * 改动只把「匹配密集」的最坏成本抬到与「匹配稀少」的常见成本持平，换取结果完整可恢复。
 */
const MAX_MATCHES_SPILL = 2000;
const MAX_FILE_BYTES = 512 * 1024;

/**
 * 本次搜索的**盲区**——被跳过或未走到的部分。
 *
 * 为什么必须随结果返回：grep 返回 `[无匹配]` 时，调用方（模型）会据此推断
 * 「这个符号不存在」。但零命中有两种互斥解释：真的不存在，或者**它在没被搜到的
 * 文件里**。工具描述里写「自动忽略超大文件」不解决问题——模型读到空结果的那一刻
 * 不会回头重读工具描述。盲区必须出现在结果里，才可能被纳入判断。
 *
 * 2026-08-03 起**不再有 `oversize` 类别**：大文件改走流式逐行扫描，不再被跳过，
 * 那个盲区已被消除而不只是被报告。剩下的三类都是无法靠实现方式消掉的。
 */
interface Blind {
  /** 因权限等原因读取失败的文件数。 */
  unreadable: number;
  /**
   * 撞上限提前结束，分两种，盲区提示必须分开说：
   * - `stoppedEarly`：文件数上限 MAX_FILES，目录树没走完；
   * - `hitCollectCap`：匹配数收集上限 MAX_MATCHES_SPILL，停止扫描。
   *
   * 匹配数超过**内联**上限 MAX_MATCHES 不算提前结束——那只是停止内联，扫描照走、
   * 完整结果落盘（见 MAX_MATCHES_SPILL 与 spill.ts）。两种上限命中时，下面的盲区统计
   * 本身也不完整：没走到的文件既没统计读取失败、也没统计超长行。
   */
  stoppedEarly: boolean;
  /** 撞匹配数收集上限 MAX_MATCHES_SPILL 提前结束。 */
  hitCollectCap: boolean;
  /** 含超长单行、该行只有前 MAX_LINE_BYTES 参与匹配的文件（记真实行字节数）。 */
  longLines: { path: string; bytes: number }[];
}

/**
 * 遍历出所有候选文件**及其体积**——体积决定走全量读还是流式扫描，所以必须一并交出，
 * 否则调用方要再 stat 一次。
 */
function* walk(dir: string, depth: number): Generator<{ path: string; size: number }> {
  if (depth > 20) return;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (IGNORE_DIRS.has(name)) continue;
    const full = join(dir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      yield* walk(full, depth + 1);
    } else if (st.isFile()) {
      yield { path: full, size: st.size };
    }
  }
}

/** 字节数渲染成人读单位，用于盲区提示里标注被跳过文件的体积。 */
function humanBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.round(n / 1024)} KB`;
}

/**
 * 把盲区渲染成给调用方看的提示；无盲区时返回空串。
 *
 * 措辞刻意点明「未搜索 ≠ 不存在」并给出下一步动作：光报告数字，调用方仍可能
 * 把空结果当成结论。列举上限 5 个，按体积降序——体积最大的文件恰好最可能是
 * 「搜不到的东西藏在哪」的答案。
 */
function renderBlind(blind: Blind, cwd: string): string {
  const parts: string[] = [];

  if (blind.longLines.length > 0) {
    const top = [...blind.longLines].sort((a, b) => b.bytes - a.bytes).slice(0, 5);
    const list = top
      .map((f) => `${relative(cwd, f.path).replace(/\\/g, '/')}（单行 ${humanBytes(f.bytes)}）`)
      .join('、');
    const more =
      blind.longLines.length > top.length ? `，另有 ${blind.longLines.length - top.length} 个` : '';
    parts.push(
      `${blind.longLines.length} 个文件含超长单行，每行只有前 ${humanBytes(MAX_LINE_BYTES)} 参与匹配：` +
        `${list}${more}。这类文件多是压缩产物或单行 JSON；要完整检查请用 bash 里的 grep/rg，` +
        `或先格式化再搜。`,
    );
  }

  if (blind.unreadable > 0) {
    parts.push(`${blind.unreadable} 个文件读取失败（权限或被占用），未参与匹配。`);
  }

  if (blind.stoppedEarly) {
    parts.push(
      `搜索因触及文件数上限 ${MAX_FILES} 提前结束，目录树未走完，因此上面的盲区统计本身也不完整。` +
        `缩小 path 再搜。`,
    );
  }

  if (blind.hitCollectCap) {
    parts.push(
      `匹配数已达收集上限 ${MAX_MATCHES_SPILL} 条，扫描就此停止，落盘文件里也可能不是全部匹配，` +
        `盲区统计同样不完整。要更全的结果就缩小 pattern 或分批搜。`,
    );
  }

  if (parts.length === 0) return '';
  return `[搜索盲区]（本次结果不覆盖以下范围，「没搜到」不等于「不存在」）\n- ${parts.join('\n- ')}`;
}

export const grepTool: ToolDef<z.infer<typeof schema>> = {
  name: 'grep',
  description:
    '在目录下按正则搜索文件内容，返回 匹配行（path:line:内容）。自动忽略 node_modules/.git/dist。' +
    '超长单行文件每行只取前 1MB，搜索盲区会在结果里标出。匹配数超过内联上限时完整结果落盘，按结果里的路径取回。' +
    '不能用此工具做精确存在性判断——结果里没有不代表目标不存在。',
  schema,
  access: (input, ctx) => ({ kind: 'read', path: resolvePath(ctx.cwd, input.path ?? '.') }),
  async execute(input, ctx) {
    const root = resolvePath(ctx.cwd, input.path ?? '.');
    // 搜索范围限制在 cwd 内；工具自己落在用户级目录的 overflow/spill 文件也允许取回。
    if (!isPathWithin(ctx.cwd, root) && !isToolOutputPath(ctx.cwd, root)) {
      return fail(`搜索范围超出了当前工作目录。请指定工作目录内的路径。`);
    }
    let re: RegExp;
    try {
      re = new RegExp(input.pattern, input.ignore_case === true ? 'i' : undefined);
    } catch (e) {
      return fail(`无效的正则：${(e as Error).message}`);
    }

    /**
     * path 可以直接指向单个文件——spill 的取回指引就是让模型在落盘文件里搜关键行。
     *
     * 不支持的代价不是少一个功能：walk 只认目录，文件路径会让 readdirSync 抛异常，
     * 而那个异常被 catch 吞掉，最终返回 [无匹配]——模型会把「路径用错」读成
     * 「文件里没有」。同理，路径不存在也必须是明确报错，不能落进空结果：
     * 空结果有两种解释，报错只有一种。
     */
    let rootStat;
    try {
      rootStat = statSync(root);
    } catch {
      return fail(`路径不存在或不可访问：${input.path ?? '.'}`);
    }

    const results: string[] = [];
    const blind: Blind = { unreadable: 0, stoppedEarly: false, hitCollectCap: false, longLines: [] };
    let fileCount = 0;

    /**
     * 收一条匹配。返回 false = 已达收集上限、停止扫描。
     * 两条读取路径与单文件路径共用它，匹配与截断规则因此只有一份，不会分叉。
     * 上限用 MAX_MATCHES_SPILL 而非 MAX_MATCHES：超过内联数后要继续收集供落盘，
     * 内联裁剪在扫描结束后做（见 execute 尾部）。
     */
    const take =
      (rel: string) =>
      (line: string, lineNo: number): boolean => {
        if (re.test(line)) results.push(`${rel}:${lineNo}:${line.slice(0, 300)}`);
        return results.length < MAX_MATCHES_SPILL;
      };

    /** 扫单个文件。体积决定全量读还是流式逐行，两条路径的匹配规则一致。 */
    const scanFile = (file: string, size: number): void => {
      const rel = relative(ctx.cwd, file).replace(/\\/g, '/');
      const t = take(rel);
      if (size <= MAX_FILE_BYTES) {
        // 小文件：一次 syscall 读完更快，且二进制判定能看全文。绝大多数源码在此区间，
        // 保留这条路径是为了性能不退化。
        let text: string;
        try {
          text = readFileSync(file, 'utf8');
        } catch {
          blind.unreadable += 1;
          return;
        }
        if (text.includes('\u0000')) return; // 跳过二进制
        const lines = text.split('\n');
        for (let i = 0; i < lines.length; i++) if (!t(lines[i]!, i + 1)) return;
      } else {
        // 大文件：流式逐行，内存与文件大小解耦。逐行匹配使正则不可能跨行，
        // 因此按行切分与「全量读入再 split」语义等价（详见 grepScan.ts）。
        try {
          if (looksBinaryByHead(file)) return;
          const stat = scanLinesStreaming(file, t);
          if (stat.truncatedLineBytes > 0) {
            blind.longLines.push({ path: file, bytes: stat.truncatedLineBytes });
          }
        } catch {
          blind.unreadable += 1;
        }
      }
    };

    if (rootStat.isFile()) {
      scanFile(root, rootStat.size);
    } else {
      for (const { path: file, size } of walk(root, 0)) {
        if (++fileCount > MAX_FILES) {
          blind.stoppedEarly = true;
          break;
        }
        scanFile(file, size);
        if (results.length >= MAX_MATCHES_SPILL) {
          blind.hitCollectCap = true;
          break;
        }
      }
    }

    const notice = renderBlind(blind, ctx.cwd);

    if (results.length === 0) {
      // 空结果**必须**带上盲区：否则「没搜到」会被直接当成「不存在」。
      return ok(notice === '' ? '[无匹配]' : `[无匹配]\n\n${notice}`);
    }

    // 匹配数超过内联上限：完整清单落盘，内联只给前 MAX_MATCHES 条 + 定位符。
    // 落盘失败（只读工作目录等）时退回旧行为——明说上限、不承诺不存在的文件。
    if (results.length > MAX_MATCHES) {
      const inline = results.slice(0, MAX_MATCHES);
      const full = [...results, ...(notice === '' ? [] : ['', notice])].join('\n');
      const ref = createSpillStore({ cwd: ctx.cwd, sessionId: ctx.sessionId }).save(full, {
        tool: 'grep',
        // 原始 pattern 直接进 suggestedName：safeSegment 会把它清洗成单段安全名，
        // 不需要在这里预截断（截断了反而丢掉可读性）。
        suggestedName: `grep-${input.pattern}.txt`,
      });
      if (ref !== null) {
        const capped = results.length >= MAX_MATCHES_SPILL;
        const detail = capped
          ? `共收集 ${results.length} 条（已达收集上限，文件中也可能不是全部匹配）`
          : `共 ${results.length} 条`;
        let out = inline.join('\n');
        out += `\n\n${formatSpillNotice(ref, { detail })}`;
        if (notice !== '') out += `\n\n${notice}`;
        return ok(out);
      }
      let out = inline.join('\n');
      out += `\n\n[结果已达上限 ${MAX_MATCHES} 条，完整结果未能落盘，可能还有更多匹配]`;
      if (notice !== '') out += `\n\n${notice}`;
      return ok(out);
    }

    let out = results.join('\n');
    if (notice !== '') out += `\n\n${notice}`;
    return ok(out);
  },
};
