import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BackgroundManager } from '../agent/background/manager.js';
import { buildSettleMessage, notificationIdFor, type NotifiableTask } from '../agent/background/notify.js';
import { CronScheduler, type CronJob, type CronJobSnapshot } from '../agent/cron/scheduler.js';
import { stored, type StoredMessage } from '../agent/message.js';
import { notifyDedupKeyFromOrigin } from '../agent/wirelog.js';

interface ScheduledWake {
  id: string;
  prompt: string;
  coalesced: number;
}

interface ScheduleState {
  jobs: CronJobSnapshot[];
  pending: ScheduledWake[];
  delivered?: string[];
}

/** Owns the native tools and leaves chat routing and turn admission to the ACP client. */
export class AcpWork {
  readonly background: BackgroundManager;
  readonly cron: CronScheduler;
  private readonly tasks = new Map<string, NotifiableTask>();
  private readonly delivered: Set<string>;
  private readonly file: string;
  private unattachedProcess = false;
  private needsReconcile = true;
  private state: ScheduleState = { jobs: [], pending: [] };

  constructor(private readonly directory: string, sessionId: string, taskTimeoutS: number | undefined,
    delivered: ReadonlySet<string>, messages: readonly StoredMessage[]) {
    this.file = join(directory, 'acp-schedules.json');
    this.delivered = new Set(delivered);
    try {
      const state = JSON.parse(readFileSync(this.file, 'utf8')) as ScheduleState;
      if (!Array.isArray(state.jobs) || !Array.isArray(state.pending)) throw new Error('Invalid ACP work state');
      this.state = state;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    for (const key of this.state.delivered ?? []) this.delivered.add(key);
    const accepted = new Set(messages.map((message) => message.id));
    this.state.pending = this.state.pending.filter((wake) => !accepted.has(wake.id));
    this.background = new BackgroundManager(10, { tasksDir: directory, taskTimeoutS });
    this.collect();
    this.cron = new CronScheduler((job, coalesced, next) => {
      const id = `cron:${job.id}:${job.nextFireAt.toISOString()}`;
      const jobs = this.without(job.id);
      if (job.recurring && next) jobs.push(this.snapshot(job, next));
      this.save({ ...this.state, jobs, pending: [...this.state.pending, { id, prompt: job.prompt, coalesced }] });
    }, () => true, sessionId, 0);
    this.cron.onJobChange = (kind, job) => {
      const jobs = this.without(job.id);
      if (kind === 'create') jobs.push(this.snapshot(job, job.nextFireAt));
      this.save({ ...this.state, jobs });
    };
    const stale = this.cron.restore(this.state.jobs);
    if (stale.length) this.save({ ...this.state, jobs: this.state.jobs.filter((job) => !stale.includes(job.id)) });
  }

  status(busy: boolean): { running: boolean; nextFireAt?: number; pendingId?: string } {
    if (!busy) this.cron.tick();
    this.collect();
    const nextFireAt = Math.min(...this.state.jobs.map((job) => Date.parse(job.nextFireAt)));
    return {
      running: this.unattachedProcess || this.background.activeBackgroundCount() > 0,
      ...(Number.isFinite(nextFireAt) ? { nextFireAt } : {}),
      ...(!busy ? { pendingId: this.tasks.keys().next().value ?? this.state.pending[0]?.id } : {}),
    };
  }

  message(id: string): StoredMessage | undefined {
    this.collect();
    const task = this.tasks.get(id);
    if (task) return buildSettleMessage(task, { startsPromptTurn: true });
    const wake = this.state.pending.find((entry) => entry.id === id);
    if (!wake) return;
    const message = stored({ role: 'user', content: `定时任务已触发（合并 ${wake.coalesced} 次）。执行之前保存的指令：\n${wake.prompt}` },
      { kind: 'injection', startsPromptTurn: true });
    return { ...message, id };
  }

  backgroundMessages(): Array<{ id: string; message: StoredMessage }> {
    this.collect();
    return [...this.tasks].map(([id, task]) => ({ id, message: buildSettleMessage(task) }));
  }

  accept(id: string): void {
    const task = this.tasks.get(id);
    if (task) {
      const key = notifyDedupKeyFromOrigin(task.id, id);
      this.delivered.add(key);
      this.tasks.delete(id);
      this.save({ ...this.state, delivered: [...this.delivered] });
      return;
    }
    this.state = { ...this.state, pending: this.state.pending.filter((entry) => entry.id !== id) };
    this.save(this.state);
  }

  close(): void {
    this.cron.stop();
    this.background.shutdown();
  }

  private collect(): void {
    const live = this.background.drainSettled();
    for (const task of live) this.tasks.set(notificationIdFor(task), task);
    if (this.needsReconcile) {
      this.unattachedProcess = false;
      const recovered = this.background.reconcile(this.delivered, () => { this.unattachedProcess = true; }).redeliver;
      for (const task of recovered) this.tasks.set(notificationIdFor(task), task);
      this.needsReconcile = this.unattachedProcess;
    }
  }

  private without(id: string): CronJobSnapshot[] {
    return this.state.jobs.filter((job) => job.id !== id);
  }

  private snapshot(job: CronJob, nextFireAt: Date): CronJobSnapshot {
    const { id, cron, prompt, recurring, createdAt, sessionId } = job;
    return { id, cron, prompt, recurring, createdAt, sessionId, nextFireAt: nextFireAt.toISOString() };
  }

  private save(state: ScheduleState): void {
    mkdirSync(this.directory, { recursive: true });
    writeFileSync(this.file + '.tmp', JSON.stringify(state), 'utf8');
    renameSync(this.file + '.tmp', this.file);
    this.state = state;
  }
}
