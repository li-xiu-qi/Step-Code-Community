import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCircuitBreaker } from '../../src/agent/circuit-breaker.js';

/**
 * 断路器状态机测试。
 *
 * 重点钉住 HALF_OPEN 的「只放行一次探测」。修复前的判据是 `cb.failures >= 1`，
 * 而进入 half_open 时 failures 被清零、探测期间又不递增，所以那个条件永远为假，
 * 「只放行一次」从来没生效过，HALF_OPEN 实际是不限次数放行。
 *
 * 这个模块此前没有任何测试文件，且在生产代码里也没有被实例化（见审查报告），
 * 所以缺陷能一直留着。测试的意义在于：一旦有人把它接进调用链，行为必须是对的。
 */

const P = 'test-provider';
const COOLDOWN = 120_000;

describe('circuit breaker', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('CLOSED 正常放行，连续 5 次失败后断路拒绝', () => {
    const cb = createCircuitBreaker();
    expect(cb.allowRequest(P)).toBe(true);
    for (let i = 0; i < 4; i++) cb.recordFailure(P);
    expect(cb.allowRequest(P)).toBe(true); // 还没到阈值
    cb.recordFailure(P); // 第 5 次
    expect(cb.allowRequest(P)).toBe(false);
  });

  it('冷却期未满时持续拒绝', () => {
    const cb = createCircuitBreaker();
    for (let i = 0; i < 5; i++) cb.recordFailure(P);
    vi.setSystemTime(COOLDOWN - 1);
    expect(cb.allowRequest(P)).toBe(false);
  });

  it('HALF_OPEN 只放行一次探测，探测在飞时拒绝后续请求', () => {
    const cb = createCircuitBreaker();
    for (let i = 0; i < 5; i++) cb.recordFailure(P);
    vi.setSystemTime(COOLDOWN);

    expect(cb.allowRequest(P)).toBe(true); // 放行唯一的一次探测
    // 核心断言：探测还没出结果，下一个请求必须被挡住。
    // 修复前这里返回 true——failures 被清零后 `failures >= 1` 永远为假。
    expect(cb.allowRequest(P)).toBe(false);
    expect(cb.allowRequest(P)).toBe(false);
  });

  it('探测成功后回到 CLOSED，恢复放行', () => {
    const cb = createCircuitBreaker();
    for (let i = 0; i < 5; i++) cb.recordFailure(P);
    vi.setSystemTime(COOLDOWN);
    expect(cb.allowRequest(P)).toBe(true);
    cb.recordSuccess(P);
    expect(cb.allowRequest(P)).toBe(true);
    expect(cb.allowRequest(P)).toBe(true);
  });

  it('探测失败回到 OPEN，需要再等一个冷却期', () => {
    const cb = createCircuitBreaker();
    for (let i = 0; i < 5; i++) cb.recordFailure(P);
    vi.setSystemTime(COOLDOWN);
    expect(cb.allowRequest(P)).toBe(true);
    cb.recordFailure(P); // 探测失败
    expect(cb.allowRequest(P)).toBe(false);
    vi.setSystemTime(COOLDOWN * 2);
    expect(cb.allowRequest(P)).toBe(true); // 新的探测机会
  });

  it('探测挂死（始终没有 success/failure）不会永久卡死', () => {
    const cb = createCircuitBreaker();
    for (let i = 0; i < 5; i++) cb.recordFailure(P);
    vi.setSystemTime(COOLDOWN);
    expect(cb.allowRequest(P)).toBe(true);
    expect(cb.allowRequest(P)).toBe(false);
    // 调用方再也没回来报结果。再过一个冷却期必须能自愈，
    // 否则这个 provider 会被永远挡在门外。
    vi.setSystemTime(COOLDOWN * 2);
    expect(cb.allowRequest(P)).toBe(true);
  });

  it('per-provider 隔离：一个断路不影响另一个', () => {
    const cb = createCircuitBreaker();
    for (let i = 0; i < 5; i++) cb.recordFailure(P);
    expect(cb.allowRequest(P)).toBe(false);
    expect(cb.allowRequest('other')).toBe(true);
  });

  it('reset 清空状态', () => {
    const cb = createCircuitBreaker();
    for (let i = 0; i < 5; i++) cb.recordFailure(P);
    expect(cb.allowRequest(P)).toBe(false);
    cb.reset(P);
    expect(cb.allowRequest(P)).toBe(true);
  });
});
