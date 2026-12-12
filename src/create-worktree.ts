import { execFile } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import { promisify } from 'node:util';
import type { Tasks } from './tasks.js';
import {
  gitEnvironment, listWorktrees, overlaps, projectDirectory, readGit, readGitRoots, sameDirectory, type WorktreeInfo,
} from './workspaces.js';

export type CreateWorktree = {
  project_id: string;
  base_branch: string;
  base_commit: string;
  branch: string;
  directory: string;
};

const runGit = promisify(execFile);

async function localBranches(root: string) {
  const output = await readGit(root, ['for-each-ref', '--format=%(objectname) %(refname:strip=2)', 'refs/heads/']);
  return output.split(/\r?\n/).filter(Boolean).map((line) => {
    const [commit, name] = line.split(' ');
    return { name, commit };
  });
}

export async function worktreeOptions(commonDir: string, main: WorktreeInfo | undefined) {
  if (!main || main.unavailable) throw new Error('主工作树不可用。');
  const roots = await readGitRoots(main.path);
  if (!sameDirectory(roots.commonDir, commonDir) || !sameDirectory(roots.worktree, main.path)) {
    throw new Error('主工作树已变更，请重新核对项目。');
  }
  const branches = await localBranches(main.path);
  if (!branches.length) throw new Error('请先在仓库中创建初始提交。');
  const parent = join(dirname(main.path), basename(main.path) + '-worktrees');
  return { parent, separator: sep, default_branch: main.branch, branches };
}

function checkTarget(parent: string, directory: string, trees: WorktreeInfo[]) {
  if (!directory || directory !== directory.trim() || /[<>:"/\\|?*\x00-\x1f]|\.$/.test(directory) ||
      /^(?:\.git|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(directory)) {
    throw new Error('请输入有效的单层目录名。');
  }
  const container = lstatSync(parent, { throwIfNoEntry: false });
  if (container && (!container.isDirectory() || !sameDirectory(parent, projectDirectory(parent)))) {
    throw new Error('工作树存放位置必须是主仓库同级的普通目录。');
  }
  if (container && lstatSync(join(parent, '.git'), { throwIfNoEntry: false })) {
    throw new Error('工作树存放位置已是其他 Git 工作树。');
  }
  const path = join(parent, directory);
  if (trees.some((tree) => overlaps(tree.path, path))) throw new Error('目标路径与已有工作树重叠。');
  if (lstatSync(path, { throwIfNoEntry: false })) throw new Error('目标路径已存在，请更换目录名。');
  return path;
}

export async function createWorktree(commonDir: string, input: CreateWorktree, tasks: Tasks) {
  const trees = await listWorktrees(commonDir);
  const main = trees[0];
  const { parent, branches } = await worktreeOptions(commonDir, main);
  const { base_branch, base_commit, branch, directory } = input;
  if (!branches.some((ref) => ref.name === base_branch && ref.commit === base_commit)) {
    throw new Error('起始分支或提交已变化，请刷新起点并重新核对。');
  }
  if (branches.some((ref) => ref.name === branch)) throw new Error('新分支已存在，请更换分支名。');
  const checked = await readGit(main.path, ['check-ref-format', '--branch', branch]).catch(() => '');
  if (!checked || checked.trimEnd() !== branch || branch.startsWith('refs/')) throw new Error('新分支名称无效。');
  const path = checkTarget(parent, directory, trees);
  const release = tasks.reserveWorktree(path);
  try {
    // Pin the displayed commit even if another client advances the branch during checkout.
    let failure = '';
    try {
      await runGit('git', ['worktree', 'add', '-b', branch, '--', path, base_commit], {
        cwd: main.path, env: gitEnvironment(), windowsHide: true, timeout: 45000,
      });
    } catch (error) {
      failure = (error as Error).message.slice(0, 500);
    }
    // A checkout hook can fail after Git has already created the branch and directory.
    const current = await listWorktrees(commonDir);
    const tree = current.find((entry) => sameDirectory(entry.path, path));
    if (tree && !tree.unavailable && tree.branch === branch && tree.commit === base_commit) {
      const roots = await readGitRoots(path);
      if (sameDirectory(roots.commonDir, commonDir) && sameDirectory(roots.worktree, path)) {
        return { path, branch, warning: failure ? '工作树已创建，请核对检出结果。' + failure : undefined };
      }
    }
    const branchExists = (await localBranches(main.path)).some((ref) => ref.name === branch);
    const partial = branchExists || tree || lstatSync(path, { throwIfNoEntry: false });
    const reason = partial ? '创建未完整确认，请核对分支 ' + branch + ' 和路径 ' + path + '。' : '创建工作树失败。';
    throw new Error(reason + failure);
  } finally {
    release();
  }
}
