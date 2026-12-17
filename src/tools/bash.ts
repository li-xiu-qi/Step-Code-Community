import { spawn, type ChildProcess } from 'node:child_process';
import { z } from 'zod';
import { fail, failWithCode, ok, type ToolContext, type ToolDef, type ToolResult } from './types.js';
import { resolveShell, winPathToWsl, rewriteNulRedirect, type ResolvedShell } from './shellResolve.js';
import { createOutputCollector, renderOutputNotes, type OutputSnapshot } from './bashOutput.js';
import { truncateMiddle } from '../agent/toolResultLimit.js';
import { createDrainWindow, DRAIN_IDLE_MS, DRAIN_MAX_MS, terminateProcTree } from '../agent/background/manager.js';

const schema = z.object({
  command: z.string().describe('要执行的 shell 命令。'),
  timeout: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('超时秒数，默认 60，上限 300。'),
  run_in_background: z
    .boolean()
    .optional()
    .describe('true 则后台执行并立即返回 task_id（用 task_list/task_output/task_stop 管理），不阻塞当前回合。'),
});

const DEFAULT_TIMEOUT = 60;
/** 前台命令的绝对超时上限（秒）。schema 已声明此上限；超过会按此值执行并在结果中告知模型。 */
const MAX_TIMEOUT = 300;
const MAX_OUTPUT = 30_000;

/**
 * 按 shell family 预处理命令与工作目录。
 * - WSL：wsl.exe 是 Windows 程序，cwd 传原生 Windows 路径给 spawn；bash 内部工作目录
 *   通过命令前加 `cd /mnt/...` 显式切换。同时把 NUL 重定向改写成 /dev/null。
 * - posix/busybox：cwd 直接用原生路径（Git Bash 的 bash.exe 认 Windows 路径，转 /c/ 反而报错）；
 *   NUL 重定向改写成 /dev/null。
 * - powershell：命令与 cwd 原样透传（none 在 execute 入口已拦截，走不到这里）。
 * 返回处理后的 command 与传给 spawn 的 cwd。
 * 导出供单元测试直接验证各 family 的处理（生产路径只在本模块内调用）。
 */
export function prepareCommand(
  command: string,
  shell: ResolvedShell,
  cwd: string,
): { command: string; cwd: string } {
  if (shell.family === 'wsl') {
    const wslCwd = winPathToWsl(cwd);
    const withCd = wslCwd ? `cd '${wslCwd.replace(/'/g, "'\\''")}' && ${command}` : command;
    return { command: rewriteNulRedirect(withCd), cwd };
  }
  if (shell.family === 'posix' || shell.family === 'busybox') {
    return { command: rewriteNulRedirect(command), cwd };
  }
  return { command, cwd };
}

/**
 * 截断超长输出并附上收集阶段的损失说明。
 *
 * 两层截断必须分别交代，因为它们的可恢复性完全不同：
 *
 * - **展示截断**（超过 MAX_OUTPUT）：内容还在内存里，只是没全给模型看，所以只需报长度；
 * - **收集丢弃**（超过内存预算）：内容已经不在内存里。有溢出文件时可从文件恢复，
 *   没有时彻底丢失。
 *
 * 「共 N 字符」的 N 只是**内存收集到的长度**，触顶后不再增长。单独看它会把 50MB 说成
 * 10MB；所以它后面必须紧跟丢弃说明，两段并存才不误导。
 *
 * ## 展示截断为什么必须保尾部
 *
 * 原实现是 `out.slice(0, MAX_OUTPUT)`——**只保头**。对失败的命令这恰好切掉了唯一有用的
 * 部分：报错几乎总在输出末尾。这一层与收集层的 stdout/stderr 分流是**同一个问题的两半**，
 * 只修收集层拿不到收益——错误信息刚被保进内存，转头又被展示截断切掉。
 *
 * 因此改用与工具结果兜底同一个中间截断（头 60% + 尾 40%，中间标注省略量），
 * 复用 `truncateMiddle` 而不另写一份，避免两处截断行为漂移。
 */
function truncateOutput(snap: OutputSnapshot, canDelegate: boolean, cwd: string): string {
  const notes: string[] = [];
  const out = snap.text;
  let body = out;
  if (out.length > MAX_OUTPUT) {
    body = truncateMiddle(out, MAX_OUTPUT);
    notes.push(`输出已截断，共 ${out.length} 字符`);
  }
  notes.push(...renderOutputNotes(snap, { canDelegate, cwd }));
  if (notes.length === 0) return out;
  return `${body}\n\n[${notes.join('；')}]`;
}

/**
 * 渲染中断 / 超时即杀路径的工具结果：已收集的输出 + 状态后缀。
 *
 * 这两条路径原先只返回一句结论（「用户中断，命令已终止。」/「命令超时后被终止。」），
 * 被截断的输出完全没进结果——模型只知道命令没了，不知道该中断前跑出了什么。
 * 改为交出 `truncateOutput` 的输出（含落盘/丢弃说明），末尾挂状态后缀说明「为什么不完整」。
 *
 * 后缀进输出尾部而非只改结论措辞，是为了让模型在同一处看到「结果」和「为什么不完整」，
 * 与正常退出路径的 `[退出码：N]` 标注对称。
 *
 * 空输出时退回纯结论：命令还没产出任何字节就被杀时，挂状态后缀没有意义，
 * 一句结论比「\n\n[命令被中断...]」更干净。
 */
function renderInterrupted(
  snap: OutputSnapshot,
  canDelegate: boolean,
  cwd: string,
  suffix = '[命令被中断，以上输出不完整]',
): string {
  const body = truncateOutput(snap, canDelegate, cwd);
  if (body === '') return `命令被用户中断，未产生输出。${suffix}`;
  return `${body}\n\n${suffix}`;
}

/**
 * 前台执行命令：async spawn + 自行计时（不再用 spawnSync 的超时即杀）。
 * 四种结局：正常退出（按退出码返回）、用户 Esc 中断（杀进程报错）、用户主动转后台、前台超时。
 * 支持后台任务时进程启动即登记为前台任务：用户按键可主动转后台；前台超时默认也不杀——
 * 翻 detached 标志重武装后台超时，tool_result 正常返回；登记失败、配置关闭或上下文
 * 不支持后台任务时保持旧行为（超时即杀报错）。
 */
function runForeground(
  command: string,
  shell: ResolvedShell,
  spawnCwd: string,
  ctx: ToolContext,
  timeoutSec: number,
): Promise<ToolResult> {
  return new Promise<ToolResult>((resolve) => {
    if (ctx.signal?.aborted) {
      resolve(fail('用户中断，命令已终止。'));
      return;
    }
    let proc: ChildProcess;
    try {
      proc = spawn(shell.cmd, shell.args(command), {
        cwd: spawnCwd,
        // stdin 立即 EOF：agent 无 stdin 通道，pipe 永不关闭会让读 stdin 的命令挂起
        stdio: ['ignore', 'pipe', 'pipe'],
        // POSIX 独立进程组，中断/超时杀整组防孙进程逃逸；Windows 杀树靠 taskkill /T
        detached: process.platform !== 'win32',
      });
    } catch (e) {
      resolve(fail(`命令执行异常：${(e as Error).message}`));
      return;
    }

    let settled = false;
    const { onToolActivity, toolCallId } = ctx;
    // A quiet foreground child still owns this invocation. Its own deadline
    // bounds these updates, and no command output is sent by the timer.
    const activityTimer = onToolActivity && toolCallId && proc.pid !== undefined
      ? setInterval(() => {
          if (!ctx.signal?.aborted && proc.exitCode === null && proc.signalCode === null) {
            onToolActivity(toolCallId);
          }
        }, 5_000)
      : undefined;
    activityTimer?.unref();
    /**
     * 输出收集：两条流**分别记账**，触顶后溢出落盘（细节与理由见 bashOutput.ts 顶部）。
     *
     * 这里最关键的一点是分流本身：合用一个预算时，一条刷满 10MB stdout 的失败命令会把
     * 尾部 stderr 里的错误信息整段挤掉，而那几行恰恰是模型唯一需要的内容。
     */
    const collector = createOutputCollector({ cwd: ctx.cwd });
    const onStdout = (chunk: Buffer): void => {
      collector.append(chunk, 'stdout');
    };
    const onStderr = (chunk: Buffer): void => {
      collector.append(chunk, 'stderr');
    };
    // onStdout/onStderr 不在此处提前挂：它们已在下面的主监听块里注册，EventEmitter 允许
    // 同一函数重复 add，早挂一次会让每个 chunk 被 append 两遍（输出整体翻倍），
    // 且 cleanup 的单次 removeListener 摘不干净，转后台后会留下孤儿监听继续往已关闭的收集器里写。
    /** 有子 agent 可用时，溢出文件的恢复指引优先建议委派（避免把整份日志拉进当前上下文）。 */
    const canDelegate = ctx.runSubagent !== undefined;

    // 启动即登记前台任务（detached=false）：前台期间输出收集与计时归这里，
    // 转后台时 manager 以 getPartialOutput 当前值为起点接管。登记失败（并发上限等）
    // 退化为不支持后台的行为（超时即杀）。
    let taskId: string | undefined;
    if (ctx.bashAutoBackgroundOnTimeout !== false && ctx.background !== undefined) {
      try {
        taskId = ctx.background.registerForeground(command, proc, () => collector.snapshot().text, () => ({
          outputComplete: collector.snapshot().outputComplete,
        }));
      } catch {
        taskId = undefined;
      }
    }

    /** 清理前台计时与自身监听。必须按引用摘除：转后台后 manager 在同一进程上挂了自己的监听，全量摘除会误伤。 */
    const cleanup = (): void => {
      clearTimeout(timer);
      clearInterval(activityTimer);
      drain.clear();
      ctx.signal?.removeEventListener('abort', onAbort);
      proc.removeListener('close', onClose);
      proc.removeListener('exit', onExit);
      proc.removeListener('error', onError);
      proc.stdout?.removeListener('data', onStdout);
      proc.stderr?.removeListener('data', onStderr);
      proc.stdout?.removeListener('data', onStdoutData);
      proc.stderr?.removeListener('data', onStderrData);
      proc.stdout?.removeListener('end', onStdoutEnd);
      proc.stderr?.removeListener('end', onStderrEnd);
      collector.close();
    };
    const finish = (r: ToolResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(r);
    };

    const onAbort = (): void => {
      // 已转后台的任务独立于回合存活：中断只杀还在前台的进程
      if (taskId !== undefined && ctx.background?.isDetached(taskId) === true) return;
      // Esc 也是前台任务终态：先结算管理器，释放 activeCount 与前台等待方，再清理进程监听。
      if (taskId !== undefined) ctx.background?.settleForeground(taskId, null, '用户中断');
      // 不在这里 finish：进程刚被杀，管道里可能还有中断前写出的输出没被读走。
      // 立即快照会把刚 echo 的输出丢掉（实测 Windows 高负载下 data 事件还没到）。
      // 改为标记中断、杀进程、武装排空窗口，等 stdout/stderr end 或 idle 兜底后再结算。
      aborted = true;
      terminateProcTree(proc);
      drain.open();
    };
    ctx.signal?.addEventListener('abort', onAbort, { once: true });

    const onError = (e: Error): void => {
      if (taskId !== undefined) ctx.background?.settleForeground(taskId, null, e.message);
      finish(fail(`命令执行失败：${e.message}`));
    };
    let stdoutEnded = false;
    let stderrEnded = false;
    let aborted = false;
    let exitCode: number | null = null;

    const onStdoutEnd = (): void => {
      stdoutEnded = true;
      maybeFinish();
    };
    const onStderrEnd = (): void => {
      stderrEnded = true;
      maybeFinish();
    };
    const onStdoutData = (): void => { drain.poke(); };
    const onStderrData = (): void => { drain.poke(); };
    const onClose = (code: number | null): void => {
      exitCode = code;
      maybeFinish();
    };
    // exit 之后 stdio 可能还有孙进程写来的数据在排空。不能无限等 end/close（管道写端被
    // 孙进程持有时它们永不触发），也不能像从前那样 exit 后固定 500ms 一刀切——那会切掉
    // 还在流的输出。改为双闸：持续有输出就续等（空闲闸到点判为排空），硬上限强制收。
    // 阈值取值理由见 manager.ts 的 DRAIN_IDLE_MS 注释。
    const drain = createDrainWindow({
      idleMs: DRAIN_IDLE_MS,
      maxMs: DRAIN_MAX_MS,
      onGiveUp: () => {
        stdoutEnded = true;
        stderrEnded = true;
        maybeFinish();
      },
    });
    const onExit = (code: number | null): void => {
      if (exitCode === null) exitCode = code;
      maybeFinish();
      drain.open();
    };
    /** 等 exit（或中断兜底）+ stdout end + stderr end 齐了再 snapshot：避免管道被孙进程持有时永远等不到 close。 */
    const maybeFinish = (): void => {
      if (!stdoutEnded || !stderrEnded) return;
      // 中断路径下 exit 事件可能还没到（或压根不来），只要排空窗口已兜底就允许结算；
      // 正常路径仍坚持 exit 先到，避免把「还没退出」当成「已退出」汇报。
      if (exitCode === null && !aborted) return;
      if (settled) return;
      // 走到这里说明已排空（end 自然到达或窗口到点），摘掉窗口定时器避免它随后误触发
      drain.clear();
      if (taskId !== undefined) ctx.background?.settleForeground(taskId, exitCode);
      if (ctx.signal?.aborted || aborted) {
        // 中断也要交出已收集的输出并标注原因：只说「已终止」却不给输出，
        // 模型不知道该中断前跑出了什么。状态后缀进输出尾部，与正常退出的退出码标注对称。
        finish(fail(renderInterrupted(collector.snapshot(), canDelegate, ctx.cwd)));
        return;
      }
      const text = truncateOutput(collector.snapshot(), canDelegate, ctx.cwd);
      const code = exitCode ?? 0;
      if (code !== 0) {
        // 非零退出：按 bash 约定填 errorCode（126=权限拒绝, 127=命令不存在），
        // 供 runTurn 的分类提示使用。其他退出码不填，由 stderr 模式匹配兜底。
        const errorCode = code === 126 ? 'PERMISSION_DENIED' : code === 127 ? 'COMMAND_NOT_FOUND' : undefined;
        finish(errorCode !== undefined
          ? failWithCode(`${text}\n\n[退出码：${code}]`, errorCode)
          : fail(`${text}\n\n[退出码：${code}]`));
      } else {
        finish(ok(text === '' ? '[命令执行完毕，无输出]' : text));
      }
    };
    proc.on('error', onError);
    proc.on('close', onClose);
    proc.on('exit', onExit);
    proc.stdout?.on('data', onStdout);
    proc.stderr?.on('data', onStderr);
    proc.stdout?.on('data', onStdoutData);
    proc.stderr?.on('data', onStderrData);
    proc.stdout?.on('end', onStdoutEnd);
    proc.stderr?.on('end', onStderrEnd);

    // 第三方结算源：前台任务被转后台（用户主动 / 前台超时自动）。
    // 终态（terminal）由 close/error 路径结算，这里直接忽略。
    if (taskId !== undefined && ctx.background !== undefined) {
      const background = ctx.background;
      const id = taskId;
      void background.waitForegroundRelease(id).then((reason) => {
        if (settled || reason === 'terminal') return;
        const snap = collector.snapshot();
        const partial = snap.text === '' ? '（暂无输出）' : truncateOutput(snap, canDelegate, ctx.cwd);
        // 空结果的两种解释：命令跑完了没输出，还是命令没跑完被截断。
        // 走到这里说明命令仍在后台运行（close 路径不会到达），退出码未知，
        // 所以一律标记未完成——这是唯一能挡住「拿截断输出当已完成检索」的地方。
        const lead =
          reason === 'detached'
            ? `命令已转为后台任务 ${id} 继续运行，不再阻塞当前回合。`
            : `命令超过前台超时（${timeoutSec}s），已转为后台任务 ${id} 继续运行，不再阻塞当前回合。`;
        const verdict =
          `\n【未完成】以上是截断输出，不是完整结果。退出码未知，命令仍在后台运行。不要据此判定任何「不存在 / 零命中 / 已清零」——截断输出与零命中在视觉上无法区分。完整结果用 task_output ${id} 或 task_wait ${id} 取。`;
        finish(
          ok(
            `${lead}${verdict}任务到达终态时你会收到完成通知；也可用 task_list 查看状态、task_output 看输出、task_stop 终止。\n\n已收集的部分输出：\n${partial}`,
          ),
        );
      });
    }

    const timer = setTimeout(() => {
      if (settled) return;
      if (taskId === undefined || ctx.background === undefined) {
        // 配置关闭或上下文不支持后台：保持旧行为，超时即杀返回错误
        terminateProcTree(proc);
        // 同样交出已收集的输出并标注超时原因：只说「超时被终止」却不给输出，
        // 模型不知道该超时前跑出了什么。与中断路径共用状态后缀逻辑。
        const timedOut = renderInterrupted(
          collector.snapshot(),
          canDelegate,
          ctx.cwd,
          `[命令超时（${timeoutSec}s）后被终止，以上输出不完整]`,
        );
        finish(fail(timedOut));
        return;
      }
      // 前台超时 = 自动转后台，由 waitForegroundRelease 路径统一结算；
      // 返回 false（恰已终态的竞争）时不动作，close 路径会正常结算
      ctx.background.detach(taskId, true);
    }, timeoutSec * 1000);
  });
}

export const bashTool: ToolDef<z.infer<typeof schema>> = {
  name: 'bash',
  description:
    '执行一条 shell 命令并返回合并后的 stdout+stderr。用场景：运行脚本、安装依赖、git 操作、构建、测试。不用场景：交互式程序（vim/python REPL）——用 run_in_background=true。超时默认 60s，上限 300s。耗时未知的遍历类命令（全库 grep -r / find / du）要么显式给 timeout，要么直接 run_in_background=true 再 task_wait，不要用默认 60s 赌它能跑完——赌输会拿到截断输出，而截断输出与「零命中」在视觉上无法区分。',
  schema,
  async execute(input, ctx) {
    const shell = resolveShell();
    if (shell.family === 'none') {
      return fail(
        'Windows 上未找到可用的 shell 解释器（Git Bash / WSL / busybox / PowerShell 都没有），无法执行命令。请安装 Git for Windows（提供 Git Bash），或把 bash.exe 绝对路径设到环境变量 STEP_SHELL_PATH。',
      );
    }
    const prepared = prepareCommand(input.command, shell, ctx.cwd);

    // 后台执行：起进程、注册、立即返回 task_id
    if (input.run_in_background === true) {
      if (ctx.background === undefined) {
        return fail('当前上下文不支持后台任务。');
      }
      try {
        const id = ctx.background.start(
          input.command,
          shell.cmd,
          shell.args(prepared.command),
          prepared.cwd,
        );
        return ok(
          `已在后台启动任务 ${id}。任务到达终态时你会自动收到完成通知，不要起了就立刻等待或反复轮询；确需查看时用 task_list 看状态、task_output 看输出、task_stop 终止。`,
        );
      } catch (e) {
        return fail((e as Error).message);
      }
    }

    const requestedSec = input.timeout ?? DEFAULT_TIMEOUT;
    const timeoutSec = Math.min(requestedSec, MAX_TIMEOUT);
    const clamped = requestedSec > MAX_TIMEOUT;
    const result = await runForeground(prepared.command, shell, prepared.cwd, ctx, timeoutSec);
    if (clamped) {
      const notice = `【超时已限制】请求 ${requestedSec}s 超过前台上限 ${MAX_TIMEOUT}s，已按 ${timeoutSec}s 执行。`;
      return { ...result, content: `${notice}\n${result.content}` };
    }
    return result;
  },
};
