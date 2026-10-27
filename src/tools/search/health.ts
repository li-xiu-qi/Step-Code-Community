/**
 * 搜索提供商健康与冷却登记。
 *
 * 每个 provider@scope 独立记录，避免不同 Key、端点或计费通道互相冷却。
 * 持久化只保存失败元数据，不保存查询词、Key、Authorization 或完整响应体。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { SearchProviderError, type FailureKind } from './providers/types.js';

export interface SearchFailureRecord {
  readonly at: number;
  readonly kind: FailureKind;
  readonly status?: number;
  readonly code?: string;
  readonly message: string;
  readonly endpoint?: string;
}

interface ProviderHealth {
  fails: number;
  cooldownUntil: number;
  lastFailure?: SearchFailureRecord;
}

interface HealthFile {
  providers: Record<string, ProviderHealth>;
}

const COOLDOWN_MS: Record<FailureKind, number> = {
  rate_limit: 60_000,
  quota: 6 * 60 * 60 * 1000,
  auth: 6 * 60 * 60 * 1000,
  http: 60 * 60 * 1000,
  parse: 60 * 60 * 1000,
  network: 5 * 60 * 1000,
  config: 6 * 60 * 60 * 1000,
  fatal: 0,
};
const FAILS_BEFORE_COOLDOWN = 2;
const IMMEDIATE_COOLDOWN = new Set<FailureKind>(['rate_limit', 'quota', 'auth', 'config']);

export function sanitizeMessage(message: string, redact: readonly (string | undefined)[]): string {
  let text = message;
  for (const value of redact) {
    if (value !== undefined && value.length >= 3) text = text.split(value).join('<redacted>');
  }
  return text
    .replace(/as_sk_[A-Za-z0-9]+/g, '<redacted-key>')
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, '<redacted-key>')
    .replace(/Bearer\s+\S+/gi, 'Bearer <redacted>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

function sanitizeEndpoint(endpoint: string | undefined): string | undefined {
  if (endpoint === undefined || endpoint === '') return undefined;
  try {
    const url = new URL(endpoint);
    return `${url.origin}${url.pathname}`.slice(0, 300);
  } catch {
    return endpoint.split(/[?#]/, 1)[0]!.slice(0, 300);
  }
}

export class SearchHealth {
  private readonly path: string;
  private state: Record<string, ProviderHealth>;

  constructor(path: string) {
    this.path = path;
    this.state = this.load();
  }

  private load(): Record<string, ProviderHealth> {
    try {
      if (!existsSync(this.path)) return {};
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as HealthFile;
      return typeof parsed.providers === 'object' && parsed.providers !== null ? parsed.providers : {};
    } catch {
      return {};
    }
  }

  private persist(): void {
    const temp = `${this.path}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      writeFileSync(temp, JSON.stringify({ providers: this.state }, null, 1));
      renameSync(temp, this.path);
    } catch {
      rmSync(temp, { force: true });
      // 写不进去就只活在本进程。
    }
  }

  isCooledDown(name: string, now = Date.now()): boolean {
    const h = this.state[name];
    return h !== undefined && h.cooldownUntil > now;
  }

  recordFailure(name: string, error: SearchProviderError, now = Date.now(), redact: readonly (string | undefined)[] = []): void {
    this.state = this.load();
    const h = this.state[name] ?? { fails: 0, cooldownUntil: 0 };
    h.fails += 1;
    h.lastFailure = {
      at: now,
      kind: error.kind,
      status: error.status,
      code: error.code,
      message: sanitizeMessage(error.message, redact),
      endpoint: sanitizeEndpoint(error.endpoint),
    };
    if (h.fails >= FAILS_BEFORE_COOLDOWN || IMMEDIATE_COOLDOWN.has(error.kind)) {
      const raw = error.cooldownMs ?? COOLDOWN_MS[error.kind];
      const cooldown = error.kind === 'rate_limit' ? Math.min(5 * 60_000, Math.max(1000, raw)) : raw;
      h.cooldownUntil = now + cooldown;
    }
    this.state[name] = h;
    this.persist();
  }

  recordSuccess(name: string): void {
    this.state = this.load();
    if (this.state[name] !== undefined) {
      delete this.state[name];
      this.persist();
    }
  }

  cooldownUntil(name: string): number {
    return this.state[name]?.cooldownUntil ?? 0;
  }

  lastFailure(name: string): SearchFailureRecord | undefined {
    return this.state[name]?.lastFailure;
  }
}
