/**
 * team 工具集：多 agent 团队模式的模型侧入口。
 * 规则全在 TeamStore；这里只做参数校验、调用者边界与 worker 委派。
 *
 * 调用者边界：plan/spawn/merge/teardown/init 仅主 agent（team 协调者）可用；
 * send/inbox/status 主 agent 与 worker 均可用。
 */
import { z } from 'zod';

import { initTeam } from '../agent/team/mode.js';
import type { TeamStore } from '../agent/team/store.js';
import type { TeamMission } from '../agent/team/types.js';
import { missionStatusWithTiming } from '../agent/team/status.js';
import { fail, ok, type ToolDef } from './types.js';

/** 协调类工具仅主 agent 可调（子 agent 深度 >0 硬拒）。 */
function coordinatorOnly(ctx: { depth?: number }): string | null {
  return (ctx.depth ?? 0) > 0 ? '该工具只能由 team 协调者（主 agent）调用。' : null;
}

function fmtMission(m: TeamMission, allMissions: readonly TeamMission[] = [m]): string {
  const pendingDeps = m.deps.filter((id) => allMissions.find((x) => x.id === id)?.status !== 'merged');
  const status = missionStatusWithTiming(m, Date.now(), pendingDeps);
  const deps = m.deps.length > 0 ? `，依赖 ${m.deps.join('、')}` : '';
  return `${m.id} [${status}] ${m.title}（${m.kind}，范围 ${m.scope.join('、')}${deps}）`;
}

// ---------------------------------------------------------------- init

const initSchema = z.object({
  dir: z.string().optional().describe('团队档案目录（注意：不是基准仓！想指定基准仓请用 repo 参数）。可选，绝对路径；跨仓协作时指定到仓库外的独立位置，缺省在基准仓的 .teams/。'),
  repo: z.string().optional().describe('基准仓库绝对路径（可选；缺省为当前目录所在仓库——想在别的目录指挥某个仓时给出）。'),
  base: z.string().optional().describe('基准分支（可选；缺省为基准仓当前分支——开发不在当前分支上时显式给出，任务工作间从它开、收编合回它）。'),
});

export const teamInitTool: ToolDef<z.infer<typeof initSchema>> = {
  name: 'team_init',
  description:
    '初始化 team 团队模式：创建团队档案目录（任务清单/信箱/日志/工作间），进入团队模式。要求当前目录在 git 仓库内且已有至少一次提交，否则拒绝。幂等，已初始化时保留全部状态。仅协调者调用。',
  schema: initSchema,
  async execute(input, ctx) {
    const deny = coordinatorOnly(ctx);
    if (deny !== null) return fail(deny);
    if (ctx.team === undefined) return fail('当前上下文不支持 team。');
    try {
      const { store, created, base } = await initTeam(ctx.cwd, input.dir, input.repo, input.base);
      ctx.team.activate(store);
      return ok(
        `${created ? 'team 已初始化' : 'team 已初始化过——既有状态全部保留'}。基准仓：${store.repoRoot}，基准分支：${base}。档案目录：${store.dir}。\n` +
          '下一步：用 team_plan 拆分任务（写类任务的文件范围必须互斥），然后 team_spawn 逐任务派 worker，完成后 team_merge 收编。',
      );
    } catch (e) {
      return fail((e as Error).message);
    }
  },
};

// ---------------------------------------------------------------- plan

const planSchema = z.object({
  missions: z
    .array(
      z.object({
        title: z.string().describe('任务标题。'),
        kind: z.enum(['build', 'survey']).describe('build 写代码（范围互斥）/ survey 只读调查。'),
        scope: z.array(z.string()).describe('允许改动的文件范围（相对仓库根的路径前缀，如 ["src/data/**"]）。survey 可空数组。'),
        deps: z.array(z.string()).describe('依赖的任务 id（如 ["M1"]）；依赖未合并前系统拒绝启动本任务。无依赖给空数组。'),
        repo: z.string().optional().describe('任务所属仓库（绝对路径，跨仓时给出；缺省为基准仓）。'),
        verify: z.string().optional().describe('build 任务可选验证命令，merge 时在任务工作间执行；--force 只跳 typecheck，不豁免 verify。'),
      }),
    )
    .min(1),
});

export const teamPlanTool: ToolDef<z.infer<typeof planSchema>> = {
  name: 'team_plan',
  description:
    '拆分团队任务并登记任务清单。写类任务的文件范围两两互斥（重叠直接拒绝，需重新划分）；依赖必须引用已存在的任务。仅协调者调用。',
  schema: planSchema,
  async execute(input, ctx) {
    const deny = coordinatorOnly(ctx);
    if (deny !== null) return fail(deny);
    if (ctx.team === undefined) return fail('当前上下文不支持 team。');
    try {
      const missions = await ctx.team.getStore().plan(input.missions);
      return ok(`已登记 ${missions.length} 个任务：\n${missions.map((m) => fmtMission(m, missions)).join('\n')}`);
    } catch (e) {
      return fail((e as Error).message);
    }
  },
};

// ---------------------------------------------------------------- spawn

const spawnSchema = z.object({
  mission_id: z.string().optional().describe('要启动的任务 id（如 "M1"）。省略时按计划顺序自动选择第一个依赖已满足的 planned 任务。'),
  subagent_type: z.string().optional().describe('worker 角色（缺省 general；只读调查用 explore，难题用 general-strong）。'),
  prompt: z.string().describe('任务的具体要求（技术方案、注意事项）。工作间路径与范围约束由系统自动附加。'),
});

/** worker 系统级任务说明：工作间硬约束 + 通信约定 + 完成后的汇报格式。 */
export function workerBriefing(m: TeamMission, worktreeAbs: string): string {
  return [
    `你是团队任务的执行 worker（名字 worker-${m.id}）。`,
    `任务 ${m.id}：${m.title}`,
    ``,
    `【硬约束】你的全部文件写操作必须发生在工作间内：${worktreeAbs}`,
    `写文件一律使用该目录下的绝对路径；不要写工作间之外的任何路径（系统会拦截）。`,
    `允许改动的文件范围（相对仓库根）：${m.scope.join('、')}。`,
    `分支 ${m.branch} 已在工作间就位，改动用 git -C "${worktreeAbs}" add/commit 提交到它。`,
    ``,
    `【绝对纪律——没有模糊空间】`,
    `① 文件改动：必须用写文件工具（write_file 等）落在工作间内。write guard 会硬拦工作间外的写工具调用，不可绕过。`,
    `② 禁止用 bash 在工作间外写文件。cat / sed / cp / tee / heredoc 重定向到工作间外路径都算。bash 不能绕过 write_file 的拦截——系统会扫描命令中的写入语法并拒绝，违规即终止。`,
    `③ git 操作（add / commit）只能在工作间内、提交到任务分支。禁止对基准仓主目录执行任何 git 写命令（git -C <主仓> commit、cd 主仓 && git commit 等）。`,
    `④ 验证脚本（node 脚本、临时文件）写在工作间内跑；需要对照主仓最新代码可以读，不能写。`,
    ``,
    `【通信】与其他 worker 或协调者协作：team_send 发信（from 填 worker-${m.id}）、team_inbox 收信（name 填 worker-${m.id}）。`,
    `发现不属于你范围的问题不要顺手改——发信给 team 说明。`,
    ``,
    `【完成后】提交全部改动，然后汇报：做了什么、改了哪些文件、风险点。`,
  ].join('\n');
}

export const teamSpawnTool: ToolDef<z.infer<typeof spawnSchema>> = {
  name: 'team_spawn',
  description:
    '为任务开出独立工作间（git worktree）并后台派生 worker。省略 mission_id 时按计划顺序选择第一个 ready 任务；没有 ready 项返回 no_ready_mission。依赖未全部合并的任务会被系统拒绝启动。worker 的写操作被限制在工作间内。仅协调者调用。completed（审阅打回后返工 rework）和 blocked（worker 执行失败后重试 respawn）的任务允许重新启动：worktree 幂等重挂，任务分支上已有提交不丢。',
  schema: spawnSchema,
  async execute(input, ctx) {
    const deny = coordinatorOnly(ctx);
    if (deny !== null) return fail(deny);
    if (ctx.team === undefined) return fail('当前上下文不支持 team。');
    if (ctx.runSubagent === undefined) return fail('当前上下文不支持派生子 agent。');
    if (ctx.background === undefined) return fail('当前上下文不支持后台任务。');
    if (ctx.signal?.aborted === true) return fail('当前回合已中断，未派生 worker。');

    let store: TeamStore | undefined;
    let mission: TeamMission | undefined;
    let previousMission: TeamMission | undefined;
    let bgCtrl: AbortController | undefined;
    let registered = false;
    try {
      store = ctx.team.getStore();
      if (ctx.background.hasCapacity?.() === false) {
        return fail('后台任务容量已满，未选择或启动 team 任务，原任务状态保持不变。请等待或停止部分任务后重试。');
      }
      const autoSelect = input.mission_id === undefined;
      if (!autoSelect) {
        const before = (await store.load()).missions.find((m) => m.id === input.mission_id);
        if (before !== undefined) previousMission = { ...before, scope: [...before.scope], deps: [...before.deps] };
      }
      // 门控 + 开工作间（依赖未满足在这里被 TeamError 拒掉）；自动选择与 spawn 在同一状态锁内完成。
      mission = autoSelect
        ? await store.spawnNext((before) => { previousMission = before; })
        : await store.spawn(input.mission_id!, `worker-${input.mission_id}`);
      if (mission === undefined) return ok('no_ready_mission：当前没有依赖已满足的 planned 任务，未更改任务状态。');
      const worktreeAbs = store.worktreePath(mission);
      const briefing = `${workerBriefing(mission, worktreeAbs)}\n\n【任务要求】\n${input.prompt}`;

      const controller = new AbortController();
      bgCtrl = controller;
      const teamStore = store;
      const currentMission = mission;
      const attempt = currentMission.attempt ?? 0;
      const run = () => ctx
        .runSubagent!({
          subagentType: input.subagent_type ?? 'general',
          prompt: briefing,
          depth: ctx.depth ?? 0,
          signal: controller.signal,
          description: `team ${currentMission.id} ${currentMission.title}`.slice(0, 40),
          // worker 的默认落点收进工作间 + 写操作 per-worker 硬隔离
          cwd: worktreeAbs,
          writeAllowRoot: worktreeAbs,
          teamMissionId: currentMission.id,
        })
        .then(
          async (r) => {
            // worker 收工：只更新自己的 attempt，旧 worker 不得覆盖 rework 后的新状态。
            if (r.sessionId !== undefined) {
              await teamStore.setOwnerSession(currentMission.id, attempt, r.sessionId).catch(() => undefined);
            }
            const detail = r.isError ? (r.diagnostic ?? r.summary).slice(0, 4096) : undefined;
            const applied = await teamStore.setStatusIfAttempt(currentMission.id, attempt, r.isError ? 'blocked' : 'completed', detail).catch(() => undefined);
            const stale = applied === false ? '（旧 attempt 回调已忽略，未修改当前任务）' : '';
            return {
              output: `任务 ${currentMission.id} ${r.isError ? '执行失败' : '完成'}${stale}。\n${r.summary}`,
              ok: !r.isError,
            };
          },
          async (e: unknown) => {
            // runSubagent 自身的异常也必须收敛到 team 状态，不能只让 BackgroundManager 记 failed。
            const message = e instanceof Error ? e.message : String(e);
            const applied = await teamStore.setStatusIfAttempt(currentMission.id, attempt, 'blocked', message).catch(() => undefined);
            const stale = applied === false ? '（旧 attempt 回调已忽略，未修改当前任务）' : '';
            return {
              output: `任务 ${currentMission.id} 执行异常${stale}：${message}`,
              ok: false,
            };
          },
        );
      const id = ctx.background.startTask(
        `team·${currentMission.id}#${attempt} ${currentMission.title}`.slice(0, 40),
        run,
        undefined,
        { kind: 'subagent', agentType: input.subagent_type ?? 'general' },
        { onStop: () => controller.abort() },
      );
      const tracked = await teamStore.setBackgroundTask(currentMission.id, attempt, id);
      if (!tracked) throw new Error(`任务 ${currentMission.id} 的 attempt 已变化，已取消刚启动的旧 worker。`);
      registered = true;
      return ok(
        `任务 ${currentMission.id} 已启动：工作间 ${worktreeAbs}，分支 ${currentMission.branch}，后台 task_id=${id}。\n` +
          'worker 完成后会自动标记 completed；用 team_status 查看进展，team_merge 收编。',
      );
    } catch (e) {
      // spawn 已置 active 但后台登记失败时，不能留下孤立 worker 和永久 active 的任务。
      const message = (e as Error).message;
      const capacity = message.includes('后台任务已达上限');
      let restored = false;
      if (store !== undefined && mission !== undefined && !registered) {
        bgCtrl?.abort();
        if (capacity && previousMission !== undefined) {
          restored = await store.restoreSpawn(mission.id, mission.attempt ?? 0, previousMission).catch(() => false);
        } else {
          await store.setStatus(mission.id, 'blocked').catch(() => undefined);
        }
      }
      return fail(
        capacity
          ? `${message}\n${restored ? 'team 任务已恢复启动前状态，可稍后重试。' : 'team 任务未启动；若已开 worktree 会保留复用，请用 team_status 核对状态。'}`
          : message,
      );
    }
  },
};

// ---------------------------------------------------------------- send / inbox

const sendSchema = z.object({
  from: z.string().optional().describe('可选兼容字段；若填写必须与系统派生身份一致，worker 不能冒充 team 或其他 worker。'),
  to: z.string().describe('收件人名字，或 all 广播。'),
  subject: z.string().describe('一句话主题。'),
  body: z.string().describe('正文（Markdown）。'),
});

export const teamSendTool: ToolDef<z.infer<typeof sendSchema>> = {
  name: 'team_send',
  description: '团队信箱发信：给某个 worker / 协调者 / 全体成员留一条消息（落盘为 md 文件，可审计）。',
  schema: sendSchema,
  async execute(input, ctx) {
    if (ctx.team === undefined) return fail('当前上下文不支持 team。');
    const isWorker = (ctx.depth ?? 0) > 0;
    if (isWorker && ctx.teamMissionId === undefined) return fail('worker 上下文缺少 team 任务身份，拒绝以不明确身份发信。');
    const actualFrom = isWorker ? `worker-${ctx.teamMissionId}` : 'team';
    if (input.from !== undefined && input.from !== actualFrom) {
      return fail(`发件人身份不匹配：当前执行者只能使用 ${actualFrom}，不能冒充 ${input.from}。`);
    }
    try {
      const file = await ctx.team.getStore().send(actualFrom, input.to, input.subject, input.body);
      return ok(`已发送（${file}，from=${actualFrom}）。`);
    } catch (e) {
      return fail((e as Error).message);
    }
  },
};

const inboxSchema = z.object({
  name: z.string().optional().describe('收信人名字（缺省 team = 协调者看全部；worker 填自己的名字，只见发给自己的与广播）。'),
  limit: z.number().int().positive().optional().describe('最多返回多少条（缺省 20，newest-first）。'),
});

export const teamInboxTool: ToolDef<z.infer<typeof inboxSchema>> = {
  name: 'team_inbox',
  description: '团队信箱收信：读取发给指定名字的消息（newest-first）。',
  schema: inboxSchema,
  async execute(input, ctx) {
    if (ctx.team === undefined) return fail('当前上下文不支持 team。');
    try {
      const msgs = await ctx.team.getStore().inbox(input.name ?? 'team', input.limit ?? 20);
      if (msgs.length === 0) return ok('信箱为空。');
      return ok(
        msgs
          .map((m) => `【${m.sentAt}】${m.from} → ${m.to}：${m.subject}\n${m.body}`)
          .join('\n\n---\n\n'),
      );
    } catch (e) {
      return fail((e as Error).message);
    }
  },
};

// ---------------------------------------------------------------- status

const statusSchema = z.object({});

export const teamStatusTool: ToolDef<z.infer<typeof statusSchema>> = {
  name: 'team_status',
  description: '查看团队全景：各任务状态、依赖关系、工作间与分支、基准分支。',
  schema: statusSchema,
  async execute(_input, ctx) {
    if (ctx.team === undefined) return fail('当前上下文不支持 team。');
    try {
      const store = ctx.team.getStore();
      const state = await store.load();
      const lines = [
        `基准分支：${state.base}（${state.repoRoot}）`,
        `档案目录：${store.dir}`,
        `任务 ${state.missions.length} 个：`,
        ...state.missions.map((m) => {
          const runtime = [
            m.owner !== undefined ? `执行者 ${m.owner}` : '',
            m.ownerSessionId !== undefined ? `session=${m.ownerSessionId}` : '',
            m.backgroundTaskId !== undefined ? `task=${m.backgroundTaskId}` : '',
          ].filter((x) => x !== '').join('，');
          const detailText = m.statusDetail?.replace(/\s+/g, ' ').trim();
          const detail = detailText !== undefined && detailText !== '' ? `\n    诊断：${detailText.slice(0, 500)}${detailText.length > 500 ? '…' : ''}` : '';
          return `  ${fmtMission(m, state.missions)}${runtime === '' ? '' : `，${runtime}`}${detail}`;
        }),
      ];
      return ok(lines.join('\n'));
    } catch (e) {
      return fail((e as Error).message);
    }
  },
};

// ---------------------------------------------------------------- cancel / interrupted merge recovery

const cancelSchema = z.object({
  mission_id: z.string().describe('要取消的 active 任务，或需要恢复的 merging 任务 id。'),
  recover_interrupted: z.boolean().optional().describe('仅当确认当前没有任何 team_merge 在运行时，用于恢复进程崩溃遗留的 merging；活跃 merge 不可使用。'),
});

export const teamCancelTool: ToolDef<z.infer<typeof cancelSchema>> = {
  name: 'team_cancel',
  description:
    '取消 active 团队任务：通过后台 stop 发送真实终止信号，并按 attempt 收敛为 blocked。merging 不直接取消；只有确认无活跃 team_merge 后，才能用 recover_interrupted=true 恢复崩溃遗留状态。仅协调者调用。',
  schema: cancelSchema,
  async execute(input, ctx) {
    const deny = coordinatorOnly(ctx);
    if (deny !== null) return fail(deny);
    if (ctx.team === undefined) return fail('当前上下文不支持 team。');
    if (ctx.background === undefined) return fail('当前上下文不支持后台任务。');
    try {
      const store = ctx.team.getStore();
      const mission = (await store.load()).missions.find((m) => m.id === input.mission_id);
      if (mission === undefined) return fail(`任务 ${input.mission_id} 不存在。`);
      if (mission.status === 'merging') {
        if (input.recover_interrupted !== true) {
          return fail('任务正在 merging，不能用 team_cancel 直接改状态。请先等待或用 Esc 中断 team_merge；只有确认进程已崩溃、当前无活跃 merge 时，才设置 recover_interrupted=true。');
        }
        const recovered = await store.recoverInterruptedMerge(mission.id);
        return ok(`任务 ${mission.id} 已恢复为 ${recovered.status}。${recovered.detail}`);
      }
      if (mission.status !== 'active') return fail(`任务 ${mission.id} 状态是 ${mission.status}，只有 active 可取消。`);
      const stopped = mission.backgroundTaskId !== undefined ? ctx.background.stop(mission.backgroundTaskId) : false;
      const detail = stopped ? '用户通过 team_cancel 发送停止信号。' : '用户请求取消，但未找到 running 后台任务；仅收敛任务状态，需核查旧 worker 是否仍存在。';
      const applied = await store.setStatusIfAttempt(mission.id, mission.attempt ?? 0, 'blocked', detail);
      if (!applied) return fail(`任务 ${mission.id} 的 attempt 已变化，未写入取消状态。`);
      return ok(
        stopped
          ? `任务 ${mission.id} 已发送后台停止信号并标为 blocked；后台终态通知会另行到达。`
          : `任务 ${mission.id} 已标为 blocked，但没有可停止的 running 后台任务。不能据此断言旧 worker 已被杀死，请检查进程或会话。`,
      );
    } catch (e) {
      return fail((e as Error).message);
    }
  },
};

// ---------------------------------------------------------------- merge

const mergeSchema = z.object({
  mission_id: z.string().describe('要合并的任务 id。任务须为 completed 状态。'),
  reviewed_commit: z.string().describe('你审阅时的分支 tip commit（先 git rev-parse <branch> 拿到，审完 diff 后原样传入）。tip 若已移动会被拒绝并要求重审。'),
  force: z.boolean().optional().describe('跳过 typecheck 门（确认是环境差异等误报时用）。仅此一门可绕过，其余硬门不可 --force。'),
});

export const teamMergeTool: ToolDef<z.infer<typeof mergeSchema>> = {
  name: 'team_merge',
  description:
    '收编任务：三阶段过门禁后 --no-ff 合回基准分支，长验证与 Git 操作不持全局状态锁。门禁含已审阅（tip 未移动）/ 依赖全部已合并 / diff 无范围外文件 / typecheck / 可选任务 verify。force 只跳 typecheck，不豁免 verify。仅协调者调用。合并前请先自行审阅 diff。',
  schema: mergeSchema,
  async execute(input, ctx) {
    const deny = coordinatorOnly(ctx);
    if (deny !== null) return fail(deny);
    if (ctx.team === undefined) return fail('当前上下文不支持 team。');
    try {
      const { conflictsWith, worktreeKept, typecheckSkipped, verifySkipped } = await ctx.team
        .getStore()
        .merge(input.mission_id, input.reviewed_commit, input.force ?? false, undefined, ctx.signal);
      const warn = conflictsWith.length > 0 ? `\n注意：本次改动波及未合并任务 ${conflictsWith.join('、')} 的范围——它们需要 rebase 后重审。` : '';
      const kept = worktreeKept ? `\n工作间保留：${worktreeKept}（有未提交改动，merge 后需手动处理）` : '';
      const skipped = typecheckSkipped ? '\ntypecheck 已跳过（非 TS 仓或无 typescript）。' : '';
      const verifyNote = verifySkipped ? '\n未配置任务级 verify；本次仅执行 typecheck 与既有门禁。' : '\n任务级 verify 已通过。';
      return ok(`任务 ${input.mission_id} 已合并到基准分支。${warn}${kept}${skipped}${verifyNote}`);
    } catch (e) {
      return fail((e as Error).message);
    }
  },
};

// ---------------------------------------------------------------- teardown

const teardownSchema = z.object({
  force: z.boolean().optional().describe('有未提交改动的工作间也删除（缺省 false = 保留，防数据丢失）。'),
  quit_only: z.boolean().optional().describe('应急通道：跳过状态读取与工作间清理，直接退出团队模式（teardown 反复失败、档案损坏时用；工作间残留需手动清理）。'),
});

export const teamTeardownTool: ToolDef<z.infer<typeof teardownSchema>> = {
  name: 'team_teardown',
  description: '收尾团队模式：清理工作间（dirty 默认保留），退出团队模式；档案目录（任务清单/信箱/日志）永久保留作审计。仅协调者调用。quit_only=true 是应急强退——teardown 失败时不要被困在团队模式里，用它先退出来。',
  schema: teardownSchema,
  async execute(input, ctx) {
    const deny = coordinatorOnly(ctx);
    if (deny !== null) return fail(deny);
    if (ctx.team === undefined) return fail('当前上下文不支持 team。');
    if (input.quit_only === true) {
      ctx.team.deactivate();
      return ok('已强制退出 team 模式（未读状态、未清工作间）。工作间与档案目录原样保留——手动清理，或重新 team_init 后再正常 teardown。');
    }
    try {
      const { removed, kept } = await ctx.team.getStore().teardown(input.force ?? false);
      ctx.team.deactivate();
      const keptLine = kept.length > 0 ? `\n保留：${kept.join('、')}` : '';
      return ok(`team 模式已退出。清理工作间 ${removed.length} 个。${keptLine}\n档案目录保留作审计。`);
    } catch (e) {
      return fail(
        `${(e as Error).message}\n` +
          '清理失败≠被困住：用 team_teardown(quit_only=true) 可跳过清理直接退出模式，工作间残留事后手动清。',
      );
    }
  },
};
