import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Panel } from '../dist/panel.js';
import { Tasks } from '../dist/tasks.js';
import { projectDirectory } from '../dist/workspaces.js';

const trash = fileURLToPath(new URL('../.agent-trash/', import.meta.url));
mkdirSync(trash, { recursive: true });

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe', windowsHide: true }).trim();
}

function commit(repo, text) {
  writeFileSync(join(repo, 'tracked.txt'), text);
  git(repo, 'add', 'tracked.txt');
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '-qm', text);
}

function fixture({ interrupted = false } = {}) {
  const root = projectDirectory(mkdtempSync(join(trash, 'create-worktree-')));
  const repo = join(root, 'repo'), parent = join(root, 'repo-worktrees'), data = join(root, 'data');
  git(root, 'init', '-q', '-b', 'main', repo);
  commit(repo, 'seed');
  mkdirSync(data);
  if (interrupted) {
    writeFileSync(join(data, 'tasks.json'), JSON.stringify([{ task_id: 'old', cwd: parent,
      workspace: { project: 'old', worktree: null, branch: null }, status: 'running' }]));
  }
  const tasks = new Tasks(data, {
    getCodexRuntime: () => ({ executable: 'fixture', model: null }),
    async *runCodex() { yield { type: 'turn.completed' }; },
  });
  const panel = new Panel(tasks, { dataDirectory: data, instanceId: 'test', startedAt: '' });
  const { project_id } = panel.editProject({ action: 'add', cwd: repo });
  const request = { project_id, base_branch: 'main', base_commit: git(repo, 'rev-parse', 'HEAD'),
    branch: 'feature/panel', directory: 'panel' };
  return { root, repo, parent, panel, tasks, request };
}

test('a new sibling worktree starts at the selected local branch and accepts a task', async () => {
  const { repo, parent, panel, tasks, request } = fixture();
  git(repo, 'branch', 'release/v1');
  commit(repo, 'main only');
  writeFileSync(join(repo, 'tracked.txt'), 'local edits');
  const projectId = request.project_id;
  const { worktree_options: options } = await panel.state({ projectId, includeBranches: true });
  assert.equal(options.parent, parent);
  assert.equal(options.default_branch, 'main');
  assert.deepEqual(Object.fromEntries(options.branches.map(({ name, commit }) => [name, commit])),
    { main: git(repo, 'rev-parse', 'HEAD'), 'release/v1': request.base_commit });

  const created = await panel.createWorktree({ ...request, base_branch: 'release/v1' });
  assert.equal(created.path, join(parent, request.directory));
  assert.equal(created.branch, request.branch);
  assert.equal(git(created.path, 'rev-parse', 'HEAD'), request.base_commit);
  assert.equal(readFileSync(join(created.path, 'tracked.txt'), 'utf8'), 'seed');
  assert.equal(readFileSync(join(repo, 'tracked.txt'), 'utf8'), 'local edits');
  const state = await panel.state({ projectId });
  assert.ok(!state.worktree_options);
  assert.equal(state.projects.length, 1);
  const tree = state.worktrees.find((item) => item.path === created.path);
  assert.equal(tree.branch, request.branch);
  assert.equal(tree.dirty_files, 0);
  assert.equal(tree.occupied_by, null);
  const task = tasks.run('verify', tree.path);
  assert.equal(task.branch, request.branch);
  assert.equal((await tasks.result(task.task_id, 2)).status, 'completed');
});

test('rejected requests leave existing branches and directories intact', async () => {
  const { repo, parent, panel, request } = fixture();
  const existing = join(parent, 'existing');
  mkdirSync(existing, { recursive: true });
  for (const [change, reason] of [
    [{ project_id: 'missing' }, /项目/], [{ branch: 'bad..branch' }, /分支名称/], [{ branch: 'main' }, /分支已存在/],
    [{ directory: '../escape' }, /单层目录/], [{ directory: 'nested/child' }, /单层目录/], [{ directory: 'existing' }, /路径已存在/],
  ]) {
    await assert.rejects(panel.createWorktree({ ...request, ...change }), reason);
  }
  commit(repo, 'new tip');
  await assert.rejects(panel.createWorktree(request), /提交已变化/);
  assert.equal(git(repo, 'branch', '--format=%(refname:short)'), 'main');
  assert.equal(existsSync(join(parent, request.directory)), false);
  assert.equal(existsSync(join(existing, '.git')), false);
});

test('two concurrent requests for one worktree create it only once', async () => {
  const { panel, request } = fixture();
  const results = await Promise.allSettled([panel.createWorktree(request), panel.createWorktree(request)]);
  assert.deepEqual(results.map((item) => item.status).sort(), ['fulfilled', 'rejected']);
  const state = await panel.state({ projectId: request.project_id });
  assert.equal(state.worktrees.filter((tree) => tree.branch === request.branch).length, 1);
});

test('a checkout hook failure reports the existing worktree without retrying', async () => {
  const { repo, panel, request, tasks } = fixture();
  const hooks = join(repo, '.git', 'test-hooks');
  mkdirSync(hooks);
  git(repo, 'config', 'core.hooksPath', hooks);
  writeFileSync(join(hooks, 'post-checkout'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const created = await panel.createWorktree(request);
  assert.match(created.warning, /已创建，请核对/);
  assert.equal(git(created.path, 'rev-parse', 'HEAD'), request.base_commit);
  assert.equal(tasks.isCreatingWorktree(created.path), false);
  await assert.rejects(panel.createWorktree(request), /分支已存在/);
});

test('a redirected parent, another repository and an unconfirmed overlapping task block creation', async () => {
  const { root, parent, panel, request } = fixture();
  const other = join(root, 'other');
  git(root, 'init', '-q', '-b', 'main', other);
  symlinkSync(other, parent, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(panel.createWorktree(request), /普通目录/);
  assert.equal(existsSync(join(other, request.directory)), false);

  const nested = fixture();
  git(nested.root, 'init', '-q', '-b', 'main', nested.parent);
  await assert.rejects(nested.panel.createWorktree(nested.request), /其他 Git 工作树/);
  assert.equal(existsSync(join(nested.parent, nested.request.directory)), false);

  const busy = fixture({ interrupted: true });
  assert.equal(busy.tasks.occupation(join(busy.parent, busy.request.directory)).status, 'unknown');
  await assert.rejects(busy.panel.createWorktree(busy.request), /重叠/);
  assert.equal(git(busy.repo, 'branch', '--format=%(refname:short)'), 'main');
});
