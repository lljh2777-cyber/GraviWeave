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

async function loadPanel(callServerTool, schedule = () => assert.fail('an idle panel must not poll'), host = {}) {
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
    constructor() { Object.assign(this, host); }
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
test('conversation panels wait for an explicit project and keep it across refreshes', async () => {
  const projects = [
    { id: 'p', name: 'repo', cwd: '/first/repo', live: 0, unknown: 0 },
    { id: 'q', name: 'repo', cwd: '/second/repo', live: 0, unknown: 0 },
  ];
  const calls = [];
  const load = (capabilities) => loadPanel(({ name, arguments: args }) => {
    assert.equal(name, 'panel_state');
    calls.push({ ...args });
    const project = args.project_id === undefined ? projects[0] : projects.find((p) => p.id === args.project_id);
    const tasks = project ? [{ task_id: project.id, status: 'completed' }] : [];
    return { structuredContent: { ...stateOf(tasks), projects, selected_project: project?.id ?? null,
      worktrees: project ? [{ path: project.cwd, dirty_files: 0 }] : [] } };
  }, undefined, { getHostCapabilities: () => ({ serverTools: {}, ...capabilities }) });
  const { byId } = await load({ updateModelContext: { text: {} } });
  assert.deepEqual(calls, [{ project_id: 'none' }]);
  assert.equal(byId('pick-title').hidden, false);
  assert.equal(byId('new-task').hidden, true);
  assert.equal(byId('task-section').hidden, true);
  assert.equal(byId('project-q').children[1].textContent, '/second/repo');
  byId('project-q').click();
  await setImmediate();
  byId('refresh').click();
  await setImmediate();
  assert.equal(byId('project-select').value, 'q');
  assert.equal(byId('new-task').hidden, false);
  assert.ok(byId('task-q'));
  assert.deepEqual(calls.slice(1), [{ project_id: 'q' }, { project_id: 'q' }]);
  projects.pop();
  byId('refresh').click();
  await setImmediate();
  assert.equal(byId('pick-title').hidden, false);
  assert.equal(byId('new-task').hidden, true);
  assert.equal(byId('task-q'), undefined);
  const second = await load({ message: { text: {} } });
  assert.equal(second.byId('pick-title').hidden, false);
  const globalPage = await load({});
  assert.deepEqual(calls.at(-1), {});
  assert.equal(globalPage.byId('project-select').value, 'p');
});

test('creating a worktree pins the selected commit, keeps the draft on error, and focuses the new tree', async () => {
  const options = { parent: '/worktrees', separator: '/', default_branch: 'main',
    branches: [{ name: 'main', commit: 'a'.repeat(40) }, { name: 'release', commit: 'b'.repeat(40) }] };
  const state = stateOf([]);
  state.projects[0].common_dir = '/repo/.git';
  state.can_create_worktree = true;
  const calls = [], writes = [];
  const creation = Promise.withResolvers();
  const { byId, document } = await loadPanel(({ name, arguments: args }) => {
    if (name === 'panel_state') {
      calls.push({ ...args });
      return { structuredContent: { ...state, worktree_options: args.include_branches ? options : undefined } };
    }
    assert.equal(name, 'panel_create_worktree');
    writes.push({ ...args });
    if (writes.length === 1) return { isError: true, content: [{ type: 'text', text: '起始分支已变化，请刷新。' }] };
    return creation.promise;
  });
  const input = (id, value) => { byId(id).value = value; byId(id).oninput(); };
  const submit = () => byId('tree-form').onsubmit({ preventDefault() {} });
  assert.equal(byId('new-tree').hidden, false);
  assert.equal(calls.some((args) => args.include_branches), false);
  byId('new-tree').click();
  await setImmediate();
  assert.equal(byId('tree-base').value, 'main');
  assert.match(byId('tree-base').children[2].textContent, /release · bbbbbbbb/);
  byId('tree-base').value = 'release'; byId('tree-base').onchange();
  input('tree-branch', 'feat/first');
  assert.equal(byId('tree-directory').value, 'first');
  input('tree-directory', 'review');
  input('tree-branch', 'feat/second');
  assert.equal(byId('tree-target').textContent, '/worktrees/review');
  byId('refresh').click(); await setImmediate();
  assert.equal(calls.filter((args) => args.include_branches).length, 1);
  assert.equal(writes.length, 0);
  await submit();
  assert.match(byId('tree-status').textContent, /起始分支已变化/);
  assert.equal(byId('tree-form').hidden, false);
  assert.equal(byId('tree-directory').value, 'review');
  options.branches[1] = { name: 'release', commit: 'c'.repeat(40) };
  byId('reload-tree-base').click(); await setImmediate();
  assert.equal(byId('tree-base').value, 'release');
  const pending = submit();
  await submit();
  assert.deepEqual(writes, ['b', 'c'].map((char) => ({
    project_id: 'p', base_branch: 'release', base_commit: char.repeat(40), branch: 'feat/second', directory: 'review',
  })));
  state.worktrees.push({ branch: 'feat/second', path: '/worktrees/review', dirty_files: 0 });
  creation.resolve({ structuredContent: { path: '/worktrees/review', branch: 'feat/second', warning: '请核对检出结果。' } });
  await pending;
  assert.equal(byId('tree-form').hidden, true);
  assert.match(byId('notice').textContent, /请核对检出结果/);
  assert.equal(document.activeElement, byId('tree-/worktrees/review'));
});

test('late branch options cannot open a creation form in another project', async () => {
  const branches = Promise.withResolvers();
  const projects = [{ id: 'p', cwd: '/repo', common_dir: '/repo/.git' }, { id: 'q', cwd: '/plain', common_dir: null }];
  let hostSupportsCreation = true, unavailable = null;
  const { byId } = await loadPanel(({ name, arguments: args }) => {
    assert.equal(name, 'panel_state');
    if (args.include_branches) return branches.promise;
    const state = stateOf([]);
    state.worktrees[0].unavailable = unavailable;
    return { structuredContent: { ...state, projects, selected_project: args.project_id || 'p', can_create_worktree: hostSupportsCreation } };
  });
  byId('new-tree').click();
  byId('project-q').click();
  await setImmediate();
  branches.resolve({ structuredContent: { selected_project: 'p', worktree_options: { branches: [], parent: '/parent', separator: '/' } } });
  await setImmediate();
  assert.equal(byId('new-tree').hidden, true);
  assert.equal(byId('tree-form').hidden, true);
  assert.equal(byId('tree-base').children.length, 0);
  hostSupportsCreation = false;
  byId('project-p').click(); await setImmediate();
  assert.equal(byId('new-tree').hidden, true);
  hostSupportsCreation = true; unavailable = '裸仓库没有工作目录。';
  byId('refresh').click(); await setImmediate();
  assert.equal(byId('new-tree').hidden, true);
});

test('panel dispatch applies overrides to a single worktree and preserves edits made while submitting', async () => {
  const calls = [];
  const pending = Promise.withResolvers();
  const { byId } = await loadPanel(({ name, arguments: args }) => {
    if (name === 'panel_state') {
      const state = stateOf([]);
      state.worktrees.push({ path: '/beta', branch: 'beta', dirty_files: 0 });
      return { structuredContent: state };
    }
    assert.equal(name, 'codex_run');
    calls.push({ ...args });
    return calls.length === 1 ? pending.promise : { structuredContent: { task_id: 'B' } };
  });
  const submit = () => byId('composer').onsubmit({ preventDefault() {} });
  byId('tree-/repo').click();
  byId('prompt').value = '检查 README';
  byId('compose-options').open = true;
  byId('compose-reasoning_effort').value = ' medium ';
  byId('compose-speed').value = 'standard';
  submit();
  byId('compose-speed').value = 'fast';
  pending.resolve({ structuredContent: { task_id: 'A' } });
  await setImmediate();
  assert.equal(byId('composer').hidden, false);
  assert.equal(byId('compose-speed').value, 'fast');
  byId('tree-/beta').click();
  assert.equal(byId('compose-options').open, false);
  assert.equal(byId('compose-speed').value, '');
  byId('prompt').value = '检查 beta';
  byId('compose-model').value = ' ';
  submit();
  await setImmediate();
  assert.deepEqual(calls, [
    { cwd: '/repo', prompt: '检查 README', reasoning_effort: 'medium', speed: 'standard' },
    { cwd: '/beta', prompt: '检查 beta' },
  ]);
  assert.equal(byId('composer').hidden, true);
});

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
  const done = { task_id: 'B', status: 'completed', cwd: '/beta/sub', thread_id: 'thread-B', commands: [], requested_settings: { speed: 'fast' } };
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
  assert.equal(byId('resume-speed').value, '');
  byId('resume-options').open = true;
  byId('resume-model').value = 'custom-model';
  byId('resume-speed').value = 'standard';
  input.value = '继续核对'; input.focus();
  live.progress = 'changed again';
  tick();
  await setImmediate();
  assert.equal(document.activeElement, input);
  assert.equal(input.value, '继续核对');
  byId('refresh-detail').click();
  await setImmediate();
  assert.equal(input.value, '继续核对');
  assert.equal(byId('resume-options').open, true);
  assert.equal(byId('resume-speed').value, 'standard');
  const submit = () => byId('resume-form').onsubmit({ preventDefault() {} });
  submit();
  await setImmediate();
  assert.match(byId('notice').textContent, /占用中/);
  assert.equal(input.value, '继续核对');
  assert.equal(byId('resume-model').value, 'custom-model');
  byId('resume-model').value = '';
  byId('resume-speed').value = '';
  blocked = false;
  submit();
  await setImmediate();
  assert.deepEqual(calls, [
    { cwd: '/beta/sub', prompt: '继续核对', thread_id: 'thread-B', model: 'custom-model', speed: 'standard' },
    { cwd: '/beta/sub', prompt: '继续核对', thread_id: 'thread-B' },
  ]);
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

test('the quote action requires support for text context updates', async () => {
  const task = { task_id: 'A', status: 'completed', commands: [] };
  for (const capabilities of [{}, { message: { text: {} } }, { updateModelContext: { image: {} } }]) {
    const { byId } = await loadPanel(({ name }) => ({ structuredContent: name === 'panel_state'
      ? stateOf([task]) : { task, event_files: [], current: null } }), undefined, {
      getHostCapabilities: () => ({ serverTools: {}, ...capabilities }),
      updateModelContext: () => assert.fail('unsupported context update'),
    });
    if (capabilities.message || capabilities.updateModelContext) {
      assert.equal(byId('task-A'), undefined);
      byId('project-p').click();
      await setImmediate();
    }
    byId('task-A').click();
    await setImmediate();
    assert.equal(byId('quote-task').hidden, true);
    byId('quote-task').click();
    assert.equal(byId('quote-status').hidden, true);
  }
});

test('quoting attaches only the explicitly selected task snapshot and can retry after a host error', async () => {
  const tasks = ['A', 'B'].map((id) => ({ task_id: id, status: 'completed', project: 'repo',
    branch: 'branch-' + id, cwd: '/repo/' + id, codex_summary: 'summary-' + id,
    commands: [{ command: 'npm test', exit_code: 0 }, { command: 'lint', exit_code: null }] }));
  tasks[1].codex_summary += '长'.repeat(20000);
  tasks[1].commands = Array.from({ length: 9 }, (_, i) => ({ command: 'check ' + i, exit_code: i }));
  tasks[1].commands[1].output_tail = '<stderr>只在详情显示';
  tasks[1].commands[1].output_truncated = true;
  const updates = [], first = Promise.withResolvers();
  const { byId } = await loadPanel(({ name, arguments: args }) => {
    if (name === 'panel_state') return { structuredContent: stateOf(tasks) };
    assert.equal(name, 'panel_task_detail');
    return { structuredContent: { task: tasks.find((t) => t.task_id === args.task_id),
      event_files: [{ path: 'tracked.js' }], current: { files: [{ path: 'unrelated-now.txt' }] } } };
  }, undefined, {
    getHostCapabilities: () => ({ serverTools: {}, updateModelContext: { text: {} } }),
    updateModelContext({ content }) {
      assert.equal(content.length, 1);
      assert.equal(content[0].type, 'text');
      updates.push(content[0].text);
      if (updates.length === 1) return first.promise;
      if (updates.length === 2) throw new Error('host rejected');
      return {};
    },
    sendMessage() { assert.fail('quoting must not send a user message'); },
  });
  const quote = byId('quote-task'), status = byId('quote-status');
  byId('project-p').click();
  await setImmediate();
  byId('task-A').click();
  await setImmediate();
  byId('refresh-detail').click();
  await setImmediate();
  assert.deepEqual(updates, []);
  assert.equal(quote.hidden, false);
  quote.click();
  quote.click();
  assert.equal(quote.disabled, true);
  assert.equal(updates.length, 1);
  assert.match(updates[0], /repo · branch-A[\s\S]+task_id: A[\s\S]+summary-A/);
  assert.match(updates[0], /tracked\.js[\s\S]+退出码 0 · npm test[\s\S]+退出码 未核实 · lint/);
  assert.doesNotMatch(updates[0], /unrelated-now/);
  byId('task-B').click();
  await setImmediate();
  first.resolve({});
  await setImmediate();
  assert.equal(status.hidden, true);
  assert.equal(quote.disabled, false);
  quote.click();
  await setImmediate();
  assert.match(status.textContent, /host rejected/);
  quote.click();
  await setImmediate();
  assert.equal(updates.length, 3);
  assert.match(updates[2], /task_id: B/);
  assert.match(updates[2], /已记录命令（9）[\s\S]+另有 3 项/);
  assert.doesNotMatch(updates[2], /只在详情显示/);
  const output = byId('commands').find((e) => e.className === 'command-output');
  assert.equal(output.textContent, '<stderr>只在详情显示');
  assert.ok(byId('commands').find((e) => e.textContent === '失败输出（仅保留末尾）'));
  assert.ok(updates[2].length < 2000);
  assert.doesNotMatch(updates[2], /summary-A/);
  assert.match(status.textContent, /已引用/);
});

test('diff is requested only for a selected Git row and a late response cannot replace a newer preview', async () => {
  const task = { task_id: 'A', status: 'completed', commands: [] };
  const files = [{ path: 'a.txt', status: ' M' }, { path: 'b.txt', status: '??' }];
  const requests = [];
  const { byId } = await loadPanel(({ name, arguments: args }) => {
    if (name === 'panel_state') return { structuredContent: stateOf([task]) };
    if (name === 'panel_task_detail') return { structuredContent: { task, current: { files }, event_files: [files[0]] } };
    assert.equal(name, 'panel_file_diff');
    const pending = Promise.withResolvers();
    requests.push({ ...args, ...pending });
    return pending.promise;
  });
  byId('task-A').click();
  await setImmediate();
  assert.equal(requests.length, 0);
  assert.equal(byId('event-files').find((node) => node.className === 'preview-button'), undefined);
  const [a, b] = byId('git-files').children;
  const toggle = (row) => row.find((node) => node.className === 'preview-button');
  toggle(a).click();
  toggle(b).click();
  requests[0].resolve({ structuredContent: { kind: 'diff', text: '+old' } });
  await setImmediate();
  assert.deepEqual(requests.map((r) => [r.task_id, r.path]), [['A', 'a.txt'], ['A', 'b.txt']]);
  requests[1].resolve({ structuredContent: { kind: 'preview', text: '<text>', truncated: true } });
  await setImmediate();
  assert.equal(toggle(a).attributes['aria-expanded'], 'false');
  assert.equal(a.find((node) => node.className === 'file-preview'), undefined);
  assert.equal(b.find((node) => node.className === 'file-preview').textContent, '<text>');
  assert.ok(b.find((node) => node.textContent?.includes('已截断')));
  toggle(b).click();
  assert.equal(toggle(b).attributes['aria-expanded'], 'false');
  toggle(a).click();
  requests[2].resolve({ structuredContent: { kind: 'diff', text: '-before\n+after' } });
  await setImmediate();
  assert.equal(a.find((node) => node.className === 'added').textContent, '+after\n');
  byId('back-detail').click();
  assert.equal(toggle(a).attributes['aria-expanded'], 'false');
});

test('task detail displays full dispatch prompt and falls back cleanly for legacy tasks', async () => {
  const fullPrompt = '第一行：修改入口\n第二行：跑完测试后结束。';
  const tasks = [
    { task_id: 'with-prompt', status: 'completed', prompt: fullPrompt, prompt_preview: '第一行：修改入口 第二行：跑完测试后结束。', commands: [] },
    { task_id: 'legacy-task', status: 'completed', prompt_preview: '历史摘要', commands: [] },
  ];
  const { byId } = await loadPanel(({ name, arguments: args }) => {
    if (name === 'panel_state') return { structuredContent: stateOf(tasks) };
    assert.equal(name, 'panel_task_detail');
    return { structuredContent: { task: tasks.find((t) => t.task_id === args.task_id), event_files: [], current: null } };
  });
  byId('task-with-prompt').click();
  await setImmediate();
  assert.equal(byId('detail-prompt').textContent, fullPrompt);
  assert.equal(byId('detail-prompt').className, '');
  assert.equal(byId('prompt-meta').textContent, Array.from(fullPrompt).length + ' 字');

  byId('task-legacy-task').click();
  await setImmediate();
  assert.equal(byId('detail-prompt').textContent, '此历史任务未保存完整派工指令。');
  assert.equal(byId('detail-prompt').className, 'muted');
  assert.equal(byId('prompt-meta').textContent, '未记录');
});

test('only overflowing summaries fold and expanding survives refresh for the same task', async () => {
  const tasks = [
    { task_id: 'long', status: 'completed', codex_summary: '一行\n'.repeat(60), commands: [] },
    { task_id: 'short', status: 'completed', codex_summary: '已完成', commands: [] },
    { task_id: 'failed', status: 'failed', error: '错误\n'.repeat(20), commands: [] },
  ];
  const { byId } = await loadPanel(({ name, arguments: args }) => {
    if (name === 'panel_state') return { structuredContent: stateOf(tasks) };
    assert.equal(name, 'panel_task_detail');
    return { structuredContent: { task: tasks.find((t) => t.task_id === args.task_id), current: null, event_files: [] } };
  });
  const body = byId('detail-progress'), toggle = byId('summary-toggle');
  const open = async (id, height) => {
    body.scrollHeight = height;
    body.clientHeight = Math.min(height, 168);
    byId('task-' + id).click();
    await setImmediate();
  };
  await open('long', 1260);
  assert.equal(body.className, 'collapsed');
  assert.equal(body.textContent, tasks[0].codex_summary);
  assert.equal(toggle.hidden, false);
  assert.equal(toggle.attributes['aria-expanded'], 'false');
  toggle.click();
  byId('refresh-detail').click();
  await setImmediate();
  assert.equal(body.className, '');
  assert.equal(toggle.attributes['aria-expanded'], 'true');
  toggle.click();
  assert.equal(body.className, 'collapsed');
  toggle.click();
  await open('short', 21);
  assert.equal(toggle.hidden, true);
  await open('failed', 420);
  assert.equal(body.className, '');
  assert.equal(toggle.hidden, true);
  await open('long', 1260);
  assert.equal(toggle.textContent, '展开总结');
});
