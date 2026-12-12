import { readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createWorktree, worktreeOptions, type CreateWorktree } from './create-worktree.js';
import { readFileDiff } from './file-diff.js';
import { type Tasks } from './tasks.js';
import {
  contains, inspectWorkspace, listWorktrees, pathKey, projectDirectory,
  readGitRoots, readWorkingChanges, sameDirectory, type WorktreeInfo,
} from './workspaces.js';

export const PANEL_RESOURCE_URI = 'ui://graviweave/panel.html';
export const PANEL_MIME_TYPE = 'text/html;profile=mcp-app';

export type PanelMeta = {
  instanceId: string;
  startedAt: string;
  dataDirectory: string;
};

export function readPanelHtml(): string {
  const override = process.env.GRAVIWEAVE_PANEL_HTML?.trim();
  const target = override || new URL('./panel.html', import.meta.url);
  return readFileSync(target, 'utf8');
}

type Project = { id: string; name: string; cwd: string; common_dir: string | null };
type PanelRow = ReturnType<Tasks['panelRows']>[number];
type TreeState = WorktreeInfo & { dirty_files: number | null };

function projectId(commonDir: string | null, cwd: string) {
  return commonDir ? 'git:' + pathKey(commonDir) : 'directory:' + pathKey(cwd);
}

function projectAt(directory: string, common: string | null, worktree: string | null): Project {
  const standard = common && basename(common) === '.git';
  const cwd = standard ? dirname(common) : worktree ?? directory;
  const name = basename(common && !standard ? common : cwd) || cwd;
  return { id: projectId(common, directory), name, cwd, common_dir: common };
}

async function locateLegacyProjects(rows: PanelRow[]) {
  const projects = new Map<string, Project>();
  for (const row of rows) {
    const key = pathKey(row.cwd);
    if (!row.legacy || projects.has(key)) continue;
    let project = projectAt(row.cwd, null, null);
    try {
      const directory = projectDirectory(row.cwd);
      if (sameDirectory(directory, row.cwd)) {
        const roots = await readGitRoots(directory);
        project = projectAt(directory, roots.commonDir, roots.worktree);
      }
    } catch { /* Keep old tasks accessible by cwd when Git cannot identify the directory. */ }
    projects.set(key, project);
  }
  return projects;
}

function projectForRow(row: PanelRow, legacy: Map<string, Project>): Project {
  return (row.legacy && legacy.get(pathKey(row.cwd))) || projectAt(row.cwd, row.common_dir, row.worktree);
}

function collectProjects(rows: PanelRow[], saved: Project[], legacy: Map<string, Project>) {
  const groups = new Map<string, Project & { registered: boolean; live: number; unknown: number }>();
  function add(project: Project, registered: boolean) {
    const existing = groups.get(project.id);
    if (existing) return existing;
    const item = { ...project, registered, live: 0, unknown: 0 };
    groups.set(item.id, item);
    return item;
  }
  for (const project of saved) add(project, true);
  for (const row of rows) {
    const project = add(projectForRow(row, legacy), false);
    if (row.status === 'running' || row.status === 'stopping') project.live++;
    if (row.status === 'unknown' && !row.exit_confirmed) project.unknown++;
  }
  return [...groups.values()];
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function taskWorkspace(task: ReturnType<Tasks['panelDetail']>) {
  const root = task.worktree ?? task.cwd;
  const directory = projectDirectory(root);
  const workspace = inspectWorkspace(directory);
  if (!sameDirectory(directory, root) || (task.common_dir &&
    (!workspace.commonDir || !sameDirectory(workspace.commonDir, task.common_dir) ||
      !workspace.worktree || !sameDirectory(workspace.worktree, directory)))) {
    throw new Error('原目录现已指向其他工作区。');
  }
  return { directory, workspace };
}

function fileUri(root: string, cwd: string, path: string) {
  try {
    const file = realpathSync(resolve(cwd, path));
    if (contains(root, file) && statSync(file).isFile()) return pathToFileURL(file).href;
  } catch { /* A recorded file can have been removed or renamed. */ }
  return null;
}

export class Panel {
  private readonly projectsFile: string;
  private freeWorktreeSlots = 3;
  private readonly worktreeWaiters: (() => void)[] = [];
  constructor(private readonly tasks: Tasks, private readonly meta: PanelMeta) {
    this.projectsFile = join(meta.dataDirectory, 'projects.json');
  }

  private savedProjects(): Project[] {
    try {
      const items: unknown = JSON.parse(readFileSync(this.projectsFile, 'utf8'));
      if (!Array.isArray(items) || !items.every((item) => item && typeof item.cwd === 'string' &&
        typeof item.name === 'string' && (item.common_dir === null || typeof item.common_dir === 'string') &&
        item.id === projectId(item.common_dir, item.cwd))) throw new Error('projects.json 项目记录无效。');
      return items;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  editProject(change: { action: 'add'; cwd: string } | { action: 'remove'; project_id: string }) {
    const saved = this.savedProjects();
    let id: string;
    let projects: Project[];
    if (change.action === 'add') {
      const cwd = projectDirectory(change.cwd);
      const workspace = inspectWorkspace(cwd);
      const project = projectAt(cwd, workspace.commonDir ?? null, workspace.worktree);
      id = project.id;
      projects = saved.filter((item) => item.id !== id);
      projects.push(project);
    } else {
      id = change.project_id;
      projects = saved.filter((item) => item.id !== id);
    }
    const pending = this.projectsFile + '.pending';
    writeFileSync(pending, JSON.stringify(projects, null, 2) + '\n', 'utf8');
    renameSync(pending, this.projectsFile);
    return { project_id: id };
  }

  private async worktreeState(commonDir: string, tree: WorktreeInfo): Promise<TreeState> {
    if (tree.unavailable) return { ...tree, dirty_files: null };
    if (this.tasks.isCreatingWorktree(tree.path)) return { ...tree, unavailable: '工作树正在创建。', dirty_files: null };
    // The global page and sidebars share this instance's three Git inspection slots.
    if (this.freeWorktreeSlots > 0) this.freeWorktreeSlots--;
    else await new Promise<void>((resolve) => this.worktreeWaiters.push(resolve));
    try {
      const roots = await readGitRoots(tree.path);
      if (!sameDirectory(roots.commonDir, commonDir) || !sameDirectory(roots.worktree, tree.path)) {
        throw new Error('此路径现已指向其他工作区。');
      }
      return { ...tree, dirty_files: (await readWorkingChanges(tree.path)).length };
    } catch (error) {
      return { ...tree, unavailable: errorText(error), dirty_files: null };
    } finally {
      const next = this.worktreeWaiters.shift();
      if (next) next();
      else this.freeWorktreeSlots++;
    }
  }

  private async worktrees(project: Project): Promise<TreeState[]> {
    if (!project.common_dir) {
      const directory = projectDirectory(project.cwd);
      const current = inspectWorkspace(directory);
      const unavailable = current.worktree ? '此目录现属于 Git 项目，请重新添加该项目。' : null;
      return [{ path: directory, branch: null, commit: null, unavailable, dirty_files: null }];
    }
    const commonDir = project.common_dir;
    const worktrees = await listWorktrees(commonDir);
    return Promise.all(worktrees.map((tree) => this.worktreeState(commonDir, tree)));
  }

  async createWorktree(input: CreateWorktree) {
    const rows = this.tasks.panelRows();
    const projects = collectProjects(rows, this.savedProjects(), await locateLegacyProjects(rows));
    const project = projects.find((item) => item.id === input.project_id);
    if (!project?.common_dir) throw new Error('找不到指定的 Git 项目，请刷新后重试。');
    return createWorktree(project.common_dir, input, this.tasks);
  }

  async state(options: { projectId?: string | null; activeOnly?: boolean; limit?: number; includeBranches?: boolean } = {}) {
    const saved = this.savedProjects();
    const initialRows = this.tasks.panelRows();
    const legacy = await locateLegacyProjects(initialRows);
    const initial = collectProjects(initialRows, saved, legacy);
    // Only an omitted ID requests the default. A missing or removed choice must not switch projects.
    const selected = options.projectId === undefined ? initial[0] : initial.find((item) => item.id === options.projectId);
    let trees: TreeState[] = [];
    let warning: string | null = null;
    if (selected) {
      try { trees = await this.worktrees(selected); } catch (error) { warning = errorText(error); }
    }
    // Read the current task state after Git I/O so the counters and occupations agree.
    const rows = this.tasks.panelRows();
    const projects = collectProjects(rows, this.savedProjects(), legacy);
    const project = projects.find((item) => item.id === selected?.id);
    let worktree_options;
    if (options.includeBranches) {
      if (!project?.common_dir || project.id !== options.projectId) throw new Error('请重新选择 Git 项目。');
      worktree_options = await worktreeOptions(project.common_dir, trees[0]);
    }
    const matches = project ? rows.filter((row) => {
      if (options.activeOnly && !(row.status === 'running' || row.status === 'stopping' || (row.status === 'unknown' && !row.exit_confirmed))) return false;
      return projectForRow(row, legacy).id === project.id;
    }) : [];
    return {
      pid: process.pid, instance_id: this.meta.instanceId, server_started_at: this.meta.startedAt,
      data_dir: this.meta.dataDirectory, fetched_at: new Date().toISOString(),
      projects, selected_project: project?.id ?? null, has_live_tasks: projects.some((item) => item.live > 0),
      worktrees: project ? trees.map((tree) => ({ ...tree, occupied_by: this.tasks.occupation(tree.path) })) : [],
      worktree_options, warning, total: matches.length, tasks: options.limit ? matches.slice(0, options.limit) : matches,
    };
  }

  async fileDiff(taskId: string, path: string) {
    const task = this.tasks.panelDetail(taskId);
    const { workspace } = taskWorkspace(task);
    if (!(task.worktree || task.legacy) || !workspace.worktree) throw new Error('此任务没有可核实的 Git worktree 记录。');
    const change = (await readWorkingChanges(workspace.worktree)).find((file) => file.path === path);
    if (!change) throw new Error('文件已不在当前改动列表中，请刷新详情。');
    return readFileDiff(workspace.worktree, change);
  }

  async detail(taskId: string) {
    const task = this.tasks.panelDetail(taskId);
    let root: string | undefined;
    let current: { branch: string | null; worktree: string; files: { status: string; path: string; original_path?: string; uri: string | null }[] } | null = null;
    let warning: string | null = null;
    try {
      const { directory, workspace } = taskWorkspace(task);
      root = directory;
      if ((task.worktree || task.legacy) && workspace.worktree) {
        const tree = workspace.worktree;
        if (task.legacy) warning = '旧任务未记录工作树，此处显示当前目录所属工作树的状态。';
        const files = await readWorkingChanges(tree);
        current = { branch: workspace.branch, worktree: tree, files: files.map((file) => ({ ...file, uri: fileUri(tree, tree, file.path) })) };
      } else {
        warning = '此任务没有可核实的 Git worktree 记录。';
      }
    } catch (error) {
      warning = errorText(error);
    }
    return { task, current, warning, fetched_at: new Date().toISOString(),
      event_files: task.changed_files.map((path) => ({ path, uri: root ? fileUri(root, task.cwd, path) : null })) };
  }
}
