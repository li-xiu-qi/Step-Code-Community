/**
 * team / background 性能基准（tsx 运行，不访问网络或真实账号）。
 * 用法：node --import tsx scripts/bench-team-runtime.mjs > result.json
 * legacy 是本文件内复刻的旧算法：信箱逐个串行读、日志整文件读；current 是工作区实现。
 */
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { TeamStore } from '../src/agent/team/store.js';
import { BackgroundManager } from '../src/agent/background/manager.js';

const MAX_OUTPUT_BYTES = 64 * 1024;
const round = (n) => Number(n.toFixed(3));
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

async function measure(fn, iterations) {
  await fn();
  const samples = [];
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    await fn();
    samples.push(performance.now() - start);
  }
  return { medianMs: round(median(samples)), minMs: round(Math.min(...samples)), maxMs: round(Math.max(...samples)) };
}

async function legacyInbox(store, name, limit) {
  const dir = join(store.dir, 'comms/inbox');
  const files = (await readdir(dir)).filter((f) => f.endsWith('.md')).sort().reverse();
  const out = [];
  for (const file of files) {
    if (out.length >= limit) break;
    const raw = await readFile(join(dir, file), 'utf8');
    const fm = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(raw);
    if (fm === null) continue;
    const meta = {};
    for (const line of fm[1].split('\n')) {
      const kv = /^(\w+):\s*(.*)$/.exec(line);
      if (kv !== null) meta[kv[1]] = kv[2];
    }
    if (name !== 'team' && meta.to !== name && meta.to !== 'all') continue;
    out.push({ file, body: fm[2].trim(), sentAt: meta.sent_at ?? '' });
  }
  return out;
}

function legacyReadTail(path) {
  const buf = readFileSync(path);
  const text = buf.toString('utf8');
  return {
    output: text.length > MAX_OUTPUT_BYTES ? text.slice(text.length - MAX_OUTPUT_BYTES) : text,
    outputBytes: buf.length,
  };
}

const dir = await mkdtemp(join(tmpdir(), 'team-runtime-bench-'));
try {
  const inboxDir = join(dir, 'comms/inbox');
  await mkdir(inboxDir, { recursive: true });
  await mkdir(join(dir, 'log'), { recursive: true });
  await writeFile(join(dir, 'log/activity.log'), '', 'utf8');
  const store = new TeamStore(dir, dir);
  const messageCount = 300;
  for (let i = 0; i < messageCount; i++) {
    await store.send('worker-M1', 'worker-M2', '进展', `第 ${i} 条消息`);
  }
  const legacyInboxStats = await measure(() => legacyInbox(store, 'worker-M2', 20), 7);
  const currentInboxStats = await measure(() => store.inbox('worker-M2', 20), 7);

  const logPath = join(dir, 'large-output.log');
  const large = Buffer.concat([Buffer.alloc(16 * 1024 * 1024, 97), Buffer.from('尾部标记')]);
  await writeFile(logPath, large);
  const manager = new BackgroundManager();
  const legacyTailStats = await measure(() => legacyReadTail(logPath), 15);
  const currentTailStats = await measure(() => manager.readOutputTail(logPath), 15);
  const tail = manager.readOutputTail(logPath);
  if (!tail.output.endsWith('尾部标记') || tail.outputBytes !== large.length) {
    throw new Error('tail correctness check failed');
  }

  const result = {
    timestamp: new Date().toISOString(),
    platform: process.platform,
    node: process.version,
    method: '同一 fixture 对比 legacy 算法与工作区当前实现，指标为中位数；legacy 代码在本文件内复刻，不代表历史构建实测',
    inbox: {
      files: messageCount,
      iterations: 7,
      legacy: legacyInboxStats,
      current: currentInboxStats,
      speedup: round(legacyInboxStats.medianMs / currentInboxStats.medianMs),
    },
    logTail: {
      bytes: large.length,
      iterations: 15,
      legacy: legacyTailStats,
      current: currentTailStats,
      speedup: round(legacyTailStats.medianMs / currentTailStats.medianMs),
      outputBytes: tail.outputBytes,
      outputChars: tail.output.length,
    },
  };
  console.log(JSON.stringify(result, null, 2));
} finally {
  await rm(dir, { recursive: true, force: true });
}
