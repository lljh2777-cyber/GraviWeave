import assert from 'node:assert/strict';
import { closeSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Panel } from '../dist/panel.js';
import { Tasks } from '../dist/tasks.js';
import { inspectWorkspace, projectDirectory, readWorkingChanges } from '../dist/workspaces.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const trash = join(root, '.agent-trash');
mkdirSync(trash, { recursive: true });
const dataDir = mkdtempSync(join(trash, 'panel-test-'));

function stringEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') env[key] = value;
  }
  env.PLUGIN_DATA = dataDir;
  return env;
}

test('panel resource and MCP App tools expose expected metadata and probe state', async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['dist/server.js'],
    cwd: root,
    env: stringEnv(),
    stderr: 'pipe',
  });
  const client = new Client({ name: 'graviweave-panel-test', version: '1' }, {
    capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
  });

  try {
    await client.connect(transport);

    const { tools } = await client.listTools();
    const entrypoint = tools.find((tool) => tool.name === 'graviweave_panel');
    assert.ok(entrypoint, 'graviweave_panel should be registered');
    assert.equal(entrypoint._meta?.ui?.resourceUri, 'ui://graviweave/panel.html');
    assert.deepEqual(entrypoint._meta?.['com.google.antigravity/ui']?.entrypoints, [
      { type: 'aux_pane', title: 'GraviWeave' },
      { type: 'global', title: 'GraviWeave' },
    ]);

    for (const name of ['panel_state', 'panel_task_detail', 'panel_file_diff', 'panel_projects', 'panel_confirm_exit', 'panel_create_worktree']) {
      assert.deepEqual(tools.find((tool) => tool.name === name)?._meta?.ui?.visibility, ['app']);
    }
    assert.equal(tools.filter((tool) => tool.name.startsWith('codex_') && !tool._meta?.ui?.visibility).length, 4);

    const { resources } = await client.listResources();
    const htmlResource = resources.find((resource) => resource.uri === 'ui://graviweave/panel.html');
    assert.ok(htmlResource, 'ui://graviweave/panel.html should be listed');
    assert.equal(htmlResource.mimeType, 'text/html;profile=mcp-app');

    const read = await client.readResource({ uri: 'ui://graviweave/panel.html' });
    assert.equal(read.contents.length, 1);
    const content = read.contents[0];
    assert.equal(content.mimeType, 'text/html;profile=mcp-app');
    assert.ok(typeof content.text === 'string' && content.text.length > 0);
    assert.ok(Buffer.byteLength(content.text, 'utf8') < 10 * 1024 * 1024);
    assert.match(content.text, /<script type="module">/);
    assert.match(content.text, /GraviWeave/);

    const entryResult = await client.callTool({ name: 'graviweave_panel', arguments: {} });
    assert.equal(entryResult.isError, undefined);
    assert.equal(entryResult.structuredContent, undefined);
    assert.match(entryResult.content[0].text, /任务控制台/);

    const refreshResult = await client.callTool({ name: 'panel_state', arguments: {} });
    assert.equal(refreshResult.isError, undefined);
    const refreshState = refreshResult.structuredContent;
    const second = (await client.callTool({ name: 'panel_state', arguments: {} })).structuredContent;
    assert.equal(typeof refreshState.pid, 'number');
    assert.equal(typeof refreshState.instance_id, 'string');
    assert.equal(refreshState.pid, second.pid);
    assert.equal(refreshState.instance_id, second.instance_id);
    assert.equal(refreshState.data_dir, dataDir);
    assert.deepEqual(refreshState.tasks, []);
    assert.equal(refreshState.total, 0);
    const added = (await client.callTool({ name: 'panel_projects', arguments: { action: 'add', cwd: root } })).structuredContent;
    const defaultState = (await client.callTool({ name: 'panel_state', arguments: {} })).structuredContent;
    assert.equal(defaultState.selected_project, added.project_id);
    for (const project_id of ['none', 'removed-project']) {
      const choices = (await client.callTool({ name: 'panel_state', arguments: { project_id } })).structuredContent;
      assert.deepEqual(choices.projects, defaultState.projects);
      assert.equal(choices.selected_project, null);
      assert.deepEqual(choices.worktrees, []);
      assert.deepEqual(choices.tasks, []);
    }
    const overview = (await client.callTool({ name: 'panel_state', arguments: { project_id: added.project_id } })).structuredContent;
    assert.equal(overview.projects.length, 1);
    assert.ok(overview.worktrees.length >= 1);
    assert.equal(overview.has_live_tasks, false);
    assert.equal(overview.can_create_worktree, true);
    assert.equal(overview.worktree_options, undefined);
    const options = await client.callTool({ name: 'panel_state', arguments: { project_id: added.project_id, include_branches: true } });
    assert.ok(options.structuredContent.worktree_options.branches.length);
    assert.equal((await client.callTool({ name: 'panel_projects', arguments: { action: 'remove', project_id: added.project_id } })).isError, undefined);
  } finally {
    await client.close();
  }
});

test('a plain MCP client cannot list or call the worktree creation tool', async () => {
  const client = new Client({ name: 'plain-test', version: '1' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ['dist/server.js'], cwd: root, env: stringEnv(), stderr: 'pipe',
    }));
    assert.ok(!(await client.listTools()).tools.some((tool) => tool.name === 'panel_create_worktree'));
    const result = await client.callTool({ name: 'panel_create_worktree', arguments: {} });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /not found/i);
  } finally {
    await client.close();
  }
});

test('project identity, worktree occupation, exit confirmation and Git status survive view changes', async () => {
  const fixture = projectDirectory(mkdtempSync(join(trash, 'panel-state-')));
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  const repo = join(fixture, 'repo');
  const second = join(fixture, 'other', 'repo');
  const sibling = join(fixture, 'feature');
  for (const cwd of [repo, second]) {
    mkdirSync(cwd, { recursive: true });
    git(cwd, 'init', '-q', '-b', 'main');
    writeFileSync(join(cwd, 'old.txt'), 'tracked');
    git(cwd, 'add', 'old.txt');
    git(cwd, '-c', 'user.email=test@example.invalid', '-c', 'user.name=test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'seed');
  }
  git(repo, 'worktree', 'add', '-qb', 'feature', sibling);
  git(sibling, 'mv', 'old.txt', '新 file.txt');
  mkdirSync(join(sibling, 'new'));
  writeFileSync(join(sibling, 'new', 'item.txt'), 'manual change');
  const data = join(fixture, 'data');
  mkdirSync(data);
  const old = { task_id: 'old', status: 'running', cwd: sibling, workspace: inspectWorkspace(sibling),
    progress: '', changed_files: ['old.txt'], commands: [{ command: 'check', exit_code: null }], runtime: { executable: 'fixture', model: null } };
  const many = Array.from({ length: 25 }, (_, i) => ({ ...old, task_id: 'dir-' + i, status: 'completed',
    cwd: join(fixture, 'plain-' + i), workspace: undefined }));
  const legacy = { ...old, task_id: 'legacy', cwd: join(sibling, 'new'), workspace: undefined, changed_files: ['item.txt'] };
  writeFileSync(join(data, 'tasks.json'), JSON.stringify([old, legacy, ...many]));
  const release = Promise.withResolvers();
  const tasks = new Tasks(data, {
    getCodexRuntime: () => old.runtime,
    async *runCodex() { await release.promise; yield { type: 'turn.completed' }; },
  });
  const meta = { dataDirectory: data, instanceId: 'id', startedAt: new Date().toISOString() };
  const panel = new Panel(tasks, meta);
  const firstId = panel.editProject({ action: 'add', cwd: repo }).project_id;
  assert.equal(panel.editProject({ action: 'add', cwd: sibling }).project_id, firstId);
  const secondId = panel.editProject({ action: 'add', cwd: second }).project_id;
  assert.notEqual(firstId, secondId);
  const otherTask = tasks.run('working', second);
  assert.equal(tasks.run('overlap', sibling).blocked, true);
  const state = await panel.state({ projectId: firstId, limit: 1 });
  assert.equal(state.projects.length, 27);
  assert.equal(state.total, 2);
  assert.equal(state.tasks.length, 1);
  assert.equal(state.projects.find((p) => p.id === firstId).unknown, 2);
  assert.equal(state.projects.find((p) => p.id === secondId).live, 1);
  assert.equal(state.has_live_tasks, true);
  const feature = state.worktrees.find((tree) => tree.branch === 'feature');
  assert.equal(feature.dirty_files, 2);
  assert.deepEqual(feature.occupied_by, { task_id: 'old', status: 'unknown' });
  assert.equal(state.worktrees.find((tree) => tree.branch === 'main').occupied_by, null);
  const detail = await panel.detail('old');
  assert.equal(detail.event_files[0].uri, null);
  assert.equal(detail.current.files.find((f) => f.original_path === 'old.txt').path, '新 file.txt');
  assert.equal(detail.current.files.find((f) => f.path === 'new/item.txt').status, '??');
  assert.equal(detail.task.commands[0].exit_code, null);
  assert.equal((await panel.fileDiff('old', '新 file.txt')).kind, 'diff');
  assert.equal((await panel.fileDiff('old', 'new/item.txt')).kind, 'preview');
  await assert.rejects(panel.fileDiff('old', '../outside'), /改动列表/);
  await assert.rejects(panel.fileDiff('old', '.git'), /改动列表/);
  const legacyDetail = await panel.detail('legacy');
  assert.equal(legacyDetail.task.branch, null);
  assert.equal(legacyDetail.current.branch, 'feature');
  assert.match(legacyDetail.warning, /旧任务/);
  assert.ok(legacyDetail.event_files[0].uri);
  assert.equal((await readWorkingChanges(repo)).length, 0);
  assert.throws(() => tasks.confirmExited('old', second), /重叠/);
  assert.throws(() => tasks.confirmExited(otherTask.task_id, second), /unknown/);
  assert.equal(tasks.confirmExited('old', sibling).exit_confirmed, true);
  assert.equal(tasks.confirmExited('old', sibling).status, 'unknown');
  assert.equal(tasks.occupation(sibling).task_id, 'legacy');
  assert.equal(tasks.confirmExited('legacy', sibling).exit_confirmed, true);
  assert.equal(tasks.occupation(sibling), null);
  panel.editProject({ action: 'remove', project_id: firstId });
  assert.equal((await panel.state({ projectId: firstId })).projects.find((p) => p.id === firstId).registered, false);
  release.resolve();
  await tasks.result(otherTask.task_id, 2);
  const restored = new Tasks(data);
  assert.equal(restored.occupation(sibling), null);
  assert.equal(JSON.parse(readFileSync(join(data, 'projects.json'), 'utf8')).length, 1);
  // A worktree's .git file can carry the hidden attribute on Windows.
  const marker = openSync(join(sibling, '.git'), 'r+');
  try {
    ftruncateSync(marker, 0);
    writeFileSync(marker, 'gitdir: ' + join(second, '.git') + '\n');
  } finally {
    closeSync(marker);
  }
  writeFileSync(join(sibling, 'old.txt'), 'file in a different repository');
  const replaced = await panel.detail('old');
  assert.equal(replaced.current, null);
  await assert.rejects(panel.fileDiff('old', 'old.txt'), /其他工作区/);
  assert.equal(replaced.event_files[0].uri, null);
  const replacedTree = (await panel.state({ projectId: firstId })).worktrees.find((tree) => tree.path === sibling);
  assert.ok(replacedTree.unavailable);
  assert.equal(replacedTree.dirty_files, null);
});

test('new panel details keep full results while the existing Codex tools keep bounded replies', async () => {
  const data = mkdtempSync(join(trash, 'panel-results-'));
  const command = 'a'.repeat(700), summary = 'b'.repeat(6800), reason = 'c'.repeat(2100);
  const tasks = new Tasks(data, {
    getCodexRuntime: () => ({ executable: 'fixture', model: null }),
    async *runCodex(_runtime, _cwd, prompt) {
      if (prompt === 'failure') {
        yield { type: 'turn.failed', error: { message: reason } };
      } else {
        yield { type: 'item.completed', item: { id: 'check', type: 'command_execution', command, exit_code: 7 } };
        yield { type: 'item.completed', item: { id: 'reply', type: 'agent_message', text: summary } };
        yield { type: 'turn.completed' };
      }
    },
  });
  const longPrompt = '第一行：修复主题学习入口\n第二行：' + '详细约束与检查项。'.repeat(12);
  const done = tasks.run(longPrompt, root).task_id;
  const model = await tasks.result(done, 2);
  assert.equal(model.codex_summary.length, 6000);
  assert.equal(model.commands[0].command.length, 500);
  assert.equal(model.prompt, undefined);
  const failed = tasks.run('failure', root).task_id;
  assert.equal((await tasks.result(failed, 2)).error.length, 1600);
  const restored = new Tasks(data);
  assert.equal(restored.panelDetail(done).prompt, longPrompt);
  assert.equal(restored.panelDetail(done).codex_summary, summary);
  assert.deepEqual(restored.panelDetail(done).commands, [{ command, exit_code: 7 }]);
  assert.equal(restored.panelDetail(failed).error, reason);
});
