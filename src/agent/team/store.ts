/**
 * TeamStore：`.teams/` 档案目录的读写与团队机制的全部规则。
 *
 * 规则集中在这里（工具层只做参数校验与转发）：
 * - init 的拒绝条件（非 git 仓 / 空仓）
 * - plan 的 scope 互斥检查（build 类两两不重叠）
 * - spawn 的依赖硬化门控（deps 未全 merged 直接拒绝）
 * - merge 的门禁（reviewedCommit 声明 + tip 未动 + deps 全并 + 无越界文件 + typecheck + --no-ff）
 * - teardown 的 dirty 保留
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';

import {
  addWorktree,
  branchTip,
  currentBranch,
  diffNameOnly,
  ensureGitExclude,
  hasAnyCommit,
  isAncestor,
  isInsideRepo,
  isWorktreeDirty,
  mergeAbort,
  mergeNoFf,
  refExists,
  removeWorktree,
  resolveRepoRoot,
  runVerify,
  typecheck,
} from './git.js';
import { TeamError, type TeamMessage, type TeamMission, type TeamMissionStatus, type TeamState } from './types.js';

const STATE_FILE = 'state.json';
const INBOX_DIR = 'comms/inbox';
const LOG_DIR = 'log';
const WORKTREES_DIR = 'worktrees';
const ACTIVITY_LOG = 'log/activity.log';

/** rename 可重试的 Windows 错误码：目标被并发读/短暂占用时 rename 会返回这些而不是成功。 */
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
/** 退避序列（毫秒）：总跨度约 1.5s，足够覆盖测试与 CI 的调度延迟，又不会让写状态无限卡住。 */
const RENAME_RETRY_DELAYS_MS = [20, 50, 100, 200, 400, 800];

export type RenameFn = (from: string, to: string) => Promise<void>;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 带退避重试的 rename：只对 Windows 上「目标被并发读/短暂占用」类错误重试，
 * 其它错误（ENOENT/EISDIR 等）立即抛出。导出供测试注入失败序列。
 */
export async function renameWithRetry(
  from: string,
  to: string,
  renameFn: RenameFn = rename,
  sleep: (ms: number) => Promise<void> = defaultSleep,
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS_MS.length; attempt++) {
    try {
      await renameFn(from, to);
      return;
    } catch (e) {
      lastError = e;
      const code = (e as NodeJS.ErrnoException).code;
      if (code === undefined || !RETRYABLE_RENAME_CODES.has(code)) throw e;
      const delay = RENAME_RETRY_DELAYS_MS[attempt];
      if (delay === undefined) break;
      await sleep(delay);
    }
  }
  throw lastError;
}
const STATE_LOCK_FILE = 'state.lock';
const MERGE_LOCK_FILE = 'merge.lock';
const STATE_LOCK_RETRY_MS = 25;
const STATE_LOCK_TIMEOUT_MS = 120_000;
const STATE_LOCK_ORPHAN_GRACE_MS = 5_000;

interface StateLock {
  release: () => Promise<void>;
}

function lockErrorCode(error: unknown): string | undefined {
  return (error as { code?: string }).code;
}

async function lockIsStale(path: string): Promise<boolean> {
  try {
    const raw = await readFile(path, 'utf8');
    const data = JSON.parse(raw) as { pid?: number };
    if (typeof data.pid !== 'number' || !Number.isInteger(data.pid) || data.pid <= 0) return true;
    try {
      process.kill(data.pid, 0);
      return false;
    } catch (error) {
      return lockErrorCode(error) === 'ESRCH';
    }
  } catch (error) {
    if (lockErrorCode(error) === 'ENOENT') return true;
    // 锁创建后写内容有极短窗口；只给损坏/空锁一个宽限期，避免误抢正常写入。
    try {
      const info = await stat(path);
      return Date.now() - info.mtimeMs > STATE_LOCK_ORPHAN_GRACE_MS;
    } catch {
      return false;
    }
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) throw new TeamError('team 操作已被用户中断', 'ABORTED');
}

/** 跨进程独占状态锁：open('wx') 原子创建，PID 失联回收，token 防误删他人锁。 */
async function acquireStateLock(dir: string, signal?: AbortSignal, file = STATE_LOCK_FILE): Promise<StateLock> {
  throwIfAborted(signal);
  await mkdir(dir, { recursive: true });
  const path = join(dir, file);
  const token = randomUUID();
  const deadline = Date.now() + STATE_LOCK_TIMEOUT_MS;
  for (;;) {
    throwIfAborted(signal);
    let created = false;
    try {
      const handle = await open(path, 'wx');
      created = true;
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }), 'utf8');
      } finally {
        await handle.close();
      }
      return {
        release: async () => {
          try {
            const raw = await readFile(path, 'utf8');
            const data = JSON.parse(raw) as { token?: string };
            if (data.token === token) await unlink(path);
          } catch {
            // 锁已丢失或被恢复流程接管时不覆盖新锁；原 PID 失联回收会兜底。
          }
        },
      };
    } catch (error) {
      if (lockErrorCode(error) !== 'EEXIST') {
        if (created) await unlink(path).catch(() => undefined);
        throw error;
      }
      if (await lockIsStale(path)) await unlink(path).catch(() => undefined);
      if (Date.now() >= deadline) {
        throw new TeamError(`等待 team 状态锁超时（${STATE_LOCK_TIMEOUT_MS}ms）：${path}。可能有其他进程正在收编，或旧锁未被清理。`);
      }
      throwIfAborted(signal);
      await new Promise((resolve) => setTimeout(resolve, STATE_LOCK_RETRY_MS));
    }
  }
}

/** scope 归一为路径前缀：`src/data/**` / `src/data/*` → `src/data`。 */
export function normalizeScope(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/\/\*\*?$/, '');
}

/** 目录语义的前缀：`src/data` → `src/data/`（已是文件或带尾斜线则原样）。 */
function withSlash(s: string): string {
  return s.endsWith('/') ? s : `${s}/`;
}

/** scope 是否覆盖文件：`src/data` 覆盖 `src/data/x.ts`，不覆盖 `src/database/x.ts`。 */
export function scopeMatches(scope: string, file: string): boolean {
  const f = file.replace(/\\/g, '/');
  return f === scope || f.startsWith(withSlash(scope));
}

/** 两个 scope 是否冲突（目录语义下互为前缀即重叠；`src/data` 与 `src/database` 不算）。 */
function scopesOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(withSlash(b)) || b.startsWith(withSlash(a));
}

function assertOpen(state: TeamState): void {
  if (state.closedAt !== undefined) throw new TeamError('team 已关闭，不能继续规划、启动或收编任务；请先 team_init 重新激活。');
}

function applyMissionStatus(mission: TeamMission, status: TeamMissionStatus, allowMergeTransition = false, detail?: string): void {
  if (mission.status === 'merging' && !allowMergeTransition) {
    throw new TeamError(`任务 ${mission.id} 正在 merging，worker 回调或外部状态更新不能打断合并确认。`);
  }
  if (mission.status === 'merged' && status !== 'merged') {
    throw new TeamError(`任务 ${mission.id} 已 merged，不能被迟到的执行回调改回 ${status}。`);
  }
  mission.status = status;
  if (status === 'completed' || status === 'blocked' || status === 'merged') {
    mission.endedAt = new Date().toISOString();
  } else {
    delete mission.endedAt;
  }
  if (detail !== undefined) {
    mission.statusDetail = detail.slice(0, 4096);
  } else if (status === 'active' || status === 'completed' || status === 'merging' || status === 'merged') {
    delete mission.statusDetail;
  }
}

/** 同一进程内按档案目录共享状态变更队列，覆盖 resume 产生的多个 TeamStore 实例。 */
const mutationQueues = new Map<string, Promise<void>>();
/** Git 收编使用独立队列与文件锁，不用状态锁阻塞 worker 回调和其他任务更新。 */
const mergeMutationQueues = new Map<string, Promise<void>>();

interface TeamMergeResult {
  conflictsWith: string[];
  worktreeKept?: string;
  typecheckSkipped?: boolean;
  verifySkipped?: boolean;
}

interface PreparedMerge {
  mission: TeamMission;
  base: string;
  changed?: string[];
}

export class TeamStore {
  /**
   * @param dir 团队档案目录（`.teams/` 或 `--dir` 指定的独立位置）
   * @param repoRoot 基准仓绝对路径
   */
  constructor(
    readonly dir: string,
    readonly repoRoot: string,
  ) {}

  private async exclusive<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const key = resolve(this.dir);
    const previous = mutationQueues.get(key) ?? Promise.resolve();
    const run = previous.then(async () => {
      const lock = await acquireStateLock(this.dir, signal);
      try {
        return await fn();
      } finally {
        await lock.release();
      }
    });
    const tail = run.then(() => undefined, () => undefined);
    mutationQueues.set(key, tail);
    // 不让长期驻留多个团队的空队列无限增长；新操作接续时会保住新的 tail。
    void tail.then(() => {
      if (mutationQueues.get(key) === tail) mutationQueues.delete(key);
    });
    return run;
  }

  /** 只串行 Git 合并与最终确认；typecheck/verify 仍在锁外并行。 */
  private async mergeExclusive<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const key = resolve(this.dir);
    const previous = mergeMutationQueues.get(key) ?? Promise.resolve();
    const run = previous.then(async () => {
      const lock = await acquireStateLock(this.dir, signal, MERGE_LOCK_FILE);
      try {
        return await fn();
      } finally {
        await lock.release();
      }
    });
    const tail = run.then(() => undefined, () => undefined);
    mergeMutationQueues.set(key, tail);
    void tail.then(() => {
      if (mergeMutationQueues.get(key) === tail) mergeMutationQueues.delete(key);
    });
    return run;
  }

  private abs(rel: string): string {
    return join(this.dir, rel);
  }

  /** 任务工作间的绝对路径。单仓时在档案目录下；跨仓时放到各仓的 `.teams/worktrees/`。 */
  worktreePath(mission: TeamMission): string {
    const root = mission.repo === this.repoRoot ? this.dir : join(mission.repo, '.teams');
    return join(root, WORKTREES_DIR, mission.worktree);
  }

  async isInitialized(): Promise<boolean> {
    try {
      await readFile(this.abs(STATE_FILE), 'utf8');
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 初始化档案目录。幂等：已初始化则保留全部状态（重进已关闭团队时清关闭标记）。
   * baseBranch 显式给出时以它为基准分支（开发不一定在当前分支上）；缺省取当前分支。
   */
  async init(baseBranch?: string): Promise<{ created: boolean; base: string }> {
    return this.exclusive(() => this.initLocked(baseBranch));
  }

  private async initLocked(baseBranch?: string): Promise<{ created: boolean; base: string }> {
    if (!(await isInsideRepo(this.repoRoot))) {
      throw new TeamError('team 需要 git 仓库（当前目录不在任何仓库内）。');
    }
    if (!(await hasAnyCommit(this.repoRoot))) {
      throw new TeamError('仓库还没有任何提交——先创建初始提交再初始化 team。');
    }
    if (await this.isInitialized()) {
      const state = await this.load();
      // 重进已关闭的团队：清掉关闭标记，状态全部保留
      if (state.closedAt !== undefined) {
        delete state.closedAt;
        await this.save(state);
        await this.appendLog('team', 'reopen', '重新激活');
      }
      return { created: false, base: state.base };
    }
    // 防污染：目录已存在且非空、但不是 team 档案（无 state.json）——拒绝写入。
    // 场景：dir 参数误指到另一个仓根或任何有内容的目录，不能把档案结构铺进去。
    // 意图识别：如果 dir 本身是个 git 仓库，极可能是用户把仓路径误填进 dir（正确参数是 repo）。
    let entries: string[] = [];
    try {
      entries = await readdir(this.dir);
    } catch {
      // 目录不存在——正常，下面 mkdir 会建
    }
    entries = entries.filter((entry) => entry !== STATE_LOCK_FILE && entry !== MERGE_LOCK_FILE);
    if (entries.length > 0) {
      const dirIsRepo = await isInsideRepo(this.dir);
      if (dirIsRepo) {
        throw new TeamError(
          `目录 ${this.dir} 是一个 git 仓库，不是 team 档案目录。\n` +
            '如果你的意图是把它设为基准仓（最常见），应该传 repo=' + this.dir + '、dir 留空（档案会缺省建在 ' + this.dir + '/.teams/）。\n' +
            '如果你确实想自定义档案目录，换一个空目录或不存在的路径。',
        );
      }
      throw new TeamError(`档案目录 ${this.dir} 已存在且非空，但不是 team 档案（缺 ${STATE_FILE}）——拒绝写入以防污染。换空目录或先清空它。`);
    }
    for (const dir of [INBOX_DIR, LOG_DIR, WORKTREES_DIR]) {
      await mkdir(this.abs(dir), { recursive: true });
    }
    // 档案目录在基准仓内时才需要排除；--dir 放到仓外则无需动 exclude
    if (resolve(this.dir).startsWith(resolve(this.repoRoot) + sep)) {
      await ensureGitExclude(this.repoRoot, `${basename(this.dir)}/`);
    }
    let base: string;
    if (baseBranch !== undefined) {
      // 显式指定的基准分支必须存在，否则 worktree 开不出来、合并也没目标
      if (!(await refExists(this.repoRoot, baseBranch))) {
        throw new TeamError(`基准分支 ${baseBranch} 在 ${this.repoRoot} 不存在。`);
      }
      base = baseBranch;
    } else {
      base = await currentBranch(this.repoRoot);
    }
    const state: TeamState = {
      version: 1,
      base,
      repoRoot: this.repoRoot,
      createdAt: new Date().toISOString(),
      missions: [],
    };
    await this.save(state);
    await writeFile(this.abs(ACTIVITY_LOG), '', 'utf8');
    return { created: true, base };
  }

  async load(): Promise<TeamState> {
    let raw: string;
    try {
      raw = await readFile(this.abs(STATE_FILE), 'utf8');
    } catch {
      throw new TeamError('team 尚未初始化——先运行 team_init。');
    }
    return JSON.parse(raw) as TeamState;
  }

  private async save(state: TeamState): Promise<void> {
    // 同目录临时文件 + rename：读者不会看到半截 JSON，进程崩溃也保留上一份完整状态。
    // Windows 上 rename 覆盖正在被读的 state.json 可能返回 EPERM/EBUSY，退避重试而不是直接把
    // 半更新状态留在调用方（prepareMerge 的 merging 标记曾因这类失败没写进去）。
    const tmp = this.abs(`${STATE_FILE}.${randomUUID()}.tmp`);
    try {
      await writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
      await renameWithRetry(tmp, this.abs(STATE_FILE));
    } finally {
      await unlink(tmp).catch(() => undefined);
    }
  }

  async appendLog(actor: string, action: string, detail: string): Promise<void> {
    await appendFile(this.abs(ACTIVITY_LOG), `${new Date().toISOString()} ${actor} ${action} ${detail}\n`, 'utf8');
  }

  /**
   * 拆活：登记任务清单。build 类 scope 两两互斥（survey 只读不占位）；
   * deps 必须引用已存在的任务；merged 任务的 scope 不再占位。
   */
  async plan(input: Array<Omit<TeamMission, 'id' | 'status' | 'branch' | 'worktree' | 'repo'> & { repo?: string }>): Promise<TeamMission[]> {
    return this.exclusive(() => this.planLocked(input));
  }

  private async planLocked(input: Array<Omit<TeamMission, 'id' | 'status' | 'branch' | 'worktree' | 'repo'> & { repo?: string }>): Promise<TeamMission[]> {
    const state = await this.load();
    assertOpen(state);
    const occupied: Array<{ id: string; scope: string[] }> = state.missions
      .filter((m) => m.kind === 'build' && m.status !== 'merged')
      .map((m) => ({ id: m.id, scope: m.scope }));
    const missions: TeamMission[] = [];
    const ids = new Set(state.missions.map((m) => m.id));

    input.forEach((raw, i) => {
      const id = `M${state.missions.length + i + 1}`;
      const scope = raw.scope.map(normalizeScope);
      if (raw.kind !== 'build' && raw.verify !== undefined) {
        throw new TeamError(`任务 ${id} 是 survey，verify 只允许 build 任务。`);
      }
      if (raw.kind === 'build') {
        for (const other of [...occupied, ...missions.filter((m) => m.kind === 'build').map((m) => ({ id: m.id, scope: m.scope }))]) {
          for (const a of scope) {
            for (const b of other.scope) {
              if (scopesOverlap(a, b)) {
                throw new TeamError(`任务 ${id} 的范围「${a}」与 ${other.id} 的「${b}」重叠——写类任务的范围必须互斥，请重新划分。`);
              }
            }
          }
        }
      }
      for (const dep of raw.deps) {
        if (!ids.has(dep) && !input.some((_, j) => j < i && `M${state.missions.length + j + 1}` === dep)) {
          throw new TeamError(`任务 ${id} 依赖了不存在的任务「${dep}」。`);
        }
      }
      const slug = raw.title.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-').slice(0, 24).replace(/^-|-$/g, '') || id.toLowerCase();
      missions.push({
        ...raw,
        verify: raw.verify?.trim() === '' ? undefined : raw.verify?.trim(),
        id,
        scope,
        repo: raw.repo ?? this.repoRoot,
        branch: `team/${id.toLowerCase()}-${slug}`,
        worktree: `wt-${state.missions.length + i + 1}`,
        status: 'planned',
      });
    });

    state.missions.push(...missions);
    await this.save(state);
    await this.appendLog('team', 'plan', missions.map((m) => m.id).join(','));
    return missions;
  }

  /**
   * 派 worker 前的门控：deps 未全 merged 直接拒绝（硬化，不靠主 agent 自觉）。
   * 通过后开 worktree、置 active。
   * completed 允许重派（rework：审阅打回后的返工——worktree 幂等重挂，任务分支上已有提交不丢）。
   * blocked 也允许重派（respawn：worker 执行失败后重试）。
   */
  async spawn(missionId: string, owner: string): Promise<TeamMission> {
    return this.exclusive(() => this.spawnLocked(missionId, owner));
  }

  /** 按计划顺序原子选择并启动第一个 ready 任务；回调可在同一锁内取得容量回滚所需的原始快照。 */
  async spawnNext(beforeSpawn?: (snapshot: TeamMission) => void): Promise<TeamMission | undefined> {
    return this.exclusive(async () => {
      const state = await this.load();
      assertOpen(state);
      const ready = state.missions.find(
        (m) => m.status === 'planned' && m.deps.every((id) => state.missions.find((x) => x.id === id)?.status === 'merged'),
      );
      if (ready === undefined) return undefined;
      beforeSpawn?.({ ...ready, scope: [...ready.scope], deps: [...ready.deps] });
      return this.spawnLocked(ready.id, `worker-${ready.id}`);
    });
  }

  private async spawnLocked(missionId: string, owner: string): Promise<TeamMission> {
    const state = await this.load();
    assertOpen(state);
    const m = state.missions.find((x) => x.id === missionId);
    if (m === undefined) throw new TeamError(`任务 ${missionId} 不存在。`);
    const rework = m.status === 'completed';
    const respawn = m.status === 'blocked';
    if (m.status !== 'planned' && m.status !== 'paused' && !rework && !respawn) {
      throw new TeamError(`任务 ${missionId} 当前状态是 ${m.status}，不能启动。`);
    }
    const unmerged = m.deps.filter((d) => state.missions.find((x) => x.id === d)?.status !== 'merged');
    if (unmerged.length > 0) {
      throw new TeamError(`任务 ${missionId} 的依赖 ${unmerged.join('、')} 尚未合并——依赖未满足前不能启动。`);
    }
    const base = m.repo === this.repoRoot ? state.base : await currentBranch(m.repo);
    const previousBase = m.baseBranch;
    m.baseBranch = base;
    // 同一 base 的 rework/respawn 保留原始审阅基准；首次启动或 base 改变时固定新的 commit。
    if (m.baseCommit === undefined || previousBase !== base) m.baseCommit = await branchTip(m.repo, base);
    await addWorktree(m.repo, this.worktreePath(m), m.branch, base);
    m.status = 'active';
    m.attempt = (m.attempt ?? 0) + 1;
    m.startedAt = new Date().toISOString();
    delete m.endedAt;
    m.owner = owner;
    delete m.ownerSessionId;
    delete m.backgroundTaskId;
    delete m.statusDetail;
    await this.save(state);
    await this.appendLog('team', rework ? 'rework' : respawn ? 'respawn' : 'spawn', `${m.id} → ${owner}`);
    return m;
  }

  async setStatus(missionId: string, status: TeamMissionStatus, detail?: string): Promise<TeamMission> {
    return this.exclusive(() => this.setStatusLocked(missionId, status, detail));
  }

  private async setStatusLocked(missionId: string, status: TeamMissionStatus, detail?: string): Promise<TeamMission> {
    const state = await this.load();
    const m = state.missions.find((x) => x.id === missionId);
    if (m === undefined) throw new TeamError(`任务 ${missionId} 不存在。`);
    applyMissionStatus(m, status, false, detail);
    await this.save(state);
    await this.appendLog(m.owner ?? 'team', 'status', `${m.id} → ${status}`);
    return m;
  }

  /** 仅当任务仍停留在指定执行代次时更新状态；旧 worker 回调返回 false 而不写入。 */
  async setStatusIfAttempt(missionId: string, attempt: number, status: TeamMissionStatus, detail?: string): Promise<boolean> {
    return this.exclusive(async () => {
      const state = await this.load();
      const m = state.missions.find((x) => x.id === missionId);
      if (m === undefined) throw new TeamError(`任务 ${missionId} 不存在。`);
      if ((m.attempt ?? 0) !== attempt) return false;
      applyMissionStatus(m, status, false, detail);
      await this.save(state);
      await this.appendLog(m.owner ?? 'team', 'status', `${m.id} → ${status}（attempt ${attempt}）`);
      return true;
    });
  }

  /** 后台容量竞争导致 startTask 未登记时，完整恢复 spawn 前快照；worktree 可留下复用。 */
  async restoreSpawn(missionId: string, attempt: number, snapshot: TeamMission): Promise<boolean> {
    return this.exclusive(async () => {
      const state = await this.load();
      const index = state.missions.findIndex((x) => x.id === missionId);
      if (index < 0) throw new TeamError(`任务 ${missionId} 不存在。`);
      if ((state.missions[index]!.attempt ?? 0) !== attempt) return false;
      state.missions[index] = snapshot;
      await this.save(state);
      await this.appendLog('team', 'spawn-rollback', `${missionId}（后台容量竞争）`);
      return true;
    });
  }

  /** 记录当前 attempt 的后台任务 id；旧 attempt 返回 false。 */
  async setBackgroundTask(missionId: string, attempt: number, taskId: string): Promise<boolean> {
    return this.exclusive(async () => {
      const state = await this.load();
      const m = state.missions.find((x) => x.id === missionId);
      if (m === undefined) throw new TeamError(`任务 ${missionId} 不存在。`);
      if ((m.attempt ?? 0) !== attempt) return false;
      m.backgroundTaskId = taskId;
      await this.save(state);
      return true;
    });
  }

  /** 回填当前 attempt 的真实子会话 id；旧 attempt 返回 false，不污染新执行者。 */
  async setOwnerSession(missionId: string, attempt: number, sessionId: string): Promise<boolean> {
    return this.exclusive(async () => {
      const state = await this.load();
      const m = state.missions.find((x) => x.id === missionId);
      if (m === undefined) throw new TeamError(`任务 ${missionId} 不存在。`);
      if ((m.attempt ?? 0) !== attempt) return false;
      m.ownerSessionId = sessionId;
      await this.save(state);
      return true;
    });
  }

  /**
   * 三阶段合并：短锁准备门禁与 merging 租约，锁外跑验证/Git/清理，短锁确认并持久化 merged。
   * 长操作不再阻塞其他任务的状态更新；同一 merging 任务拒绝外部回调改写。
   */
  async merge(missionId: string, reviewedCommit: string, force = false, typecheckTimeoutMs?: number, signal?: AbortSignal): Promise<TeamMergeResult> {
    const prepared = await this.exclusive(() => this.prepareMergeLocked(missionId, reviewedCommit), signal);
    let gitMerged = false;
    let typecheckSkipped = false;
    let verifySkipped = prepared.mission.kind !== 'build';
    try {
      if (prepared.mission.kind === 'build') {
        const tc = await typecheck(this.worktreePath(prepared.mission), typecheckTimeoutMs, signal);
        if (tc.cancelled === true) throw new TeamError('team_merge 已被用户中断', 'ABORTED');
        if (tc.skipped) {
          typecheckSkipped = true;
        } else if (!tc.ok && !force) {
          throw new TeamError(
            `typecheck 未通过：\n${tc.detail}\n` +
              '修复后重新提交并收编；确认是环境差异等误报时加 --force 跳过本门（仅本门，其余硬门不可绕过）。',
          );
        }
      }

      if (prepared.mission.kind === 'build') {
        const verifyCommand = prepared.mission.verify?.trim() ?? '';
        if (verifyCommand === '') {
          verifySkipped = true;
        } else {
          const verification = await runVerify(this.worktreePath(prepared.mission), verifyCommand, typecheckTimeoutMs, signal);
          if (verification.cancelled === true) throw new TeamError('team_merge 的 verify 已被用户中断', 'ABORTED');
          if (!verification.ok) {
            throw new TeamError(`verify 未通过（--force 不豁免 verify）：\n${verification.detail}`);
          }
        }
      }

      throwIfAborted(signal);
      const conflictsWith = await this.mergeExclusive(async () => {
        try {
          await mergeNoFf(prepared.mission.repo, prepared.mission.branch, signal);
        } catch (e) {
          const error = e as TeamError;
          await mergeAbort(prepared.mission.repo).catch(() => undefined);
          if (error.code === 'ABORTED' || error.code === 'TIMEOUT') throw error;
          throw new TeamError(
            `合并 ${prepared.mission.branch} 时发生冲突，已自动中止合并（仓库恢复原状）。` +
              `请先在任务工作间里把基准分支 rebase/合并进任务分支、解完冲突再重新收编。原始错误：${(e as Error).message}`,
          );
        }
        gitMerged = true;

        const changedForConflicts = prepared.changed ?? await diffNameOnly(prepared.mission.repo, prepared.base, prepared.mission.branch).catch(() => [] as string[]);
        return this.exclusive(() => this.finishMergeLocked(prepared, changedForConflicts), signal);
      }, signal);
      await this.appendLog('team', 'merge', `${prepared.mission.id} 已并入 ${prepared.base}`).catch(() => undefined);

      // merged 已持久化后再清理 worktree；清理失败只返回保留原因，不改变合并事实。
      const wtDir = this.worktreePath(prepared.mission);
      let worktreeKept: string | undefined;
      try {
        if (await isWorktreeDirty(wtDir)) {
          worktreeKept = `${prepared.mission.worktree}（有未提交改动，保留）`;
          await this.appendLog('team', 'merge-worktree-keep', worktreeKept);
        } else {
          await removeWorktree(prepared.mission.repo, wtDir, false);
          await this.appendLog('team', 'merge-worktree-remove', prepared.mission.worktree);
        }
      } catch {
        worktreeKept = `${prepared.mission.worktree}（清理失败，保留）`;
        await this.appendLog('team', 'merge-worktree-keep', worktreeKept).catch(() => undefined);
      }

      const result: TeamMergeResult = { conflictsWith, worktreeKept };
      if (typecheckSkipped) result.typecheckSkipped = true;
      if (verifySkipped) result.verifySkipped = true;
      return result;
    } catch (e) {
      const message = (e as Error).message;
      const recovered = await this.exclusive(() => this.recoverMergeLocked(prepared, gitMerged, message)).catch(() => false);
      if (gitMerged) {
        throw new TeamError(
          `${message}\nGit merge 已执行，但最终状态确认失败，不能自动重试或重复合并。` +
            (recovered ? '任务已标 blocked，请人工核对基准分支与任务状态。' : '请立即人工核对基准分支与 team state。'),
        );
      }
      throw e;
    }
  }

  /** 准备阶段：所有必须通过的门禁完成后才写 merging；此阶段失败无需恢复。 */
  private async prepareMergeLocked(missionId: string, reviewedCommit: string): Promise<PreparedMerge> {
    const state = await this.load();
    assertOpen(state);
    const m = state.missions.find((x) => x.id === missionId);
    if (m === undefined) throw new TeamError(`任务 ${missionId} 不存在。`);
    if (m.status !== 'completed') throw new TeamError(`任务 ${missionId} 状态是 ${m.status}，只有 completed 才能合并。`);

    const unmerged = m.deps.filter((d) => state.missions.find((x) => x.id === d)?.status !== 'merged');
    if (unmerged.length > 0) throw new TeamError(`门④：依赖 ${unmerged.join('、')} 尚未合并。`);
    const tip = await branchTip(m.repo, m.branch);
    if (tip !== reviewedCommit) {
      throw new TeamError(`门③：分支 tip 已移动（审阅时 ${reviewedCommit.slice(0, 8)}，现在 ${tip.slice(0, 8)}）——请重新审阅。`);
    }

    const base = m.baseBranch ?? state.base;
    let changed: string[] | undefined;
    if (m.kind === 'build') {
      // 三点 diff 动态取 merge-base；baseCommit 仅是 spawn 审计锚点，不能替代它。
      changed = await diffNameOnly(m.repo, base, m.branch);
      if (changed.length === 0) {
        throw new TeamError(
          `门〇：任务分支 ${m.branch} 相对基准分支 ${base} 没有任何新提交。` +
            '两种可能：① worker 忘了提交（spawn 后执行完毕但没 git add/commit）；' +
            '② worker 提交到了错误的地方（比如直接提交到了基准分支，绕过任务分支）。请核实工作间状态后再操作。',
        );
      }
      const outside = changed.filter((f) => !m.scope.some((s) => scopeMatches(s, f)));
      if (outside.length > 0) {
        throw new TeamError(`门⑤：以下文件超出任务范围 ${m.scope.join('、')}：${outside.slice(0, 10).join('、')}——先收编或还原这些改动。`);
      }
    }
    const cur = await currentBranch(m.repo);
    if (cur !== base) {
      throw new TeamError(`合并目标是基准分支 ${base}，但 ${m.repo} 当前 checkout 的是 ${cur}——先切回 ${base} 再收编。`);
    }

    applyMissionStatus(m, 'merging');
    m.reviewedCommit = reviewedCommit;
    await this.save(state);
    await this.appendLog('team', 'merge-prepare', `${m.id}（attempt ${m.attempt ?? 0}）`);
    return { mission: { ...m, scope: [...m.scope], deps: [...m.deps] }, base, changed };
  }

  /** 确认阶段：重新读取档案，防止锁外执行期间的旧快照覆盖新状态。 */
  private async finishMergeLocked(prepared: PreparedMerge, changedForConflicts: string[]): Promise<string[]> {
    const state = await this.load();
    const m = state.missions.find((x) => x.id === prepared.mission.id);
    if (m === undefined) throw new TeamError(`任务 ${prepared.mission.id} 在合并期间被移除。`);
    if (m.status !== 'merging' || (m.attempt ?? 0) !== (prepared.mission.attempt ?? 0)) {
      throw new TeamError(`任务 ${m.id} 的 merging 租约已变化（状态 ${m.status}，attempt ${m.attempt ?? 0}），拒绝写入旧合并结果。`);
    }
    const reviewedCommit = prepared.mission.reviewedCommit;
    if (reviewedCommit === undefined || m.reviewedCommit !== reviewedCommit) {
      throw new TeamError(`任务 ${m.id} 的审阅声明在合并期间变化，拒绝确认 merged。`);
    }
    const tip = await branchTip(m.repo, m.branch);
    if (tip !== reviewedCommit) throw new TeamError(`任务 ${m.id} 分支 tip 在合并期间移动，拒绝确认旧审阅结果。`);
    if ((await currentBranch(m.repo)) !== prepared.base) throw new TeamError(`任务 ${m.id} 的基准 checkout 在合并期间变化。`);
    const unmerged = m.deps.filter((d) => state.missions.find((x) => x.id === d)?.status !== 'merged');
    if (unmerged.length > 0) throw new TeamError(`任务 ${m.id} 的依赖 ${unmerged.join('、')} 在合并期间不再是 merged。`);

    applyMissionStatus(m, 'merged', true);
    m.reviewedCommit = reviewedCommit;
    await this.save(state);
    return state.missions
      .filter((x) => x.kind === 'build' && x.status !== 'merged' && x.id !== m.id)
      .filter((x) => x.scope.some((s) => changedForConflicts.some((f) => scopeMatches(s, f))))
      .map((x) => x.id);
  }

  /** 执行失败恢复 completed；Git 已合入但确认失败时标 blocked，禁止自动重复合并。 */
  private async recoverMergeLocked(prepared: PreparedMerge, gitMerged: boolean, detail: string): Promise<boolean> {
    const state = await this.load();
    const m = state.missions.find((x) => x.id === prepared.mission.id);
    if (m === undefined || (m.attempt ?? 0) !== (prepared.mission.attempt ?? 0)) return false;
    if (m.status === 'merged') return true;
    if (m.status !== 'merging') return false;
    applyMissionStatus(m, gitMerged ? 'blocked' : 'completed', true, detail);
    await this.save(state);
    await this.appendLog('team', 'merge-recover', `${m.id} → ${m.status}`).catch(() => undefined);
    return true;
  }

  /**
   * 仅在调用方确认没有活跃 team_merge 后恢复崩溃遗留的 merging。
   * base 已包含任务 tip 说明合入事实已发生，否则清理可能的 MERGING_HEAD 并恢复 completed。
   */
  async recoverInterruptedMerge(missionId: string): Promise<{ status: TeamMissionStatus; detail: string }> {
    const snapshot = await this.load();
    const before = snapshot.missions.find((x) => x.id === missionId);
    if (before === undefined) throw new TeamError(`任务 ${missionId} 不存在。`);
    if (before.status !== 'merging') throw new TeamError(`任务 ${missionId} 状态是 ${before.status}，不是待恢复的 merging。`);
    const attempt = before.attempt ?? 0;
    const base = before.baseBranch ?? snapshot.base;
    const tip = await branchTip(before.repo, before.branch);
    const alreadyMerged = await isAncestor(before.repo, tip, base);
    if (!alreadyMerged && (await refExists(before.repo, 'MERGING_HEAD'))) {
      await mergeAbort(before.repo);
    }
    return this.exclusive(async () => {
      const state = await this.load();
      const m = state.missions.find((x) => x.id === missionId);
      if (m === undefined || m.status !== 'merging' || (m.attempt ?? 0) !== attempt) {
        throw new TeamError(`任务 ${missionId} 的 merging 状态已变化，停止恢复。`);
      }
      const status: TeamMissionStatus = alreadyMerged ? 'merged' : 'completed';
      const detail = alreadyMerged
        ? '中断恢复：基准分支已包含任务 tip，状态修正为 merged；worktree 未自动清理，请核对后处理。'
        : '中断恢复：基准分支未包含任务 tip，可能的 MERGING_HEAD 已清理，状态恢复为 completed。';
      applyMissionStatus(m, status, true, detail);
      await this.save(state);
      await this.appendLog('team', 'merge-recover-interrupted', `${m.id} → ${status}`).catch(() => undefined);
      return { status, detail };
    });
  }

  /** 发信：往信箱目录写一个 md 文件（frontmatter + 正文）。 */
  async send(from: string, to: string, subject: string, body: string): Promise<string> {
    for (const [label, value] of [['from', from], ['to', to], ['subject', subject]] as const) {
      if (value.trim() === '' || /[\r\n]/.test(value)) {
        throw new TeamError(`消息 ${label} 必须是非空单行文本，不能破坏 frontmatter。`);
      }
    }
    const sentAt = new Date().toISOString();
    // 时间戳在前使文件名的字典序与发送顺序一致；messageId 防同主题/同毫秒覆盖。
    const stamp = sentAt.replace(/[-:]/g, '');
    const safe = (s: string) => s.replace(/[^\w\u4e00-\u9fff-]+/g, '-').slice(0, 40);
    const messageId = randomUUID();
    const file = `${stamp}-${safe(from)}-${safe(to)}-${safe(subject)}-${messageId}.md`;
    const content = [
      '---',
      `message_id: ${messageId}`,
      `from: ${from}`,
      `to: ${to}`,
      `subject: ${subject}`,
      `sent_at: ${sentAt}`,
      '---',
      '',
      body,
      '',
    ].join('\n');
    await writeFile(this.abs(join(INBOX_DIR, file)), content, 'utf8');
    await this.appendLog(from, 'send', `→ ${to}: ${subject}`);
    return file;
  }

  /** 收信：newest-first；name 为 'team' 时看全部，否则看发给自己的与广播。 */
  async inbox(name: string, limit = 20): Promise<TeamMessage[]> {
    let files: string[];
    try {
      files = await readdir(this.abs(INBOX_DIR));
    } catch {
      return [];
    }
    const out: TeamMessage[] = [];
    const candidates = files.filter((f) => f.endsWith('.md')).sort().reverse();
    // 每次最多并发 8 个读取：避免长信箱的串行 IO，同时不把几千个文件一次性打到磁盘上。
    const READ_BATCH = 8;
    for (let offset = 0; offset < candidates.length && out.length < limit; offset += READ_BATCH) {
      const batch = await Promise.all(
        candidates.slice(offset, offset + READ_BATCH).map(async (file) => ({
          file,
          raw: await readFile(this.abs(join(INBOX_DIR, file)), 'utf8'),
        })),
      );
      for (const { file, raw } of batch) {
        if (out.length >= limit) break;
        const fm = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(raw);
        if (fm === null) continue;
        const meta: Record<string, string> = {};
        for (const line of fm[1].split('\n')) {
          const kv = /^(\w+):\s*(.*)$/.exec(line);
          if (kv !== null) meta[kv[1]] = kv[2];
        }
        if (name !== 'team' && meta.to !== name && meta.to !== 'all') continue;
        out.push({
          messageId: meta.message_id ?? '',
          from: meta.from ?? '?',
          to: meta.to ?? '?',
          subject: meta.subject ?? '',
          sentAt: meta.sent_at ?? '',
          body: fm[2].trim(),
          file,
        });
      }
    }
    return out;
  }

  /** 全部活跃工作间的绝对路径（write guard 白名单用）。 */
  async activeWorktreeRoots(): Promise<string[]> {
    try {
      const state = await this.load();
      return state.missions
        .filter((m) => m.status === 'active' || m.status === 'completed' || m.status === 'merging' || m.status === 'paused')
        .map((m) => resolve(this.worktreePath(m)));
    } catch {
      return [];
    }
  }

  /** 团队是否开着：已初始化且未标记关闭（resume 恢复的依据——档案是事实源，快照只是指针）。 */
  async isOpen(): Promise<boolean> {
    try {
      const state = await this.load();
      return state.closedAt === undefined;
    } catch {
      return false;
    }
  }

  /** 标记团队已关闭（teardown/exit 时调用）。幂等。 */
  async markClosed(): Promise<void> {
    return this.exclusive(() => this.markClosedLocked());
  }

  private async markClosedLocked(): Promise<void> {
    const state = await this.load();
    if (state.closedAt !== undefined) return;
    if (state.missions.some((m) => m.status === 'merging')) {
      throw new TeamError('仍有任务处于 merging，不能关闭或 teardown team；请等待合并确认结束。');
    }
    state.closedAt = new Date().toISOString();
    await this.save(state);
  }

  /** 收尾：先标记关闭（防 resume 复活），再清 worktree（dirty 默认保留），档案目录与日志永久保留。 */
  async teardown(force: boolean): Promise<{ removed: string[]; kept: string[] }> {
    // 关闭标记必须先落盘：后面清工作间即使抛错，团队也已关闭，resume 不会复活
    await this.markClosed();
    const state = await this.load();
    const removed: string[] = [];
    const kept: string[] = [];
    for (const m of state.missions) {
      const dir = this.worktreePath(m);
      if (!existsSync(dir)) continue;
      try {
        if (!force && (await isWorktreeDirty(dir))) {
          kept.push(`${m.worktree}（有未提交改动，保留）`);
          continue;
        }
        await removeWorktree(m.repo, dir, force);
        removed.push(m.worktree);
      } catch (e) {
        // 已存在但清理失败必须显式保留并报告，不能把权限/IO 错误伪装成已清理。
        const detail = (e as Error).message.split('\\n')[0];
        kept.push(`${m.worktree}（清理失败，保留${detail === '' ? '' : `：${detail}`}）`);
      }
    }
    await this.appendLog('team', 'teardown', `removed=${removed.length} kept=${kept.length}`);
    return { removed, kept };
  }
}

/** 从 cwd 构造 store：档案目录缺省在仓根的 `.teams/`；repo 显式给出时以它为基准仓（跨目录指挥）。 */
export async function newTeamStore(cwd: string, customDir?: string, repo?: string): Promise<TeamStore> {
  const repoRoot = repo !== undefined ? resolve(repo) : await resolveRepoRoot(cwd).catch(() => cwd);
  return new TeamStore(customDir ?? join(repoRoot, '.teams'), repoRoot);
}
