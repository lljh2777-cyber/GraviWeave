import { spawnSync } from 'node:child_process';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export type Workspace = {
  project: string;
  worktree: string | null;
  branch: string | null;
  commonDir?: string;
  commit?: string;
  warning?: string;
};

function fullPath(directory: string): boolean {
  return isAbsolute(directory) && (process.platform !== 'win32' || /^(?:[a-z]:[/\\]|[/\\]{2})/i.test(directory));
}

export function projectDirectory(cwd: string): string {
  if (!fullPath(cwd)) throw new Error('请提供项目目录的绝对路径。');
  try {
    const directory = realpathSync(cwd);
    if (statSync(directory).isDirectory()) return directory;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
  }
  throw new Error(`指定的项目目录不存在或不是目录：${cwd}`);
}

export function pathKey(directory: string): string {
  return process.platform === 'win32' ? directory.toLowerCase() : directory;
}

export function sameDirectory(first: string, second: string): boolean {
  return pathKey(first) === pathKey(second);
}

function contains(parent: string, child: string): boolean {
  const offset = relative(pathKey(parent), pathKey(child));
  return !isAbsolute(offset) && offset !== '..' && !offset.startsWith(`..${sep}`);
}

export function overlaps(first: string, second: string): boolean {
  return contains(first, second) || contains(second, first);
}

function git(cwd: string, ...args: string[]) {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C', LANGUAGE: 'C' };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_COMMON_DIR;
  return spawnSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 5000 });
}

function gitOutput(cwd: string, args: string[], result = git(cwd, ...args)): string {
  if (result.status !== 0) {
    const detail = result.error?.message || result.stderr?.trim() || `退出码 ${result.status}`;
    throw new Error(`无法识别 ${cwd} 的 Git 工作目录（git ${args.join(' ')}）：${detail}`);
  }
  // Git writes a trailing line break. Preserve spaces that are part of a path.
  return result.stdout.replace(/\r?\n$/, '');
}

function hasGitMarker(cwd: string): boolean {
  for (let directory = cwd; ; directory = dirname(directory)) {
    try {
      lstatSync(join(directory, '.git'));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (dirname(directory) === directory) return false;
  }
}

export function inspectWorkspace(cwd: string): Workspace {
  const plain = { project: basename(cwd) || cwd, worktree: null, branch: null };
  const commonArgs = ['rev-parse', '--git-common-dir'];
  const common = git(cwd, ...commonArgs);
  if ((common.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
    return { ...plain, warning: '找不到 Git，无法识别 worktree，按普通目录处理。' };
  }
  if (common.status === 128 && /not a git repository/i.test(common.stderr) && !hasGitMarker(cwd)) {
    return plain;
  }

  const commonDir = projectDirectory(resolve(cwd, gitOutput(cwd, commonArgs, common)));
  const worktree = projectDirectory(resolve(cwd, gitOutput(cwd, ['rev-parse', '--show-toplevel'])));
  const branch = gitOutput(cwd, ['branch', '--show-current']) || null;
  const project = basename(commonDir) === '.git' ? basename(dirname(commonDir)) || worktree : basename(commonDir);
  const commit = branch === null ? gitOutput(cwd, ['rev-parse', '--verify', 'HEAD']) : undefined;
  return { project, worktree, branch, commonDir, commit };
}
