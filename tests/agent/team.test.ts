/**
 * team 团队模式测试：TeamStore 规则（init 拒绝条件 / plan 互斥 / spawn 依赖门控 /
 * merge 五道门 / 信箱可见性 / teardown dirty 保留）+ TeamMode 生命周期。
 * 全部用真实临时 git 仓（worktree/merge 必须真跑 git 才算数）。
 */
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile, access } from 'node:fs/promises';
import { existsSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it, vi } from 'vitest';

// Windows CI runner 上 git 进程创建慢，建仓+worktree+merge 的真实 git 操作会顶破全局 20s 超时
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

import { TeamMode } from '../../src/agent/team/mode.js';
import { normalizeScope, scopeMatches, TeamStore } from '../../src/agent/team/store.js';
import { addWorktree, branchTip, linkSharedNodeModules, typecheck, typecheckNodeCommand } from '../../src/agent/team/git.js';
import { teamCancelTool, teamSendTool, teamSpawnTool, teamStatusTool, workerBriefing } from '../../src/tools/team.js';
import type { ToolContext } from '../../src/tools/types.js';
import { wrapWriteGuard } from '../../src/agent/subagent/runner.js';

const run = promisify(execFile);
const tmpDirs: string[] = [];

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', ['-C', cwd, ...args]);
  return stdout.trim();
}

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'team-test-'));
  tmpDirs.push(dir);
  return dir;
}

/** 建一个有一次提交的 git 仓（worktree 的前提）。 */
async function makeRepo(): Promise<string> {
  const dir = await makeDir();
  await git(dir, ['init']);
  await git(dir, ['config', 'user.email', 'test@example.com']);
  await git(dir, ['config', 'user.name', 'test']);
  // Windows CI 默认 autocrlf=true，worktree checkout 会把 LF 转 CRLF 弄挂内容断言——测试仓统一关掉
  await git(dir, ['config', 'core.autocrlf', 'false']);
  await writeFile(join(dir, 'README.md'), 'hello\n');
  await git(dir, ['add', '.']);
  await git(dir, ['commit', '-m', 'init']);
  return dir;
}

/** 在 worktree 里写文件并提交到任务分支。 */
async function commitInWorktree(wtDir: string, rel: string, content: string): Promise<void> {
  await mkdir(join(wtDir, dirname(rel)), { recursive: true });
  await writeFile(join(wtDir, rel), content);
  await git(wtDir, ['add', '.']);
  await git(wtDir, ['commit', '-m', `add ${rel}`]);
}

/** 路径是否存在（fs.access 静默吞错）。 */
async function exists(p: string): Promise<boolean> {
  try { await access(p); return true; } catch { return false; }
}

afterAll(async () => {
  for (const d of tmpDirs) await rm(d, { recursive: true, force: true }).catch(() => undefined);
});

describe('normalizeScope / scopeMatches', () => {
  it('归一化尾部通配', () => {
    expect(normalizeScope('src/data/**')).toBe('src/data');
    expect(normalizeScope('src/data/*')).toBe('src/data');
    expect(normalizeScope('README.md')).toBe('README.md');
  });

  it('目录边界：`src/data` 覆盖 `src/data/x`，不覆盖 `src/database/x`', () => {
    expect(scopeMatches('src/data', 'src/data/a.ts')).toBe(true);
    expect(scopeMatches('src/data', 'src/database/a.ts')).toBe(false);
    expect(scopeMatches('README.md', 'README.md')).toBe(true);
  });
});

describe('TeamStore.init', () => {
  it('非 git 仓拒绝', async () => {
    const dir = await makeDir();
    const store = new TeamStore(join(dir, '.teams'), dir);
    await expect(store.init()).rejects.toThrow('git 仓库');
  });

  it('空仓（无提交）拒绝', async () => {
    const dir = await makeDir();
    await git(dir, ['init']);
    const store = new TeamStore(join(dir, '.teams'), dir);
    await expect(store.init()).rejects.toThrow('初始提交');
  });

  it('正常初始化：目录树 + state.json + exclude，幂等保留状态', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    const r1 = await store.init();
    expect(r1.created).toBe(true);
    expect(r1.base).toMatch(/^(main|master)$/);
    const state = JSON.parse(await readFile(join(repo, '.teams', 'state.json'), 'utf8'));
    expect(state.missions).toEqual([]);
    const exclude = await readFile(join(repo, '.git', 'info', 'exclude'), 'utf8');
    expect(exclude).toContain('.teams/');
    const r2 = await store.init();
    expect(r2.created).toBe(false);
  });
});

describe('TeamStore.plan', () => {
  it('分配 id/分支/槽位；build 范围重叠拒绝；survey 可重叠；deps 不存在拒绝', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    const ms = await store.plan([
      { title: '改数据层', kind: 'build', scope: ['src/data/**'], deps: [] },
      { title: '查文档', kind: 'survey', scope: ['src/data/**'], deps: [] },
    ]);
    expect(ms.map((m) => m.id)).toEqual(['M1', 'M2']);
    expect(ms[0].branch).toContain('team/m1-');
    expect(ms[0].worktree).toBe('wt-1');

    await expect(
      store.plan([{ title: '也改数据层', kind: 'build', scope: ['src/data/core/**'], deps: [] }]),
    ).rejects.toThrow('互斥');

    await expect(store.plan([{ title: 'x', kind: 'survey', scope: [], deps: ['M99'] }])).rejects.toThrow('不存在');
  });

  it('互斥判定不误伤近似前缀（src/data vs src/database）', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    const ms = await store.plan([
      { title: 'a', kind: 'build', scope: ['src/data/**'], deps: [] },
      { title: 'b', kind: 'build', scope: ['src/database/**'], deps: [] },
    ]);
    expect(ms).toHaveLength(2);
  });
});

describe('TeamStore.spawn 依赖门控', () => {
  it('deps 未 merged 拒绝启动；无依赖任务开 worktree 置 active', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    await store.plan([
      { title: '先做的', kind: 'build', scope: ['src/a/**'], deps: [] },
      { title: '后做的', kind: 'build', scope: ['src/b/**'], deps: ['M1'] },
    ]);
    await expect(store.spawn('M2', 'worker-M2')).rejects.toThrow('依赖');

    const m1 = await store.spawn('M1', 'worker-M1');
    expect(m1.status).toBe('active');
    const state = await store.load();
    expect(state.missions[0].owner).toBe('worker-M1');
    // worktree 真实开出
    const wtReadme = await readFile(join(repo, '.teams', 'worktrees', 'wt-1', 'README.md'), 'utf8');
    expect(wtReadme).toBe('hello\n');
  });

  it('completed 任务可重派（rework）：worktree 重挂、分支提交保留、状态回 active', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    await store.plan([{ title: 'a', kind: 'build', scope: ['src/**'], deps: [] }]);
    const m = await store.spawn('M1', 'worker-M1');
    const wt = store.worktreePath(m);
    await commitInWorktree(wt, 'src/a.ts', 'export const a = 1;\n');
    await store.setStatus('M1', 'completed');

    // 审阅打回 → 重派
    const m2 = await store.spawn('M1', 'worker-M1-r2');
    expect(m2.status).toBe('active');
    expect(m2.owner).toBe('worker-M1-r2');
    // 分支上已有提交不丢
    const content = await readFile(join(store.worktreePath(m2), 'src', 'a.ts'), 'utf8');
    expect(content).toBe('export const a = 1;\n');
    // merged 任务仍不可重派
    await store.setStatus('M1', 'merged');
    await expect(store.spawn('M1', 'worker-M1-r3')).rejects.toThrow('不能启动');
  });

  it('真实 session 只回填当前 attempt，新执行代次清除旧身份', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    await store.plan([{ title: 'a', kind: 'build', scope: ['src/**'], deps: [] }]);
    await store.spawn('M1', 'worker-M1');
    expect(await store.setOwnerSession('M1', 1, 'session-1')).toBe(true);
    expect((await store.load()).missions[0]!.ownerSessionId).toBe('session-1');

    await store.setStatus('M1', 'completed');
    await store.spawn('M1', 'worker-M1-r2');
    expect((await store.load()).missions[0]!.ownerSessionId).toBeUndefined();
    expect(await store.setOwnerSession('M1', 1, 'stale-session')).toBe(false);
    expect(await store.setOwnerSession('M1', 2, 'session-2')).toBe(true);
    expect((await store.load()).missions[0]!.ownerSessionId).toBe('session-2');
  });

  it('blocked 任务可重派（respawn）：状态回 active；merged 仍拒绝', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    await store.plan([{ title: 'a', kind: 'build', scope: ['src/**'], deps: [] }]);
    await store.spawn('M1', 'worker-M1');
    await store.setStatus('M1', 'blocked');

    // blocked → respawn → active
    const m2 = await store.spawn('M1', 'worker-M1-r2');
    expect(m2.status).toBe('active');
    expect(m2.owner).toBe('worker-M1-r2');
    // merged 仍拒绝
    await store.setStatus('M1', 'merged');
    await expect(store.spawn('M1', 'worker-M1-r3')).rejects.toThrow('不能启动');
  });
});

describe('TeamStore ready queue', () => {
  it('按计划顺序选择 ready 项，依赖 merged 后自动解锁，空队列不改状态', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    await store.plan([
      { title: 'first', kind: 'build', scope: ['src/a/**'], deps: [] },
      { title: 'dependent', kind: 'build', scope: ['src/b/**'], deps: ['M1'] },
      { title: 'independent', kind: 'build', scope: ['src/c/**'], deps: [] },
    ]);
    expect((await store.spawnNext())?.id).toBe('M1');
    expect((await store.spawnNext())?.id).toBe('M3');
    expect((await store.load()).missions[1]!.status).toBe('planned');
    await store.setStatus('M1', 'merged');
    expect((await store.spawnNext())?.id).toBe('M2');
    const before = await store.load();
    expect(await store.spawnNext()).toBeUndefined();
    expect(await store.load()).toEqual(before);
  });
});

describe('跨仓任务', () => {
  it('跨仓 spawn 以任务仓当前分支为 base，不套用基准仓分支名', async () => {
    const repo = await makeRepo();
    const other = await makeRepo();
    // 任务仓切到一个与基准仓不同名的分支，并留下独有内容
    await git(other, ['checkout', '-b', 'feature-x']);
    await writeFile(join(other, 'OTHER.md'), 'from feature-x\n');
    await git(other, ['add', '.']);
    await git(other, ['commit', '-m', 'feature work']);

    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    await store.plan([{ title: '跨仓任务', kind: 'build', scope: ['src/**'], deps: [], repo: other }]);
    const m = await store.spawn('M1', 'worker-M1');
    expect(m.baseBranch).toBe('feature-x');
    // worktree 开在任务仓的 .teams/worktrees/，内容来自任务仓当前分支
    const marker = await readFile(join(other, '.teams', 'worktrees', m.worktree, 'OTHER.md'), 'utf8');
    expect(marker).toBe('from feature-x\n');
  });

  it('newTeamStore：显式 repo 覆盖 cwd 推断（跨目录指挥）', async () => {
    const { newTeamStore } = await import('../../src/agent/team/store.js');
    const repo = await makeRepo();
    const elsewhere = await makeDir();
    const store = await newTeamStore(elsewhere, undefined, repo);
    expect(store.repoRoot).toBe(resolve(repo));
    expect(store.dir).toBe(join(resolve(repo), '.teams'));
  });
});

describe('TeamStore 状态并发', () => {
  it('并发 worker 完成更新不会互相覆盖', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    await store.plan([
      { title: 'a', kind: 'build', scope: ['src/a/**'], deps: [] },
      { title: 'b', kind: 'build', scope: ['src/b/**'], deps: [] },
    ]);
    await store.spawn('M1', 'worker-M1');
    await store.spawn('M2', 'worker-M2');
    // 拉长两次读取窗口，稳定复现「两个回调都读到旧 state，后写覆盖先写」。
    const other = new TeamStore(join(repo, '.teams'), repo);
    const originalLoad = store.load.bind(store);
    const originalOtherLoad = other.load.bind(other);
    store.load = async () => {
      const state = await originalLoad();
      await new Promise((resolve) => setTimeout(resolve, 10));
      return state;
    };
    other.load = async () => {
      const state = await originalOtherLoad();
      await new Promise((resolve) => setTimeout(resolve, 10));
      return state;
    };
    await Promise.all([store.setStatus('M1', 'completed'), other.setStatus('M2', 'completed')]);
    const state = await store.load();
    expect(state.missions.find((m) => m.id === 'M1')?.status).toBe('completed');
    expect(state.missions.find((m) => m.id === 'M2')?.status).toBe('completed');
  });

  it('两个真实进程同时更新不同任务也不丢状态', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    await store.plan([
      { title: 'a', kind: 'build', scope: ['src/a/**'], deps: [] },
      { title: 'b', kind: 'build', scope: ['src/b/**'], deps: [] },
    ]);
    await store.spawn('M1', 'worker-M1');
    await store.spawn('M2', 'worker-M2');
    const childScript = `
      (async () => {
        const { TeamStore } = await import('./src/agent/team/store.ts');
        const store = new TeamStore(process.env.TEAM_DIR, process.env.TEAM_REPO);
        const original = store.load.bind(store);
        store.load = async () => {
          const state = await original();
          await new Promise((resolve) => setTimeout(resolve, 100));
          return state;
        };
        await store.setStatus(process.env.MISSION_ID, 'completed');
      })().catch((error) => { console.error(error); process.exitCode = 1; });
    `;
    await Promise.all(['M1', 'M2'].map((missionId) => run(
      process.execPath,
      ['--import', 'tsx', '-e', childScript],
      {
        cwd: process.cwd(),
        env: { ...process.env, TEAM_DIR: store.dir, TEAM_REPO: repo, MISSION_ID: missionId },
        timeout: 20_000,
      },
    )));
    const state = await store.load();
    expect(state.missions.find((m) => m.id === 'M1')?.status).toBe('completed');
    expect(state.missions.find((m) => m.id === 'M2')?.status).toBe('completed');
  });

  it('崩溃遗留的死 PID 状态锁会自动回收', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    await store.plan([{ title: 'a', kind: 'build', scope: ['src/a/**'], deps: [] }]);
    const lockPath = join(store.dir, 'state.lock');
    await writeFile(lockPath, JSON.stringify({ pid: 2 ** 22 + 99999, token: 'dead' }));
    await store.setStatus('M1', 'completed');
    expect((await store.load()).missions[0]!.status).toBe('completed');
    expect(existsSync(lockPath)).toBe(false);
  });

  it('rework 后旧 attempt 回调被忽略，当前 attempt 才能更新', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    await store.plan([{ title: 'a', kind: 'build', scope: ['src/a/**'], deps: [] }]);
    const first = await store.spawn('M1', 'worker-M1-r1');
    const firstAttempt = first.attempt ?? 0;
    await store.setStatus('M1', 'completed');
    const second = await store.spawn('M1', 'worker-M1-r2');
    const secondAttempt = second.attempt ?? 0;
    expect(secondAttempt).toBe(firstAttempt + 1);
    expect(await store.setStatusIfAttempt('M1', firstAttempt, 'completed')).toBe(false);
    let state = await store.load();
    expect(state.missions[0]!.status).toBe('active');
    expect(state.missions[0]!.attempt).toBe(secondAttempt);
    expect(await store.setStatusIfAttempt('M1', secondAttempt, 'completed')).toBe(true);
    state = await store.load();
    expect(state.missions[0]!.status).toBe('completed');
  });

  it('merged 与 closed 都是不可被普通操作逆转的终态', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    await store.plan([{ title: 'a', kind: 'build', scope: ['src/a/**'], deps: [] }]);
    await store.setStatus('M1', 'merged');
    await expect(store.setStatus('M1', 'completed')).rejects.toThrow('已 merged');
    await store.markClosed();
    await expect(store.spawn('M1', 'worker-M1')).rejects.toThrow('已关闭');
    await expect(store.plan([{ title: 'b', kind: 'build', scope: ['src/b/**'], deps: [] }])).rejects.toThrow('已关闭');
    await expect(store.merge('M1', '0'.repeat(40))).rejects.toThrow('已关闭');
  });
});

describe('team_spawn 异常收敛', () => {
  async function setup() {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    await store.plan([{ title: 'a', kind: 'build', scope: ['src/a/**'], deps: [] }]);
    const mode = new TeamMode();
    mode.activate(store);
    return { repo, store, mode };
  }

  it('worker Promise 拒绝：后台返回失败且任务标 blocked', async () => {
    const { repo, store, mode } = await setup();
    let run: Promise<{ output: string; ok: boolean }> | undefined;
    let spawnedMission: string | undefined;
    const background = {
      startTask: (_label: string, task: Promise<{ output: string; ok: boolean }> | (() => Promise<{ output: string; ok: boolean }>)) => {
        run = typeof task === 'function' ? task() : task;
        return 'task-1';
      },
    };
    const ctx = {
      cwd: repo,
      depth: 0,
      team: mode,
      background,
      runSubagent: async (req: { teamMissionId?: string }) => {
        spawnedMission = req.teamMissionId;
        throw new Error('worker boom');
      },
    } as unknown as ToolContext;
    const result = await teamSpawnTool.execute({ mission_id: 'M1', prompt: 'do work' }, ctx);
    expect(result.isError).toBe(false);
    expect(run).toBeDefined();
    expect((await run!).ok).toBe(false);
    expect(spawnedMission).toBe('M1');
    const failed = (await store.load()).missions[0]!;
    expect(failed.status).toBe('blocked');
    expect(failed.backgroundTaskId).toBe('task-1');
    expect(failed.statusDetail).toContain('worker boom');
  });

  it('worker 成功后回填真实 session id', async () => {
    const { repo, store, mode } = await setup();
    let run: Promise<{ output: string; ok: boolean }> | undefined;
    const background = {
      startTask: (_label: string, task: Promise<{ output: string; ok: boolean }> | (() => Promise<{ output: string; ok: boolean }>)) => {
        run = typeof task === 'function' ? task() : task;
        return 'task-1';
      },
    };
    const ctx = {
      cwd: repo,
      depth: 0,
      team: mode,
      background,
      runSubagent: async () => ({ summary: 'done', isError: false, sessionId: 'session-real-1' }),
    } as unknown as ToolContext;
    const result = await teamSpawnTool.execute({ mission_id: 'M1', prompt: 'do work' }, ctx);
    expect(result.isError).toBe(false);
    await run;
    const mission = (await store.load()).missions[0]!;
    expect(mission.status).toBe('completed');
    expect(mission.ownerSessionId).toBe('session-real-1');
    expect(mission.backgroundTaskId).toBe('task-1');
    const status = await teamStatusTool.execute({}, ctx);
    expect(status.content).toContain('session=session-real-1');
    expect(status.content).toContain('task=task-1');
  });

  it('省略 mission id 且没有 ready 项时返回 no_ready_mission', async () => {
    const { repo, store, mode } = await setup();
    await store.setStatus('M1', 'active');
    let started = false;
    const ctx = {
      cwd: repo,
      depth: 0,
      team: mode,
      background: { hasCapacity: () => true, startTask: () => { started = true; return 'task-x'; } },
      runSubagent: async () => ({ summary: 'unexpected', isError: false }),
    } as unknown as ToolContext;
    const result = await teamSpawnTool.execute({ prompt: 'auto' }, ctx);
    expect(result.isError).toBe(false);
    expect(result.content).toContain('no_ready_mission');
    expect(started).toBe(false);
  });

  it('后台容量预检满员时不创建任务执行，planned 与 attempt 保持不变', async () => {
    const { repo, store, mode } = await setup();
    let started = false;
    const ctx = {
      cwd: repo,
      depth: 0,
      team: mode,
      background: { hasCapacity: () => false, startTask: () => { started = true; throw new Error('unexpected'); } },
      runSubagent: async () => { started = true; return { summary: 'unexpected', isError: false }; },
    } as unknown as ToolContext;
    const result = await teamSpawnTool.execute({ prompt: 'auto' }, ctx);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('容量已满');
    expect(started).toBe(false);
    const mission = (await store.load()).missions[0]!;
    expect(mission.status).toBe('planned');
    expect(mission.attempt ?? 0).toBe(0);
  });

  it('容量在预检后被抢占时完整回滚 spawn，而不是标 blocked', async () => {
    const { repo, store, mode } = await setup();
    let started = false;
    const ctx = {
      cwd: repo,
      depth: 0,
      team: mode,
      background: {
        hasCapacity: () => true,
        startTask: () => { throw new Error('后台任务已达上限（1），请先等待或停止部分任务。'); },
      },
      runSubagent: async () => { started = true; return { summary: 'unexpected', isError: false }; },
    } as unknown as ToolContext;
    const result = await teamSpawnTool.execute({ prompt: 'auto' }, ctx);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('恢复启动前状态');
    expect(started).toBe(false);
    const mission = (await store.load()).missions[0]!;
    expect(mission.status).toBe('planned');
    expect(mission.attempt ?? 0).toBe(0);
    expect(mission.startedAt).toBeUndefined();
    expect(mission.baseCommit).toBeUndefined();
  });

  it('后台登记失败：不启动 worker 且恢复为 blocked', async () => {
    const { repo, store, mode } = await setup();
    let started = false;
    const background = { startTask: () => { throw new Error('background full'); } };
    const ctx = {
      cwd: repo,
      depth: 0,
      team: mode,
      background,
      runSubagent: async () => {
        started = true;
        return { summary: '不应启动', isError: false };
      },
    } as unknown as ToolContext;
    const result = await teamSpawnTool.execute({ mission_id: 'M1', prompt: 'do work' }, ctx);
    expect(result.isError).toBe(true);
    expect(started).toBe(false);
    expect((await store.load()).missions[0]!.status).toBe('blocked');
  });
});

describe('team_cancel', () => {
  it('active 任务通过后台 task id 停止，并记录取消诊断', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    await store.plan([{ title: 'a', kind: 'build', scope: ['src/a/**'], deps: [] }]);
    const mode = new TeamMode();
    mode.activate(store);
    let stopped = '';
    const background = {
      hasCapacity: () => true,
      startTask: (_label: string, _task: unknown) => 'task-cancel-1',
      stop: (id: string) => { stopped = id; return true; },
    };
    const ctx = {
      cwd: repo,
      depth: 0,
      team: mode,
      background,
      runSubagent: () => new Promise(() => undefined),
    } as unknown as ToolContext;
    const spawned = await teamSpawnTool.execute({ mission_id: 'M1', prompt: 'work' }, ctx);
    expect(spawned.isError).toBe(false);
    expect((await store.load()).missions[0]!.backgroundTaskId).toBe('task-cancel-1');
    const cancelled = await teamCancelTool.execute({ mission_id: 'M1' }, ctx);
    expect(cancelled.isError).toBe(false);
    expect(stopped).toBe('task-cancel-1');
    const mission = (await store.load()).missions[0]!;
    expect(mission.status).toBe('blocked');
    expect(mission.statusDetail).toContain('team_cancel');
  });

  it('后台任务已不存在时只收敛状态，不谎报旧 worker 已停止', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    await store.plan([{ title: 'a', kind: 'build', scope: ['src/a/**'], deps: [] }]);
    await store.spawn('M1', 'worker-M1');
    const mode = new TeamMode();
    mode.activate(store);
    const ctx = { cwd: repo, depth: 0, team: mode, background: { stop: () => false } } as unknown as ToolContext;
    const result = await teamCancelTool.execute({ mission_id: 'M1' }, ctx);
    expect(result.isError).toBe(false);
    expect(result.content).toContain('不能据此断言');
    expect((await store.load()).missions[0]!.status).toBe('blocked');
  });
});

describe('TeamStore.merge 五道门', () => {
  async function setupMission() {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    await store.plan([{ title: '改数据层', kind: 'build', scope: ['src/data/**'], deps: [] }]);
    await store.spawn('M1', 'worker-M1');
    return { repo, store, wt: join(repo, '.teams', 'worktrees', 'wt-1') };
  }

  it('非 completed 拒绝合并', async () => {
    const { store } = await setupMission();
    // 状态检查在 tip 比对之前，随便传个 commit 即撞「非 completed」
    await expect(store.merge('M1', '0'.repeat(40))).rejects.toThrow('completed');
  });

  it('tip 移动（门③）拒绝', async () => {
    const { repo, store, wt } = await setupMission();
    await commitInWorktree(wt, join('src', 'data', 'a.ts'), 'export {};\n');
    await store.setStatus('M1', 'completed');
    await expect(store.merge('M1', '0'.repeat(40))).rejects.toThrow('tip');
  });

  it('越界文件（门⑤）拒绝', async () => {
    const { repo, store, wt } = await setupMission();
    await commitInWorktree(wt, 'other.txt', 'out of scope\n');
    await store.setStatus('M1', 'completed');
    const tip = await branchTip(repo, (await store.load()).missions[0].branch);
    await expect(store.merge('M1', tip)).rejects.toThrow('门⑤');
  });

  it('同仓两个任务并发收编：均成功落盘且不丢状态', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    await store.plan([
      { title: 'a', kind: 'build', scope: ['src/a/**'], deps: [] },
      { title: 'b', kind: 'build', scope: ['src/b/**'], deps: [] },
    ]);
    const m1 = await store.spawn('M1', 'worker-M1');
    const m2 = await store.spawn('M2', 'worker-M2');
    await commitInWorktree(store.worktreePath(m1), 'src/a/a.ts', 'export const a = 1;\n');
    await commitInWorktree(store.worktreePath(m2), 'src/b/b.ts', 'export const b = 1;\n');
    await store.setStatus('M1', 'completed');
    await store.setStatus('M2', 'completed');
    const [tip1, tip2] = await Promise.all([branchTip(repo, m1.branch), branchTip(repo, m2.branch)]);
    // 用两个 store 实例模拟协调者与恢复会话同时收编，绕开同实例的调用习惯。
    const other = new TeamStore(store.dir, repo);
    const results = await Promise.allSettled([
      store.merge('M1', tip1),
      other.merge('M2', tip2),
    ]);
    expect(results.map((r) => r.status === 'rejected' ? r.reason.message : r.status)).toEqual(['fulfilled', 'fulfilled']);
    const state = await store.load();
    expect(state.missions.map((m) => m.status)).toEqual(['merged', 'merged']);
    expect(await readFile(join(repo, 'src/a/a.ts'), 'utf8')).toContain('export const a');
    expect(await readFile(join(repo, 'src/b/b.ts'), 'utf8')).toContain('export const b');
  });

  it('正常合并：文件落回基准分支，任务置 merged', async () => {
    const { repo, store, wt } = await setupMission();
    await commitInWorktree(wt, join('src', 'data', 'a.ts'), 'export const x = 1;\n');
    await store.setStatus('M1', 'completed');
    const branch = (await store.load()).missions[0].branch;
    const tip = await branchTip(repo, branch);
    // 自动化合并不得调用编辑器；若误删 --no-edit，这个不存在编辑器会让回归测试直接失败。
    const previousEditor = process.env.GIT_EDITOR;
    process.env.GIT_EDITOR = 'definitely-not-a-real-editor';
    let conflictsWith: string[] = [];
    try {
      ({ conflictsWith } = await store.merge('M1', tip));
    } finally {
      if (previousEditor === undefined) delete process.env.GIT_EDITOR;
      else process.env.GIT_EDITOR = previousEditor;
    }
    expect(conflictsWith).toEqual([]);
    expect((await store.load()).missions[0].status).toBe('merged');
    const merged = await readFile(join(repo, 'src', 'data', 'a.ts'), 'utf8');
    expect(merged).toContain('export const x');
  });

  it('base 前进并 rebase 后仍只审 worker 改动，baseCommit 仅保留 spawn 审计锚点', async () => {
    const { repo, store, wt } = await setupMission();
    const spawned = (await store.load()).missions[0]!;
    const initialBase = spawned.baseCommit;
    expect(initialBase).toBe(await branchTip(repo, spawned.baseBranch!));

    await commitInWorktree(wt, join('src', 'data', 'a.ts'), 'export const x = 1;\n');
    await commitInWorktree(repo, 'base-only.txt', 'base advanced\n');
    await git(wt, ['rebase', spawned.baseBranch!]);
    await store.setStatus('M1', 'completed');
    const tip = await branchTip(repo, spawned.branch);
    await store.merge('M1', tip);

    const merged = (await store.load()).missions[0]!;
    expect(merged.status).toBe('merged');
    expect(merged.baseCommit).toBe(initialBase);
    expect(await readFile(join(repo, 'src', 'data', 'a.ts'), 'utf8')).toContain('export const x');
    expect(await readFile(join(repo, 'base-only.txt'), 'utf8')).toBe('base advanced\n');
  });

  it('进程崩溃遗留 merging 且 base 未含 tip 时恢复 completed', async () => {
    const { store, wt } = await setupMission();
    await commitInWorktree(wt, join('src', 'data', 'a.ts'), 'export const x = 1;\n');
    await store.setStatus('M1', 'completed');
    await store.setStatus('M1', 'merging');
    const recovered = await store.recoverInterruptedMerge('M1');
    expect(recovered.status).toBe('completed');
    const mission = (await store.load()).missions[0]!;
    expect(mission.status).toBe('completed');
    expect(mission.statusDetail).toContain('未包含');
  });

  it('进程崩溃发生在 Git 合入后时按 base 事实修正为 merged', async () => {
    const { repo, store, wt } = await setupMission();
    await commitInWorktree(wt, join('src', 'data', 'a.ts'), 'export const x = 1;\n');
    await store.setStatus('M1', 'completed');
    const branch = (await store.load()).missions[0]!.branch;
    await git(repo, ['merge', '--no-ff', '--no-edit', branch]);
    await store.setStatus('M1', 'merging');
    const recovered = await store.recoverInterruptedMerge('M1');
    expect(recovered.status).toBe('merged');
    expect(recovered.detail).toContain('worktree 未自动清理');
    expect((await store.load()).missions[0]!.status).toBe('merged');
  });

  it('依赖未并（门④）拒绝：M2 deps M1 未 merged 时 M2 不能合', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    await store.plan([
      { title: 'a', kind: 'build', scope: ['src/a/**'], deps: [] },
      { title: 'b', kind: 'build', scope: ['src/b/**'], deps: ['M1'] },
    ]);
    await store.spawn('M1', 'worker-M1');
    await store.setStatus('M1', 'completed'); // completed 但不是 merged
    await store.setStatus('M2', 'completed'); // setStatus 不做转换校验，直接置位
    await expect(store.merge('M2', '0'.repeat(40))).rejects.toThrow('门④');
  });
  it('merge 真冲突：自动 abort 救回仓库 + 报恢复指引', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    await store.plan([{ title: '改 README', kind: 'build', scope: ['README.md'], deps: [] }]);
    await store.spawn('M1', 'worker-M1');
    const wt = join(repo, '.teams', 'worktrees', 'wt-1');
    // worktree 里改 README 第一行并提交
    await commitInWorktree(wt, 'README.md', 'worker 改的\n');
    // 基准分支同时改同一行（主仓在团队跑期间前进了）
    await writeFile(join(repo, 'README.md'), '主仓改的\n');
    await git(repo, ['add', '.']);
    await git(repo, ['commit', '-m', 'main moved']);
    await store.setStatus('M1', 'completed');
    const tip = await branchTip(repo, (await store.load()).missions[0].branch);
    await expect(store.merge('M1', tip)).rejects.toThrow('已自动中止');
    // 仓库不在 MERGING 状态（abort 生效）
    await expect(git(repo, ['rev-parse', 'MERGING_HEAD'])).rejects.toThrow();
  });

  it('merge 成功后干净 worktree 自动清理：目录消失 + worktree list 不含它', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    await store.plan([{ title: '改数据层', kind: 'build', scope: ['src/data/**'], deps: [] }]);
    await store.spawn('M1', 'worker-M1');
    const wt = join(repo, '.teams', 'worktrees', 'wt-1');
    await commitInWorktree(wt, join('src', 'data', 'a.ts'), 'export const x = 1;\n');
    await store.setStatus('M1', 'completed');
    const branch = (await store.load()).missions[0].branch;
    const tip = await branchTip(repo, branch);

    // 确认 worktree 在合并前存在
    const wtsBefore = await git(repo, ['worktree', 'list']);
    expect(wtsBefore).toContain('wt-1');
    expect(await exists(wt)).toBe(true);

    const { worktreeKept } = await store.merge('M1', tip);
    expect(worktreeKept).toBeUndefined();
    // 目录已删除
    expect(await exists(wt)).toBe(false);
    // git worktree list 不含该 worktree
    const wtsAfter = await git(repo, ['worktree', 'list']);
    expect(wtsAfter).not.toContain('wt-1');
  });

  it('merge 成功后 dirty worktree 保留：目录还在 + worktreeKept 返回', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    await store.plan([{ title: '改数据层', kind: 'build', scope: ['src/data/**'], deps: [] }]);
    await store.spawn('M1', 'worker-M1');
    const wt = join(repo, '.teams', 'worktrees', 'wt-1');
    await commitInWorktree(wt, join('src', 'data', 'a.ts'), 'export const x = 1;\n');
    // 在 worktree 里写一个未提交文件使其 dirty
    await writeFile(join(wt, 'dirty-note.txt'), 'not committed yet\n');
    await store.setStatus('M1', 'completed');
    const branch = (await store.load()).missions[0].branch;
    const tip = await branchTip(repo, branch);

    const { worktreeKept } = await store.merge('M1', tip);
    expect(worktreeKept).toBeDefined();
    expect(worktreeKept).toContain('wt-1');
    expect(worktreeKept).toContain('保留');
    // 目录还在
    expect(await exists(wt)).toBe(true);
  });

  it('门〇：build 任务分支无新提交 → merge 拒绝（worker 可能忘提交或提交到错误地方）', async () => {
    const { store, wt } = await setupMission();
    // spawn 后不提交直接标 completed → merge 时应被门〇拦住
    await store.setStatus('M1', 'completed');
    const branch = (await store.load()).missions[0].branch;
    const tip = await branchTip(await store.load().then((s) => s.repoRoot), branch);
    await expect(store.merge('M1', tip)).rejects.toThrow('门〇');
    await expect(store.merge('M1', tip)).rejects.toThrow('任何新提交');
    await expect(store.merge('M1', tip)).rejects.toThrow('提交到了错误的地方');
  });

  it('门〇豁免：survey 任务无提交 → merge 正常通过', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    await store.plan([{ title: '查文档', kind: 'survey', scope: [], deps: [] }]);
    await store.spawn('M1', 'worker-M1');
    // survey 不提交也正常 completed
    await store.setStatus('M1', 'completed');
    const branch = (await store.load()).missions[0].branch;
    const tip = await branchTip(repo, branch);
    // merge 不应报门〇错误
    const r = await store.merge('M1', tip);
    expect(r.conflictsWith).toEqual([]);
  });

  it('门〇：worker 直接提交到基准分支（而非任务分支）→ merge 拒绝', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    await store.plan([{ title: '改数据层', kind: 'build', scope: ['src/data/**'], deps: [] }]);
    await store.spawn('M1', 'worker-M1');
    // 模拟事故：在基准仓（repo）里提交，不在工作间（wt）里提交
    await commitInWorktree(repo, 'src/data/leaked.ts', '// leaked to base\n');
    await store.setStatus('M1', 'completed');
    const branch = (await store.load()).missions[0].branch;
    const tip = await branchTip(repo, branch);
    // 任务分支没新提交 → 门〇拦截
    await expect(store.merge('M1', tip)).rejects.toThrow('门〇');
    await expect(store.merge('M1', tip)).rejects.toThrow('提交到了错误的地方');
  });

  describe('typecheck 门', () => {
    /** 在工作间里造一个假 tsc（node 脚本）：pass=true 退出 0，否则退出 1 并输出错误。 */
    async function plantFakeTsc(wt: string, pass: boolean): Promise<void> {
      const bin = join(wt, 'node_modules', 'typescript', 'bin');
      await mkdir(bin, { recursive: true });
      await writeFile(join(wt, 'tsconfig.json'), '{ "include": ["src"] }\n');
      const body = pass ? 'process.exit(0);\n' : 'process.stderr.write("src/x.ts(1,5): error TS2322: fake type error\\n"); process.exit(1);\n';
      await writeFile(join(bin, 'tsc'), body);
    }

    it('typecheck 运行时不使用 SEA 的 process.execPath', () => {
      const keys = ['STEP_CODE_NODE', 'npm_node_execpath', 'NODE'];
      const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
      try {
        for (const key of keys) delete process.env[key];
        expect(typecheckNodeCommand()).toBe('node');
        process.env.STEP_CODE_NODE = process.execPath;
        expect(typecheckNodeCommand()).toBe(process.execPath);
      } finally {
        for (const key of keys) {
          if (previous[key] === undefined) delete process.env[key];
          else process.env[key] = previous[key];
        }
      }
    });

    it('Node 不可用时返回可操作的运行时错误', async () => {
      const { wt } = await setupMission();
      await plantFakeTsc(wt, true);
      const previous = process.env.STEP_CODE_NODE;
      process.env.STEP_CODE_NODE = join(wt, 'missing-node');
      try {
        const result = await typecheck(wt);
        expect(result.ok).toBe(false);
        expect(result.detail).toContain('STEP_CODE_NODE');
      } finally {
        if (previous === undefined) delete process.env.STEP_CODE_NODE;
        else process.env.STEP_CODE_NODE = previous;
      }
    });

    it('build 任务 typecheck 失败 → merge 拒绝', async () => {
      const { repo, store, wt } = await setupMission();
      await commitInWorktree(wt, join('src', 'data', 'a.ts'), 'export const x = 1;\n'); // 过门〇/门⑤
      await plantFakeTsc(wt, false);
      await store.setStatus('M1', 'completed');
      const tip = await branchTip(repo, (await store.load()).missions[0].branch);
      await expect(store.merge('M1', tip)).rejects.toThrow('typecheck');
      expect((await store.load()).missions[0]!.status).toBe('completed');
    });

    it('build 任务 typecheck 失败 + force → 绕过本门正常合并', async () => {
      const { repo, store, wt } = await setupMission();
      await commitInWorktree(wt, join('src', 'data', 'a.ts'), 'export const x = 1;\n');
      await plantFakeTsc(wt, false);
      await store.setStatus('M1', 'completed');
      const branch = (await store.load()).missions[0].branch;
      const tip = await branchTip(repo, branch);
      const { conflictsWith } = await store.merge('M1', tip, true);
      expect(conflictsWith).toEqual([]);
      expect((await store.load()).missions[0].status).toBe('merged');
    });

    it('survey 任务跳过 typecheck（即使假 tsc 会失败）', async () => {
      const repo = await makeRepo();
      const store = new TeamStore(join(repo, '.teams'), repo);
      await store.init();
      await store.plan([{ title: '查文档', kind: 'survey', scope: [], deps: [] }]);
      await store.spawn('M1', 'worker-M1');
      const wt = join(repo, '.teams', 'worktrees', 'wt-1');
      await plantFakeTsc(wt, false);
      await store.setStatus('M1', 'completed');
      const tip = await branchTip(repo, (await store.load()).missions[0].branch);
      const { conflictsWith } = await store.merge('M1', tip);
      expect(conflictsWith).toEqual([]);
    });

    it('无 tsconfig → typecheck 跳过（不误拦），merge 正常', async () => {
      const { repo, store, wt } = await setupMission();
      await commitInWorktree(wt, join('src', 'data', 'a.ts'), 'export const x = 1;\n');
      await store.setStatus('M1', 'completed');
      const branch = (await store.load()).missions[0].branch;
      const tip = await branchTip(repo, branch);
      const { conflictsWith, typecheckSkipped } = await store.merge('M1', tip);
      expect(conflictsWith).toEqual([]);
      expect(typecheckSkipped).toBe(true);
    });

    it('挂起的 tsc → merge 在超时后拒绝，而不是无限等待', async () => {
      const { repo, store, wt } = await setupMission();
      await commitInWorktree(wt, join('src', 'data', 'a.ts'), 'export const x = 1;\n');
      const bin = join(wt, 'node_modules', 'typescript', 'bin');
      await mkdir(bin, { recursive: true });
      await writeFile(join(wt, 'tsconfig.json'), '{ "include": ["src"] }\n');
      await writeFile(join(bin, 'tsc'), 'setInterval(() => {}, 1000);\n');
      await store.setStatus('M1', 'completed');
      const tip = await branchTip(repo, (await store.load()).missions[0].branch);
      await expect(store.merge('M1', tip, false, 50)).rejects.toThrow('typecheck 超时（50ms）');
    });

    it('挂起的 typecheck 可被用户中断，不进入 force 或冲突误报', async () => {
      const { repo, store, wt } = await setupMission();
      await commitInWorktree(wt, join('src', 'data', 'a.ts'), 'export const x = 1;\n');
      const bin = join(wt, 'node_modules', 'typescript', 'bin');
      await mkdir(bin, { recursive: true });
      await writeFile(join(wt, 'tsconfig.json'), '{ "include": ["src"] }\n');
      await writeFile(join(bin, 'tsc'), 'setInterval(() => {}, 1000);\n');
      await store.setStatus('M1', 'completed');
      const tip = await branchTip(repo, (await store.load()).missions[0].branch);
      const controller = new AbortController();
      const pending = store.merge('M1', tip, true, undefined, controller.signal);
      const timer = setTimeout(() => controller.abort(), 50);
      try {
        await expect(pending).rejects.toThrow('中断');
        expect((await store.load()).missions[0]!.status).toBe('completed');
      } finally {
        clearTimeout(timer);
      }
    });

    it('慢 typecheck 在状态锁外执行：其他任务可更新，merging 与 teardown 受保护', async () => {
      const repo = await makeRepo();
      const store = new TeamStore(join(repo, '.teams'), repo);
      await store.init();
      await store.plan([
        { title: 'merge-a', kind: 'build', scope: ['src/a/**'], deps: [] },
        { title: 'other-b', kind: 'build', scope: ['src/b/**'], deps: [] },
      ]);
      const m1 = await store.spawn('M1', 'worker-M1');
      await store.spawn('M2', 'worker-M2');
      const wt = store.worktreePath(m1);
      await commitInWorktree(wt, 'src/a/a.ts', 'export const a = 1;\n');
      const bin = join(wt, 'node_modules', 'typescript', 'bin');
      await mkdir(bin, { recursive: true });
      await writeFile(join(wt, 'tsconfig.json'), '{ "include": ["src"] }\n');
      await writeFile(join(bin, 'tsc'), 'setTimeout(() => process.exit(0), 1500);\n');
      await store.setStatus('M1', 'completed');
      const tip = await branchTip(repo, m1.branch);
      const pending = store.merge('M1', tip);

      const deadline = Date.now() + 3_000;
      while ((await store.load()).missions[0]!.status !== 'merging') {
        if (Date.now() >= deadline) throw new Error('等待 merging 超时');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const updateStarted = Date.now();
      const update = store.setStatus('M2', 'blocked');
      const observedUpdate = update.then(() => {
        const updateMs = Date.now() - updateStarted;
        if (process.env.TEAM_BENCH === '1') console.log(`TEAM_BENCH ${JSON.stringify({ mergeStateUpdateMs: updateMs })}`);
        return 'updated';
      });
      const outcome = await Promise.race([
        observedUpdate,
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 500)),
      ]);
      if (outcome !== 'updated') {
        await pending;
        await update;
      }
      expect(outcome).toBe('updated');
      await expect(store.setStatus('M1', 'blocked')).rejects.toThrow('merging');
      await expect(store.markClosed()).rejects.toThrow('merging');
      await pending;
      expect((await store.load()).missions[0]!.status).toBe('merged');
      expect((await store.load()).missions[1]!.status).toBe('blocked');
    });

    it('假 tsc 通过 → merge 正常，不标记 skipped', async () => {
      const { repo, store, wt } = await setupMission();
      await commitInWorktree(wt, join('src', 'data', 'a.ts'), 'export const x = 1;\n');
      await plantFakeTsc(wt, true);
      await store.setStatus('M1', 'completed');
      const branch = (await store.load()).missions[0].branch;
      const tip = await branchTip(repo, branch);
      const { conflictsWith, typecheckSkipped } = await store.merge('M1', tip);
      expect(conflictsWith).toEqual([]);
      expect(typecheckSkipped).toBeUndefined();
    });
  });

  describe('任务级 verify', () => {
    it('verify 成功才合并，并保留已执行语义', async () => {
      const repo = await makeRepo();
      const store = new TeamStore(join(repo, '.teams'), repo);
      await store.init();
      await store.plan([{ title: 'a', kind: 'build', scope: ['src/a/**'], deps: [], verify: 'node -e "process.exit(0)"' }]);
      const mission = await store.spawn('M1', 'worker-M1');
      const wt = store.worktreePath(mission);
      await commitInWorktree(wt, 'src/a/a.ts', 'export const a = 1;\n');
      await store.setStatus('M1', 'completed');
      const result = await store.merge('M1', await branchTip(repo, mission.branch));
      expect(result.verifySkipped).toBeUndefined();
      expect((await store.load()).missions[0]!.status).toBe('merged');
    });

    it('verify 失败即使 force 也拒绝 merged，并保留失败诊断', async () => {
      const repo = await makeRepo();
      const store = new TeamStore(join(repo, '.teams'), repo);
      await store.init();
      await store.plan([{ title: 'a', kind: 'build', scope: ['src/a/**'], deps: [], verify: 'node -e "process.stderr.write(\'verify boom\');process.exit(1)"' }]);
      const mission = await store.spawn('M1', 'worker-M1');
      const wt = store.worktreePath(mission);
      await commitInWorktree(wt, 'src/a/a.ts', 'export const a = 1;\n');
      await store.setStatus('M1', 'completed');
      const tip = await branchTip(repo, mission.branch);
      await expect(store.merge('M1', tip, true)).rejects.toThrow('不豁免');
      const after = (await store.load()).missions[0]!;
      expect(after.status).toBe('completed');
      expect(after.statusDetail).toContain('verify boom');
      expect(await exists(join(repo, 'src', 'a', 'a.ts'))).toBe(false);
    });

    it('survey 不允许配置 verify，避免静默跳过验收声明', async () => {
      const repo = await makeRepo();
      const store = new TeamStore(join(repo, '.teams'), repo);
      await store.init();
      await expect(store.plan([{ title: 's', kind: 'survey', scope: [], deps: [], verify: 'node -e "process.exit(0)"' }])).rejects.toThrow('只允许 build');
    });

    it('取消 verify 会终止整棵进程树并恢复 completed', async () => {
      const repo = await makeRepo();
      const store = new TeamStore(join(repo, '.teams'), repo);
      await store.init();
      await store.plan([{ title: 'a', kind: 'build', scope: ['src/a/**'], deps: [], verify: 'node verify-tree.js' }]);
      const mission = await store.spawn('M1', 'worker-M1');
      const wt = store.worktreePath(mission);
      await commitInWorktree(wt, 'src/a/a.ts', 'export const a = 1;\n');
      await writeFile(
        join(wt, 'verify-tree.js'),
        "const { spawn } = require('node:child_process');\n" +
          "const { writeFileSync } = require('node:fs');\n" +
          "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });\n" +
          "writeFileSync('verify-child.pid', String(child.pid));\n" +
          'setInterval(() => {}, 1000);\n',
      );
      await store.setStatus('M1', 'completed');
      const controller = new AbortController();
      const pending = store.merge('M1', await branchTip(repo, mission.branch), true, undefined, controller.signal);
      let childPid = 0;
      try {
        const deadline = Date.now() + 3_000;
        while (childPid === 0) {
          if (await exists(join(wt, 'verify-child.pid'))) {
            childPid = Number(await readFile(join(wt, 'verify-child.pid'), 'utf8'));
            break;
          }
          if (Date.now() >= deadline) throw new Error('verify 子进程未及时启动');
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        controller.abort();
        await expect(pending).rejects.toThrow('verify');
        expect((await store.load()).missions[0]!.status).toBe('completed');

        let alive = true;
        const exitDeadline = Date.now() + 3_000;
        while (Date.now() < exitDeadline) {
          try { process.kill(childPid, 0); } catch { alive = false; break; }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(alive).toBe(false);
      } finally {
        controller.abort();
        await pending.catch(() => undefined);
      }
    });
  });
});

describe('wrapWriteGuard（per-worker 写隔离）', () => {
  const allowBase = async () => ({ decision: 'allow' as const });
  const cwd = join(tmpdir(), 'fake-wt');

  it('工作间内的写放行，越界写拦截，非写工具透传', async () => {
    const guard = wrapWriteGuard(allowBase, cwd, cwd);
    const inside = await guard({ id: '1', name: 'write_file', input: { path: join(cwd, 'a.ts') } });
    expect(inside.decision).toBe('allow');
    const rel = await guard({ id: '2', name: 'write_file', input: { path: 'src/a.ts' } });
    expect(rel.decision).toBe('allow'); // 相对路径解析在 cwd（工作间）内
    const outside = await guard({ id: '3', name: 'write_file', input: { path: join(tmpdir(), 'other', 'a.ts') } });
    expect(outside.decision).toBe('deny');
    const bash = await guard({ id: '4', name: 'bash', input: { command: 'echo hi' } });
    expect(bash.decision).toBe('allow'); // 无写入迹象 → 放行
  });

  /**
   * bash 分支：之前 bash 完全透传，worker 一句重定向就能写到工作间外，范围互斥只剩
   * team_merge 的事后 diff 检查兜着。这组用例锁住两端——越界写要拦住，而 worker
   * 日常命令（git 提交、跑测试、丢弃输出）不能被误拦。
   */
  describe('bash 分支', () => {
    /** 用正斜杠形式，贴近模型实际写法，也避开命令字符串里的反斜杠转义。 */
    const fwd = (p: string): string => p.replace(/\\/g, '/');
    const guard = wrapWriteGuard(allowBase, cwd, cwd);

    it('放行：git 提交与跑测试（命令行无显式写入语法）', async () => {
      for (const command of ['git add -A && git commit -m x', 'git push origin br', 'npm test', 'npx tsc --noEmit']) {
        const r = await guard({ id: 'b', name: 'bash', input: { command } });
        expect(r.decision, command).toBe('allow');
      }
    });

    it('放行：工作间内的重定向与子目录写入', async () => {
      for (const command of ['echo hi > notes.txt', 'echo hi > sub/a.txt', 'echo hi >> CHANGELOG.md']) {
        const r = await guard({ id: 'b', name: 'bash', input: { command } });
        expect(r.decision, command).toBe('allow');
      }
    });

    it('放行：丢弃输出到 /dev/null（最常见的写法，误报会卡死正常命令）', async () => {
      for (const command of ['ls -la > /dev/null', 'npm test 2>/dev/null', 'ls &> /dev/null']) {
        const r = await guard({ id: 'b', name: 'bash', input: { command } });
        expect(r.decision, command).toBe('allow');
      }
    });

    it('拦截：越界重定向、拷贝与删除', async () => {
      const out = fwd(join(tmpdir(), 'other', 'a.txt'));
      for (const command of [`echo hi > ${out}`, `cp a.txt ${out}`, `rm -rf ${fwd(join(tmpdir(), 'other'))}`]) {
        const r = await guard({ id: 'b', name: 'bash', input: { command } });
        expect(r.decision, command).toBe('deny');
        expect(r.reason ?? '').toContain('本任务工作间内');
      }
    });

    it('拦截：动态路径无法静态校验（B 档），提示改写成显式路径', async () => {
      const r = await guard({ id: 'b', name: 'bash', input: { command: 'echo hi > $OUT_DIR/a.txt' } });
      expect(r.decision).toBe('deny');
      expect(r.reason ?? '').toContain('显式路径');
    });
  });
});

describe('信箱', () => {
  it('定向与广播可见性；协调者看全部', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    await store.send('worker-M1', 'worker-M2', '接口变了', 'findUser 改签名了');
    await store.send('worker-M1', 'all', '广播', '大家都看下');

    const m2 = await store.inbox('worker-M2');
    expect(m2).toHaveLength(2);
    const m3 = await store.inbox('worker-M3');
    expect(m3).toHaveLength(1);
    expect(m3[0].subject).toBe('广播');
    const all = await store.inbox('team');
    expect(all).toHaveLength(2);
  });

  it('同一发件人重复主题保留两条，并按实际发送时间 newest-first', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    await store.send('worker-M1', 'worker-M2', '进展', '第一条');
    await new Promise((resolve) => setTimeout(resolve, 5));
    await store.send('worker-M1', 'worker-M2', '进展', '第二条');
    const messages = await store.inbox('worker-M2');
    expect(messages.map((m) => m.body)).toEqual(['第二条', '第一条']);
  });

  it('frontmatter 字段拒绝换行，worker 不能伪造发件身份', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    await expect(store.send('worker-M1', 'team', 'bad\nsubject', 'x')).rejects.toThrow('非空单行');
    expect(await store.inbox('team')).toEqual([]);

    const mode = new TeamMode();
    mode.activate(store);
    const workerCtx = { cwd: repo, depth: 1, team: mode, teamMissionId: 'M1' } as ToolContext;
    const spoof = await teamSendTool.execute({ from: 'team', to: 'team', subject: 'spoof', body: 'x' }, workerCtx);
    expect(spoof.isError).toBe(true);
    expect(spoof.content).toContain('不能冒充');
    const sent = await teamSendTool.execute({ to: 'team', subject: 'real', body: 'hello' }, workerCtx);
    expect(sent.isError).toBe(false);
    const messages = await store.inbox('team');
    expect(messages).toHaveLength(1);
    expect(messages[0]!.from).toBe('worker-M1');

    const coordinatorCtx = { cwd: repo, depth: 0, team: mode } as ToolContext;
    const fromTeam = await teamSendTool.execute({ to: 'worker-M1', subject: 'reply', body: 'ok' }, coordinatorCtx);
    expect(fromTeam.isError).toBe(false);
    expect((await store.inbox('worker-M1'))[0]!.from).toBe('team');
  });

  it('同一发件人重复主题也保留两条消息', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    await store.send('worker-M1', 'worker-M2', '进展', '第一条');
    await store.send('worker-M1', 'worker-M2', '进展', '第二条');
    const messages = await store.inbox('worker-M2');
    expect(messages).toHaveLength(2);
    expect(messages.map((m) => m.body).sort()).toEqual(['第一条', '第二条']);
  });
});

describe('teardown', () => {
  it('dirty 工作间默认保留，force 删除；模式退出后档案保留', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    await store.plan([{ title: 'a', kind: 'build', scope: ['src/a/**'], deps: [] }]);
    await store.spawn('M1', 'worker-M1');
    const wt = join(repo, '.teams', 'worktrees', 'wt-1');
    await writeFile(join(wt, 'uncommitted.txt'), 'not committed\n');

    const r1 = await store.teardown(false);
    expect(r1.kept).toHaveLength(1);
    expect(r1.removed).toHaveLength(0);

    const r2 = await store.teardown(true);
    expect(r2.removed).toHaveLength(1);
    // 档案目录还在
    const state = await readFile(join(repo, '.teams', 'state.json'), 'utf8');
    expect(state).toContain('"missions"');
  });

  it('清理失败会返回保留原因，不静默伪装成已清理', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    await store.plan([{ title: 'a', kind: 'build', scope: ['src/a/**'], deps: [] }]);
    await store.spawn('M1', 'worker-M1');
    const notAWorktree = join(repo, 'not-a-worktree');
    await writeFile(notAWorktree, 'io target\n');
    // 让 Git 的状态检查在已存在路径上失败，覆盖原先 catch 全吞的分支。
    store.worktreePath = () => notAWorktree;
    const result = await store.teardown(false);
    expect(result.removed).toHaveLength(0);
    expect(result.kept).toHaveLength(1);
    expect(result.kept[0]).toContain('清理失败');
  });

  it('退出即标记关闭：resume 不复活，init 重进清标记且状态保留', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    await store.plan([{ title: 'a', kind: 'build', scope: ['src/a/**'], deps: [] }]);
    expect(await store.isOpen()).toBe(true);

    await store.teardown(false);
    // 关闭后 isOpen = false（restore 的依据：档案是事实源，快照只是指针）
    expect(await store.isOpen()).toBe(false);
    const mode = new TeamMode();
    await mode.restore({ dir: store.dir, repoRoot: repo });
    expect(mode.active).toBe(false);

    // init 重进：清关闭标记、任务清单保留
    const r = await store.init();
    expect(r.created).toBe(false);
    expect(await store.isOpen()).toBe(true);
    const state = await store.load();
    expect(state.missions).toHaveLength(1);
    expect(state.closedAt).toBeUndefined();
    const mode2 = new TeamMode();
    await mode2.restore({ dir: store.dir, repoRoot: repo });
    expect(mode2.active).toBe(true);
  });

  it('markClosed 幂等；teardown 先落关闭标记（清工作间失败也不复活）', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    await store.markClosed();
    await store.markClosed();
    const state = await store.load();
    expect(state.closedAt).toBeDefined();
  });
});

describe('init 防污染', () => {
  it('dir 指向 git 仓（非空、缺 state.json）→ 意图识别：报 repo= 引导', async () => {
    const repo = await makeRepo();
    const gitDir = await makeRepo(); // dir 误填了一个 git 仓
    const store = new TeamStore(gitDir, repo);
    const msg = await store.init().catch((e: Error) => e.message);
    expect(msg).toContain('基准仓');
    expect(msg).toContain('repo=');
    // 确认没往里铺档案结构
    await expect(readFile(join(gitDir, 'state.json'), 'utf8')).rejects.toThrow();
  });

  it('dir 指向普通非空非仓目录 → 仍是「拒绝写入以防污染」文案', async () => {
    const repo = await makeRepo();
    const noisy = await makeDir();
    await writeFile(join(noisy, 'some-file.txt'), 'noise');
    const store = new TeamStore(noisy, repo);
    const msg = await store.init().catch((e: Error) => e.message);
    expect(msg).toContain('拒绝写入以防污染');
  });

  it('档案目录已存在但为空 → 正常初始化', async () => {
    const repo = await makeRepo();
    const empty = await makeDir();
    const store = new TeamStore(empty, repo);
    const r = await store.init();
    expect(r.created).toBe(true);
  });
});

describe('基准分支控制', () => {
  it('显式 --base：以指定分支为基准（开发不在当前分支上）；不存在的分支拒绝', async () => {
    const repo = await makeRepo();
    await git(repo, ['checkout', '-b', 'dev']);
    const store = new TeamStore(join(repo, '.teams'), repo);
    const r = await store.init('dev');
    expect(r.base).toBe('dev');

    const gone = new TeamStore(join(await makeRepo(), '.teams'), repo);
    // 换一个还没初始化的档案目录，指定不存在的分支
    await expect(gone.init('no-such-branch')).rejects.toThrow('不存在');
  });

  it('收编时当前 checkout 不是基准分支 → 拒绝（防合错分支）', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    const state = await store.load();
    await store.plan([{ title: 'a', kind: 'build', scope: ['src/**'], deps: [] }]);
    const m = await store.spawn('M1', 'worker-M1');
    await commitInWorktree(store.worktreePath(m), 'src/a.ts', 'export const a = 1;\n');
    await store.setStatus('M1', 'completed');
    const tip = await branchTip(repo, m.branch);

    // 用户中途切走分支
    await git(repo, ['checkout', '-b', 'other']);
    await expect(store.merge('M1', tip)).rejects.toThrow('切回');
    // 切回基准分支后正常收编
    await git(repo, ['checkout', state.base]);
    const r = await store.merge('M1', tip);
    expect(r.conflictsWith).toEqual([]);
  });
});

describe('workerBriefing', () => {
  it('briefing 包含「禁止」与「任务分支」关键词', () => {
    const m: any = {
      id: 'M1',
      title: '改数据层',
      kind: 'build',
      scope: ['src/data/**'],
      branch: 'team/m1-改数据层',
      deps: [],
    };
    const wtAbs = '/tmp/wt-1';
    const text = workerBriefing(m, wtAbs);
    expect(text).toContain('禁止');
    expect(text).toContain('任务分支');
    // 硬纪律四条也应在场
    expect(text).toContain('不可绕过');
    expect(text).toContain('违规即终止');
    expect(text).toContain('基准仓');
    expect(text).toContain('git -C');
  });
});

describe('TeamMode', () => {
  it('snapshot/restore；未激活时 allowRoots 返回 null', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    const mode = new TeamMode();
    expect(mode.active).toBe(false);
    expect(await mode.allowRoots()).toBeNull();

    mode.activate(store);
    expect(mode.active).toBe(true);
    const snap = mode.snapshot();
    expect(snap?.dir).toBe(store.dir);

    const mode2 = new TeamMode();
    await mode2.restore(snap);
    expect(mode2.active).toBe(true);

    // 档案目录被删 → 静默降级
    const gone = new TeamMode();
    await gone.restore({ dir: join(repo, '.teams-gone'), repoRoot: repo });
    expect(gone.active).toBe(false);
  });

  it('恢复已关闭或空快照时会停用旧 team 状态', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    const mode = new TeamMode();
    const events: boolean[] = [];
    mode.setOnChange((active) => events.push(active));
    mode.activate(store);
    const snapshot = mode.snapshot();
    await store.markClosed();
    await mode.restore(snapshot);
    expect(mode.active).toBe(false);
    await mode.restore(null);
    expect(mode.active).toBe(false);
    expect(events).toEqual([true, false]);
  });

  it('onChange：activate/deactivate/restore 都广播（状态栏徽标数据源）', async () => {
    const repo = await makeRepo();
    const store = new TeamStore(join(repo, '.teams'), repo);
    await store.init();
    const events: boolean[] = [];
    const mode = new TeamMode();
    mode.setOnChange((active) => events.push(active));
    mode.activate(store);
    mode.deactivate();
    const mode2 = new TeamMode();
    mode2.setOnChange((active) => events.push(active));
    await mode2.restore({ dir: store.dir, repoRoot: repo });
    expect(events).toEqual([true, false, true]);
  });
});
