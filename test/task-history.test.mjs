import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { TaskHistory } from '../dist/task-history.js';
import { Tasks } from '../dist/tasks.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const trash = join(root, '.agent-trash');
mkdirSync(trash, { recursive: true });

test('large inline history and streamed results keep their full panel and bounded model views after restart', async () => {
  const data = mkdtempSync(join(trash, 'large-results-'));
  const file = join(data, 'tasks.json');
  const command = '核对📄'.repeat(8000);
  const tail = 'a'.repeat(4092) + '文';
  const summary = '完成\n'.repeat(11000);
  const error = '失败\n'.repeat(12000);
  const runtime = { executable: 'fixture', model: null };
  writeFileSync(file, JSON.stringify([{ task_id: 'legacy', cwd: root, runtime, status: 'completed',
    progress: '', codex_summary: summary, commands: [], changed_files: [] }]));
  const tasks = new Tasks(data, { getCodexRuntime: () => runtime,
    async *runCodex(_runtime, _cwd, prompt) {
      if (prompt === 'fail') { yield { type: 'turn.failed', error: { message: error } }; return; }
      yield { type: 'item.completed', item: { id: '1', type: 'command_execution', command, status: 'completed',
        exit_code: 7, aggregated_output: 'discard 📄' + tail } };
      yield { type: 'item.completed', item: { type: 'file_change', status: 'completed', changes: [{ path: '测试.txt' }] } };
      yield { type: 'item.completed', item: { type: 'agent_message', text: summary } };
      yield { type: 'turn.completed' };
    },
  });
  assert.equal(tasks.panelDetail('legacy').codex_summary, summary);
  const done = tasks.run('succeed', root).task_id;
  await tasks.result(done, 2);
  const failed = tasks.run('fail', root).task_id;
  await tasks.result(failed, 2);

  const index = readFileSync(file);
  assert.ok(index.length < 12 * 1024);
  const rows = JSON.parse(index);
  assert.equal(new Set(rows.map((row) => row.detail_slot)).size, 3);
  for (const row of rows) {
    assert.ok(Number.isInteger(row.detail_slot));
    for (const key of ['codex_summary', 'commands', 'changed_files', 'full_error']) assert.ok(!Object.hasOwn(row, key));
  }
  const restored = new Tasks(data);
  assert.equal(restored.panelDetail('legacy').codex_summary, summary);
  assert.equal(restored.panelDetail(done).codex_summary, summary);
  assert.deepEqual(restored.panelDetail(done).commands, [
    { command, exit_code: 7, output_tail: tail, output_truncated: true },
  ]);
  assert.deepEqual(restored.panelDetail(done).changed_files, ['测试.txt']);
  assert.equal(restored.panelDetail(failed).error, error.trim());
  const model = await restored.result(done, 0);
  assert.deepEqual(model.commands, [{ command: command.slice(0, 500), exit_code: 7 }]);
  assert.equal(model.codex_summary, summary.slice(0, 6000));
  assert.equal((await restored.result(failed, 0)).error, error.trim().slice(0, 1600));

  const slot = rows.find((row) => row.task_id === done).detail_slot;
  writeFileSync(join(data, 'task-results', slot + '.json'), JSON.stringify({ task_id: 'different' }));
  assert.equal(restored.list().total, 3);
  assert.throws(() => restored.panelDetail(done), /任务 ID 不匹配/);
  assert.equal(restored.panelDetail(failed).error, error.trim());
});

test('only the newest 32 KiB of failed command tails are kept per task, including failures without exit codes', async () => {
  const data = mkdtempSync(join(trash, 'failure-tails-'));
  const command = (id, status, exit_code, aggregated_output) => ({
    type: 'item.completed', item: { type: 'command_execution', id, command: id, status, exit_code, aggregated_output },
  });
  const tasks = new Tasks(data, {
    getCodexRuntime: () => ({ executable: 'fixture', model: null }),
    async *runCodex() {
      yield command('old', 'failed', 1, 'expired');
      yield command('partial', 'failed', undefined, '前缀问题');
      for (let i = 0; i < 7; i++) yield command('test' + i, 'failed', i + 1, 'x'.repeat(4096));
      yield command('latest', 'failed', 1, 'y'.repeat(4090));
      yield command('unavailable', 'failed', 7, '');
      yield command('unknown', 'completed', undefined, 'no exit code');
      yield command('retry', 'completed', 0, 'succeeded');
      yield { type: 'turn.completed' };
    },
  });
  const { task_id } = tasks.run('check', root);
  const result = await tasks.result(task_id, 2);
  assert.equal(result.status, 'completed');
  const restored = new Tasks(data);
  const { commands } = restored.panelDetail(task_id);
  assert.deepEqual(commands[0], { command: 'old', exit_code: 1, output_truncated: true });
  assert.deepEqual(commands[1], { command: 'partial', exit_code: null, output_tail: '问题', output_truncated: true });
  assert.deepEqual(commands[8], { command: 'test6', exit_code: 7, output_tail: 'x'.repeat(4096) });
  assert.equal(commands[9].output_tail, 'y'.repeat(4090));
  assert.deepEqual(commands.slice(10), [
    { command: 'unavailable', exit_code: 7 }, { command: 'unknown', exit_code: null }, { command: 'retry', exit_code: 0 },
  ]);
  assert.equal(commands.reduce((n, entry) => n + Buffer.byteLength(entry.output_tail ?? ''), 0), 32 * 1024);
  const visible = commands.map(({ command, exit_code }) => ({ command, exit_code }));
  assert.deepEqual(result.commands, visible);
  assert.deepEqual(restored.stop(task_id).commands, visible);
  assert.ok(!Object.hasOwn(restored.list().tasks[0], 'commands'));
});

test('the UTF-8 boundary, failed index commits and retired detail files preserve the published result', () => {
  const data = mkdtempSync(join(trash, 'result-commit-'));
  const history = new TaskHistory(data);
  const row = { task_id: 'task', codex_summary: '文'.repeat(21000), changed_files: [], commands: [] };
  row.codex_summary += 'x'.repeat(64 * 1024 - Buffer.byteLength(JSON.stringify(row)));
  const readIndex = () => JSON.parse(readFileSync(join(data, 'tasks.json'), 'utf8'))[0];
  history.write([row]);
  assert.equal(readIndex().codex_summary, row.codex_summary);
  row.codex_summary += 'x';
  history.write([row], row);
  const original = readIndex();
  const firstText = row.codex_summary;
  assert.equal(history.details(original).codex_summary, firstText);

  row.codex_summary += ' more';
  // Index encoding fails after the changed side file has been written.
  assert.throws(() => history.write([row, { task_id: 'invalid', metadata: 1n }], row), /BigInt/);
  const reopened = new TaskHistory(data);
  assert.equal(reopened.details(reopened.read()[0]).codex_summary, firstText);
  history.write([row]);
  assert.notEqual(readIndex().detail_slot, original.detail_slot);
  assert.equal(history.details(readIndex()).codex_summary, row.codex_summary);

  const replacement = { ...row, task_id: 'replacement' };
  history.write([replacement]);
  assert.equal(readIndex().detail_slot, original.detail_slot);
  assert.equal(history.details(readIndex()).task_id, replacement.task_id);
  assert.equal(readdirSync(join(data, 'task-results')).length, 2);
});
