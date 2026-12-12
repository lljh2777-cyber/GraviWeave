import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { codexError } from './codex.js';
import { Panel, PANEL_MIME_TYPE, PANEL_RESOURCE_URI, readPanelHtml } from './panel.js';
import { Tasks } from './tasks.js';
import { acquireWriterLock } from './writer-lock.js';

const writer = await acquireWriterLock(process.env.PLUGIN_DATA);
// Recovery can write immediately, and task streams can write until process shutdown.
process.once('exit', writer.release);
const dataDirectory = writer.directory;
const tasks = new Tasks(dataDirectory);
const panelMeta = {
  instanceId: randomUUID().slice(0, 8),
  startedAt: new Date().toISOString(),
  dataDirectory,
};
const panel = new Panel(tasks, panelMeta);
const appOnly = { ui: { visibility: ['app'] } };
const server = new McpServer({ name: 'graviweave', version: '0.8.3' });
const identifier = z.string().trim().min(1);
let closing = false;

async function respond(run: () => Record<string, unknown> | Promise<Record<string, unknown>>) {
  try {
    if (closing) throw new Error('GraviWeave 服务正在关闭。');
    const result = await run();
    return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], structuredContent: result };
  } catch (error) {
    return {
      isError: true,
      content: [{ type: 'text' as const, text: codexError(error instanceof Error ? error.message : String(error)) }],
    };
  }
}

server.registerTool('codex_run', {
  description: '在指定目录异步派工给本地 Codex。不同 worktree 可并行。提供 thread_id 时续做。模型、推理强度、速度仅用于本轮：填写用户指定的项；用户授权按任务选择时可代选；普通派工及要求沿用默认的项一律省略。blocked 为 true 时 task_id 指向占用目录的旧任务。',
  inputSchema: z.object({
    prompt: z.string().trim().min(1),
    cwd: z.string().min(1),
    thread_id: identifier.optional(),
    model: identifier.optional().describe('本轮 Codex 模型 ID。省略时沿用插件或本机默认模型。'),
    reasoning_effort: identifier.optional().describe('所选模型支持的推理强度，例如 medium、high、max。省略时沿用默认。'),
    speed: z.enum(['fast', 'standard']).optional().describe('本轮请求的速度。standard 显式使用标准速度，fast 请求加速，省略时沿用默认。'),
    confirm_exited_task_id: identifier.optional().describe('仅在用户明确确认这条 unknown 任务的旧执行已退出后，填写该任务 ID 解除目录占用。'),
  }),
}, ({ prompt, cwd, thread_id, confirm_exited_task_id, ...settings }) =>
  respond(() => tasks.run(prompt, cwd, thread_id, confirm_exited_task_id, settings)));

server.registerTool('codex_result', {
  description: '查询任务状态和结果。执行中单次最多等待 20 秒；未完成时避免连续循环轮询，长任务请改用定时器（schedule）休眠后再查或通过面板查看。终态返回可取得的文件、命令退出码和 Codex 总结。',
  inputSchema: z.object({
    task_id: identifier,
    wait_seconds: z.number().min(0).max(20).optional(),
  }),
}, ({ task_id, wait_seconds }) => respond(() => tasks.result(task_id, wait_seconds ?? 0)));

server.registerTool('codex_list', {
  description: '列出当前 MCP 实例的任务摘要，可通过 prompt_preview 辨认每次派工的目标。Git 目录按整个项目查询，普通目录按重叠范围查询。active_only 包括运行中、停止中和未确认退出的旧任务。',
  annotations: { readOnlyHint: true },
  inputSchema: z.object({
    cwd: z.string().min(1).optional(),
    active_only: z.boolean().optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),
}, ({ cwd, active_only, limit }) => respond(() => tasks.list({ cwd, activeOnly: active_only, limit })));

server.registerTool('codex_stop', {
  description: '请求停止指定任务。用 codex_result 确认实际终态，已写入的修改保留。',
  inputSchema: z.object({ task_id: identifier }),
}, ({ task_id }) => respond(() => tasks.stop(task_id)));

server.registerResource('graviweave_panel_html', PANEL_RESOURCE_URI, {
  title: 'GraviWeave Panel',
  description: 'GraviWeave 多项目任务控制台',
  mimeType: PANEL_MIME_TYPE,
  _meta: { ui: { prefersBorder: false } },
}, (uri) => ({
  contents: [{
    uri: uri.href,
    mimeType: PANEL_MIME_TYPE,
    text: readPanelHtml(),
    _meta: { ui: { prefersBorder: false } },
  }],
}));

server.registerTool('graviweave_panel', {
  title: 'GraviWeave',
  description: '打开 GraviWeave 多项目任务面板（支持侧栏和全局页）。',
  annotations: { readOnlyHint: true },
  inputSchema: z.object({}),
  _meta: {
    ui: { resourceUri: PANEL_RESOURCE_URI },
    'com.google.antigravity/ui': {
      entrypoints: [
        { type: 'aux_pane', title: 'GraviWeave' },
        { type: 'global', title: 'GraviWeave' },
      ],
    },
  },
}, () => ({ content: [{ type: 'text', text: '已打开 GraviWeave 任务控制台。' }] }));

// The CLI ignores UI visibility. Only expose the Git write tool to a UI client.
function supportsPanel() {
  return !!server.server.getClientCapabilities()?.extensions?.['io.modelcontextprotocol/ui'];
}

server.server.oninitialized = () => {
  if (!supportsPanel()) return;
  server.registerTool('panel_create_worktree', {
    description: '从已确认的本地分支提交创建新分支及同级工作树。',
    inputSchema: z.object({
      project_id: identifier,
      base_branch: identifier,
      base_commit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
      branch: z.string().min(1),
      directory: z.string().min(1),
    }),
    _meta: appOnly,
  }, (input) => respond(() => panel.createWorktree(input)));
};

server.registerTool('panel_state', {
  description: '查询项目、所选项目的工作目录、占用和任务摘要。',
  annotations: { readOnlyHint: true },
  inputSchema: z.object({
    project_id: identifier.nullable().optional().describe('传 null 只列出项目，省略时默认选择首个项目。'),
    include_branches: z.boolean().optional(),
    active_only: z.boolean().optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  _meta: appOnly,
}, ({ project_id, active_only, limit, include_branches }) => respond(async () => ({
  ...await panel.state({ projectId: project_id, activeOnly: active_only, limit, includeBranches: include_branches }),
  can_create_worktree: supportsPanel(),
})));

server.registerTool('panel_projects', {
  description: '登记或移除手动添加的项目目录。',
  inputSchema: z.object({ action: z.enum(['add', 'remove']), cwd: identifier.optional(), project_id: identifier.optional() }),
  _meta: appOnly,
}, ({ action, cwd, project_id }) => respond(() => {
  if (action === 'add' && cwd) return panel.editProject({ action, cwd });
  if (action === 'remove' && project_id) return panel.editProject({ action, project_id });
  throw new Error(action === 'add' ? '请输入项目绝对路径。' : '请选择要移除登记的项目。');
}));

server.registerTool('panel_task_detail', {
  description: '读取任务事件、命令及工作目录当前的 Git 状态。',
  annotations: { readOnlyHint: true },
  inputSchema: z.object({ task_id: identifier }),
  _meta: appOnly,
}, ({ task_id }) => respond(() => panel.detail(task_id)));

server.registerTool('panel_file_diff', {
  description: '按需预览指定任务工作树中一个当前未提交文件的差异或未跟踪文件内容。',
  annotations: { readOnlyHint: true },
  inputSchema: z.object({ task_id: identifier, path: z.string().min(1) }),
  _meta: appOnly,
}, ({ task_id, path }) => respond(() => panel.fileDiff(task_id, path)));

server.registerTool('panel_confirm_exit', {
  description: '在用户已核实旧执行退出后解除该 unknown 任务的占用。',
  inputSchema: z.object({ task_id: identifier, cwd: identifier, confirmed: z.literal(true) }),
  _meta: appOnly,
}, ({ task_id, cwd }) => respond(() => tasks.confirmExited(task_id, cwd)));

const disconnected = new Promise<void>((resolve) => {
  function shutdown() {
    closing = true;
    resolve();
  }
  process.stdin.once('end', shutdown);
  process.stdin.once('close', shutdown);
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  server.server.onclose = shutdown;
});
try {
  await server.connect(new StdioServerTransport());
  await disconnected;
} finally {
  closing = true;
  try { await server.close(); } finally { await tasks.close(); }
}
