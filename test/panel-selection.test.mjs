import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

// Small DOM fixture for the panel's navigation and asynchronous tool calls.
class Element {
  children = [];
  attributes = {};
  dataset = {};
  classList = { add() {}, remove() {} };
  value = '';
  constructor(id, document) { this.id = id; this.document = document; }
  click() { this.onclick({ currentTarget: this, target: this }); }
  focus() { this.document.activeElement = this; }
  get isConnected() { return this.document.getElementById(this.id) === this; }
  setAttribute(name, value) { this.attributes[name] = value; }
  addEventListener(event, callback) { this['on' + event] = callback; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  scrollIntoView() {}
  find(matches) {
    if (matches(this)) return this;
    for (const child of this.children) {
      const found = child.find(matches);
      if (found) return found;
    }
  }
}

async function loadPanel(callServerTool, schedule = () => assert.fail('an idle panel must not poll')) {
  const html = readFileSync(new URL('../ui/panel.html', import.meta.url), 'utf8');
  const script = readFileSync(new URL('../ui/panel.js', import.meta.url), 'utf8');
  const document = { visibilityState: 'visible', addEventListener() {} };
  const elements = new Map(Array.from(html.matchAll(/\bid="([^"]+)"/g), ([, id]) => [id, new Element(id, document)]));
  const byId = (id) => {
    if (elements.has(id)) return elements.get(id);
    for (const element of elements.values()) {
      const found = element.find((node) => node.id === id);
      if (found) return found;
    }
  };
  document.getElementById = byId;
  document.createElement = () => new Element('', document);
  const window = { matchMedia: () => ({ matches: true }), addEventListener() {}, scrollY: 0,
    scrollTo(x, y) { this.scrollY = y; } };
  class App {
    connect() {}
    getHostContext() {}
    getHostCapabilities() { return { serverTools: {} }; }
    callServerTool = callServerTool;
  }
  await runInNewContext('(async () => {' + script + '\n})()', { document, window, App, clearTimeout() {}, setTimeout: schedule });
  return { byId, window, document };
}
function stateOf(tasks) {
  return { tasks, projects: [{ id: 'p', cwd: '/repo', name: 'repo', live: tasks.filter((t) => t.status === 'running').length, unknown: 0 }],
    selected_project: 'p', worktrees: [{ branch: 'main', path: '/repo', dirty_files: 0 }], total: tasks.length,
    has_live_tasks: tasks.some((t) => t.status === 'running') };
}
test('selecting and closing a task updates the idle list before its detail request settles', async () => {
  const tasks = ['A', 'B'].map((task_id) => ({ task_id, status: 'completed', commands: [] }));
  const detailOf = (task) => ({ structuredContent: { task, current: null, event_files: [] } });
  const requests = [];
  let stateCalls = 0;
  const { byId, document, window } = await loadPanel(({ name, arguments: args }) => {
    if (name === 'panel_state') {
      stateCalls++;
      return { structuredContent: stateOf(tasks) };
    }
    assert.equal(name, 'panel_task_detail');
    const pending = Promise.withResolvers();
    requests.push({ id: args.task_id, ...pending });
    return pending.promise;
  });
  const view = byId('detail');
  const a = byId('task-A'), b = byId('task-B');
  const selected = () => [a, b].filter((node) => node.attributes['aria-current'] === 'true');
  const close = () => byId('back-detail').click();
  window.scrollY = 175;
  a.click();
  requests[0].resolve(detailOf({ ...tasks[0], requested_settings: { reasoning_effort: 'medium', speed: 'standard' } }));
  await setImmediate();
  assert.deepEqual(selected(), [a]);
  assert.equal(byId('settings').textContent, '模型：沿用默认 · 推理强度：medium · 请求速度：Standard');
  b.click();
  assert.deepEqual(selected(), [b]);
  assert.equal(byId('detail-message').textContent, '正在读取任务详情…');
  requests[1].reject(new Error('读取 B 失败'));
  await setImmediate();
  assert.equal(byId('detail-message').textContent, '读取 B 失败');
  byId('refresh-detail').click();
  requests[2].resolve(detailOf(tasks[1]));
  await setImmediate();
  assert.equal(byId('settings').textContent, '此历史任务未记录派工设置。');
  a.click();
  window.scrollY = 0;
  close();
  requests[3].resolve(detailOf(tasks[0]));
  await setImmediate();
  assert.deepEqual(selected(), []);
  assert.equal(view.hidden, true);
  assert.equal(document.activeElement, a);
  assert.equal(window.scrollY, 175);
  assert.equal(stateCalls, 1);
  assert.deepEqual(requests.map((r) => r.id), ['A', 'B', 'B', 'A']);
});

test('polling preserves a focused task and a follow-up draft; resuming uses the original thread and directory', async () => {
  const live = { task_id: 'A', status: 'running', cwd: '/repo', branch: 'main', progress: 'running', commands: [] };
  const done = { task_id: 'B', status: 'completed', cwd: '/beta/sub', thread_id: 'thread-B', commands: [] };
  const tasks = [done, live];
  const calls = [];
  let tick, blocked = true;
  const { byId, document } = await loadPanel(({ name, arguments: args }) => {
    if (name === 'panel_state') return { structuredContent: structuredClone(stateOf(tasks)) };
    if (name === 'panel_task_detail') return { structuredContent: { task: { ...tasks.find((t) => t.task_id === args.task_id) }, event_files: [], current: null } };
    assert.equal(name, 'codex_run');
    calls.push({ ...args });
    if (blocked) return { structuredContent: { blocked: true, task_id: 'busy', error: '占用中' } };
    tasks.push({ ...live, task_id: 'C', cwd: done.cwd, thread_id: done.thread_id });
    return { structuredContent: { task_id: 'C' } };
  }, (callback, ms) => { assert.equal(ms, 2500); tick = callback; });
  assert.deepEqual(byId('tasks').children.filter((e) => e.className === 'group-title').map((e) => e.textContent), ['进行中', '最近结束']);
  byId('task-B').focus();
  live.progress = 'changed';
  tick();
  await setImmediate();
  assert.equal(document.activeElement, byId('task-B'));
  byId('task-B').click();
  await setImmediate();
  const input = byId('resume-prompt');
  input.value = '继续核对'; input.focus();
  live.progress = 'changed again';
  tick();
  await setImmediate();
  assert.equal(document.activeElement, input);
  assert.equal(input.value, '继续核对');
  byId('refresh-detail').click();
  await setImmediate();
  assert.equal(input.value, '继续核对');
  const submit = () => byId('resume-form').onsubmit({ preventDefault() {} });
  submit();
  await setImmediate();
  assert.match(byId('notice').textContent, /占用中/);
  assert.equal(input.value, '继续核对');
  blocked = false;
  submit();
  await setImmediate();
  assert.deepEqual(calls, Array(2).fill({ cwd: '/beta/sub', prompt: '继续核对', thread_id: 'thread-B' }));
  assert.equal(byId('task-C').attributes['aria-current'], 'true');
  assert.equal(byId('resume-form').hidden, true);
  assert.equal(byId('back-detail').textContent, '返回任务');
});

test('a task ending during the first detail read still shows its final result when polling stops', async () => {
  const running = { task_id: 'A', status: 'running', cwd: '/repo', thread_id: 'thread-A', commands: [] };
  const done = { ...running, status: 'completed', codex_summary: '完成验证' };
  let current = running, tick, reads = 0;
  const firstRead = Promise.withResolvers();
  const result = (task) => ({ structuredContent: { task, event_files: [], current: null } });
  const { byId } = await loadPanel(({ name }) => {
    if (name === 'panel_state') return { structuredContent: stateOf([current]) };
    assert.equal(name, 'panel_task_detail');
    return ++reads === 1 ? firstRead.promise : result(done);
  }, (callback) => { tick = callback; });
  byId('task-A').click();
  current = done;
  tick();
  await setImmediate();
  firstRead.resolve(result(running));
  await setImmediate();
  assert.equal(byId('detail-progress').textContent, '完成验证');
  assert.equal(byId('stop-detail').hidden, true);
  assert.equal(byId('resume-form').hidden, false);
  assert.equal(reads, 2);
});
