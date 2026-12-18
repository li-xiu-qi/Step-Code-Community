import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSystemPrompt } from '../../src/agent/systemPrompt.js';
import { loadConfig, resolveWorkMode } from '../../src/config/config.js';

const home = vi.hoisted(() => ({ path: '' }));
vi.mock('node:os', async (importOriginal) => {
  const orig = await importOriginal<typeof import('node:os')>();
  return { ...orig, homedir: () => home.path || orig.homedir() };
});

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('buildSystemPrompt 的 skill 路由模式', () => {
  it('交互模式保留技能渐进加载与强制激活规则', () => {
    const prompt = buildSystemPrompt('/tmp/x');
    expect(prompt).toContain('# 技能渐进加载');
    expect(prompt).toContain('必须使用 skill 工具激活');
    expect(prompt).toContain('先查技能清单或使用 skill_search');
  });

  it('显式关闭 skill routing 时不保留主动路由，但保留工具优先纪律', () => {
    const prompt = buildSystemPrompt('/tmp/x', { includeSkillRouting: false });
    expect(prompt).not.toContain('# 技能渐进加载');
    expect(prompt).not.toContain('必须使用 skill 工具激活');
    expect(prompt).not.toContain('先查技能清单或使用 skill_search');
    expect(prompt).toContain('专用工具能完成的操作优先于裸 shell');
  });

  it('pureMode 不顺手关闭 ACP 的 skill routing', () => {
    const prompt = buildSystemPrompt('/tmp/x', { pureMode: true });
    expect(prompt).toContain('# 技能渐进加载');
    expect(prompt).toContain('必须使用 skill 工具激活');
  });
});

describe('headless system 组装不注入 skill 路由材料', () => {
  const source = readFileSync(join(repoRoot, 'src', 'cli-app.ts'), 'utf8');

  it('-p 模式显式关闭 skill routing', () => {
    expect(source).toContain('includeSkillRouting: opts.print === undefined');
  });

  it('-p 模式不按任务描述自行路由 skill，但允许用户明确点名', () => {
    expect(source).toContain('不要主动激活 skill');
    expect(source).toContain('只有用户在指令中明确要求使用某个 skill 时才激活');
    expect(source).not.toContain('不要激活任何 skill');
  });

  it('-p 模式不注入 skill 清单', () => {
    expect(source).toContain(
      "opts.print !== undefined || opts.skills === false ? '' : skillListingForConfig",
    );
  });

  it('-p 模式不注入 plugin 的 skillInstructions', () => {
    expect(source).toContain('opts.print === undefined && p.skillInstructions');
  });
});

describe('工作模式（code / writing）系统提示词', () => {
  it('mode: writing 包含写作身份与写作准则，不包含编码模式定位', () => {
    const prompt = buildSystemPrompt('/tmp/x', { mode: 'writing' });
    expect(prompt).toContain('你是 Step Code，一个运行在终端中的写作智能体');
    expect(prompt).toContain('当前工作模式：写作模式');
    expect(prompt).toContain('# 写作准则');
    expect(prompt).not.toContain('编码智能体');
  });

  it('默认（不传 mode）为代码模式，不包含写作定位', () => {
    const prompt = buildSystemPrompt('/tmp/x');
    expect(prompt).toContain('编码智能体');
    expect(prompt).not.toContain('写作智能体');
  });

  it("mode: 'code' 与默认输出完全相等", () => {
    const now = new Date('2026-12-18T12:00:00Z');
    expect(buildSystemPrompt('/tmp/x', { mode: 'code', now })).toBe(buildSystemPrompt('/tmp/x', { now }));
    expect(buildSystemPrompt('/tmp/x', { mode: 'code' })).toBe(buildSystemPrompt('/tmp/x'));
  });
});

describe('resolveWorkMode 与 loadConfig work_mode 接线', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'stepcode-workmode-'));
    home.path = dir;
  });

  afterEach(() => {
    home.path = '';
    rmSync(dir, { recursive: true, force: true });
  });

  function writeHomeConfig(content: string): void {
    const cfgDir = join(dir, '.step-code');
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(join(cfgDir, 'config.toml'), content, 'utf8');
  }

  it("resolveWorkMode('writing') === 'writing'，合法值 code 原样返回，未配置返回 undefined", () => {
    expect(resolveWorkMode('writing')).toBe('writing');
    expect(resolveWorkMode('code')).toBe('code');
    expect(resolveWorkMode(undefined)).toBeUndefined();
  });

  it('非法 work_mode 抛错（含非字符串）', () => {
    expect(() => resolveWorkMode('prose')).toThrow(/work_mode/);
    expect(() => resolveWorkMode('WRITING')).toThrow(/work_mode/);
    expect(() => resolveWorkMode(true)).toThrow(/work_mode/);
  });

  it('loadConfig 读到 work_mode 进入 config.workMode，未配置时键不进结果对象', () => {
    writeHomeConfig('work_mode = "writing"\n');
    expect(loadConfig(dir).workMode).toBe('writing');

    writeHomeConfig('provider = "stepfun"\n');
    const cfg = loadConfig(dir);
    expect(cfg.workMode).toBeUndefined();
    expect('workMode' in cfg).toBe(false);
  });

  it('loadConfig 读到非法 work_mode 抛配置错误', () => {
    writeHomeConfig('work_mode = "other"\n');
    expect(() => loadConfig(dir)).toThrow(/work_mode/);
  });
});
