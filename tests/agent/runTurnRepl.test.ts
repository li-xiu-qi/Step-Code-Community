import type Anthropic from '@anthropic-ai/sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { runAgent } from '../../src/agent/loop.js';
import type { LoopHooks } from '../../src/agent/hooks.js';
import { stored, type StoredMessage } from '../../src/agent/message.js';
import { setDisabledTools } from '../../src/tools/index.js';
import { collect, makeFakeProvider, textBlock, toolUseBlock } from '../helpers/fakeProvider.js';

function messagesFor(code: string): StoredMessage[] {
  return [stored({ role: 'user', content: code }, { kind: 'user' })];
}

function providerFor(code: string): ReturnType<typeof makeFakeProvider>['provider'] {
  return makeFakeProvider([
    { textChunks: [], finalContent: [toolUseBlock('r1', 'repl', { code })] },
    { textChunks: ['完成'], finalContent: [textBlock('完成')] },
  ]).provider;
}

function toolResult(messages: StoredMessage[]): Anthropic.ToolResultBlockParam {
  const message = messages.find((item) => item.message.role === 'user' && Array.isArray(item.message.content));
  return (message!.message.content as Anthropic.ToolResultBlockParam[])[0]!;
}

afterEach(() => {
  setDisabledTools([]);
});

describe('runTurn 的 REPL 嵌套工具门控', () => {
  it('白名单允许时真实调用 read_file，并经过授权链', async () => {
    const names: string[] = [];
    const hooks: LoopHooks = {
      authorizeToolCall: (req) => {
        names.push(req.name);
        return { decision: 'allow' };
      },
    };
    const messages = messagesFor('read');
    await collect(runAgent({
      provider: providerFor("return await Read({path:'package.json', limit:4})"),
      system: 'sys',
      ctx: { cwd: process.cwd(), sessionId: 'runturn-repl-read' },
      messages,
      hooks,
      allowedTools: new Set(['repl', 'read_file']),
    }));
    expect(String(toolResult(messages).content)).toContain('step-code-community');
    expect(names).toEqual(['repl', 'read_file']);
  });

  it('白名单只有 repl 时不能间接调用 bash', async () => {
    const messages = messagesFor('bash');
    await collect(runAgent({
      provider: providerFor("return await Bash({command:'node -p \"1 + 1\"'})"),
      system: 'sys',
      ctx: { cwd: process.cwd(), sessionId: 'runturn-repl-whitelist' },
      messages,
      allowedTools: new Set(['repl']),
    }));
    expect(String(toolResult(messages).content)).toContain('工具 bash 在当前 agent 不可用');
  });

  it('基础授权拒绝 bash 时不执行命令', async () => {
    const messages = messagesFor('auth');
    const hooks: LoopHooks = {
      authorizeToolCall: (req) => req.name === 'bash'
        ? { decision: 'deny', reason: '审批拒绝' }
        : { decision: 'allow' },
    };
    await collect(runAgent({
      provider: providerFor("return await Bash({command:'node -p \"1 + 1\"'})"),
      system: 'sys',
      ctx: { cwd: process.cwd(), sessionId: 'runturn-repl-auth' },
      messages,
      hooks,
      allowedTools: new Set(['repl', 'bash']),
    }));
    expect(String(toolResult(messages).content)).toContain('工具调用被拒绝：审批拒绝');
  });

  it('disabled_tools 对 REPL 嵌套调用同样生效', async () => {
    setDisabledTools(['bash']);
    const messages = messagesFor('disabled');
    await collect(runAgent({
      provider: providerFor("return await Bash({command:'node -p \"1 + 1\"'})"),
      system: 'sys',
      ctx: { cwd: process.cwd(), sessionId: 'runturn-repl-disabled' },
      messages,
    }));
    expect(String(toolResult(messages).content)).toContain('工具 bash 已禁用');
  });
});
