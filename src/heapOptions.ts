/** 堆重启动的 NODE_OPTIONS 组装与恢复。SEA 默认经 env 扩展执行参数，直接附在 exe 后的 Node 标志不会生效。 */
export function withHeapTarget(existing: string | undefined, targetMB: number, startupFlags: readonly string[] = []): string {
  const flag = `--max-old-space-size=${targetMB}`;
  // 目标值放在既有同名选项之后；SEA 需要的其他启动期选项一并注入。
  const flags = [flag, ...startupFlags].join(' ');
  return existing === undefined || existing.trim() === '' ? flags : `${existing} ${flags}`;
}

/** 子进程已完成启动期参数解析后调用，避免临时堆参数继续遗传给工具孙进程。 */
export function restoreOriginalNodeOptions(original: string | undefined): void {
  if (original === undefined) delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = original;
}
