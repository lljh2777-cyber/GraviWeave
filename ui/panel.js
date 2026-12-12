/* global App, applyDocumentTheme, applyHostStyleVariables, McpUiOpenLinkResultSchema */
const app = new App({ name: 'GraviWeave', version: '0.8.3' }, {});
const $ = (id) => document.getElementById(id);
const labels = { running: '运行中', stopping: '正在停止', cancelled: '已停止', completed: '已完成', failed: '失败', unknown: '待核对' };
const live = (task) => task.status === 'running' || task.status === 'stopping';
const needsCheck = (task) => task.status === 'unknown' && !task.exit_confirmed;
const canResume = (task) => !live(task) && !needsCheck(task) && !!task.thread_id;
const compact = window.matchMedia('(width < 640px)');
const stamp = (value) => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—';
let snapshot, selectedProject, selectedTask, detail, detailRequest, target, confirmation, timer, request, capabilities;
let again = false, mutating = false, detailGeneration = 0;
let activeDiff, diffRequest;
let treeDraft;
let returnId, returnScroll = 0;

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
  closeDiff();
  if (selectedTask) $('task-' + selectedTask)?.setAttribute('aria-current', 'false');
  selectedTask = id;
  if (id) $('task-' + id)?.setAttribute('aria-current', 'true');
  detail = null;
}
function closeDetail(restore = true) {
  if (!selectedTask) return;
  selectTask(null);
  detailGeneration++;
  $('detail').hidden = true;
  $('panel').classList.remove('reading');
  if (restore) {
    const fromTree = returnId.startsWith('tree-');
    showTab(fromTree ? 'worktrees' : 'tasks');
    const visibleId = compact.matches ? returnId.replace(/^action-/, 'task-') : returnId;
    const origin = $(visibleId) || (compact.matches ? $(fromTree ? 'show-worktrees' : 'show-tasks') : $('refresh'));
    window.scrollTo(0, returnScroll);
    origin.focus({ preventScroll: true });
    origin.scrollIntoView({ block: 'nearest' });
  }
}
const turnSettingKeys = ['model', 'reasoning_effort', 'speed'];
function turnSettings(prefix) {
  const settings = {};
  for (const key of turnSettingKeys) {
    const value = $(prefix + '-' + key).value.trim();
    if (value) settings[key] = value;
  }
  return settings;
}
function resetRunDraft(prefix) {
  $(prefix === 'compose' ? 'prompt' : 'resume-prompt').value = '';
  $(prefix + '-options').open = false;
  for (const key of turnSettingKeys) $(prefix + '-' + key).value = '';
}
function closeComposer() {
  target = null;
  $('composer').hidden = true;
  resetRunDraft('compose');
}
function showTab(tab) {
  $('panel').dataset.tab = tab;
  $('show-tasks').setAttribute('aria-pressed', String(tab === 'tasks'));
  $('show-worktrees').setAttribute('aria-pressed', String(tab === 'worktrees'));
}
function resetProject(id) {
  selectedProject = id;
  closeTreeForm();
  closeComposer();
  closeDetail(false);
  cancelConfirm();
  showTab('tasks');
  $('workspace-section').hidden = $('task-section').hidden = $('new-task').hidden = true;
}
function chooseProject(id) {
  if (id === selectedProject) return;
  resetProject(id);
  void refresh();
}
function compose(cwd) {
  if (target !== cwd) resetRunDraft('compose');
  target = cwd;
  $('compose-title').textContent = '新建任务';
  $('target').textContent = cwd;
  $('composer').hidden = false;
  $('composer').scrollIntoView({ block: 'nearest' });
  $('prompt').focus();
}
function cancelConfirm() {
  confirmation = null;
  $('confirm').hidden = true;
}
function confirmExit(taskId, cwd) {
  closeDetail(false);
  showTab('worktrees');
  confirmation = { task_id: taskId, cwd };
  $('confirm-copy').textContent = '核对旧任务 ' + taskId + ' 已在 ' + cwd + ' 退出后，可解除其占用。';
  $('confirm').hidden = false;
  $('confirm-yes').focus();
}
function renderProjects() {
  const list = $('projects');
  list.replaceChildren();
  const picker = $('project-select');
  $('panel').dataset.picking = String(!selectedProject);
  $('pick-title').hidden = !!selectedProject;
  picker.hidden = !selectedProject;
  picker.replaceChildren();
  for (const project of snapshot.projects) {
    const node = button('', () => chooseProject(project.id), 'project');
    node.id = 'project-' + project.id;
    node.setAttribute('aria-current', String(project.id === selectedProject));
    node.append(el('strong', project.name), el('span', project.cwd, 'path'),
      el('small', '运行中 ' + project.live + ' · 待核对 ' + project.unknown));
    list.append(node);
    const duplicate = snapshot.projects.some((other) => other.id !== project.id && other.name === project.name);
    const caption = [project.name, duplicate && project.cwd, project.live && ('运行中 ' + project.live),
      project.unknown && ('待核对 ' + project.unknown)].filter(Boolean).join(' · ');
    const option = el('option', caption);
    option.value = project.id;
    option.title = project.cwd;
    picker.append(option);
  }
  const add = el('option', '＋ 添加项目…');
  add.value = 'add';
  picker.append(add);
  picker.value = selectedProject || '';
  if (!snapshot.projects.length) list.append(el('p', '暂无项目。可添加本机目录，或从已有对话派工。', 'muted'));
  if (!selectedProject) list.append(button('＋ 添加项目', addProject, 'compact-only'));
}
function renderWorktrees() {
  const project = snapshot.projects.find((item) => item.id === selectedProject);
  $('view-nav').hidden = $('workspace-section').hidden = $('task-section').hidden = $('new-task').hidden = !project;
  const mainTree = snapshot.worktrees[0];
  const canCreate = snapshot.can_create_worktree && project?.common_dir && mainTree && !mainTree.unavailable;
  $('new-tree').hidden = !canCreate || !!treeDraft;
  if (treeDraft) updateTreeForm(!!canCreate);
  if (!project) return;
  $('project-title').textContent = project.name;
  $('project-path').textContent = project.cwd;
  $('show-worktrees').textContent = '工作目录（' + snapshot.worktrees.length + '）';
  $('unregister').hidden = !project.registered;
  $('workspace-warning').textContent = snapshot.warning || '';
  const items = $('worktrees');
  items.replaceChildren();
  const paths = $('workspace-paths');
  paths.replaceChildren(el('p', '项目 · ' + project.cwd));
  for (const tree of snapshot.worktrees) {
    const row = el('div', undefined, 'item');
    row.id = 'worktree-row-' + tree.path;
    row.tabIndex = -1;
    const bar = el('div', undefined, 'bar');
    const attributes = el('div', undefined, 'row');
    const location = tree.branch || (tree.commit ? 'detached ' + tree.commit.slice(0, 8) : tree.path.split(/[\\/]/).pop() || tree.path);
    attributes.append(el('strong', location));
    const busy = tree.occupied_by;
    let action;
    if (busy) {
      attributes.append(tag(busy));
      if (needsCheck(busy)) action = button('核对占用', () => confirmExit(busy.task_id, tree.path));
      else action = button('查看任务', (event) => void openDetail(busy.task_id, event.currentTarget));
    } else if (!tree.unavailable) {
      attributes.append(el('small', '空闲'));
      action = button('派工', () => compose(tree.path), 'primary');
    }
    bar.append(attributes);
    if (action) {
      action.id = 'tree-' + tree.path;
      bar.append(action);
    }
    row.append(bar);
    if (tree.dirty_files != null) row.append(el('small', tree.dirty_files ? tree.dirty_files + ' 个未提交文件' : '工作目录干净'));
    row.append(el('p', tree.path, 'wide-only path'));
    paths.append(el('p', location + ' · ' + tree.path));
    if (tree.unavailable) row.append(el('p', tree.unavailable, 'warn'));
    items.append(row);
  }
}
function closeTreeForm() {
  if (treeDraft) $('new-tree').hidden = !treeDraft.available;
  treeDraft = null;
  $('tree-form').hidden = true;
}
function treeStatus(text, error = false) {
  $('tree-status').textContent = text;
  $('tree-status').hidden = !text;
  $('tree-status').className = error ? 'bad' : 'muted';
}
function updateTreeForm(available = treeDraft.available) {
  const draft = treeDraft;
  draft.available = available;
  const directory = $('tree-directory').value.trim();
  const options = draft.options;
  $('tree-target').textContent = options && directory
    ? options.parent + (options.parent.endsWith(options.separator) ? '' : options.separator) + directory : '';
  const disabled = draft.busy || !options || !available;
  $('tree-fields').disabled = disabled;
  $('create-tree').disabled = disabled || !$('tree-base').value || !$('tree-branch').value.trim() || !directory;
}
async function readTreeBranches() {
  const draft = treeDraft;
  if (!draft || draft.busy) return;
  const previous = $('tree-base').value;
  draft.busy = true;
  $('reload-tree-base').hidden = true;
  treeStatus('正在读取本地分支…');
  updateTreeForm();
  try {
    const result = await call('panel_state', { project_id: draft.project, include_branches: true });
    if (treeDraft !== draft) return;
    if (result.selected_project !== draft.project || !result.worktree_options) throw Error(result.warning || '无法读取此项目的本地分支。');
    const options = result.worktree_options;
    draft.options = options;
    const select = $('tree-base');
    const placeholder = el('option', '选择起始分支');
    placeholder.value = '';
    select.replaceChildren(placeholder);
    for (const base of options.branches) {
      const option = el('option', base.name + ' · ' + base.commit.slice(0, 8));
      option.value = base.name;
      select.append(option);
    }
    const preferred = previous || options.default_branch;
    select.value = options.branches.some((base) => base.name === preferred) ? preferred : '';
    treeStatus(options.branches.length ? '' : '项目还没有本地分支提交。');
    $('reload-tree-base').hidden = !!options.branches.length;
  } catch (error) {
    if (treeDraft !== draft) return;
    draft.options = null;
    treeStatus(error.message, true);
    $('reload-tree-base').hidden = false;
  } finally {
    if (treeDraft === draft) {
      draft.busy = false;
      updateTreeForm();
      if (draft.options?.branches.length && document.activeElement === $('cancel-tree')) {
        $($('tree-base').value ? 'tree-branch' : 'tree-base').focus();
      }
    }
  }
}
function openTreeForm() {
  if (treeDraft || $('new-tree').hidden) return;
  treeDraft = { project: selectedProject, available: true, options: null, busy: false, customDirectory: false };
  $('tree-base').replaceChildren();
  $('tree-base').value = $('tree-branch').value = $('tree-directory').value = '';
  $('new-tree').hidden = true;
  $('tree-form').hidden = false;
  $('cancel-tree').disabled = false;
  $('cancel-tree').focus();
  void readTreeBranches();
}
async function createWorktree(event) {
  event.preventDefault();
  const draft = treeDraft;
  if (!draft || $('create-tree').disabled) return;
  const base = draft.options.branches.find((item) => item.name === $('tree-base').value);
  if (!base) return;
  draft.busy = true;
  $('cancel-tree').disabled = true;
  $('reload-tree-base').hidden = true;
  treeStatus('正在创建工作树…');
  updateTreeForm();
  try {
    const result = await call('panel_create_worktree', {
      project_id: draft.project, base_branch: base.name, base_commit: base.commit,
      branch: $('tree-branch').value.trim(), directory: $('tree-directory').value.trim(),
    });
    await refresh();
    if (treeDraft !== draft) return;
    closeTreeForm();
    notice('已创建工作树 · ' + result.branch + (result.warning ? '。' + result.warning : ''));
    if (result.warning) $('notice').className = 'warn';
    const entry = $('tree-' + result.path) || $('worktree-row-' + result.path);
    if (entry) {
      showTab('worktrees');
      entry.focus({ preventScroll: true });
      entry.scrollIntoView({ block: 'nearest' });
    }
  } catch (error) {
    if (treeDraft !== draft) return;
    treeStatus(error.message, true);
    $('reload-tree-base').hidden = false;
    await refresh();
  } finally {
    if (treeDraft === draft) {
      draft.busy = false;
      $('cancel-tree').disabled = false;
      updateTreeForm();
    }
  }
}
function taskMeta(task) {
  const directory = task.worktree || task.cwd || '';
  const branch = task.branch || (task.commit ? 'detached ' + task.commit.slice(0, 8) : directory.split(/[\\/]/).filter(Boolean).pop());
  const duration = elapsed(task);
  return [branch, duration && (live(task) ? '已用 ' : '用时 ') + duration].filter(Boolean).join(' · ');
}
function renderTasks() {
  $('task-title').textContent = '任务（' + snapshot.total + '）';
  const list = $('tasks');
  list.replaceChildren();
  const groups = { '进行中': [], '待核对': [], '最近结束': [] };
  for (const task of snapshot.tasks) groups[live(task) ? '进行中' : needsCheck(task) ? '待核对' : '最近结束'].push(task);
  for (const [name, tasks] of Object.entries(groups)) {
    if (!tasks.length) continue;
    list.append(el('h3', name, 'group-title'));
    for (const task of tasks) list.append(taskRow(task));
  }
  if (!snapshot.tasks.length) list.append(el('p', '该项目暂无任务。', 'muted'));
}
function taskRow(task) {
  const row = el('article', undefined, 'item task-row');
  const action = button('', (event) => void openDetail(task.task_id, event.currentTarget), 'task');
  action.id = 'task-' + task.task_id;
  action.setAttribute('aria-current', String(task.task_id === selectedTask));
  const heading = el('div', undefined, 'row');
  heading.append(el('strong', task.prompt_preview || task.progress), tag(task));
  const meta = el('small', taskMeta(task));
  meta.id = 'meta-' + task.task_id;
  action.append(heading, meta);
  action.append(el('small', [task.worktree || task.cwd, task.started_at && stamp(task.started_at),
    task.finished_at && '结束 ' + stamp(task.finished_at)].filter(Boolean).join(' · '), 'wide-only'));
  if (live(task) && task.prompt_preview && task.progress) action.append(el('small', task.progress));
  row.append(action);
  let quick;
  if (needsCheck(task)) quick = button('核对占用', () => confirmExit(task.task_id, task.worktree || task.cwd));
  else if (task.status === 'running') quick = button('停止', () => stopTask(task.task_id), 'wide-only');
  else if (canResume(task)) quick = button('续做', (event) => void openDetail(task.task_id, event.currentTarget, true), 'wide-only');
  if (quick) {
    quick.id = 'action-' + task.task_id;
    row.append(quick);
  }
  return row;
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
      // A manual side-panel launch has no project path. Never infer one from history order.
      const inConversation = capabilities.message || capabilities.updateModelContext;
      const projectId = id || (inConversation ? 'none' : undefined);
      const next = await call('panel_state', projectId ? { project_id: projectId } : {});
      if (selectedProject !== id) { again = true; continue; }
      // An older running server returns the first project for any unknown ID.
      if (inConversation && next.selected_project && next.selected_project !== id) {
        Object.assign(next, { selected_project: null, worktrees: [], tasks: [], total: 0 });
      }
      if (id && id !== next.selected_project) resetProject(next.selected_project);
      const previous = snapshot;
      const projectChanged = !previous || next.selected_project !== previous.selected_project;
      const focused = document.activeElement;
      snapshot = next;
      selectedProject = next.selected_project;
      if (projectChanged || JSON.stringify(previous.projects) !== JSON.stringify(next.projects)) renderProjects();
      renderWorktrees();
      if (projectChanged || JSON.stringify(previous.tasks) !== JSON.stringify(next.tasks)) renderTasks();
      else for (const task of next.tasks.filter(live)) $('meta-' + task.task_id).textContent = taskMeta(task);
      if (focused?.id && !focused.isConnected) {
        const replacement = $(focused.id) || $(focused.id.replace(/^action-/, 'task-'));
        replacement?.focus({ preventScroll: true });
      }
      $('connection').textContent = 'PID ' + next.pid + ' · ' + next.instance_id + ' · ' + stamp(next.fetched_at);
      const selectedRow = selectedTask && next.tasks.find((item) => item.task_id === selectedTask);
      if (selectedRow && detail && detail.task.task_id === selectedTask) {
        if (selectedRow.status !== detail.task.status || selectedRow.exit_confirmed !== detail.task.exit_confirmed) void openDetail(selectedTask);
        else if (live(selectedRow)) {
          $('detail-progress').textContent = selectedRow.progress;
          $('detail-elapsed').textContent = taskMeta(selectedRow);
        }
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
async function openFile(uri) {
  try {
    const result = await app.request({ method: 'com.google.antigravity/toggle-aux-pane', params: { tabType: 'fileView', uri } }, McpUiOpenLinkResultSchema);
    if (result?.isError) throw Error('宿主未能打开文件。');
  } catch (error) { notice('无法在侧栏打开文件，可使用所列路径。' + (error.code === -32601 ? '' : ' ' + error.message), true); }
}
function closeDiff() {
  if (!activeDiff) return;
  activeDiff.toggle.setAttribute('aria-expanded', 'false');
  activeDiff.box.hidden = true;
  activeDiff.box.replaceChildren();
  activeDiff = null;
}
async function toggleDiff(item, toggle, box) {
  const closing = activeDiff?.toggle === toggle;
  closeDiff();
  if (closing) return;
  const view = { toggle, box };
  activeDiff = view;
  toggle.setAttribute('aria-expanded', 'true');
  box.hidden = false;
  box.replaceChildren(el('small', '正在读取…'));
  try {
    if (diffRequest) await diffRequest.catch(() => {});
    if (activeDiff !== view) return;
    const pending = call('panel_file_diff', { task_id: selectedTask, path: item.path });
    diffRequest = pending;
    let result;
    try { result = await pending; } finally { if (diffRequest === pending) diffRequest = null; }
    if (activeDiff !== view) return;
    if (result.kind === 'message') {
      box.replaceChildren(el('small', result.text));
      return;
    }
    const heading = result.kind === 'diff' ? '相对 HEAD 的当前差异' : '当前文件预览';
    const pre = el('pre', undefined, 'file-preview');
    if (result.kind === 'diff') {
      for (const line of result.text.split('\n')) {
        const tone = line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : '';
        pre.append(el('span', line + '\n', tone));
      }
    } else pre.textContent = result.text;
    box.replaceChildren(el('small', heading + (result.truncated ? ' · 已截断' : '')), pre);
  } catch (error) {
    if (activeDiff === view) box.replaceChildren(el('p', error.message, 'bad'));
  }
}
function fileLine(item, current) {
  const line = el('div', undefined, 'file-row');
  if (item.status) line.append(el('code', item.status));
  const label = item.original_path ? item.original_path + ' → ' + item.path : item.path;
  const inConversation = capabilities?.message || capabilities?.updateModelContext;
  line.append(item.uri && inConversation ? button(label, () => void openFile(item.uri)) : el('code', label));
  if (current) {
    const box = el('div', undefined, 'preview-box');
    box.hidden = true;
    const action = item.status === '??' ? '预览' : '差异';
    const toggle = button(action, () => void toggleDiff(item, toggle, box), 'preview-button');
    toggle.setAttribute('aria-label', action + ' ' + label);
    toggle.setAttribute('aria-expanded', 'false');
    line.append(toggle, box);
  }
  return line;
}
function detailMessage(text, className) {
  $('detail-body').hidden = true;
  $('detail-message').textContent = text;
  $('detail-message').className = className;
  $('detail-message').hidden = false;
}
function renderFiles(id, files, empty) {
  $(id).replaceChildren();
  for (const file of files) $(id).append(fileLine(file, id === 'git-files'));
  if (!files.length && empty) $(id).append(el('p', empty, 'muted'));
}
function taskReference({ task, event_files, fetched_at }) {
  const clip = (text, limit) => text.length > limit ? text.slice(0, limit - 1) + '…' : text;
  const branch = task.branch || (task.commit ? 'detached ' + task.commit.slice(0, 8) : '无分支记录');
  const lines = [
    'GraviWeave · ' + clip(task.project || task.cwd, 160) + ' · ' + clip(branch, 160),
    'task_id: ' + task.task_id,
    '工作目录：' + clip(task.worktree || task.cwd, 260),
    '状态：' + (task.exit_confirmed ? '已确认退出' : labels[task.status] || task.status),
  ];
  if (live(task) && fetched_at) lines.push('详情读取于 ' + stamp(fetched_at));
  if (task.prompt_preview) lines.push('任务：' + task.prompt_preview);
  if (task.codex_summary) lines.push('总结：' + clip(task.codex_summary, 1400));
  if (task.error) lines.push('报错：' + clip(task.error, 800));
  if (!task.codex_summary && !task.error && task.progress) lines.push(clip(task.progress, 240));
  function addList(label, items, describe) {
    const shown = items.slice(0, 6);
    lines.push(label + '（' + items.length + '）');
    for (const item of shown) lines.push('  ' + describe(item));
    if (items.length > shown.length) lines.push('  …另有 ' + (items.length - shown.length) + ' 项');
  }
  addList('Codex 记录的文件', event_files, (file) => clip(file.path, 160));
  addList('已记录命令', task.commands, (cmd) => '退出码 ' + (cmd.exit_code ?? '未核实') + ' · ' + clip(cmd.command, 160));
  return lines.join('\n');
}
async function quoteTask() {
  const task = detail?.task;
  const button = $('quote-task'), status = $('quote-status');
  if (!capabilities?.updateModelContext?.text || !task || selectedTask !== task.task_id || button.disabled) return;
  button.disabled = true;
  status.hidden = true;
  let message = '已引用此任务，可在当前对话继续提问。', failed = false;
  try {
    await app.updateModelContext({ content: [{ type: 'text', text: taskReference(detail) }] });
  } catch (error) {
    message = '引用失败：' + error.message;
    failed = true;
  } finally {
    button.disabled = false;
  }
  if (selectedTask === task.task_id) {
    status.className = failed ? 'bad' : 'muted';
    status.textContent = message;
    status.hidden = false;
  }
}
let summaryExpanded = false;
function updateSummaryFold() {
  if (!detail) return;
  const { task } = detail;
  const summary = $('detail-progress'), toggle = $('summary-toggle');
  const canFold = task.codex_summary && !task.error && !live(task);
  summary.className = canFold && !summaryExpanded ? 'collapsed' : '';
  toggle.hidden = !canFold || !(summaryExpanded || summary.scrollHeight > summary.clientHeight);
  toggle.textContent = summaryExpanded ? '收起总结' : '展开总结';
  toggle.setAttribute('aria-expanded', String(summaryExpanded));
}
$('summary-toggle').onclick = () => {
  summaryExpanded = !summaryExpanded;
  updateSummaryFold();
};
window.addEventListener('resize', updateSummaryFold);
function renderDetail(data) {
  closeDiff();
  const { task, current } = data;
  $('detail-message').hidden = true;
  $('detail-body').hidden = false;
  $('detail-title').textContent = task.prompt_preview || task.progress;
  const meta = el('small', taskMeta(task));
  meta.id = 'detail-elapsed';
  $('detail-meta').replaceChildren(tag(task), meta);
  $('result-title').textContent = task.error ? '执行报错' : live(task) ? '当前进度' : 'Codex 总结与状态';
  $('detail-progress').textContent = task.error || task.codex_summary || task.progress;
  updateSummaryFold();
  $('detail-warning').textContent = [task.error && task.codex_summary, task.warning].filter(Boolean).join('\n');
  $('detail-warning').hidden = !$('detail-warning').textContent;
  $('prompt-meta').textContent = task.prompt ? Array.from(task.prompt).length + ' 字' : '未记录';
  $('detail-prompt').textContent = task.prompt || '此历史任务未保存完整派工指令。';
  $('detail-prompt').className = task.prompt ? '' : 'muted';
  $('event-count').textContent = String(data.event_files.length);
  renderFiles('event-files', data.event_files, '暂无文件事件。');
  $('git-count').textContent = current ? current.files.length + ' · 读取于 ' + stamp(data.fetched_at) : '不可用';
  $('git-location').textContent = current ? [current.branch || 'detached HEAD', current.worktree].join(' · ') : '';
  $('git-warning').textContent = data.warning || '';
  renderFiles('git-files', current?.files || [], current ? '工作目录干净。' : '');
  $('command-count').textContent = String(task.commands.length);
  $('commands').replaceChildren();
  for (const cmd of task.commands) {
    const failed = (cmd.exit_code != null && cmd.exit_code !== 0) || cmd.output_tail || cmd.output_truncated;
    $('commands').append(el('pre', (cmd.exit_code == null ? '退出码未核实' : '退出码 ' + cmd.exit_code) + '  ' + cmd.command,
      failed ? 'bad' : ''));
    if (cmd.output_tail) {
      const output = el('details');
      output.append(el('summary', cmd.output_truncated ? '失败输出（仅保留末尾）' : '失败输出'),
        el('pre', cmd.output_tail, 'command-output'));
      $('commands').append(output);
    } else if (failed) {
      $('commands').append(el('small', cmd.output_truncated ? '此条输出已超出任务保留上限。' : '未记录输出。'));
    }
  }
  if (!task.commands.length) $('commands').append(el('p', '暂无已记录命令。', 'muted'));
  const settings = task.requested_settings;
  const speed = { fast: 'Fast', standard: 'Standard' };
  $('settings').textContent = settings
    ? '模型：' + (settings.model ?? '沿用默认') + ' · 推理强度：' + (settings.reasoning_effort ?? '沿用默认') + ' · 请求速度：' + (speed[settings.speed] ?? '沿用默认')
    : '此历史任务未记录派工设置。';
  $('task-location').textContent = [task.cwd, task.worktree && task.worktree !== task.cwd && '工作树 ' + task.worktree, task.task_id].filter(Boolean).join(' · ');
  $('task-time').textContent = [task.started_at && '开始 ' + stamp(task.started_at), task.finished_at && '结束 ' + stamp(task.finished_at)].filter(Boolean).join(' · ');
  $('stop-detail').hidden = task.status !== 'running';
  $('check-detail').hidden = !needsCheck(task);
  $('quote-task').hidden = !capabilities?.updateModelContext?.text;
  $('resume-form').hidden = !canResume(task);
}
async function openDetail(id, origin, focusResume = false) {
  closeDiff();
  const changed = id !== selectedTask;
  if (origin || !selectedTask) {
    returnId = origin?.id || 'task-' + id;
    returnScroll = window.scrollY;
    $('back-detail').textContent = returnId.startsWith('tree-') ? '返回工作目录' : '返回任务';
  }
  if (changed) {
    selectTask(id);
    summaryExpanded = false;
    $('quote-status').hidden = true;
    resetRunDraft('resume');
    for (const disclosure of $('detail-sections').children) disclosure.open = false;
    detailMessage('正在读取任务详情…', 'muted');
  }
  $('detail').hidden = false;
  $('panel').classList.add('reading');
  if (origin || changed) {
    $('back-detail').focus({ preventScroll: true });
    $('detail').scrollIntoView({ block: 'start' });
  }
  const generation = ++detailGeneration;
  try {
    if (detailRequest) await detailRequest.catch(() => {});
    if (generation !== detailGeneration) return;
    const stateAtRequest = snapshot;
    const pending = call('panel_task_detail', { task_id: id });
    detailRequest = pending;
    let data;
    try { data = await pending; } finally { if (detailRequest === pending) detailRequest = null; }
    if (generation !== detailGeneration || selectedTask !== id) return;
    detail = data;
    renderDetail(data);
    const row = snapshot !== stateAtRequest && snapshot?.tasks.find((task) => task.task_id === id);
    if (row && live(data.task) && !live(row)) return openDetail(id, undefined, focusResume);
    if (focusResume && canResume(data.task)) $('resume-prompt').focus();
  } catch (error) {
    if (generation !== detailGeneration) return;
    if (detail) notice(error.message, true);
    else detailMessage(error.message, 'bad');
  }
}
$('refresh').onclick = () => { void refresh(); };
function addProject() { $('registration').hidden = false; $('directory').focus(); }
$('add').onclick = addProject;
$('project-select').onchange = (event) => {
  if (event.target.value === 'add') {
    event.target.value = selectedProject || '';
    addProject();
  } else chooseProject(event.target.value);
};
$('show-tasks').onclick = () => showTab('tasks');
$('show-worktrees').onclick = () => showTab('worktrees');
$('new-tree').onclick = openTreeForm;
$('cancel-tree').onclick = () => { closeTreeForm(); $('new-tree').focus(); };
$('reload-tree-base').onclick = () => void readTreeBranches();
$('tree-base').onchange = () => updateTreeForm();
$('tree-branch').oninput = () => {
  if (!treeDraft.customDirectory) $('tree-directory').value = $('tree-branch').value.trim().split('/').pop();
  updateTreeForm();
};
$('tree-directory').oninput = () => {
  treeDraft.customDirectory = $('tree-directory').value !== $('tree-branch').value.trim().split('/').pop();
  updateTreeForm();
};
$('tree-form').onsubmit = createWorktree;
$('new-task').onclick = () => {
  showTab('worktrees');
  $('show-worktrees').focus();
};
$('back-detail').onclick = () => closeDetail();
$('refresh-detail').onclick = () => { if (selectedTask) void openDetail(selectedTask); };
$('stop-detail').onclick = () => { if (selectedTask) void stopTask(selectedTask); };
$('quote-task').onclick = quoteTask;
$('check-detail').onclick = () => {
  if (detail) confirmExit(detail.task.task_id, detail.task.worktree || detail.task.cwd);
};
$('cancel-registration').onclick = () => { $('registration').hidden = true; };
$('registration').onsubmit = (event) => {
  event.preventDefault();
  void mutate(async () => {
    const result = await call('panel_projects', { action: 'add', cwd: $('directory').value.trim() });
    resetProject(result.project_id);
    $('directory').value = ''; $('registration').hidden = true;
    notice('项目已登记。');
  });
};
$('unregister').onclick = () => void mutate(async () => {
  await call('panel_projects', { action: 'remove', project_id: selectedProject });
  notice('已移除手动登记。有任务历史的项目仍会列出。');
});
$('cancel-compose').onclick = closeComposer;
function dispatch(cwd, prompt, threadId, onStarted) {
  if (!prompt || !cwd) return;
  const prefix = threadId ? 'resume' : 'compose';
  const settings = turnSettings(prefix);
  void mutate(async () => {
    const args = { cwd, prompt, ...settings };
    if (threadId) args.thread_id = threadId;
    const task = await call('codex_run', args);
    if (task.blocked) { notice(task.error + ' ' + task.task_id, true); return; }
    notice('已派工。');
    const current = turnSettings(prefix);
    if (turnSettingKeys.every((key) => current[key] === settings[key])) await onStarted(task.task_id);
  });
}
$('composer').onsubmit = (event) => {
  event.preventDefault();
  const cwd = target, prompt = $('prompt').value.trim();
  dispatch(cwd, prompt, null, () => {
    if (target !== cwd || $('prompt').value.trim() !== prompt) return;
    closeComposer();
    showTab('tasks');
    if (compact.matches) $('show-tasks').focus();
  });
};
$('resume-form').onsubmit = (event) => {
  event.preventDefault();
  const task = detail?.task, prompt = $('resume-prompt').value.trim();
  if (!task || !canResume(task)) return;
  dispatch(task.cwd, prompt, task.thread_id, (id) => {
    if (selectedTask === task.task_id && $('resume-prompt').value.trim() === prompt) return openDetail(id);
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
