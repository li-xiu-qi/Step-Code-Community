/**
 * 进程级输入驱动测试：真 spawn dist/main.js（pipe stdio），往 stdin 注入 SGR 鼠标
 * 序列，断言 UI 有响应帧。
 *
 * 存在意义：图片点击预览的链路是「终端上报 → pi-tui 分发 → focus 组件 handleInput
 * → 命中区域表 → 开浮层」。前三段在单测里全部离线绿灯之后，仍出现过真机点击无
 * 反应、只能靠用户截图定位的情况（2026-09-28）。本测试把中段钉在 CI 能跑的
 * 形态：pipe 不是 TTY，但 stdin 的字节一样进 pi-tui 的 data 流，注入的 SGR
 * 序列与真终端上报同形。ready 态无动画，「注入后有新输出」即可判定输入链活着。
 *
 * 不断言画面内容（那是 WT 的职责，属真机项），只守「输入 → 响应」不断裂与
 * 进程存活。依赖 dist/ 已构建，未构建则跳过（与 firstFrameSmoke 同策略）。
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const entry = join(repoRoot, 'dist', 'main.js');
const hasDist = existsSync(entry);

const SGR_PRESS = '\x1b[<0;5;5M'; // 左键 press，第 5 列第 5 行

async function driveApp(inject: string): Promise<{ bytes: number; delta: number; alive: boolean }> {
  const env = { ...process.env };
  delete env['NODE_ENV'];
  delete env['VITEST'];
  delete env['VITEST_WORKER_ID'];
  // 生命周期日志隔离：测试收尾用 SIGTERM 杀子进程，不写 exit 记录，
  // 不隔离的话每轮全量测试都会让下次真机启动误报「上次未正常退出」。
  env['STEP_CODE_DIAG_DIR'] = mkdtempSync(join(tmpdir(), 'step-diag-'));
  // 跳过堆重拉起（2026-10-06 起默认目标 8192MB 会触发 re-exec 父子结构）：
  // 测试收尾 SIGTERM 只杀父进程会让孙进程孤儿化泄漏，且多一跳启动延迟。
  env['STEP_CODE_MAX_HEAP_MB'] = '512';

  const child = spawn(process.execPath, [entry], { cwd: repoRoot, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let bytes = 0;
  let exited = false;
  const onData = (chunk: Buffer): void => {
    bytes += chunk.length;
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.once('exit', () => {
    exited = true;
  });

  // 等首帧（welcome + chrome），ready 态无动画，之后的字节增量只能来自输入响应
  await new Promise<void>((resolve) => {
    const t = setTimeout(resolve, 8000);
    const iv = setInterval(() => {
      if (bytes > 200 || exited) {
        clearInterval(iv);
        clearTimeout(t);
        resolve();
      }
    }, 50);
  });
  const before = bytes;
  child.stdin!.write(inject);
  await new Promise<void>((resolve) => setTimeout(resolve, 1500));
  const delta = bytes - before;
  const alive = !exited;
  child.kill();
  await new Promise<void>((resolve) => child.once('exit', () => resolve()));
  return { bytes, delta, alive };
}

async function driveMouseApp(): Promise<{ bytes: number; alive: boolean; log: string }> {
  const home = mkdtempSync(join(tmpdir(), 'step-mouse-home-'));
  mkdirSync(join(home, '.step-code'), { recursive: true });
  const env = { ...process.env };
  delete env['NODE_ENV'];
  delete env['VITEST'];
  delete env['VITEST_WORKER_ID'];
  // 鼠标诊断写入隔离 HOME，既避免读取真实用户日志，也让每次断言只对应本次注入。
  env['HOME'] = home;
  env['USERPROFILE'] = home;
  env['STEP_CODE_DEBUG_MOUSE'] = '1';
  // 隔离 HOME 没有真实配置；提供仅用于跳过首次配置向导的伪 key，本测试不会发模型请求。
  env['STEP_CODE_API_KEY'] = 'stdin-drive-test-key';
  env['STEP_CODE_DIAG_DIR'] = mkdtempSync(join(tmpdir(), 'step-diag-'));
  env['STEP_CODE_MAX_HEAP_MB'] = '512';

  const child = spawn(process.execPath, [entry], { cwd: repoRoot, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let bytes = 0;
  let exited = false;
  const onData = (chunk: Buffer): void => { bytes += chunk.length; };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.once('exit', () => { exited = true; });
  await new Promise<void>((resolve) => {
    const t = setTimeout(resolve, 8000);
    const iv = setInterval(() => {
      if (bytes > 200 || exited) {
        clearInterval(iv);
        clearTimeout(t);
        resolve();
      }
    }, 50);
  });

  child.stdin!.write(SGR_PRESS);
  const logPath = join(home, '.step-code', 'debug-mouse.log');
  let log = '';
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !exited) {
    if (existsSync(logPath)) {
      log = readFileSync(logPath, 'utf8');
      if (log.includes('tap=')) break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const alive = !exited;
  if (!exited) {
    child.kill();
    await new Promise<void>((resolve) => child.once('exit', () => resolve()));
  }
  return { bytes, alive, log };
}

describe.skipIf(!hasDist)('stdin 驱动 TUI（输入链在线）', () => {
  it('注入 SGR 鼠标 press：全局路由收到事件，进程存活', async () => {
    const r = await driveMouseApp();
    expect(r.bytes).toBeGreaterThan(200); // 首帧画出来了
    // 空白区域点击可以合法地不重绘，也不会进入 ChatEditor，不能用画面增量证明输入链。
    // tap 日志来自 PiChat 的全局鼠标路由，证明真实 stdin 已到达应用层。
    expect(r.log).toContain('tap=');
    expect(r.alive).toBe(true);
  }, 20000);

  it('注入普通字符（非鼠标）：同样有响应、进程存活', async () => {
    const r = await driveApp('x'); // 未绑定字符，编辑器照常收
    expect(r.delta).toBeGreaterThan(0);
    expect(r.alive).toBe(true);
  }, 20000);
});

/** 注入 slash 命令并回收 stdout 全文（断言 hint 文案是否真的画出来）。 */
async function driveAppCapture(inject: string, expected: string): Promise<{ out: string; alive: boolean }> {
  // 隔离 HOME + 伪 key：干净的 CI runner 上没有真实配置，不隔离就会停在首次配置向导，
  // 断言要的提示行（如 /rename 的「重命名会话」）永远画不出来。本用例不发模型请求。
  const home = mkdtempSync(join(tmpdir(), 'step-capture-home-'));
  mkdirSync(join(home, '.step-code'), { recursive: true });
  const env = { ...process.env };
  delete env['NODE_ENV'];
  delete env['VITEST'];
  delete env['VITEST_WORKER_ID'];
  env['HOME'] = home;
  env['USERPROFILE'] = home;
  env['STEP_CODE_API_KEY'] = 'stdin-drive-test-key';
  env['STEP_CODE_MAX_HEAP_MB'] = '512';
  const child = spawn(process.execPath, [entry], { cwd: repoRoot, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  let exited = false;
  child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString('utf8'); });
  child.stderr.on('data', (chunk: Buffer) => { out += chunk.toString('utf8'); });
  child.once('exit', () => { exited = true; });
  await new Promise<void>((resolve) => {
    const t = setTimeout(resolve, 8000);
    const iv = setInterval(() => { if (out.length > 200 || exited) { clearInterval(iv); clearTimeout(t); resolve(); } }, 50);
  });
  child.stdin!.write(inject);
  // 轮询等 hint 出现或超时（固定 sleep 在慢机器上会 flaky）
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !out.includes(expected)) {
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 300));
  const alive = !exited;
  child.kill();
  await new Promise<void>((resolve) => child.once('exit', () => resolve()));
  return { out, alive };
}

describe.skipIf(!hasDist)('stdin 驱动 /rename（输入框可见性回归）', () => {
  it('输入 /rename：标题行出现在终端输出里，进程存活', async () => {
    const r = await driveAppCapture('/rename\r');
    // 「/rename 后没有输入框」的回归判据：LineInputPrompt 的标题行（i18n zh-CN）
    // 必须出现在 stdout。askLine 底部浮层已下线，rename 改走 showPrompt 内联块。
    expect(r.out).toContain('重命名会话');
    expect(r.alive).toBe(true);
  }, 25000);
});
