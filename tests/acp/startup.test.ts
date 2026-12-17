import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('negotiates ACP and switches the model before connecting to a provider or slow MCP server', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'step-acp-startup-'));
  const configDir = join(workspace, '.step-code');
  const mcpStarted = join(workspace, 'mcp-started');
  const mcpEntry = join(workspace, 'slow-mcp.cjs');
  mkdirSync(configDir);
  writeFileSync(mcpEntry, [
    'require("node:fs").writeFileSync(process.argv[2], "started");',
    'process.stdin.resume();',
  ].join('\n'));
  writeFileSync(join(configDir, 'mcp.json'), JSON.stringify({
    mcpServers: {
      slow: { command: process.execPath, args: [mcpEntry, mcpStarted], startupTimeoutMs: 240_000 },
    },
  }));
  writeFileSync(join(configDir, 'config.toml'), [
    'provider = "openai"',
    'model = "first"',
    'base_url = "http://127.0.0.1:1/v1"',
    'api_key = "fixture-key"',
    '[models.first]',
    'model = "fixture-first"',
    '[models.second]',
    'model = "fixture-second"',
  ].join('\n'));

  const builtEntry = process.env.STEP_CODE_ACP_TEST_ENTRY;
  const entry = builtEntry ?? fileURLToPath(new URL('../../src/main.ts', import.meta.url));
  const loaderArgs = builtEntry ? [] : ['--import', import.meta.resolve('tsx')];
  const agent = spawn(process.execPath, [
    '--max-old-space-size=4096', ...loaderArgs, entry, '--acp',
  ], {
    cwd: workspace,
    env: {
      ...process.env,
      HOME: workspace,
      USERPROFILE: workspace,
      STEP_CODE_MAX_HEAP_MB: '4096',
      STEP_CODE_API_KEY: undefined,
      OPENAI_API_KEY: undefined,
      ANTHROPIC_API_KEY: undefined,
      STEP_CODE_PROVIDER: undefined,
      STEP_CODE_BASE_URL: undefined,
      STEP_CODE_MODEL: undefined,
      STEP_CODE_ACP_SESSION_DIR: join(workspace, 'sessions'),
    },
    stdio: 'pipe',
    windowsHide: true,
  });
  const closed = once(agent, 'close');
  let stderr = '';
  agent.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const lines = createInterface({ input: agent.stdout, crlfDelay: Infinity });
  const replies = lines[Symbol.asyncIterator]();
  let id = 0;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    deadline = setTimeout(() => reject(new Error(`ACP startup/model request timed out: ${stderr}`)), 180_000);
  });
  const request = async (method: string, params: Record<string, unknown>) => {
    const requestId = ++id;
    agent.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n');
    for (;;) {
      const reply = await Promise.race([replies.next(), timedOut]);
      if (reply.done) throw new Error(`ACP stopped while waiting for ${method}: ${stderr}`);
      const message = JSON.parse(reply.value);
      if (message.id !== requestId) continue;
      if (message.error) throw new Error(`${method}: ${message.error.message}`);
      return message.result;
    }
  };

  try {
    const init = await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    expect(init.protocolVersion).toBe(1);
    expect(init.agentCapabilities._meta.stepCodeModels).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'fixture-first', isDefault: true }),
      expect.objectContaining({ id: 'fixture-second', isDefault: false }),
    ]));
    const { sessionId } = await request('session/new', { cwd: workspace, mcpServers: [] });
    expect(sessionId).toEqual(expect.any(String));
    const selected = await request('session/set_config_option', {
      sessionId, id: 'model', value: 'fixture-second',
    });
    expect(selected.configOptions).toContainEqual(expect.objectContaining({ id: 'model', currentValue: 'fixture-second' }));
    await expect(request('session/prompt', {
      sessionId, prompt: [{ type: 'text', text: 'fixture prompt' }],
    })).rejects.toThrow(/API key/i);
    expect(existsSync(mcpStarted)).toBe(false);
  } finally {
    clearTimeout(deadline);
    lines.close();
    agent.kill();
    try {
      await closed;
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  }
}, 210_000);
