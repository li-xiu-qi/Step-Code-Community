#!/usr/bin/env node
/**
 * 轻量入口：只处理 --help/--version 和两个无头子命令（doctor/export-debug-zip），
 * ACP 进入独立的协议服务入口，交互和任务命令才加载完整 CLI。
 *
 * 启动性能：`step-code --help` 只加载 commander + buildInfo（< 1s），
 * 不再触发 44 个静态 import 的全量模块树求值。
 */
import { Command } from 'commander';
import { versionLine } from './buildInfo.js';

const program = new Command();
program
  .name('step')
  .description('Step Code — 终端编码 agent，由阶跃 Step 系列模型驱动')
  .version(versionLine())
  // 允许位置参数（用于 `step-code sessions [list|show|delete] <id>` 子命令检测）
  .allowExcessArguments(true)
  .allowUnknownOption(true) // doctor config 的 --test-capabilities 是位置参数，不是 commander 选项
  .option('-p, --print [prompt]', '非交互模式：执行单条指令，流式打印结果后退出。prompt 可省略，从 stdin 读取')
  .option('--reflect', '非交互模式：回顾指定/最近会话的完整历史，提炼可复用方法论经验后打印退出')
  .option('-C, --cwd <dir>', '指定工作目录，默认当前目录')
  .option('-y, --yolo', '权限模式 yolo：全部工具放行，从不确认')
  .option('--auto', '权限模式 auto：写文件放行，bash 需确认')
  .option('--mode <mode>', '工作模式：code（默认）或 writing')
  .option('-c, --continue', '恢复本工作目录下最近的一个会话')
  .option('--session <id>', '恢复指定 id 的会话')
  .option('-r, --resume [id]', '恢复会话：带 id 直接恢复；不带 id 打开交互选择器')
  .option('--fork <id>', '从指定会话分叉出一个新会话（副本），源会话不动')
  .option('--output-format <fmt>', '非交互输出格式：text（默认）、stream-json 或 json', 'text')
  .option('--model <name>', '覆盖模型（config.model）')
  .option('--provider <name>', '覆盖服务商（stepfun|anthropic|openai|openai_responses），未同时指定 model/base_url 时按其预设补默认')
  // pi-tui 前端是默认交互界面，--pi 为旧兼容开关
  .option('--pi', '用 pi-tui 前端渲染交互界面')
  .option('--no-skills', '禁用 skill 清单注入（调试用：排除 skill 路由对模型的干扰）')
  .option('--no-agents-md', '禁用 AGENTS.md 加载（调试用：排除项目约定对模型的干扰）')
  .option('--acp', 'ACP 服务端模式：stdin/stdout JSON-RPC，供 IDE 等外部工具驱动')
  .option('--rpc', 'Step Code 原生 JSON-RPC 服务端模式');

// 堆重启动会插入 Node 诊断参数，直接 parse() 会错位吞掉第一个业务参数。
// 优先使用 main.ts 保存的原始 argv，并在读取后删除，避免继续传给孙进程。
const reexecArgs = process.env.STEP_CODE_HEAP_REEXEC_ARGS;
delete process.env.STEP_CODE_HEAP_REEXEC_ARGS;
const argv = reexecArgs === undefined ? process.argv : JSON.parse(reexecArgs) as string[];
program.parse(argv);

// --help / --version 由 commander 在 parse() 内处理并 process.exit，不会执行到此。
// init / setup / doctor / export-debug-zip 是轻量独立子命令，用动态 import 避免加载 agent 栈。
const args0 = program.args[0];

if (args0 === 'init' || args0 === 'setup') {
  const { configureLogger } = await import('./utils/logger.js');
  const { FIRST_RUN_DOCS_URL, runFirstRunPi } = await import('./tui-pi/FirstRun.js');
  const { t } = await import('./i18n.js');
  configureLogger({ mode: 'headless' });
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.stderr.write(`${t('firstRun.initRequiresTty', { url: FIRST_RUN_DOCS_URL })}\n`);
    process.exit(1);
  }
  const res = await runFirstRunPi({ mode: 'init' });
  if (res.kind === 'configured') {
    process.stdout.write(`${t('firstRun.initDone', { provider: res.provider, model: res.model })}\n`);
    process.exit(0);
  }
  if (res.kind === 'docs') {
    process.stderr.write(`${t('firstRun.docsNotice', { url: res.url })}\n`);
    process.exit(0);
  }
  process.stderr.write(`${t('firstRun.initCancelled')}\n`);
  process.exit(0);
}

if (args0 === 'export-debug-zip') {
  const { configureLogger } = await import('./utils/logger.js');
  const { SessionStore } = await import('./session/store.js');
  const { runExportDebugZip } = await import('./session/debugCli.js');
  const { resolve } = await import('node:path');
  configureLogger({ mode: 'headless' });
  const cwd = program.opts().cwd !== undefined ? resolve(program.opts().cwd) : process.cwd();
  // --all 标志：把子 agent 全量日志也打进去（默认不打，子 agent 多时体积远超主会话）
  const includeSubagents = program.args.includes('--all');
  const res = await runExportDebugZip({
    store: new SessionStore(),
    cwd,
    sessionId: program.args.find((a) => !a.startsWith('--')),
    ...(includeSubagents ? { includeSubagents: true } : {}),
  });
  if (res.stdout !== undefined) process.stdout.write(res.stdout);
  if (res.stderr !== undefined) process.stderr.write(res.stderr);
  process.exit(res.code);
}

if (args0 === 'doctor') {
  const { configureLogger } = await import('./utils/logger.js');
  const { runDoctorConfig } = await import('./config/doctor.js');
  configureLogger({ mode: 'headless' });
  if (program.args[1] !== 'config') {
    process.stderr.write('usage: step-code doctor config [path] [--test-capabilities]\n');
    process.exit(1);
  }
  const testCapabilities = program.args.includes('--test-capabilities');
  const res = await runDoctorConfig(program.args[2], { testCapabilities });
  if (res.stdout !== undefined) process.stdout.write(res.stdout);
  if (res.stderr !== undefined) process.stderr.write(res.stderr);
  process.exit(res.code);
}

// step skill usage [global] [json]：只读 Skill 激活统计，不创建 provider、不访问模型 API。
if (args0 === 'skill') {
  if (program.args[1] !== 'usage') {
    process.stderr.write('usage: step skill usage [global] [json]\n');
    process.exit(1);
  }
  const tokens = program.args.slice(2);
  const unknown = tokens.filter((a) => a !== 'global' && a !== 'json');
  if (unknown.length > 0) {
    process.stderr.write(`未知参数：${unknown.join('、')}。用法：step skill usage [global] [json]\n`);
    process.exit(1);
  }
  const { configureLogger } = await import('./utils/logger.js');
  const { runSkillUsageCommand } = await import('./session/skillActivationCommand.js');
  const { resolve } = await import('node:path');
  configureLogger({ mode: 'headless' });
  const cwd = program.opts().cwd !== undefined ? resolve(program.opts().cwd) : process.cwd();
  const res = await runSkillUsageCommand({
    cwd,
    scope: tokens.includes('global') ? 'global' : 'cwd',
    format: tokens.includes('json') ? 'json' : 'table',
  });
  process.stdout.write(res.stdout);
  process.exit(res.code);
}

// step tool usage [global] [json]：只读工具调用统计，不创建 provider、不访问模型 API。
// 数据源是会话 wire 的 tool.settle 事件，不需要额外埋点，统计口径与会话历史一致。
if (args0 === 'tool') {
  if (program.args[1] !== 'usage') {
    process.stderr.write('usage: step tool usage [global] [json]\n');
    process.exit(1);
  }
  const tokens = program.args.slice(2);
  const unknown = tokens.filter((a) => a !== 'global' && a !== 'json');
  if (unknown.length > 0) {
    process.stderr.write(`未知参数：${unknown.join('、')}。用法：step tool usage [global] [json]\n`);
    process.exit(1);
  }
  const { configureLogger } = await import('./utils/logger.js');
  const { runToolUsageCommand } = await import('./session/toolUsageCommand.js');
  const { resolve } = await import('node:path');
  configureLogger({ mode: 'headless' });
  const cwd = program.opts().cwd !== undefined ? resolve(program.opts().cwd) : process.cwd();
  const res = await runToolUsageCommand({
    cwd,
    scope: tokens.includes('global') ? 'global' : 'cwd',
    format: tokens.includes('json') ? 'json' : 'table',
  });
  process.stdout.write(res.stdout);
  process.exit(res.code);
}

// step cache [global] [json]：只读缓存存活率统计，不创建 provider、不访问模型 API。
// 数据源是 model.usage 事件的 cacheMissReason 字段，需要升级后产生的新会话才有。
if (args0 === 'cache') {
  const tokens = program.args.slice(1);
  const unknown = tokens.filter((a) => a !== 'global' && a !== 'json');
  if (unknown.length > 0) {
    process.stderr.write(`未知参数：${unknown.join('、')}。用法：step cache [global] [json]\n`);
    process.exit(1);
  }
  const { configureLogger } = await import('./utils/logger.js');
  const { runCacheCommand } = await import('./session/cacheCommand.js');
  const { resolve } = await import('node:path');
  configureLogger({ mode: 'headless' });
  const cwd = program.opts().cwd !== undefined ? resolve(program.opts().cwd) : process.cwd();
  const res = await runCacheCommand({
    cwd,
    scope: tokens.includes('global') ? 'global' : 'cwd',
    format: tokens.includes('json') ? 'json' : 'table',
  });
  process.stdout.write(res.stdout);
  process.exit(res.code);
}

// step update：SEA 自更新（GitHub Release 下载 + sha256 校验 + 冒烟 + 替换重启）。
// --check 只查不装；--force 绕过禁用环境变量。动态 import：--help 路径不加载本模块。
if (args0 === 'update') {
  const { configureLogger } = await import('./utils/logger.js');
  const { runUpdateCommand, checkForUpdate } = await import('./update.js');
  configureLogger({ mode: 'headless' });
  const rest = program.args.slice(1);
  if (rest.includes('--check')) {
    const res = await checkForUpdate({ force: true });
    switch (res.status) {
      case 'available':
        process.stdout.write(`发现新版本 ${res.latestVersion}（当前 ${res.currentVersion}）。运行 step update 升级。\n`);
        process.exit(0);
        break;
      case 'up-to-date':
        process.stdout.write(`已是最新版本 ${res.currentVersion}。\n`);
        process.exit(0);
        break;
      case 'source-install':
        process.stderr.write(`${res.message}\n`);
        process.exit(2);
        break;
      case 'disabled':
        process.stdout.write('更新检查已被环境变量禁用。\n');
        process.exit(0);
        break;
      default:
        process.stderr.write(`${res.message ?? '检查失败'}\n`);
        process.exit(1);
    }
  }
  // 透传给重启进程的 argv：剥掉 update 与 --check/--force，避免重启后重入更新逻辑
  const relaunchArgv = rest.filter((a) => a !== '--check' && a !== '--force');
  const res = await runUpdateCommand({ argv: relaunchArgv, force: rest.includes('--force') });
  process.stdout.write(`${res.message}\n`);
  process.exit(res.status === 'error' ? 1 : res.status === 'source-install' ? 2 : 0);
}

if ((program.opts().acp === true || program.opts().rpc === true) && args0 !== 'sessions' && args0 !== 'subagents') {
  const { runAcp } = await import('./acp/entry.js');
  try {
    const options = program.opts();
    if (options.acp && options.rpc) throw new Error('--acp 与 --rpc 只能选择一个');
    await runAcp(options, options.rpc ? 'native' : 'acp');
    process.exit(0);
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
    process.exitCode = 1;
  }
} else {
  const { runApp } = await import('./cli-app.js');
  await runApp(program);
}
