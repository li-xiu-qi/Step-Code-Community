import { existsSync, readdirSync, rmSync, statSync, type Dirent } from 'node:fs';
import { join } from 'node:path';

/**
 * 会话保留期清理：删除超过保留天数的会话留档，避免 `sessions/` 无限膨胀。
 *
 * 为什么要有它：会话桶里每个会话除了 JSON 快照，还有 `.wire.jsonl`、`.full.jsonl` 和
 * `<id>.tasks/<taskId>/`（每条后台命令一对 meta.json + output.log）。长期使用后单个桶可达
 * 数十万个小文件，既拖慢任何递归遍历（find/grep/索引/同步），也让按访问扫描的杀毒软件
 * 明显变重。清理按「会话」为单位整包删除，不碰 `_` 开头的缓存与全局基础设施目录。
 *
 * 保留期取值：默认 14 天；`STEP_CODE_SESSION_RETENTION_DAYS` 可覆盖，0 或负数表示关闭。
 */

/** 保留期默认天数。 */
export const DEFAULT_RETENTION_DAYS = 14;

/** 桶根之外的全局目录，不属于任何会话，永不清理。 */
const INFRA_DIRS = new Set(['cron', 'session-queue', 'goals', 'session-activity']);

/** 会话快照文件名 → 会话 id（忽略 `_index.json`、`_usage-cache.json` 等下划线缓存）。 */
const SESSION_FILE_RE = /^([^_].*)\.json$/;

export interface PruneStats {
  /** 删除的会话数（主会话 + 子会话）。 */
  sessions: number;
  /** 删除的文件数（含任务目录里的 meta/output）。 */
  files: number;
  /** 估算释放的字节数。 */
  bytes: number;
}

export interface PruneOptions {
  /** 保留天数；<=0 时直接跳过。 */
  days: number;
  /** 当前时间（毫秒），测试注入用。 */
  now?: number;
  /** 只统计不删除，排查用。 */
  dryRun?: boolean;
}

/** 从环境变量读取保留天数；未设置或非法时用默认值。 */
export function retentionDaysFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.STEP_CODE_SESSION_RETENTION_DAYS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_RETENTION_DAYS;
  const n = Number(raw);
  // 0 明确表示关闭；负数与非法值回退默认。
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_RETENTION_DAYS;
}

/** 统计一组路径（文件或目录）的文件数与被删体积；不存在时返回零值。 */
function measure(paths: string[]): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  for (const p of paths) {
    if (!existsSync(p)) continue;
    try {
      if (!statSync(p).isDirectory()) {
        files++;
        bytes += statSync(p).size;
        continue;
      }
    } catch {
      continue;
    }
    const stack = [p];
    while (stack.length > 0) {
      const cur = stack.pop() as string;
      let entries;
      try {
        entries = readdirSync(cur, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        const full = join(cur, e.name);
        if (e.isDirectory()) {
          stack.push(full);
        } else if (e.isFile()) {
          files++;
          try {
            bytes += statSync(full).size;
          } catch {
            // 文件在扫描期间被删：忽略
          }
        }
      }
    }
  }
  return { files, bytes };
}

/** 最近一次写入时间：快照/事件日志/任务目录里取最大值。 */
function lastActivity(paths: string[]): number {
  let latest = 0;
  for (const p of paths) {
    if (!existsSync(p)) continue;
    try {
      const m = statSync(p).mtimeMs;
      if (m > latest) latest = m;
    } catch {
      // 忽略读取失败
    }
  }
  return latest;
}

/** 会话可能对应的全部落盘路径（不存在也返回，由调用方过滤）。 */
function bundlePaths(bucket: string, id: string): string[] {
  return [
    join(bucket, `${id}.json`),
    join(bucket, `${id}.full.jsonl`),
    join(bucket, `${id}.wire.jsonl`),
    join(bucket, `${id}.tasks`),
  ];
}

function subagentPaths(dir: string, id: string): string[] {
  return [join(dir, `${id}.json`), join(dir, `${id}.full.jsonl`), join(dir, `${id}.lock`)];
}

/** 活跃锁：锁文件存在即视为可能仍在运行，跳过清理（宁可多留一轮）。 */
function hasLock(dir: string, id: string): boolean {
  return existsSync(join(dir, `${id}.lock`));
}

/**
 * 清理过期会话留档。
 *
 * 扫描 `<baseDir>/<workdirKey>/` 下每个桶：以会话快照文件名识别会话，比较整包内最新
 * mtime 是否早于 cutOff；早于则整包删除（含 `.tasks` 任务留档）。子会话在
 * `<bucket>/subagents/` 下按同样规则处理，带锁的子会话一律跳过。
 * 桶内只要有删除，就删掉 `_index.json` 让索引按磁盘事实重建。
 */
export function pruneOldSessions(baseDir: string, options: PruneOptions): PruneStats {
  const stats: PruneStats = { sessions: 0, files: 0, bytes: 0 };
  if (!(options.days > 0) || !existsSync(baseDir)) return stats;
  const now = options.now ?? Date.now();
  const cutOff = now - options.days * 24 * 60 * 60 * 1000;
  const dryRun = options.dryRun === true;

  let buckets;
  try {
    buckets = readdirSync(baseDir, { withFileTypes: true });
  } catch {
    return stats;
  }

  for (const bucketEntry of buckets) {
    if (!bucketEntry.isDirectory() || INFRA_DIRS.has(bucketEntry.name)) continue;
    const bucket = join(baseDir, bucketEntry.name);
    let entries;
    try {
      entries = readdirSync(bucket, { withFileTypes: true });
    } catch {
      continue;
    }

    const ids = new Set<string>();
    for (const e of entries) {
      if (!e.isFile()) continue;
      const m = SESSION_FILE_RE.exec(e.name);
      if (m === null) continue;
      ids.add(m[1]);
    }

    let changed = false;
    for (const id of ids) {
      const paths = bundlePaths(bucket, id);
      if (lastActivity(paths) >= cutOff) continue;
      const size = measure(paths);
      stats.sessions++;
      stats.files += size.files;
      stats.bytes += size.bytes;
      changed = true;
      if (dryRun) continue;
      // 单个会话清理失败不应影响其它会话：best-effort，仅跳过。
      for (const p of paths) {
        try {
          rmSync(p, { recursive: true, force: true });
        } catch {
          // 占用或权限问题：留给下一轮
        }
      }
    }

    const subDir = join(bucket, 'subagents');
    if (existsSync(subDir)) {
      let subEntries: Dirent[] = [];
      try {
        subEntries = readdirSync(subDir, { withFileTypes: true });
      } catch {
        subEntries = [];
      }
      const subIds = new Set<string>();
      for (const e of subEntries) {
        if (!e.isFile() || !e.name.endsWith('.json') || e.name.startsWith('_')) continue;
        subIds.add(e.name.slice(0, -'.json'.length));
      }
      for (const id of subIds) {
        const paths = subagentPaths(subDir, id);
        if (hasLock(subDir, id)) continue;
        if (lastActivity(paths) >= cutOff) continue;
        const size = measure(paths);
        stats.sessions++;
        stats.files += size.files;
        stats.bytes += size.bytes;
        changed = true;
        if (dryRun) continue;
        for (const p of paths) {
          try {
            rmSync(p, { force: true });
          } catch {
            // best-effort
          }
        }
      }
      // 子会话索引是缓存：有删除就让下次读取重建。
      if (changed && !dryRun) {
        try {
          rmSync(join(subDir, '_index.json'), { force: true });
        } catch {
          // best-effort
        }
      }
    }

    if (changed && !dryRun) {
      try {
        rmSync(join(bucket, '_index.json'), { force: true });
      } catch {
        // best-effort
      }
    }
  }

  return stats;
}

/**
 * 启动时调度一次保留期清理：异步执行，不阻塞 CLI 启动。
 * 用 setImmediate 而非定时器，避免拖慢首帧；unref 保证不挂住进程退出。
 */
export function scheduleRetentionPrune(baseDir: string, env: NodeJS.ProcessEnv = process.env): void {
  const days = retentionDaysFromEnv(env);
  if (days <= 0) return;
  const timer = setImmediate(() => {
    pruneOldSessions(baseDir, { days });
  });
  // Node 的 Immediate 支持 unref，类型上未声明，按可选调用处理。
  (timer as unknown as { unref?: () => void }).unref?.();
}

