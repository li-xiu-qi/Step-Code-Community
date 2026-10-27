import { afterEach, describe, expect, it } from 'vitest';
import { restoreOriginalNodeOptions, withHeapTarget } from '../src/heapOptions.js';

const ORIGINAL = process.env.NODE_OPTIONS;

afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = ORIGINAL;
});

describe('heap NODE_OPTIONS', () => {
  it('无既有配置时只注入目标堆上限', () => {
    expect(withHeapTarget(undefined, 8192)).toBe('--max-old-space-size=8192');
    expect(withHeapTarget('', 4096)).toBe('--max-old-space-size=4096');
  });

  it('保留既有选项并把目标堆上限放最后覆盖同名值', () => {
    expect(withHeapTarget('--no-warnings --max-old-space-size=4096', 8192)).toBe(
      '--no-warnings --max-old-space-size=4096 --max-old-space-size=8192',
    );
  });

  it('SEA 诊断参数与堆上限一起进入 NODE_OPTIONS', () => {
    expect(withHeapTarget('--no-warnings', 8192, [
      '--report-on-fatalerror',
      '--heapsnapshot-near-heap-limit=1',
      '--diagnostic-dir=C:/diag',
    ])).toBe(
      '--no-warnings --max-old-space-size=8192 --report-on-fatalerror --heapsnapshot-near-heap-limit=1 --diagnostic-dir=C:/diag',
    );
  });

  it('原值未设置时，子进程启动后删除临时注入', () => {
    process.env.NODE_OPTIONS = withHeapTarget(process.env.NODE_OPTIONS, 8192);
    restoreOriginalNodeOptions(undefined);
    expect(process.env.NODE_OPTIONS).toBeUndefined();
  });

  it('原值存在时，子进程启动后逐字恢复', () => {
    process.env.NODE_OPTIONS = withHeapTarget('--no-warnings', 8192);
    restoreOriginalNodeOptions('--no-warnings');
    expect(process.env.NODE_OPTIONS).toBe('--no-warnings');
    restoreOriginalNodeOptions('');
    expect(process.env.NODE_OPTIONS).toBe('');
  });
});
