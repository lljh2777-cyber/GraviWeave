import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Tasks } from '../dist/tasks.js';
import { Panel } from '../dist/panel.js';
import { inspectWorkspace, listWorktrees, projectDirectory } from '../dist/workspaces.js';

const trash = fileURLToPath(new URL('../.agent-trash/', import.meta.url));
mkdirSync(trash, { recursive: true });
const fixture = projectDirectory(mkdtempSync(join(trash, 'history-test-')));
const repo = join(fixture, 'repo');
const alpha = join(fixture, 'alpha');
const beta = join(fixture, 'beta');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });

git(fixture, 'init', '--quiet', '--initial-branch=main', repo);
const unbornWorkspace = inspectWorkspace(repo);
git(repo, '-c', 'user.name=GraviWeave Test', '-c', 'user.email=fixture@example.invalid',
  'commit', '--quiet', '--allow-empty', '-m', 'Test baseline');
git(repo, 'worktree', 'add', '--quiet', '-b', 'alpha', alpha);
git(repo, 'worktree', 'add', '--quiet', '-b', 'beta', beta);

const failed = (message) => ({ type: 'turn.failed', error: { message } });
const completed = { type: 'turn.completed' };
const runtime = { executable: 'fixture', model: null };
const getCodexRuntime = () => runtime;

function row(task_id, cwd, fields = {}) {
  return { task_id, cwd, runtime, status: 'completed', progress: '', changed_files: [], commands: [], ...fields };
}

function startStore(name, options, history = []) {
  const dir = join(fixture, name);
  mkdirSync(dir);
  const file = join(dir, 'tasks.json');
  writeFileSync(file, JSON.stringify(history));
  const deps = { getCodexRuntime, ...options };
  return {
    tasks: new Tasks(dir, deps),
    read: () => JSON.parse(readFileSync(file, 'utf8')),
    reload: () => new Tasks(dir, deps),
  };
}

test('an unborn HEAD reports its named branch', () => {
  assert.equal(unbornWorkspace.branch, 'main');
  assert.equal(unbornWorkspace.worktree, repo);
  assert.equal(unbornWorkspace.commit, undefined);
});

test('simultaneous panel views share three worktree inspections and preserve Git order', async (t) => {
  const data = mkdtempSync(join(trash, 'panel-poll-'));
  const panel = new Panel(new Tasks(data), { dataDirectory: data, instanceId: 'test', startedAt: '' });
  const id = panel.editProject({ action: 'add', cwd: repo }).project_id;
  const order = (await listWorktrees(inspectWorkspace(repo).commonDir)).map((tree) => tree.path);
  let active = 0, peak = 0, checked = 0;
  const events = channel('child_process');
  const onChild = ({ process: child }) => child.once('spawn', () => {
    if (child.spawnargs.includes('--git-common-dir')) peak = Math.max(peak, ++active);
    if (child.spawnargs.includes('status')) child.once('close', () => { active--; checked++; });
  });
  events.subscribe(onChild);
  t.after(() => events.unsubscribe(onChild));
  const views = await Promise.all([panel.state({ projectId: id }), panel.state({ projectId: id })]);
  for (const view of views) assert.deepEqual(view.worktrees.map((tree) => tree.path), order);
  assert.equal(checked, 2 * order.length);
  assert.equal(peak, 3);
  assert.equal(active, 0);
});

test('live progress follows concurrent commands and counts only recorded file changes', async () => {
  const command = (type, id, text, exit_code) => ({
    type, item: { type: 'command_execution', id, command: text, exit_code },
  });
  const powershell = '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command "npm test"';
  const first = command('item.started', 'first', powershell);
  const gitCommand = "/bin/bash -lc 'git status --short -- private-path'";
  const second = command('item.started', 'second', gitCommand);
  const endFirst = command('item.completed', 'first', powershell, 1);
  const endSecond = command('item.completed', 'second', gitCommand, 0);
  const files = { type: 'item.completed', item: { type: 'file_change', status: 'completed',
    changes: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }, { path: 'src/a.ts' }] } };
  const steps = [
    [first, { ...first, type: 'item.updated' }, second],
    [files, files],
    [endFirst, endFirst, { ...first, type: 'item.updated' }],
    [endSecond],
  ];
  const snapshots = [];
  const { tasks } = startStore('live-progress', {
    async *runCodex() {
      for (const events of steps) {
        yield* events;
        snapshots.push(tasks.panelRows()[0].progress);
      }
      tasks.stop(tasks.panelRows()[0].task_id);
      yield command('item.started', 'late', 'npm run build');
      yield files;
      snapshots.push(tasks.panelRows()[0].progress);
    },
  }, [row('orphan', beta, { status: 'running', progress: '正在执行旧命令' })]);
  assert.match(tasks.panelDetail('orphan').progress, /状态待核对/);
  const { task_id } = tasks.run('progress', alpha);
  const result = await tasks.result(task_id, 2);
  assert.deepEqual(snapshots, [
    '正在执行 npm test（另有 1 条运行中） · 已结束 0 条命令 · 已记录 0 个文件',
    '正在执行 npm test（另有 1 条运行中） · 已结束 0 条命令 · 已记录 2 个文件',
    '正在执行 git status · 已结束 1 条命令 · 已记录 2 个文件',
    'Codex 正在处理任务 · 已结束 2 条命令 · 已记录 2 个文件',
    '已请求停止，正在等待 Codex 执行结束。',
  ]);
  assert.equal(result.status, 'cancelled');
  assert.match(result.progress, /执行已停止/);
  assert.deepEqual(result.commands, [{ command: powershell, exit_code: 1 }, { command: gitCommand, exit_code: 0 }]);
});

test('stop waits for the stream and respects the order of terminal events', async (t) => {
  const scenarios = [
    { name: 'failure-before-stop', before: failed('original failure'), status: 'failed', error: 'original failure' },
    { name: 'failure-during-stop', after: failed('interrupted'), status: 'cancelled' },
    { name: 'completion-during-stop', before: failed('earlier event'), after: completed, status: 'completed' },
  ];
  for (const { name, before, after, status, error } of scenarios) {
    await t.test(name, async () => {
      const reachedDrain = Promise.withResolvers();
      const release = Promise.withResolvers();
      const { tasks } = startStore(name, {
        async *runCodex() {
          if (before) yield before;
          reachedDrain.resolve();
          await release.promise;
          if (after) yield after;
        },
      });
      const { task_id } = tasks.run('fixture', alpha);
      await reachedDrain.promise;
      assert.equal(tasks.stop(task_id).status, 'stopping');
      assert.equal((await tasks.result(task_id, 0)).status, 'stopping');
      assert.equal(tasks.list({ activeOnly: true }).tasks[0].status, 'stopping');
      release.resolve();
      const result = await tasks.result(task_id, 1);
      assert.equal(result.status, status);
      assert.equal(result.error, error);
      assert.equal(new Date(result.finished_at).toISOString(), result.finished_at);
    });
  }
});

test('closing the task store waits until every stopped stream has saved its terminal result', async () => {
  const gates = { alpha: Promise.withResolvers(), beta: Promise.withResolvers() };
  const { tasks, read } = startStore('drain-writers', {
    async *runCodex(_runtime, _cwd, prompt) {
      await gates[prompt].promise;
    },
  });
  const a = tasks.run('alpha', alpha), b = tasks.run('beta', beta);
  let drained = false;
  const closing = tasks.close().then(() => { drained = true; });
  try {
    assert.deepEqual(read().map((row) => row.status), ['stopping', 'stopping']);
    gates.alpha.resolve();
    assert.equal((await tasks.result(a.task_id, 2)).status, 'cancelled');
    assert.equal(drained, false);
  } finally {
    gates.alpha.resolve();
    gates.beta.resolve();
    await closing;
  }
  assert.equal((await tasks.result(b.task_id, 0)).status, 'cancelled');
  assert.ok(read().every((row) => row.status === 'cancelled' && row.finished_at));
});

test('twenty finished tasks are shared by worktrees and counted separately for ordinary directories', async () => {
  const alphaWorkspace = inspectWorkspace(alpha);
  const betaWorkspace = inspectWorkspace(beta);
  const plain = join(fixture, 'plain');
  const other = join(fixture, 'other');
  const history = [
    row('confirmed-exit', alpha, { status: 'unknown', exit_confirmed: true, workspace: alphaWorkspace }),
    ...Array.from({ length: 20 }, (_, index) => index % 2 === 0
      ? row(`git-${index}`, alpha, { workspace: alphaWorkspace })
      : row(`git-${index}`, beta, { workspace: betaWorkspace })),
    ...Array.from({ length: 21 }, (_, index) => row(`plain-${index}`, plain)),
    row('other', other),
    row('unknown', repo, { status: 'running', workspace: inspectWorkspace(repo) }),
  ];
  const release = Promise.withResolvers();
  const { tasks, read } = startStore('history-limit', {
    async *runCodex(_runtime, _cwd, _prompt, _thread, signal) {
      await release.promise;
      if (!signal.aborted) yield completed;
    },
  }, history);
  const a = tasks.run('fixture', alpha);
  const b = tasks.run('fixture', beta);
  tasks.stop(a.task_id);
  const snapshot = read();
  assert.equal(snapshot.filter((task) => task.task_id.startsWith('git-')).length, 20);
  assert.equal(snapshot.filter((task) => task.task_id.startsWith('plain-')).length, 20);
  assert.equal(snapshot.find((task) => task.task_id === a.task_id).status, 'stopping');
  assert.equal(snapshot.find((task) => task.task_id === b.task_id).status, 'running');
  assert.equal((await tasks.result('unknown', 0)).status, 'unknown');
  assert.equal((await tasks.result('other', 0)).status, 'completed');
  await assert.rejects(tasks.result('confirmed-exit', 0), /保留上限/);
  await assert.rejects(tasks.result('plain-0', 0), /保留上限/);
  release.resolve();
  await Promise.all([tasks.result(a.task_id, 1), tasks.result(b.task_id, 1)]);
});

test('a task that ends later is retained even if it was dispatched first', async () => {
  const slow = Promise.withResolvers();
  const { tasks, read, reload } = startStore('finish-order', {
    maxHistory: 1,
    async *runCodex(_runtime, _cwd, prompt) {
      yield { type: 'thread.started', thread_id: prompt };
      if (prompt === 'slow') await slow.promise;
      yield completed;
    },
  });
  const first = tasks.run('slow', alpha);
  const second = tasks.run('fast', beta);
  assert.equal((await tasks.result(second.task_id, 1)).status, 'completed');
  slow.resolve();
  assert.equal((await tasks.result(first.task_id, 1)).status, 'completed');
  assert.deepEqual(read().map((task) => task.task_id), [first.task_id]);
  await assert.rejects(tasks.result(second.task_id, 0), /保留上限/);
  assert.throws(() => tasks.run('resume', beta, 'fast'), /保留上限/);
  assert.equal((await reload().result(first.task_id, 0)).status, 'completed');
});

test('a failed snapshot write leaves prior history available', async () => {
  const release = Promise.withResolvers();
  const { tasks, read } = startStore('failed-snapshot', {
    maxHistory: 1,
    async *runCodex() {
      await release.promise;
      yield completed;
    },
  }, [row('prior', alpha, { workspace: inspectWorkspace(alpha) })]);
  const task = tasks.run('fixture', alpha);
  mkdirSync(join(fixture, 'failed-snapshot', 'tasks.json.pending'));
  release.resolve();
  assert.match((await tasks.result(task.task_id, 1)).error, /任务记录保存失败/);
  assert.equal((await tasks.result('prior', 0)).status, 'completed');
  assert.deepEqual(read().map((record) => record.task_id), ['prior', task.task_id]);
});

test('continuation uses the newest verified workspace and retains the legacy fallback', async () => {
  const source = join(alpha, 'src');
  mkdirSync(source);
  const alphaWorkspace = inspectWorkspace(alpha);
  const betaWorkspace = inspectWorkspace(beta);
  const thread = 'verified-thread';
  const legacyThread = 'legacy-thread';
  const { tasks, read } = startStore('session-lookup', {
    async *runCodex(_runtime, _cwd, prompt, threadId) {
      if (prompt === 'offline') throw new Error('offline');
      yield { type: 'thread.started', thread_id: threadId };
      yield completed;
    },
  }, [
    row('first-verified', alpha, { workspace: alphaWorkspace, thread_id: thread, thread_verified: true }),
    row('latest-verified', beta, { workspace: betaWorkspace, thread_id: thread, thread_verified: true }),
    row('unverified', alpha, { workspace: alphaWorkspace, thread_id: thread, thread_verified: false, status: 'failed' }),
    row('legacy', alpha, { thread_id: legacyThread }),
  ]);
  tasks.list();
  const resumed = tasks.run('resume', beta, thread);
  assert.equal((await tasks.result(resumed.task_id, 1)).thread_id, thread);
  assert.equal(read().find((task) => task.task_id === resumed.task_id).thread_verified, true);

  const offline = tasks.run('offline', alpha, legacyThread);
  assert.equal((await tasks.result(offline.task_id, 1)).status, 'failed');
  assert.equal(read().find((task) => task.task_id === offline.task_id).thread_verified, false);
  assert.throws(() => tasks.run('resume', source, legacyThread), /历史记录.*原目录/);
  const verified = tasks.run('resume', alpha, legacyThread);
  assert.equal((await tasks.result(verified.task_id, 1)).status, 'completed');
  const fromSubdirectory = tasks.run('resume', source, legacyThread);
  assert.equal(fromSubdirectory.cwd, alpha);
  assert.equal((await tasks.result(fromSubdirectory.task_id, 1)).status, 'completed');
});

test('timestamps reflect accepted dispatch and observed termination', async () => {
  const release = Promise.withResolvers();
  const originalStart = '2026-01-01T00:00:00.000Z';
  const { tasks, read } = startStore('timestamps', {
    async *runCodex() {
      await release.promise;
      yield completed;
    },
  }, [
    row('orphan', alpha, { status: 'running', workspace: inspectWorkspace(alpha), started_at: originalStart }),
    row('legacy', beta),
  ]);
  const dispatched = tasks.run('fixture', alpha, undefined, 'orphan');
  assert.equal(new Date(dispatched.started_at).toISOString(), dispatched.started_at);
  assert.equal(dispatched.finished_at, undefined);
  assert.equal(typeof dispatched.elapsed_seconds, 'number');
  assert.ok(dispatched.elapsed_seconds >= 0);
  const confirmed = await tasks.result('orphan', 0);
  assert.equal(confirmed.exit_confirmed, true);
  assert.equal(confirmed.started_at, originalStart);
  assert.equal(confirmed.finished_at, undefined);
  assert.deepEqual(tasks.list({ activeOnly: true }).tasks.map((task) => task.task_id), [dispatched.task_id]);
  const legacy = await tasks.result('legacy', 0);
  assert.equal(legacy.started_at, undefined);
  assert.equal(legacy.finished_at, undefined);

  release.resolve();
  const result = await tasks.result(dispatched.task_id, 1);
  assert.equal(result.started_at, dispatched.started_at);
  assert.equal(result.elapsed_seconds, undefined);
  assert.equal(new Date(result.finished_at).toISOString(), result.finished_at);
  const saved = read().find((task) => task.task_id === dispatched.task_id);
  assert.equal(saved.finished_at, result.finished_at);
  assert.equal(tasks.list().tasks[0].finished_at, result.finished_at);
});

test('list keeps a separate single-line preview for each dispatch and continuation', async () => {
  const thread = 'preview-thread';
  const received = [];
  const { tasks, reload } = startStore('prompt-preview', {
    async *runCodex(_runtime, _cwd, prompt, threadId) {
      received.push(prompt);
      yield { type: 'thread.started', thread_id: threadId ?? thread };
      yield completed;
    },
  }, [row('legacy', alpha)]);

  const exactPreview = '修复 CSV 乱码。'.padEnd(79, '文') + '📄';
  const initialPrompt = '\t' + exactPreview.replace(' CSV ', '\r\n  CSV\t') + '\n';
  const initial = tasks.run(initialPrompt, alpha);
  assert.equal(tasks.list({ activeOnly: true }).tasks[0].prompt_preview, exactPreview);
  assert.equal((await tasks.result(initial.task_id, 1)).thread_id, thread);

  const prefix = '给导出文件名加日期。'.padEnd(78, '字') + '📅';
  const followup = prefix + '其余要求只发给 Codex';
  const resumed = tasks.run(followup, alpha, thread);
  assert.equal((await tasks.result(resumed.task_id, 1)).status, 'completed');
  assert.deepEqual(received, [initialPrompt, followup]);
  assert.equal(JSON.stringify(tasks.list()).includes('其余要求只发给 Codex'), false);
  assert.equal(reload().panelDetail(resumed.task_id).prompt, followup);
  assert.deepEqual(reload().list().tasks.map((task) => [task.task_id, task.prompt_preview]), [
    [resumed.task_id, prefix + '…'], [initial.task_id, exactPreview], ['legacy', undefined],
  ]);
});

test('list prioritizes pending tasks and applies limits after filtering', async () => {
  const pending = Array.from({ length: 12 }, (_, index) => row(`pending-${index}`, alpha, { status: 'unknown' }));
  const error = '错'.repeat(201);
  const { tasks } = startStore('list-order', {}, [
    row('older-legacy', alpha),
    row('latest-finish', alpha, {
      finished_order: 3, error, status: 'failed', codex_summary: 'details', changed_files: ['example.txt'],
      commands: [{ command: 'fixture command', exit_code: 1 }],
    }),
    ...pending,
    row('confirmed-exit', alpha, { status: 'unknown', exit_confirmed: true, finished_order: 2 }),
    row('newer-legacy', alpha),
  ]);
  const all = tasks.list({ limit: 50 });
  assert.equal(all.total, 16);
  assert.deepEqual(all.tasks.map((task) => task.task_id), [
    ...pending.map((task) => task.task_id).reverse(), 'latest-finish', 'confirmed-exit', 'newer-legacy', 'older-legacy',
  ]);
  assert.equal(tasks.list().tasks.length, 10);
  const active = tasks.list({ activeOnly: true });
  assert.equal(active.total, 12);
  assert.equal(active.tasks.length, 12);
  const limited = tasks.list({ activeOnly: true, limit: 2 });
  assert.equal(limited.total, 12);
  assert.deepEqual(limited.tasks.map((task) => task.task_id), ['pending-11', 'pending-10']);
  const summary = all.tasks.find((task) => task.task_id === 'latest-finish');
  for (const key of ['runtime', 'codex_summary', 'changed_files', 'commands']) {
    assert.equal(Object.hasOwn(summary, key), false);
  }
  assert.equal(summary.error, '错'.repeat(199) + '…');
  assert.equal((await tasks.result('latest-finish', 0)).error, error);
});

test('list matches Git project identity and overlapping ordinary scopes', () => {
  const alphaChild = join(alpha, 'list-child');
  const betaChild = join(beta, 'list-child');
  const plain = join(fixture, 'plain-list');
  const plainChild = join(plain, 'child');
  const elsewhere = join(fixture, 'elsewhere');
  const unrelatedRepo = join(elsewhere, 'repo');
  for (const dir of [alphaChild, betaChild, plainChild, elsewhere]) mkdirSync(dir, { recursive: true });
  git(elsewhere, 'init', '--quiet', '--initial-branch=main', unrelatedRepo);
  const { tasks } = startStore('list-scope', {}, [
    row('alpha', alpha, { workspace: inspectWorkspace(alpha) }),
    row('beta', beta, { workspace: inspectWorkspace(beta) }),
    row('unrelated', unrelatedRepo, { workspace: inspectWorkspace(unrelatedRepo) }),
    row('legacy-alpha', alphaChild),
    row('legacy-beta', betaChild),
    row('known-ordinary', alphaChild, { workspace: { project: 'list-child', branch: null, worktree: null } }),
    row('ordinary-parent', plain),
    row('ordinary-child', plainChild),
    row('ordinary-sibling', `${plain}-other`),
  ]);
  const idsAt = (cwd) => tasks.list({ cwd }).tasks.map((task) => task.task_id);
  assert.deepEqual(idsAt(alphaChild), ['legacy-alpha', 'beta', 'alpha']);
  assert.deepEqual(idsAt(beta), ['legacy-beta', 'beta', 'alpha']);

  // Exercise the ordinary-directory fallback even when the checkout has an enclosing Git repository.
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  const path = process.env[pathKey];
  process.env[pathKey] = fixture;
  try {
    assert.deepEqual(idsAt(plainChild), ['ordinary-child', 'ordinary-parent']);
  } finally {
    if (path === undefined) delete process.env[pathKey];
    else process.env[pathKey] = path;
  }
});
