import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getToolOutputDirs,
  isPathWithin,
  isToolOutputPath,
  readableToolOutputPath,
  resolveToolOutputRoot,
  TOOL_OUTPUT_DIR_ENV,
} from '../../src/tools/toolOutputDir.js';

let cwd: string;
let home: string;
let previousTestHome: string | undefined;
let previousOutputOverride: string | undefined;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'sc-output-cwd-'));
  home = mkdtempSync(join(tmpdir(), 'sc-output-home-'));
  previousTestHome = process.env.STEP_CODE_TEST_HOME;
  previousOutputOverride = process.env[TOOL_OUTPUT_DIR_ENV];
  process.env.STEP_CODE_TEST_HOME = home;
  delete process.env[TOOL_OUTPUT_DIR_ENV];
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  if (previousTestHome === undefined) delete process.env.STEP_CODE_TEST_HOME;
  else process.env.STEP_CODE_TEST_HOME = previousTestHome;
  if (previousOutputOverride === undefined) delete process.env[TOOL_OUTPUT_DIR_ENV];
  else process.env[TOOL_OUTPUT_DIR_ENV] = previousOutputOverride;
});

describe('tool output directory routing', () => {
  it('defaults to a stable per-cwd directory under the user state root', () => {
    const first = getToolOutputDirs(cwd);
    const same = getToolOutputDirs(cwd);
    const otherCwd = mkdtempSync(join(tmpdir(), 'sc-output-other-'));
    try {
      const other = getToolOutputDirs(otherCwd);
      expect(first).toEqual(same);
      expect(first.root).toContain(join(home, '.step-code', 'projects'));
      expect(first.root).not.toContain(resolve(cwd));
      expect(first.toolOutput).toBe(join(first.root, 'tool-output'));
      expect(first.spill).toBe(join(first.root, 'spill'));
      expect(other.root).not.toBe(first.root);
    } finally {
      rmSync(otherCwd, { recursive: true, force: true });
    }
  });

  it('does not treat an unrelated project .step-code directory as output opt-in', () => {
    mkdirSync(join(cwd, '.step-code', 'skills'), { recursive: true });
    expect(resolveToolOutputRoot(cwd)).toContain(join(home, '.step-code', 'projects'));
  });

  it('keeps an existing project tool-output or spill directory as an explicit local opt-in', () => {
    mkdirSync(join(cwd, '.step-code', 'spill'), { recursive: true });
    const dirs = getToolOutputDirs(cwd);
    expect(dirs.root).toBe(join(cwd, '.step-code'));
    expect(dirs.toolOutput).toBe(join(cwd, '.step-code', 'tool-output'));
    expect(dirs.spill).toBe(join(cwd, '.step-code', 'spill'));
  });

  it('uses STEP_CODE_TOOL_OUTPUT_DIR as the common root, resolving relative values from cwd', () => {
    const absoluteOverride = join(home, 'chosen-cache');
    expect(
      resolveToolOutputRoot(cwd, { env: { [TOOL_OUTPUT_DIR_ENV]: absoluteOverride } }),
    ).toBe(absoluteOverride);
    expect(
      resolveToolOutputRoot(cwd, { env: { [TOOL_OUTPUT_DIR_ENV]: '.cache/step-code' } }),
    ).toBe(resolve(cwd, '.cache/step-code'));

    process.env[TOOL_OUTPUT_DIR_ENV] = absoluteOverride;
    expect(isToolOutputPath(cwd, join(absoluteOverride, 'spill', 'session-a', 'result.txt'))).toBe(true);
    expect(isToolOutputPath(cwd, join(home, 'unrelated.txt'))).toBe(false);
  });

  it('formats paths relative inside cwd and absolute outside cwd', () => {
    const localFile = join(cwd, '.step-code', 'tool-output', 'bash.log');
    const externalFile = join(home, 'output', 'bash.log');
    expect(readableToolOutputPath(cwd, localFile)).toBe('.step-code/tool-output/bash.log');
    expect(readableToolOutputPath(cwd, externalFile)).toBe(resolve(externalFile));
    expect(isPathWithin(cwd, localFile)).toBe(true);
    expect(isPathWithin(cwd, externalFile)).toBe(false);
  });
});
