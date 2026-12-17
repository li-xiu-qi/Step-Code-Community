#!/usr/bin/env node
/**
 * bin 引导入口。**本文件不得有任何静态 import。**
 *
 * 职责只有一件：在任何应用模块求值之前把 `NODE_ENV` 设好，然后动态加载真实入口
 * `./cli.js`。之所以要单独一个文件来做，是因为静态 import（以及 Ink 时代 tsc JSX
 * transform 自动注入的 `react/jsx-runtime`）都会排在模块体之前执行——赋值写在 cli 里
 * 就已经晚了。
 *
 * 历史：Ink 时代 `react` 与 `react-reconciler` 按 require 时的 `NODE_ENV` 分流成两套
 * 构建，错配时 reconciler 调度静默失效（终端零字节、不抛异常，功能测试全绿）。
 * 2026-08-03 因此确立本引导结构并删除了 `src/env.ts`。M5 移除 Ink 与 react 后那个具体
 * 故障不再可能，结构保留的理由变成「设置点唯一 + 早于一切模块」：依赖里按 NODE_ENV
 * 分支的代码在分发形态下一律走 production，与 bundle 的 esbuild define 折叠一致。
 *
 * 三条分发路径各自的保障：bin（本文件引导）→ 运行时先赋值再动态 import；bundle →
 * esbuild `define` 静态折叠；直跑 `tsx src/cli.ts`（仅开发调试）→ 不设即默认 development。
 *
 * 回归护栏见 tests/env.test.ts（静态断言：本文件无静态 import、先赋值后加载、cli 不设）。
 */

// 不覆盖显式设置：NODE_ENV=development 运行（含 pnpm dev）仍然生效。
//
// 这行与 bundle 脚本的 esbuild `define` 是**两条分发路径各自的手段**，不是重复：
//   - 经 esbuild 的 bundle / SEA：define 在打包期把读取点折叠为常量
//   - tsc 直出 dist/ 与 tsx 直跑开发：不经打包器，只有这行运行时赋值能保证分流正确
//
// esbuild 会为此报 assign-to-define 警告（它看到被 define 的表达式出现在赋值左侧）。
// 该警告在 `scripts/build-bundle.mjs` 里被显式静音，那里记录了完整理由与实测结论。
// **不要为消除警告改写这行的语法**：2026-08-03 实测 `process.env['NODE_ENV']`（方括号）
// 同样被 define 匹配、警告照旧；改用 `const e = process.env; e['NODE_ENV'] ??= ...`
// 虽能消警告，但会让 `tests/env.test.ts` 里防「cli.ts 设置 NODE_ENV」的静态断言失效
// （别名赋值无法可靠地静态识别），等于用一个真实的回归缺口换一条日志的干净。
process.env.NODE_ENV ??= 'production';

// 堆内存保障：长会话（50+ 轮、大 transcript、并发 sub agent 大上下文）下 Node.js 默认
// 堆上限不够，撞限会 FATAL ERROR。检测当前堆上限，若低于目标值则用 execPath 重新拉起
// 进程并附加 --max-old-space-size。无静态 import，走动态 import node:v8 和
// node:child_process。
//
// **SEA 只认 NODE_OPTIONS（2026-10-28 实测，血泪教训）**：分发形态是 SEA 单文件 exe，
// 它把 exe 之后的所有标志当应用参数，Node 启动期参数一个都不认。实测
// `step.exe --max-old-space-size=64 --version` 的堆上限纹丝不动（仍 4192MB）、
// 退出码 0、无任何报错——**完全静默失效**。而同一参数放进 NODE_OPTIONS 立刻生效
// （8192 → 8240MB）。所以 re-exec 时堆参数与取证 flag 必须走 env，argv 里放一份
// 不只是冗余，是「看着有、实际没有」，还会让 SEA 把后续 flag 一并当应用参数吞掉。
//
// 归因勘误（2026-10-12 实测）：本注释此前把 0xC0000409 fail-fast 归到堆 OOM 头上，
// 是错的——堆 OOM 在这台机器实测退出码 134、有 FATAL ERROR 文本、有 report 文件；
// 0xC0000409 是更低层的 __fastfail（V8 CHECK / libuv 断言 / /GS 栈金丝雀），零输出。
// 堆保障仍然必要（防的是 134 那种死法），两类死因不要混。详见
// step-code-product-design/参考资料/TUI与渲染/20261012-0xC0000409闪退取证进展.md。
//
// 目标值策略（2026-10-06 二次修订）：默认 = 物理内存 1/4，钳在 [4096, 8192]MB。
// gemini-cli 的做法是 totalmem×0.5（packages/cli/index.ts getMemoryNodeArgs），
// 但堆上限是「允许涨到的天花板」而非实际占用，64GB 机器给 32GB 天花板会掩盖
// 真泄漏；1/4 在 64GB 机器落 8192（与当天第一次修订的固定值一致），16GB 机器
// 落 4096（贴着 Node 默认 4.3GB 下沿，跳过 re-exec 不折腾）。Node 24 x64 默认堆
// 约 4.3GB，长会话高负载下不够用，撞限是 134 号死法（有 FATAL 文本与 report）。
// STEP_CODE_MAX_HEAP_MB 显式覆盖一切。
const HEAP_ENV_MB = Number(process.env.STEP_CODE_MAX_HEAP_MB);

Promise.all([
  import('node:v8'),
  import('node:child_process'),
  import('node:os'),
  import('node:path'),
  import('./lifecycle.js'),
  import('./stderrRecorder.js'),
  import('./heapOptions.js'),
]).then(async ([v8, cp, osMod, pathMod, life, stderrRec, heap]) => {
  const totalMB = Math.floor(osMod.default.totalmem() / 1048576);
  const TARGET_HEAP_MB =
    HEAP_ENV_MB > 0 ? HEAP_ENV_MB : Math.min(8192, Math.max(4096, Math.floor(totalMB / 4)));
  // V8 致命错误（撞堆上限的 abort、native 崩溃）是 C++ 层直接死，JS 的
  // uncaughtException / exit handler 一个都来不及跑，终端留在污染态且零证据。
  // diagnostic report 是 V8 层自己写的，不经过 JS，是唯一能在这种死法下留现场的
  // 通道。运行时 API 对两条路径（直跑 / re-exec）都生效；reportOnFatalError 覆盖
  // abort 类，heapsnapshot-near-heap-limit 靠 re-exec 参数覆盖（V8 在启动期读取，
  // 运行时 setFlagsFromString 装不上回调）。
  // 落盘到 ~/.step-code 而不是 cwd：快照/报告动辄几百 MB，不能撒到用户的工作目录。
  const diagDir = life.diagDir();
  try {
    process.report.reportOnFatalError = true;
    process.report.directory = diagDir;
  } catch {
    // 老 Node 没有 report API 时不影响启动
  }
  // 生命周期日志：现有取证只覆盖 uncaughtException 与 V8 fatal 两类死法，「干净的
  // process.exit」与「被外部杀死」（关 tab / dwm 连坐）零证据。start/exit 成对
  // 登记后，下次启动能检出上次的非配对 start = 未正常退出。细节见 lifecycle.ts。
  const loadCli = (): void => {
    life.beginLifecycle(diagDir, 'app');
    import('./cli.js').catch((e) => { console.error(e); process.exit(1); });
  };
  // 标记读完即删：它只是 re-exec 防循环的一次性凭证，留在环境里会随工具调用
  // 遗传给孙进程（bash 工具里再跑 step 会误判「已 re-exec」而跳过堆保障，
  // 2026-10-12 冒烟测试实测中招）。清理必须先于堆充足的早退，否则成功重启动
  // 反而会把临时 NODE_OPTIONS 与标记留给应用及其子进程。
  const isReexecChild = process.env.STEP_CODE_HEAP_REEXEC !== undefined;
  delete process.env.STEP_CODE_HEAP_REEXEC;
  const originalNodeOptions = process.env.STEP_CODE_HEAP_ORIGINAL_NODE_OPTIONS;
  delete process.env.STEP_CODE_HEAP_ORIGINAL_NODE_OPTIONS;
  // SEA 在启动期读取 NODE_OPTIONS；进入应用前恢复原值，后续工具进程不继承临时堆参数。
  if (isReexecChild) heap.restoreOriginalNodeOptions(originalNodeOptions);
  const currentHeapMB = v8.default.getHeapStatistics().heap_size_limit / 1024 / 1024;
  if (currentHeapMB >= TARGET_HEAP_MB * 0.9) {
    // 堆够大 → 加载 cli
    loadCli();
    return;
  }
  if (isReexecChild) {
    // 已是 re-exec 进程但仍不够：告警一次，不静默裸跑、不无限重试。
    // 带着现有堆上限继续，让用户在 FATAL ERROR 前有线索。
    //
    // 文案要给出「下一步能做什么」。旧文案只说「可能受系统或容器内存限制」，
    // 把用户引向查系统设置——但实测最常见的原因是 NODE_OPTIONS 被上游覆盖或
    // 进程被容器 cgroup 限死，两者对策完全不同，所以这里同时给出排查方向与
    // 立即可用的兜底（调低目标值让警告消失，代价是放弃长会话余量）。
    const overridden =
      process.env.NODE_OPTIONS !== undefined && !process.env.NODE_OPTIONS.includes('--max-old-space-size');
    console.error(
      `[step] 警告：请求堆上限 ${TARGET_HEAP_MB}MB 未生效（实际约 ${Math.round(currentHeapMB)}MB）。\n` +
        `  长会话在撞到这个上限时会以 FATAL ERROR 退出。\n` +
        (overridden
          ? '  原因：NODE_OPTIONS 已被外部设置且不含 --max-old-space-size，re-exec 的追加被忽略。\n'
          : '  原因：进程可能受容器 cgroup 或系统提交限制约束，V8 无法申请到目标堆。\n') +
        `  处理：设 STEP_CODE_MAX_HEAP_MB=${Math.max(2048, Math.floor(currentHeapMB))} 让目标值与实际一致（消除警告）；\n` +
        '        或解除上述限制后重启，保留更大的堆余量。',
    );
    loadCli();
    return;
  }
  // 堆不够：re-exec 拉起一个带更大堆的子进程。
  //
  // **堆参数只能走 NODE_OPTIONS，不能放 argv。** 实测（2026-10-28）：
  // SEA 二进制把 exe 后的所有标志当应用参数，`--max-old-space-size=64` 传进去
  // 堆上限纹丝不动（仍 4192MB），退出码还是 0——完全静默失效。而同一参数放进
  // NODE_OPTIONS 立刻生效（8240MB）。所以 argv 里那份不是「多一层保险」，是
  // 「看着有、实际没有」，还会让 SEA 把它当应用参数吞掉后续 flag。
  //
  // 历史：这段曾只传 argv（10-12 版），导致 SEA 下每次启动都走完 re-exec 仍不达标，
  // 于是每次打印「堆上限未生效」警告。修法是补齐 NODE_OPTIONS 通道。
  //
  // 转发原有 node 标志（--inspect / --enable-source-maps / --import 等），剔除已存在的
  // --max-old-space-size 避免重复冲突——调试与 source-map 不因 re-exec 静默失效。
  const forwarded = process.execArgv.filter((a) => !a.startsWith('--max-old-space-size'));
  life.beginLifecycle(diagDir, 'reexec-parent');
  // execFileSync 改 spawn + stderr 管道：fail-fast（0xC0000409）死法下 JS 层一个
  // handler 都跑不了，libuv 断言 / V8 fatal 文本只经 fd2 落终端、随进程一起消失
  // （2026-10-12 取证：堆 OOM 实测退出码 134 ≠ 崩溃码 0xC0000409，10-06 的归因有误，
  // 真正死因需要 C 层文本证据）。父进程 tee 一份到 crash-stderr.log 是唯一通道。
  // 行为对价不变：stdin/stdout 仍 inherit，stderr 透传终端；退出码经 'close' 透传。
  const reexecArgs = JSON.stringify(process.argv);
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    // 四个启动期 flag 全部实测在 NODE_OPTIONS 白名单内（--max-old-space-size、
    // --report-on-fatalerror、--heapsnapshot-near-heap-limit、--diagnostic-dir），
    // 走 env 不会触发「not allowed in NODE_OPTIONS」而拒绝启动。
    NODE_OPTIONS: heap.withHeapTarget(process.env.NODE_OPTIONS, TARGET_HEAP_MB, [
      '--report-on-fatalerror',
      '--heapsnapshot-near-heap-limit=1',
      `--diagnostic-dir=${diagDir}`,
    ]),
    STEP_CODE_HEAP_REEXEC: '1',
    STEP_CODE_HEAP_REEXEC_ARGS: reexecArgs,
  };
  if (process.env.NODE_OPTIONS !== undefined) {
    childEnv.STEP_CODE_HEAP_ORIGINAL_NODE_OPTIONS = process.env.NODE_OPTIONS;
  }
  const child = cp.spawn(
    process.execPath,
    [
      // 这里不放任何 Node 启动期 flag：见上方注释，SEA 会当应用参数吞掉。
      ...forwarded,
      ...process.argv.slice(1),
    ],
    {
      stdio: ['inherit', 'inherit', 'pipe'],
      env: childEnv,
    },
  );
  stderrRec.attachStderrRecorder(child, pathMod.join(diagDir, 'crash-stderr.log'));
  let spawnFailed = false;
  child.on('error', (e) => {
    // 拉起失败（ENOENT 等）：不会有 'close' 之外的可靠退出事件，直接按失败收尾
    spawnFailed = true;
    life.recordChildExit(diagDir, null, null);
    console.error('heap re-exec failed:', e);
    process.exit(1);
  });
  // 用 'close' 而非 'exit'：'exit' 时 stdio 可能还有未排空的缓冲（fail-fast 前的
  // 断言文本恰好在其中），'close' 等管道排空后才触发，记录与透传都完整。
  child.on('close', (code, signal) => {
    if (spawnFailed) return;
    // 父进程是子进程终态的唯一见证者：子进程被信号杀死/异常退出时 status/signal
    // 都在这里。这一行必须在 process.exit 之前落盘。
    life.recordChildExit(diagDir, code, signal);
    process.exit(code ?? 1);
  });
});
