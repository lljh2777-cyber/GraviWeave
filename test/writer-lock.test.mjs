import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const server = fileURLToPath(new URL('../dist/server.js', import.meta.url));
const trash = fileURLToPath(new URL('../.agent-trash/', import.meta.url));
mkdirSync(trash, { recursive: true });

function fixture() {
  const cwd = mkdtempSync(join(trash, 'mcp-writer-'));
  copyFileSync(new URL('./fixtures/lock-codex.mjs', import.meta.url), join(cwd, 'exec'));
  // Node 22.0 also needs an explicit module type for the extensionless fixture.
  writeFileSync(join(cwd, 'package.json'), '{"type":"module"}');
  const data = join(cwd, 'data'), project = join(cwd, 'project');
  mkdirSync(data);
  execFileSync('git', ['init', '-q', '-b', 'main', project], { windowsHide: true });
  return { cwd, data, project };
}

function session(t, cwd, data) {
  const client = new Client({ name: 'writer-test', version: '1' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [server], cwd,
    env: { PLUGIN_DATA: data, GRAVIWEAVE_CODEX_PATH: process.execPath }, stderr: 'pipe' });
  let errors = '';
  transport.stderr.setEncoding('utf8').on('data', (chunk) => { errors += chunk; });
  t.after(() => client.close());
  return { client, transport, errors: () => errors, connect: () => client.connect(transport),
    async call(name, args = {}) {
      const result = await client.callTool({ name, arguments: args });
      assert.ok(!result.isError, result.content[0]?.text);
      return result.structuredContent;
    } };
}

const index = (data) => JSON.parse(readFileSync(join(data, 'tasks.json'), 'utf8'));

async function startTask(owner, data, project) {
  const { task_id } = await owner.call('codex_run', { prompt: 'hold', cwd: project });
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const { task } = await owner.call('panel_task_detail', { task_id });
    assert.equal(task.status, 'running', task.error);
    if (task.commands.length && task.thread_id) {
      const row = index(data).find((record) => record.task_id === task_id);
      assert.ok(row.detail_slot, owner.errors());
      return row;
    }
    await delay(25);
  }
  assert.fail('fixture did not persist its command');
}

test('simultaneous MCP starts through a directory alias elect one writer, independent directories work', async (t) => {
  const { cwd, data } = fixture();
  const alias = join(cwd, 'alias');
  symlinkSync(data, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const sessions = [session(t, cwd, data), session(t, cwd, alias)];
  const starts = await Promise.allSettled(sessions.map((s) => s.connect()));
  assert.equal(starts.filter((s) => s.status === 'fulfilled').length, 1);
  const i = starts.findIndex((s) => s.status === 'fulfilled');
  assert.match(sessions[1 - i].errors(), /另一个 GraviWeave 服务正在使用此数据目录/);
  assert.equal((await sessions[i].call('panel_state')).data_dir, realpathSync.native(data));

  const other = session(t, cwd, join(cwd, 'independent'));
  await other.connect();
  assert.notEqual(other.transport.pid, sessions[i].transport.pid);
});

test('a rejected writer preserves live tasks, projects and spilled results; shutdown drains the last task', async (t) => {
  const { cwd, data, project } = fixture();
  const owner = session(t, cwd, data);
  await owner.connect();
  await owner.call('panel_projects', { action: 'add', cwd: project });
  const task = await startTask(owner, data, project);
  const files = ['tasks.json', 'projects.json', join('task-results', task.detail_slot + '.json')];
  const snapshot = () => files.map((name) => readFileSync(join(data, name)));
  const before = snapshot();

  const contender = spawnSync(process.execPath, [server], { cwd, env: { ...process.env, PLUGIN_DATA: data },
    input: '', encoding: 'utf8', windowsHide: true, timeout: 10000 });
  assert.equal(contender.status, 1, contender.error?.message);
  assert.equal(contender.stdout, '');
  assert.match(contender.stderr, /另一个 GraviWeave 服务正在使用此数据目录/);
  assert.deepEqual(snapshot(), before);
  assert.equal((await owner.call('codex_result', { task_id: task.task_id })).status, 'running');
  writeFileSync(join(project, task.thread_id + '.finish'), '');
  assert.equal((await owner.call('codex_result', { task_id: task.task_id, wait_seconds: 5 })).status, 'completed');

  const pending = await startTask(owner, data, project);
  await owner.client.close();
  const next = session(t, cwd, data);
  await next.connect();
  assert.equal((await next.call('panel_task_detail', { task_id: task.task_id })).task.commands[0].command.length, 70000);
  const cancelled = await next.call('codex_result', { task_id: pending.task_id });
  assert.equal(cancelled.status, 'cancelled');
  assert.ok(cancelled.finished_at);
  assert.equal((await next.call('panel_state')).worktrees[0].occupied_by, null);
});

test('a new MCP writer recovers a crashed owner while retaining unknown worktree occupation', async (t) => {
  const { cwd, data, project } = fixture();
  const owner = session(t, cwd, data);
  await owner.connect();
  const task = await startTask(owner, data, project);
  const stopped = new Promise((resolve) => { owner.client.onclose = resolve; });
  process.kill(owner.transport.pid, 'SIGKILL');
  await stopped;
  writeFileSync(join(project, task.thread_id + '.finish'), '');

  const next = session(t, cwd, data);
  await next.connect();
  const recovered = await next.call('panel_task_detail', { task_id: task.task_id });
  assert.equal(recovered.task.status, 'unknown');
  assert.equal(recovered.task.commands[0].command.length, 70000);
  assert.equal(index(data)[0].status, 'unknown');
  assert.equal((await next.call('panel_state')).worktrees[0].occupied_by.task_id, task.task_id);
  const blocked = await next.call('codex_run', { prompt: 'blocked', cwd: project });
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.task_id, task.task_id);
});
