import { isAbsolute } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { codexError } from './codex.js';
import { Tasks } from './tasks.js';

const dataDirectory = process.env.PLUGIN_DATA;
if (!dataDirectory || !isAbsolute(dataDirectory)) {
  throw new Error('PLUGIN_DATA 必须指向可写的数据目录（绝对路径）。');
}

const tasks = new Tasks(dataDirectory);
const server = new McpServer({ name: 'graviweave', version: '0.3.1' });
const identifier = z.string().trim().min(1);

async function respond(run: () => Record<string, unknown> | Promise<Record<string, unknown>>) {
  try {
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
  description: '在指定目录异步派工给本地 Codex。不同 worktree 可同时执行。提供 thread_id 时继续该会话。blocked 为 true 时 task_id 指向占用目录的旧任务。',
  inputSchema: z.object({
    prompt: z.string().trim().min(1),
    cwd: z.string().min(1),
    thread_id: identifier.optional(),
    confirm_exited_task_id: identifier.optional().describe('仅在用户明确确认这条 unknown 任务的旧执行已退出后，填写该任务 ID 解除目录占用。'),
  }),
}, ({ prompt, cwd, thread_id, confirm_exited_task_id }) =>
  respond(() => tasks.run(prompt, cwd, thread_id, confirm_exited_task_id)));

server.registerTool('codex_result', {
  description: '查询任务状态和结果。执行中可等待最多 20 秒。终态返回可取得的文件、命令退出码和 Codex 总结。',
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

process.stdin.once('end', () => tasks.close());
await server.connect(new StdioServerTransport());
