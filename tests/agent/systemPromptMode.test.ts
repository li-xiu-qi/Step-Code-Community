import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildSystemPrompt } from '../../src/agent/systemPrompt.js';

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
