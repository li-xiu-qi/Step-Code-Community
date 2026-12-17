import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

/** Override the common root containing tool-output/ and spill/. Relative paths use cwd. */
export const TOOL_OUTPUT_DIR_ENV = 'STEP_CODE_TOOL_OUTPUT_DIR';

const PROJECT_OUTPUT_DIRS = ['tool-output', 'spill'] as const;

export interface ToolOutputDirOptions {
  /** Test seam; production defaults to homedir() (or the shared test-home convention). */
  homeDir?: string;
  /** Test seam for checking override behavior without mutating process.env. */
  env?: NodeJS.ProcessEnv;
}

export interface ToolOutputDirs {
  /** Common root. Contains tool-output/ and spill/. */
  root: string;
  /** Bash overflow and edit diff files. */
  toolOutput: string;
  /** Spill files. */
  spill: string;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Resolve the shared per-cwd root for ephemeral tool artifacts.
 *
 * An explicit environment override wins. Existing project output directories opt that
 * project into the legacy <cwd>/.step-code location; a .step-code directory used only
 * for agents, skills, or commands does not opt in by itself. Otherwise outputs live
 * under ~/.step-code/projects/<cwd-hash>/, outside the working tree.
 */
export function resolveToolOutputRoot(cwd: string, options: ToolOutputDirOptions = {}): string {
  const absoluteCwd = resolve(cwd);
  const env = options.env ?? process.env;
  const override = env[TOOL_OUTPUT_DIR_ENV]?.trim();
  if (override !== undefined && override !== '') return resolve(absoluteCwd, override);

  const projectRoot = join(absoluteCwd, '.step-code');
  if (PROJECT_OUTPUT_DIRS.some((name) => isDirectory(join(projectRoot, name)))) {
    return projectRoot;
  }

  const cwdKey = process.platform === 'win32' ? absoluteCwd.toLocaleLowerCase('en-US') : absoluteCwd;
  const cwdHash = createHash('sha256').update(cwdKey).digest('hex').slice(0, 16);
  const home = options.homeDir ?? process.env.STEP_CODE_TEST_HOME ?? homedir();
  return join(home, '.step-code', 'projects', cwdHash);
}

/** Resolve the common root and its two purpose-specific directories. */
export function getToolOutputDirs(cwd: string, options: ToolOutputDirOptions = {}): ToolOutputDirs {
  const root = resolveToolOutputRoot(cwd, options);
  return {
    root,
    toolOutput: join(root, 'tool-output'),
    spill: join(root, 'spill'),
  };
}

/**
 * Format a saved artifact path for tools: relative when it is under cwd, absolute otherwise.
 * Relative paths use forward slashes so the model can pass them back on every platform.
 */
export function readableToolOutputPath(cwd: string, filePath: string): string {
  const absoluteCwd = resolve(cwd);
  const absolutePath = resolve(absoluteCwd, filePath);
  const rel = relative(absoluteCwd, absolutePath);
  if (rel === '') return '.';
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return absolutePath;
  return rel.split(sep).join('/');
}

/** Whether a path is inside a directory, including the directory itself. */
export function isPathWithin(directory: string, candidate: string): boolean {
  const absoluteDirectory = resolve(directory);
  const rel = relative(absoluteDirectory, resolve(absoluteDirectory, candidate));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** True only for the managed artifact directories, used by grep's external-path allowance. */
export function isToolOutputPath(cwd: string, candidate: string): boolean {
  const dirs = getToolOutputDirs(cwd);
  return isPathWithin(dirs.toolOutput, candidate) || isPathWithin(dirs.spill, candidate);
}
