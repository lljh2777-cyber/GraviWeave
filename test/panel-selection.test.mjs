import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

// Only the DOM operations used to render the idle task list and its detail view.
class Element {
  children = [];
  attributes = {};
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

test('selecting and closing a task updates the idle list before its detail request settles', async () => {
  const html = readFileSync(new URL('../ui/panel.html', import.meta.url), 'utf8');
  const script = readFileSync(new URL('../ui/panel.js', import.meta.url), 'utf8');
  const elements = new Map(Array.from(html.matchAll(/\bid="([^"]+)"/g), ([, id]) => [id, new Element()]));
  const list = elements.get('tasks'), view = elements.get('detail');
  const byId = (id) => elements.get(id) ?? list.find((node) => node.id === id);
  const document = { getElementById: byId, createElement: () => new Element(), addEventListener() {} };
  const tasks = ['A', 'B'].map((task_id) => ({ task_id, status: 'completed', commands: [] }));
  const detailOf = (task) => ({ structuredContent: { task, current: null, event_files: [] } });
  const requests = [];
  let stateCalls = 0;
  class App {
    connect() {}
    getHostContext() {}
    getHostCapabilities() { return { serverTools: {} }; }
    callServerTool({ name, arguments: args }) {
      if (name === 'panel_state') {
        stateCalls++;
        return { structuredContent: { tasks, projects: [], worktrees: [], total: 2, has_live_tasks: false } };
      }
      assert.equal(name, 'panel_task_detail');
      const pending = Promise.withResolvers();
      requests.push({ id: args.task_id, ...pending });
      return pending.promise;
    }
  }
  await runInNewContext('(async () => {' + script + '\n})()', {
    document, window: { addEventListener() {} }, App, clearTimeout() {},
    setTimeout: () => assert.fail('an idle panel must not poll'),
  });
  const a = byId('task-A'), b = byId('task-B');
  const selected = () => [a, b].filter((node) => node.attributes['aria-current'] === 'true');
  const close = () => view.find((node) => node.textContent === '关闭详情').onclick();
  a.onclick();
  requests[0].resolve(detailOf({ ...tasks[0], requested_settings: { reasoning_effort: 'medium', speed: 'standard' } }));
  await setImmediate();
  assert.deepEqual(selected(), [a]);
  assert.ok(view.find((node) => node.textContent?.includes('模型：沿用默认 · 推理强度：medium · 请求速度：Standard')));
  b.onclick();
  assert.deepEqual(selected(), [b]);
  assert.ok(view.find((node) => node.textContent === '正在读取任务详情…'));
  requests[1].reject(new Error('读取 B 失败'));
  await setImmediate();
  assert.ok(view.find((node) => node.textContent === '读取 B 失败'));
  b.onclick();
  requests[2].resolve(detailOf(tasks[1]));
  await setImmediate();
  assert.ok(view.find((node) => node.textContent === '此历史任务未记录派工设置。'));
  a.onclick();
  close();
  requests[3].resolve(detailOf(tasks[0]));
  await setImmediate();
  assert.deepEqual(selected(), []);
  assert.equal(view.hidden, true);
  assert.equal(stateCalls, 1);
  assert.deepEqual(requests.map((r) => r.id), ['A', 'B', 'B', 'A']);
});
