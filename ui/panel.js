/* global App, applyDocumentTheme, applyHostStyleVariables, McpUiOpenLinkResultSchema */
const app = new App({ name: 'GraviWeave', version: '0.5.1' }, {});
const $ = (id) => document.getElementById(id);
const labels = { running: '运行中', stopping: '正在停止', cancelled: '已停止', completed: '已完成', failed: '失败', unknown: '待核对' };
const live = (task) => task.status === 'running' || task.status === 'stopping';
const stamp = (value) => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—';
let snapshot, selectedProject, selectedTask, detail, detailRequest, target, confirmation, timer, request, capabilities;
let again = false, mutating = false, detailGeneration = 0;

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function button(text, action, className) {
  const node = el('button', text, className);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}
function notice(text = '', error = false) {
  $('notice').textContent = text;
  $('notice').className = error ? 'bad' : 'muted';
  $('notice').hidden = !text;
}
function applyContext() {
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
}
async function call(name, args = {}) {
  const result = await app.callServerTool({ name, arguments: args });
  if (result.isError) throw new Error(result.content?.find((item) => item.type === 'text')?.text || '工具调用失败。');
  return result.structuredContent;
}
function elapsed(task) {
  if (!task.started_at) return '';
  const end = task.finished_at ? Date.parse(task.finished_at) : live(task) ? Date.now() : NaN;
  if (!Number.isFinite(end)) return '';
  const seconds = Math.max(0, Math.floor((end - Date.parse(task.started_at)) / 1000));
  return seconds < 60 ? seconds + ' 秒' : Math.floor(seconds / 60) + ' 分 ' + (seconds % 60) + ' 秒';
}
function tag(task) {
  const text = task.exit_confirmed ? '已确认退出' : labels[task.status] || task.status;
  const tone = live(task) ? 'live' : task.exit_confirmed ? '' : ({ unknown: 'warn', failed: 'bad', completed: 'ok' }[task.status] || '');
  return el('span', text, 'tag ' + tone);
}
function selectTask(id) {
  if (id === selectedTask) return;
  if (selectedTask) $('task-' + selectedTask)?.setAttribute('aria-current', 'false');
  selectedTask = id;
  if (id) $('task-' + id)?.setAttribute('aria-current', 'true');
  detail = null;
}
function closeDetail() {
  selectTask(null);
  detailGeneration++;
  $('detail').hidden = true;
}
function closeComposer() {
  target = null;
  $('composer').hidden = true;
  $('prompt').value = '';
}
function chooseProject(id) {
  if (id === selectedProject) return;
  selectedProject = id;
  closeComposer();
  closeDetail();
  cancelConfirm();
  void refresh();
}
function compose(cwd, threadId) {
  if (!target || target.cwd !== cwd || target.threadId !== threadId) $('prompt').value = '';
  target = { cwd, threadId };
  $('compose-title').textContent = threadId ? '在此会话续做' : '新建任务';
  $('target').textContent = cwd;
  $('submit').textContent = threadId ? '续做' : '派工';
  $('composer').hidden = false;
  $('composer').scrollIntoView({ block: 'nearest' });
  $('prompt').focus();
}
function cancelConfirm() {
  confirmation = null;
  $('confirm').hidden = true;
}
function confirmExit(taskId, cwd) {
  confirmation = { task_id: taskId, cwd };
  $('confirm-copy').textContent = '核对旧任务 ' + taskId + ' 已在 ' + cwd + ' 退出后，可解除其占用。';
  $('confirm').hidden = false;
  $('confirm-yes').focus();
}
function renderProjects() {
  const list = $('projects');
  list.replaceChildren();
  for (const project of snapshot.projects) {
    const node = button('', () => chooseProject(project.id), 'project');
    node.setAttribute('aria-current', String(project.id === selectedProject));
    node.append(el('strong', project.name), el('span', project.cwd, 'path'),
      el('small', '运行中 ' + project.live + ' · 待核对 ' + project.unknown));
    list.append(node);
  }
  if (!snapshot.projects.length) list.append(el('p', '暂无项目。可添加本机目录，或从已有对话派工。', 'muted'));
}
function renderWorktrees() {
  const project = snapshot.projects.find((item) => item.id === selectedProject);
  $('workspace-section').hidden = !project;
  $('task-section').hidden = !project;
  if (!project) return;
  $('project-title').textContent = project.name;
  $('project-path').textContent = project.cwd;
  $('unregister').hidden = !project.registered;
  $('workspace-warning').textContent = snapshot.warning || '';
  const items = $('worktrees');
  items.replaceChildren();
  for (const tree of snapshot.worktrees) {
    const row = el('div', undefined, 'item');
    const bar = el('div', undefined, 'bar');
    const attributes = el('div', undefined, 'row');
    const location = tree.branch || (tree.commit ? 'detached ' + tree.commit.slice(0, 8) : '普通目录');
    attributes.append(el('strong', location));
    if (tree.dirty_files !== null) attributes.append(el('small', tree.dirty_files + ' 个未提交文件'));
    const busy = tree.occupied_by;
    if (busy) {
      attributes.append(tag(busy));
      if (busy.status === 'unknown') bar.append(button('核对退出', () => confirmExit(busy.task_id, tree.path)));
      else bar.append(button('查看占用任务', () => void openDetail(busy.task_id)));
    } else if (!tree.unavailable) {
      attributes.append(el('small', '空闲'));
      bar.append(button('派工', () => compose(tree.path), 'primary'));
    }
    bar.prepend(attributes);
    row.append(bar, el('p', tree.path, 'path'));
    if (tree.unavailable) row.append(el('p', tree.unavailable, 'warn'));
    items.append(row);
  }
}
function renderTasks() {
  $('task-title').textContent = '任务（' + snapshot.total + '）';
  const list = $('tasks');
  list.replaceChildren();
  for (const task of snapshot.tasks) {
    const row = el('article', undefined, 'item');
    const action = button('', () => void openDetail(task.task_id), 'task');
    action.id = 'task-' + task.task_id;
    action.setAttribute('aria-current', String(task.task_id === selectedTask));
    const heading = el('div', undefined, 'row');
    heading.append(tag(task), el('strong', task.prompt_preview || task.progress));
    action.append(heading, el('span', [task.branch, task.worktree || task.cwd].filter(Boolean).join(' · '), 'path'),
      el('small', [stamp(task.started_at), task.finished_at && '结束 ' + stamp(task.finished_at), elapsed(task)].filter(Boolean).join(' · ')));
    if (live(task) && task.prompt_preview && task.progress) action.append(el('small', task.progress));
    row.append(action);
    if (task.status === 'running') row.append(button('停止', () => stopTask(task.task_id)));
    if (!live(task) && task.thread_id) row.append(button('续做', () => compose(task.cwd, task.thread_id)));
    list.append(row);
  }
  if (!snapshot.tasks.length) list.append(el('p', '该项目暂无任务。', 'muted'));
}
function schedule() {
  clearTimeout(timer);
  if (snapshot?.has_live_tasks && document.visibilityState !== 'hidden') timer = setTimeout(() => void refresh(), 2500);
}
async function refresh() {
  clearTimeout(timer);
  if (!capabilities?.serverTools) return;
  if (request) { again = true; return request; }
  request = (async () => {
    do {
      again = false;
      const id = selectedProject;
      const next = await call('panel_state', id ? { project_id: id } : {});
      if (selectedProject !== id) { again = true; continue; }
      if (id && id !== next.selected_project) { closeDetail(); closeComposer(); cancelConfirm(); }
      snapshot = next;
      selectedProject = next.selected_project;
      renderProjects();
      renderWorktrees();
      renderTasks();
      $('connection').textContent = 'PID ' + next.pid + ' · ' + next.instance_id + ' · ' + stamp(next.fetched_at);
      const selectedRow = selectedTask && next.tasks.find((item) => item.task_id === selectedTask);
      if (selectedRow && detail && detail.task.task_id === selectedTask) {
        if (selectedRow.status !== detail.task.status) void openDetail(selectedTask, false);
        else if (live(selectedRow)) $('detail-progress').textContent = selectedRow.progress;
      }
    } while (again);
  })().catch((error) => notice(error.message, true)).finally(() => { request = null; schedule(); });
  return request;
}
async function mutate(work) {
  if (mutating) return;
  mutating = true;
  try { await work(); await refresh(); } catch (error) { notice(error.message, true); }
  finally { mutating = false; }
}
function stopTask(taskId) {
  return mutate(async () => {
    const item = await call('codex_stop', { task_id: taskId });
    notice((labels[item.status] || item.status) + ' · ' + taskId);
  });
}
function section(title) {
  const s = el('section');
  s.append(el('h3', title));
  return s;
}
async function openFile(uri) {
  try {
    const result = await app.request({ method: 'com.google.antigravity/toggle-aux-pane', params: { tabType: 'fileView', uri } }, McpUiOpenLinkResultSchema);
    if (result?.isError) throw Error('宿主未能打开文件。');
  } catch (error) { notice('无法在侧栏打开文件，可使用所列路径。' + (error.code === -32601 ? '' : ' ' + error.message), true); }
}
function fileLine(item) {
  const line = el('div', undefined, 'file-row');
  if (item.status) line.append(el('code', item.status));
  const label = item.original_path ? item.original_path + ' → ' + item.path : item.path;
  const inConversation = capabilities?.message || capabilities?.updateModelContext;
  line.append(item.uri && inConversation ? button(label, () => void openFile(item.uri)) : el('code', label));
  return line;
}
function detailHeader() {
  const bar = el('div', undefined, 'bar');
  bar.append(el('h2', '任务详情'), button('关闭详情', closeDetail));
  return bar;
}
function detailMessage(text, className) {
  const view = $('detail');
  view.replaceChildren(detailHeader(), el('p', text, className));
  view.hidden = false;
}
function renderDetail(data) {
  const { task, current } = data;
  const view = $('detail');
  view.replaceChildren(detailHeader(), tag(task), el('strong', task.prompt_preview || task.progress), el('p', task.task_id + ' · ' + task.cwd, 'path'));
  const settings = task.requested_settings;
  const speed = { fast: 'Fast', standard: 'Standard' };
  const request = section('本次派工设置');
  request.append(el('p', settings
    ? '模型：' + (settings.model ?? '沿用默认') + ' · 推理强度：' + (settings.reasoning_effort ?? '沿用默认') + ' · 请求速度：' + (speed[settings.speed] ?? '沿用默认')
    : '此历史任务未记录派工设置。'));
  view.append(request);
  const result = section('Codex 总结与状态');
  const progress = el('pre', task.codex_summary || task.progress);
  progress.id = 'detail-progress';
  result.append(progress);
  if (task.error || task.warning) result.append(el('pre', [task.error, task.warning].filter(Boolean).join('\n'), 'warn'));
  view.append(result);
  const events = section('Codex 文件事件');
  for (const f of data.event_files) events.append(fileLine(f));
  if (!data.event_files.length) events.append(el('p', '暂无文件事件。', 'muted'));
  const git = section('当前 Git 未提交改动');
  if (current) {
    git.append(el('p', [current.branch || 'detached HEAD', current.worktree, stamp(data.fetched_at)].join(' · '), 'path'));
    if (data.warning) git.append(el('p', data.warning, 'muted'));
    for (const f of current.files) git.append(fileLine(f));
    if (!current.files.length) git.append(el('p', '工作目录干净。', 'muted'));
  } else git.append(el('p', data.warning || 'Git 状态不可用。', 'muted'));
  const commands = section('命令与退出码');
  for (const cmd of task.commands) commands.append(el('pre', (cmd.exit_code == null ? '退出码未核实' : '退出码 ' + cmd.exit_code) + '  ' + cmd.command));
  if (!task.commands.length) commands.append(el('p', '暂无已记录命令。', 'muted'));
  view.append(events, git, commands);
  const actions = el('div', undefined, 'actions');
  if (task.status === 'running') actions.append(button('停止此任务', () => stopTask(task.task_id)));
  if (!live(task) && task.thread_id) actions.append(button('在此会话续做', () => compose(task.cwd, task.thread_id)));
  actions.append(button('刷新详情', () => void openDetail(task.task_id, false)));
  view.append(actions);
  view.hidden = false;
}
async function openDetail(id, scroll = true) {
  if (id !== selectedTask) {
    selectTask(id);
    detailMessage('正在读取任务详情…', 'muted');
  }
  const generation = ++detailGeneration;
  try {
    if (detailRequest) await detailRequest.catch(() => {});
    if (generation !== detailGeneration) return;
    const pending = call('panel_task_detail', { task_id: id });
    detailRequest = pending;
    let data;
    try { data = await pending; } finally { if (detailRequest === pending) detailRequest = null; }
    if (generation !== detailGeneration || selectedTask !== id) return;
    detail = data;
    renderDetail(data);
    if (scroll) $('detail').scrollIntoView({ block: 'start' });
  } catch (error) {
    if (generation !== detailGeneration) return;
    if (detail) notice(error.message, true);
    else detailMessage(error.message, 'bad');
  }
}
$('refresh').onclick = () => { void refresh(); };
$('add').onclick = () => { $('registration').hidden = false; $('directory').focus(); };
$('cancel-registration').onclick = () => { $('registration').hidden = true; };
$('registration').onsubmit = (event) => {
  event.preventDefault();
  void mutate(async () => {
    const result = await call('panel_projects', { action: 'add', cwd: $('directory').value.trim() });
    selectedProject = result.project_id;
    closeDetail(); closeComposer(); cancelConfirm();
    $('directory').value = ''; $('registration').hidden = true;
    notice('项目已登记。');
  });
};
$('unregister').onclick = () => void mutate(async () => {
  await call('panel_projects', { action: 'remove', project_id: selectedProject });
  notice('已移除手动登记。有任务历史的项目仍会列出。');
});
$('cancel-compose').onclick = closeComposer;
$('composer').onsubmit = (event) => {
  event.preventDefault();
  const prompt = $('prompt').value.trim();
  if (!prompt || !target) return;
  const dispatch = target;
  void mutate(async () => {
    const args = { cwd: dispatch.cwd, prompt };
    if (dispatch.threadId) args.thread_id = dispatch.threadId;
    const task = await call('codex_run', args);
    if (task.blocked) { notice(task.error + ' ' + task.task_id, true); return; }
    if (dispatch === target) closeComposer();
    notice('已派工 · ' + task.task_id);
  });
};
$('confirm-no').onclick = cancelConfirm;
$('confirm-yes').onclick = () => { if (confirmation) void mutate(async () => {
  await call('panel_confirm_exit', { ...confirmation, confirmed: true }); cancelConfirm(); notice('已记录退出确认。');
}); };
document.addEventListener('visibilitychange', () => {
  clearTimeout(timer);
  if (document.visibilityState === 'visible') void refresh();
});
window.addEventListener('focus', () => void refresh());
app.onhostcontextchanged = applyContext;
app.ontoolresult = () => { if (!snapshot && !request) void refresh(); };
try {
  await app.connect();
  capabilities = app.getHostCapabilities();
  applyContext();
  if (!capabilities?.serverTools) throw Error('此宿主没有提供面板工具调用能力。');
  notice();
  await refresh();
} catch (error) { notice(error.message, true); }
