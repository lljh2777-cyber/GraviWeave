import { randomUUID } from 'node:crypto';
import { basename, win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { CommandExecutionItem } from '@openai/codex-sdk';
import { codexError, getCodexRuntime, runCodex, type CodexRuntime, type RunSettings } from './codex.js';
import { TaskHistory, type TaskResultFields } from './task-history.js';
import { inspectWorkspace, overlaps, pathKey, projectDirectory, sameDirectory, type Workspace } from './workspaces.js';

type Status = 'running' | 'completed' | 'failed' | 'stopping' | 'cancelled' | 'unknown';

type Task = TaskResultFields & {
  task_id: string;
  thread_id?: string;
  thread_verified?: boolean;
  cwd: string;
  prompt_preview?: string;
  workspace?: Workspace;
  exit_confirmed?: true;
  finished_order?: number;
  started_at?: string;
  finished_at?: string;
  notice?: string;
  runtime: CodexRuntime;
  requested_settings?: RunSettings;
  status: Status;
  progress: string;
  error?: string;
  detail_slot?: number;
};

type RunningTask = Task & Required<Pick<TaskResultFields, 'commands' | 'changed_files'>>;

type TaskDependencies = {
  getCodexRuntime?: typeof getCodexRuntime;
  runCodex?: typeof runCodex;
  maxHistory?: number;
};

type ListOptions = { cwd?: string; activeOnly?: boolean; limit?: number };

const unknownProgress = '服务已重启，旧任务状态待核对。请先确认旧 Codex 执行已结束，再发起新任务。';
const legacyNotice = '历史记录缺少原分支信息，旧会话按原 cwd 校验。';
const isActive = (status: Status) => status === 'running' || status === 'stopping';
const isPending = (task: Task) => isActive(task.status) || (task.status === 'unknown' && !task.exit_confirmed);
const scope = (task: Task) => task.workspace?.worktree ?? task.cwd;
const newestFinishedFirst = (first: Task, second: Task) => (second.finished_order ?? 0) - (first.finished_order ?? 0);

function truncate(text: string, limit: number): string {
  const characters = Array.from(text);
  return characters.length > limit ? characters.slice(0, limit - 1).join('') + '…' : text;
}

const commandOutputLimit = 4 * 1024;
const taskOutputLimit = 32 * 1024;

function utf8Tail(text: string, limit: number) {
  if (!limit) return '';
  // Bound the temporary buffer even when a single command returned a huge log.
  const bytes = Buffer.from(text.slice(-limit), 'utf8');
  let start = Math.max(0, bytes.length - limit);
  while ((bytes[start] & 0xc0) === 0x80) start++;
  return bytes.toString('utf8', start);
}

function recordCommand(commands: RunningTask['commands'], item: CommandExecutionItem) {
  const command: RunningTask['commands'][number] = { command: item.command, exit_code: item.exit_code ?? null };
  commands.push(command);
  const failed = item.status === 'failed' || (item.exit_code != null && item.exit_code !== 0);
  if (!failed || !item.aggregated_output) return;

  command.output_tail = item.aggregated_output;
  // Keep the newest failures first, including when a later command fixes the issue.
  let remaining = taskOutputLimit;
  for (let i = commands.length - 1; i >= 0; i--) {
    const entry = commands[i];
    if (!entry.output_tail) continue;
    const limit = Math.min(commandOutputLimit, remaining);
    if (Buffer.byteLength(entry.output_tail) > limit) {
      entry.output_truncated = true;
      const tail = utf8Tail(entry.output_tail, limit);
      if (!tail) {
        delete entry.output_tail;
        continue;
      }
      entry.output_tail = tail;
    }
    remaining -= Buffer.byteLength(entry.output_tail);
  }
}

function commandPreview(command: string): string {
  let line = command.trim().replace(/\s+/g, ' ');
  // Codex commonly wraps commands in PowerShell -Command or a login shell's -lc.
  const wrapper = /^(?:"([^"]+)"|'([^']+)'|(\S+))\s+(?:(?:-NoProfile|-NoLogo|-NonInteractive)\s+)*(?:-command|-l?c|\/c)\s+(.+)$/i.exec(line);
  if (wrapper && /(?:^|[\\/])(?:pwsh|powershell|cmd|bash|sh|zsh)(?:\.exe)?$/i.test(wrapper[1] ?? wrapper[2] ?? wrapper[3])) {
    line = wrapper[4].replace(/^(["'])(.*)\1$/, '$2');
  }
  const head = /^(?:&\s+)?(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))(?:\s+(\w+)(?=[\s;&|]|$))?/.exec(line);
  if (!head) return '项目命令';
  const name = win32.basename(head[1] ?? head[2] ?? head[3]);
  if (!/^[\p{L}\p{N}_.+-]+$/u.test(name)) return '项目命令';
  // Only well-known subcommands belong in the list preview; arguments stay in the detail view.
  const tool = /^(?:git|npm|pnpm|yarn|cargo|go|dotnet)(?:\.exe|\.cmd)?$/i.test(name);
  const subcommand = head[4];
  if (tool && subcommand && /^(?:build|check|diff|install|lint|log|run|show|status|test)$/i.test(subcommand)) {
    return name + ' ' + subcommand;
  }
  return truncate(name, 56);
}

export class Tasks {
  private readonly history: TaskHistory<Task>;
  private records: Task[];
  private finishedOrder = 0;
  private readonly active = new Map<string, { controller: AbortController; done: Promise<void> }>();
  private readonly creating = new Set<string>();

  constructor(directory: string, private readonly deps: TaskDependencies = {}) {
    this.history = new TaskHistory(directory);
    this.records = this.history.read();
    let interrupted = false;
    for (const task of this.records) {
      this.finishedOrder = Math.max(this.finishedOrder, task.finished_order ?? 0);
      if (!isActive(task.status)) continue;
      task.status = 'unknown';
      task.progress = unknownProgress;
      interrupted = true;
    }
    const retained = this.retainedRecords(this.records);
    if (interrupted || retained.length < this.records.length) this.save(retained);
  }

  run(prompt: string, cwd: string, threadId?: string, confirmExitedTaskId?: string, settings: RunSettings = {}) {
    let directory = projectDirectory(cwd);
    let workspace = inspectWorkspace(directory);
    let notice: string | undefined;
    if (threadId) {
      const previous = this.findSession(threadId);
      if (!previous) throw new Error('找不到该 Codex 会话的有效任务记录。记录可能已超过保留上限。');
      const originalDirectory = projectDirectory(previous.cwd);
      if (!sameDirectory(previous.cwd, originalDirectory)) {
        throw new Error(`该 Codex 会话的原目录现在指向了其他位置：${previous.cwd}`);
      }
      if (!previous.workspace) {
        notice = legacyNotice;
        if (!sameDirectory(originalDirectory, directory)) {
          throw new Error(`${legacyNotice} 请在原目录 ${previous.cwd} 继续。`);
        }
      } else {
        this.checkWorkspace(previous.workspace, workspace, previous.cwd, directory);
        if (!sameDirectory(originalDirectory, directory)) {
          workspace = inspectWorkspace(originalDirectory);
          this.checkWorkspace(previous.workspace, workspace, previous.cwd, originalDirectory);
        }
      }
      directory = originalDirectory;
    }

    const directoryScope = workspace.worktree ?? directory;
    if (this.isCreatingWorktree(directoryScope)) throw new Error('工作树正在创建，请稍后派工。');
    if (confirmExitedTaskId) this.confirmExit(confirmExitedTaskId, directoryScope);
    const blocker = this.findBlocker(directoryScope);
    if (blocker) {
      const error = blocker.status === 'unknown' ? unknownProgress : `工作目录由任务 ${blocker.task_id} 占用。`;
      return { ...this.view(blocker), blocked: true, error };
    }

    const defaults = (this.deps.getCodexRuntime ?? getCodexRuntime)();
    const runtime = { ...defaults, model: settings.model ?? defaults.model };
    const task: RunningTask = {
      task_id: randomUUID(),
      cwd: directory,
      prompt,
      prompt_preview: truncate(prompt.trim().replace(/\s+/g, ' '), 80),
      thread_id: threadId,
      thread_verified: false,
      workspace,
      notice,
      runtime,
      requested_settings: { ...settings },
      status: 'running',
      started_at: new Date().toISOString(),
      progress: '正在启动 Codex。',
      changed_files: [],
      commands: [],
    };
    this.save(this.retainedRecords([...this.records, task]));
    const controller = new AbortController();
    const done = this.execute(task, prompt, controller.signal);
    this.active.set(task.task_id, { controller, done });
    return this.view(task);
  }

  private findSession(threadId: string): Task | undefined {
    let legacy: Task | undefined;
    for (let index = this.records.length - 1; index >= 0; index--) {
      const task = this.records[index];
      if (task.thread_id !== threadId) continue;
      if (task.thread_verified) return task;
      // Older versions used the first session record as the continuation baseline.
      if (task.thread_verified === undefined) legacy = task;
    }
    return legacy;
  }

  private checkWorkspace(original: Workspace, workspace: Workspace, originalCwd: string, cwd: string) {
    if (original.worktree === null) {
      if (workspace.worktree !== null || !sameDirectory(originalCwd, cwd)) {
        throw new Error(`该 Codex 会话的原执行范围是普通目录 ${originalCwd}，请在该目录继续。`);
      }
      return;
    }
    if (!workspace.worktree || !workspace.commonDir || !original.commonDir ||
      !sameDirectory(original.worktree, workspace.worktree) || !sameDirectory(original.commonDir, workspace.commonDir)) {
      const reason = workspace.warning ? `${workspace.warning} ` : '';
      throw new Error(`${reason}无法确认这是该 Codex 会话原来的项目和 worktree。原 worktree：${original.worktree}`);
    }
    if (original.branch !== workspace.branch || (original.branch === null && original.commit !== workspace.commit)) {
      throw new Error(`该 Codex 会话的分支或 detached HEAD 已变化。原值：${original.branch ?? original.commit}。当前值：${workspace.branch ?? workspace.commit}。`);
    }
  }

  private confirmExit(taskId: string, directoryScope: string) {
    const task = this.find(taskId);
    if (task.status !== 'unknown' || !overlaps(scope(task), directoryScope)) {
      throw new Error('只能确认与本次执行目录重叠的 unknown 任务已退出。');
    }
    if (task.exit_confirmed) return;
    const confirmed: Task = { ...task, exit_confirmed: true, finished_order: ++this.finishedOrder };
    const records = this.records.map((record) => record === task ? confirmed : record);
    this.save(this.retainedRecords(records));
  }

  confirmExited(taskId: string, cwd: string) {
    const directory = projectDirectory(cwd);
    this.confirmExit(taskId, inspectWorkspace(directory).worktree ?? directory);
    return this.summary(this.find(taskId));
  }

  private findBlocker(directoryScope: string) {
    return this.records.find((task) => isPending(task) && overlaps(scope(task), directoryScope));
  }

  occupation(directoryScope: string) {
    const task = this.findBlocker(directoryScope);
    return task ? { task_id: task.task_id, status: task.status } : null;
  }

  isCreatingWorktree(directory: string) {
    return [...this.creating].some((path) => overlaps(path, directory));
  }

  reserveWorktree(directory: string) {
    if (this.isCreatingWorktree(directory)) throw new Error('工作树正在创建，请勿重复提交。');
    if (this.occupation(directory)) throw new Error('目标目录与正在执行或待核对的任务范围重叠。');
    this.creating.add(directory);
    return () => this.creating.delete(directory);
  }

  async result(taskId: string, waitSeconds: number) {
    const task = this.find(taskId);
    const active = this.active.get(taskId);
    if (active && waitSeconds > 0) {
      const timeout = new AbortController();
      try {
        await Promise.race([
          active.done,
          delay(waitSeconds * 1000, undefined, { signal: timeout.signal }),
        ]);
      } finally {
        timeout.abort();
      }
    }
    return this.view(task);
  }

  list({ cwd, activeOnly = false, limit }: ListOptions = {}) {
    let records = this.records;
    if (cwd !== undefined) {
      const directory = projectDirectory(cwd);
      const { commonDir, worktree } = inspectWorkspace(directory);
      records = commonDir && worktree
        ? records.filter((task) => {
          if (!task.workspace) return overlaps(task.cwd, worktree);
          const recordedProject = task.workspace.commonDir;
          return recordedProject !== undefined && sameDirectory(recordedProject, commonDir);
        })
        : records.filter((task) => overlaps(scope(task), directory));
    }

    const ordered = this.ordered(records, activeOnly);
    const total = ordered.length;
    const tasks = ordered.slice(0, limit ?? (activeOnly ? total : 10)).map((task) => this.listSummary(task));
    return { tasks, total };
  }

  private ordered(records: Task[], activeOnly = false) {
    const newest = records.slice().reverse();
    const pending = newest.filter(isPending);
    return activeOnly ? pending : pending.concat(newest.filter((task) => !isPending(task)).sort(newestFinishedFirst));
  }

  private listSummary(task: Task) {
    const summary = { ...this.summary(task), prompt_preview: task.prompt_preview };
    if (summary.error) summary.error = truncate(summary.error, 200);
    return summary;
  }

  panelRows() {
    return this.ordered(this.records).map((task) => ({
      ...this.listSummary(task), common_dir: task.workspace?.commonDir ?? null, legacy: !task.workspace,
    }));
  }

  panelDetail(taskId: string) {
    const task = this.find(taskId);
    const result = this.history.details(task);
    return {
      ...this.summary(task), runtime: task.runtime, requested_settings: task.requested_settings,
      notice: task.notice, prompt: result.prompt, codex_summary: result.codex_summary,
      error: result.full_error ?? task.error, prompt_preview: task.prompt_preview, changed_files: result.changed_files ?? [],
      commands: result.commands ?? [], common_dir: task.workspace?.commonDir ?? null, legacy: !task.workspace,
    };
  }

  stop(taskId: string) {
    const task = this.find(taskId);
    const active = this.active.get(taskId);
    if (active && task.status === 'running') {
      task.status = 'stopping';
      task.progress = '已请求停止，正在等待 Codex 执行结束。';
      this.persist(task);
      active.controller.abort();
    }
    return this.view(task);
  }

  async close() {
    const pending: Promise<void>[] = [];
    for (const [taskId, { done }] of this.active) {
      this.stop(taskId);
      pending.push(done);
    }
    await Promise.allSettled(pending);
  }

  private find(taskId: string): Task {
    const task = this.records.find((record) => record.task_id === taskId);
    if (!task) throw new Error(`找不到任务 ${taskId}。已结束的记录可能已超过保留上限。`);
    return task;
  }

  private summary(task: Task) {
    const { workspace } = task;
    return {
      task_id: task.task_id,
      thread_id: task.thread_id,
      cwd: task.cwd,
      status: task.status,
      error: task.error,
      started_at: task.started_at,
      finished_at: task.finished_at,
      exit_confirmed: task.exit_confirmed,
      project: workspace?.project ?? (basename(task.cwd) || task.cwd),
      worktree: workspace?.worktree ?? null,
      branch: workspace?.branch ?? null,
      commit: workspace?.commit,
      warning: [workspace?.warning, task.notice ?? (workspace ? undefined : legacyNotice)].filter(Boolean).join(' ') || undefined,
      progress: task.exit_confirmed ? '用户已确认旧 Codex 执行退出，工作目录已解除占用。' : task.progress,
    };
  }

  private view(task: Task) {
    const { codex_summary, changed_files, commands } = this.history.details(task);
    const result = { ...this.summary(task), runtime: task.runtime, requested_settings: task.requested_settings,
      codex_summary: codex_summary?.slice(0, 6000), notice: task.notice };
    if (isActive(task.status)) {
      const started = task.started_at ? Date.parse(task.started_at) : NaN;
      return Number.isFinite(started)
        ? { ...result, elapsed_seconds: Math.max(0, Math.floor((Date.now() - started) / 1000)) }
        : result;
    }
    return {
      ...result, changed_files,
      commands: commands?.map(({ command, exit_code }) => ({ command: command.slice(0, 500), exit_code })),
    };
  }

  private retainedRecords(records: Task[]): Task[] {
    const limit = this.deps.maxHistory ?? 20;
    // Pre-existing terminal records have no finish order. Use their storage order as a fallback.
    const ended = records.filter((task) => !isPending(task)).reverse()
      .sort(newestFinishedFirst);
    const counts = new Map<string, number>();
    const retained = new Set<Task>();
    for (const task of ended) {
      const commonDir = task.workspace?.commonDir;
      const key = commonDir ? `git:${pathKey(commonDir)}` : `directory:${pathKey(task.cwd)}`;
      const count = counts.get(key) ?? 0;
      if (count >= limit) continue;
      counts.set(key, count + 1);
      retained.add(task);
    }
    return records.filter((task) => isPending(task) || retained.has(task));
  }

  private save(snapshot = this.retainedRecords(this.records), changedResult?: Task) {
    this.history.write(snapshot, changedResult);
    this.records = snapshot;
  }

  private persist(task: Task, resultChanged = false) {
    try {
      this.save(undefined, resultChanged ? task : undefined);
    } catch (error) {
      const message = codexError(error instanceof Error ? error.message : String(error));
      console.error(`GraviWeave 无法保存任务 ${task.task_id}：${message}`);
      return `任务记录保存失败。${message}`;
    }
  }

  private async execute(task: RunningTask, prompt: string, signal: AbortSignal) {
    let completed = false;
    let failure: string | undefined;
    let streamError: string | undefined;
    let lastMessage: string | undefined;
    const finishedCommands = new Set<string>();
    const runningCommands = new Map<string, string>();
    const updateProgress = () => {
      if (task.status !== 'running') return;
      const command = runningCommands.values().next().value;
      const activity = command ? `正在执行 ${command}` : 'Codex 正在处理任务';
      const others = runningCommands.size > 1 ? `（另有 ${runningCommands.size - 1} 条运行中）` : '';
      task.progress = `${activity}${others} · 已结束 ${task.commands.length} 条命令 · 已记录 ${task.changed_files.length} 个文件`;
    };
    try {
      const run = this.deps.runCodex ?? runCodex;
      for await (const event of run(task.runtime, task.cwd, prompt, task.thread_id, signal, task.requested_settings)) {
        switch (event.type) {
          case 'thread.started':
            if (task.thread_id && event.thread_id !== task.thread_id) {
              throw new Error(`Codex 启动了另一个会话，预期 ${task.thread_id}，实际 ${event.thread_id}。`);
            }
            task.thread_id = event.thread_id;
            task.thread_verified = true;
            this.persist(task);
            break;
          case 'turn.started':
            if (task.status === 'running') task.progress = 'Codex 正在处理任务。';
            break;
          case 'turn.completed':
            completed = true;
            break;
          case 'turn.failed':
            if (!signal.aborted) failure ??= event.error.message;
            break;
          case 'error':
            streamError = event.message;
            break;
          case 'item.started':
          case 'item.updated':
          case 'item.completed': {
            const item = event.item;
            if (item.type === 'agent_message' && event.type === 'item.completed') {
              lastMessage = item.text;
            }
            if (item.type === 'command_execution' && !finishedCommands.has(item.id)) {
              if (event.type === 'item.completed') {
                runningCommands.delete(item.id);
                finishedCommands.add(item.id);
                recordCommand(task.commands, item);
                updateProgress();
                this.persist(task, true);
              } else {
                runningCommands.set(item.id, commandPreview(item.command));
                updateProgress();
              }
            }
            if (item.type === 'file_change' && item.status === 'completed' && event.type === 'item.completed') {
              for (const change of item.changes) {
                if (!task.changed_files.includes(change.path)) task.changed_files.push(change.path);
              }
              updateProgress();
              this.persist(task, true);
            }
            break;
          }
        }
      }
    } catch (error) {
      streamError ??= error instanceof Error ? error.message : String(error);
    }

    if (completed) {
      task.status = 'completed';
      task.progress = 'Codex 执行结束。';
      task.codex_summary = lastMessage;
    } else if (signal.aborted && failure === undefined) {
      task.status = 'cancelled';
      task.progress = 'Codex 执行已停止，已写入的修改保留。';
    } else {
      task.status = 'failed';
      task.progress = 'Codex 执行失败。';
      const reason = failure ?? streamError ?? 'Codex 执行结束，未收到任务完成事件。';
      task.error = codexError(reason);
      const full = codexError(reason, Infinity);
      if (full !== task.error) task.full_error = full;
    }
    task.finished_at = new Date().toISOString();
    task.finished_order = ++this.finishedOrder;
    const storageError = this.persist(task, true);
    if (storageError) {
      task.error = task.error ? `${task.error}\n${storageError}` : storageError;
      if (task.full_error) task.full_error += '\n' + storageError;
    }
    this.active.delete(task.task_id);
  }
}
