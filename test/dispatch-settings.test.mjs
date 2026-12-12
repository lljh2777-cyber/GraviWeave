import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { getCodexRuntime } from '../dist/codex.js';
import { Tasks } from '../dist/tasks.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const standard = { reasoning_effort: 'medium', speed: 'standard' };
const trash = join(root, '.agent-trash');
mkdirSync(trash, { recursive: true });

test('App Server dispatch preserves command and file events and rejects unavailable Fast', async () => {
  const dir = mkdtempSync(join(trash, 'dispatch-protocol-'));
  copyFileSync(new URL('./fixtures/dispatch-app-server.mjs', import.meta.url), join(dir, 'app-server'));
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  mkdirSync(join(dir, 'data'));
  const tasks = new Tasks(join(dir, 'data'), {
    getCodexRuntime: () => ({ executable: process.execPath, model: 'plugin-model' }),
  });
  const first = tasks.run('run', dir, undefined, undefined, standard);
  const result = await tasks.result(first.task_id, 5);
  assert.equal(result.status, 'completed', result.error);
  assert.deepEqual(result.commands, [{ command: 'check', exit_code: 7 }]);
  assert.deepEqual(tasks.panelDetail(first.task_id).commands, [
    { command: 'check', exit_code: 7, output_tail: 'check failed\n' },
  ]);
  assert.deepEqual(result.changed_files, ['one.txt']);
  assert.equal(result.codex_summary, 'done');
  assert.deepEqual(result.requested_settings, standard);
  const fast = tasks.run('fast', dir, undefined, undefined, { speed: 'fast' });
  const rejected = await tasks.result(fast.task_id, 5);
  assert.equal(rejected.status, 'failed');
  assert.match(rejected.error, /plugin-model.*Fast/);
  assert.equal(tasks.occupation(dir), null);
});

// A real Codex CLI reads its own config and session history. Only the Responses
// endpoint is simulated, so assertions observe the outgoing model request.
function localProvider() {
  const requests = new Map();
  const pending = new Map();
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/responses') {
      res.writeHead(404); res.end(); return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const input = body.input.filter((item) => item.role === 'user').at(-1);
    const label = input.content.findLast((item) => item.type === 'input_text').text;
    requests.set(label, [body.model, body.reasoning?.effort, body.service_tier]);
    const msg = { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'fixture complete', annotations: [] }] };
    const response = { id: 'resp_' + randomUUID(), object: 'response', status: 'completed', model: body.model,
      output: [msg], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } };
    res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
    res.flushHeaders();
    const finish = () => res.end([
      { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
      { type: 'response.output_item.done', output_index: 0, item: msg },
      { type: 'response.completed', response },
    ].map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
    if (['A', 'B', 'stop'].includes(label)) pending.set(label, finish);
    else finish();
  });
  return { server, requests, pending };
}

test('MCP dispatches isolate the actual Codex requests across worktrees and resumed turns', { timeout: 100000 }, async (t) => {
  let executable;
  try { executable = getCodexRuntime().executable; } catch { return t.skip('local Codex CLI required'); }
  const version = /\b(\d+)\.(\d+)\./.exec(execFileSync(executable, ['--version'], { encoding: 'utf8' }));
  if (!version || (+version[1] === 0 && +version[2] < 151)) return t.skip('requires CLI with per-turn service tier support');
  const dir = mkdtempSync(join(trash, 'dispatch-'));
  const project = join(dir, 'repo'), other = join(dir, 'other'), home = join(dir, 'codex'), data = join(dir, 'data');
  mkdirSync(home);
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe', windowsHide: true });
  git('init', '-q', '-b', 'main', project);
  git('-C', project, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'baseline');
  git('-C', project, 'worktree', 'add', '-qb', 'other', other);
  const config = join(home, 'config.toml');
  // Supply the two test models even when a newer CLI ships a different catalog.
  const catalog = JSON.parse(execFileSync(executable, ['debug', 'models', '--bundled'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }));
  const template = catalog.models.find((model) => model.slug === 'gpt-6.2-astra') ?? catalog.models[0];
  const catalogPath = join(home, 'models.json');
  writeFileSync(catalogPath, JSON.stringify({ models: ['gpt-6.2-astra', 'gpt-6.2-sol'].map((slug) => ({
    ...template, slug, default_reasoning_level: 'low',
    supported_reasoning_levels: ['low', 'medium', 'high', 'max'].map((effort) => ({ effort, description: effort })),
    service_tiers: [{ id: 'priority', name: 'Fast', description: 'test' }], additional_speed_tiers: ['fast'],
  })) }));
  const { server, requests, pending } = localProvider();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const initial = [
    'model_catalog_json = ' + JSON.stringify(catalogPath),
    'model_provider = "fixture"', 'model = "gpt-6.2-astra"', 'model_reasoning_effort = "max"', 'service_tier = "priority"',
    'sandbox_mode = "workspace-write"', ...(process.platform === 'win32' ? ['[windows]', 'sandbox = "elevated"'] : []),
    '[model_providers.fixture]', 'name = "Local test"', 'base_url = "http://127.0.0.1:' + server.address().port + '/v1"',
    'wire_api = "responses"', 'supports_websockets = false', 'request_max_retries = 0', 'stream_max_retries = 0', '',
  ].join('\n');
  writeFileSync(config, initial);
  const client = new Client({ name: 'dispatch-test', version: '1' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(root, 'dist/server.js')], cwd: dir,
    env: { PLUGIN_DATA: data, CODEX_HOME: home, GRAVIWEAVE_CODEX_PATH: executable }, stderr: 'pipe' });
  t.after(async () => {
    for (const finish of pending.values()) finish();
    await client.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  await client.connect(transport);
  async function call(name, args) {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, result.content[0]?.text);
    return result.structuredContent;
  }
  const run = (prompt, cwd, settings = {}) => call('codex_run', { prompt, cwd, ...settings });
  const result = (task, wait = 10) => call('codex_result', { task_id: task.task_id, wait_seconds: wait });
  async function atProvider(label, task) {
    const deadline = Date.now() + 15000;
    while (!pending.has(label)) {
      const current = await result(task, 0);
      assert.equal(current.status, 'running', current.error);
      assert.ok(Date.now() < deadline, 'waiting for request ' + label);
      await delay(50);
    }
  }
  const tool = (await client.listTools()).tools.find((item) => item.name === 'codex_run');
  assert.deepEqual(tool.inputSchema.required, ['prompt', 'cwd']);
  assert.deepEqual(tool.inputSchema.properties.speed.enum, ['fast', 'standard']);
  const [a, b] = await Promise.all([run('A', project, standard), run('B', other)]);
  await Promise.all([atProvider('A', a), atProvider('B', b)]);
  assert.deepEqual(requests.get('A'), ['gpt-6.2-astra', 'medium', undefined]);
  assert.deepEqual(requests.get('B'), ['gpt-6.2-astra', 'max', 'priority']);
  for (const label of ['A', 'B']) { pending.get(label)(); pending.delete(label); }
  const [first, second] = await Promise.all([result(a), result(b)]);
  for (const task of [first, second]) {
    assert.equal(task.status, 'completed', task.error);
    assert.equal(task.codex_summary, 'fixture complete');
  }
  assert.deepEqual(first.requested_settings, standard);
  assert.deepEqual(second.requested_settings, {});
  async function resume(label, cwd, id, settings, expected) {
    const task = await result(await run(label, cwd, { thread_id: id, ...settings }));
    assert.equal(task.status, 'completed', task.error);
    assert.equal(task.thread_id, id);
    assert.deepEqual(task.requested_settings, settings);
    assert.deepEqual(requests.get(label), expected);
  }
  const defaults = ['gpt-6.2-astra', 'max', 'priority'];
  await resume('default again', project, first.thread_id, {}, defaults);
  const custom = { model: 'gpt-6.2-sol', reasoning_effort: 'high', speed: 'fast' };
  await resume('change all', project, first.thread_id, custom, ['gpt-6.2-sol', 'high', 'priority']);
  await resume('reset all', project, first.thread_id, {}, defaults);
  await resume('existing exec thread', other, second.thread_id, standard, ['gpt-6.2-astra', 'medium', undefined]);
  const invalid = await result(await run('invalid', project, { reasoning_effort: 'not-a-level' }));
  assert.equal(invalid.status, 'failed');
  assert.match(invalid.error, /not-a-level.*medium/);
  assert.equal(requests.has('invalid'), false);
  const absent = await result(await run('absent', project, { model: 'not-a-fixture-model' }));
  assert.equal(absent.status, 'failed');
  assert.match(absent.error, /not-a-fixture-model/);
  assert.equal(requests.has('absent'), false);
  const stop = await run('stop', project, standard);
  await atProvider('stop', stop);
  await call('codex_stop', { task_id: stop.task_id });
  assert.equal((await result(stop)).status, 'cancelled');
  pending.delete('stop');
  const detail = await call('panel_task_detail', { task_id: a.task_id });
  assert.deepEqual(detail.task.requested_settings, standard);
  assert.equal(readFileSync(config, 'utf8'), initial);
  // Simulate a later user change only in the fixture home. Resume must pick up
  // the new defaults rather than replaying either the prior turn or a cached snapshot.
  const changed = initial.replace('model = "gpt-6.2-astra"', 'model = "gpt-6.2-sol"')
    .replace('model_reasoning_effort = "max"', 'model_reasoning_effort = "high"').replace('service_tier = "priority"', 'service_tier = "default"');
  writeFileSync(config, changed);
  await resume('new workspace defaults', project, first.thread_id, {}, ['gpt-6.2-sol', 'high', undefined]);
  assert.equal(readFileSync(config, 'utf8'), changed);
  await client.close();
  assert.deepEqual(new Tasks(data).panelDetail(a.task_id).requested_settings, standard);
});
