import { AppServer, type RpcMessage } from './app-server.js';
import type { CodexRuntime, RunEvent, RunSettings } from './codex.js';
import { sameDirectory } from './workspaces.js';

type Session = {
  thread: { id: string };
  cwd: string;
  model: string;
  modelProvider: string;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
};

type Model = {
  id: string;
  model: string;
  defaultReasoningEffort: string;
  supportedReasoningEfforts: { reasoningEffort: string }[];
  defaultServiceTier?: string | null;
  serviceTiers?: { id: string }[];
  additionalSpeedTiers?: string[];
};

async function findModel(rpc: AppServer, provider: string, name: string) {
  let cursor: string | null = null;
  do {
    const page: { data: Model[]; nextCursor?: string | null } = await rpc.request('model/list',
      { modelProvider: provider, includeHidden: true, limit: 100, cursor });
    const model = page.data.find((entry) => entry.model === name || entry.id === name);
    if (model) return model;
    cursor = page.nextCursor ?? null;
  } while (cursor);
}

function validate(settings: RunSettings, defaults: Session, model: Model | undefined) {
  if (settings.model && (!model || (defaults.model !== model.model && defaults.model !== model.id))) {
    throw new Error(`Codex 提供方 ${defaults.modelProvider} 未提供请求的模型 ${settings.model}。`);
  }
  if (settings.reasoning_effort) {
    const supported = model?.supportedReasoningEfforts.map((level) => level.reasoningEffort) ?? [];
    if (!supported.includes(settings.reasoning_effort)) {
      throw new Error(`模型 ${defaults.model} 不支持请求的推理强度 ${settings.reasoning_effort}。可选值：${supported.join('、') || '模型目录未提供'}。`);
    }
  }
  if (settings.speed === 'fast' && !model?.serviceTiers?.some((tier) => tier.id === 'priority' || tier.id === 'fast') &&
      !model?.additionalSpeedTiers?.includes('fast')) {
    throw new Error(`模型 ${defaults.model} 的可用速度档位中没有 Fast。`);
  }
}

type Item = { id: string } & (
  | { type: 'agentMessage'; text: string }
  | { type: 'commandExecution'; command: string; exitCode?: number | null; aggregatedOutput?: string | null; status: string }
  | { type: 'fileChange'; status: string; changes: { path: string; kind: { type: 'add' | 'delete' | 'update' } }[] }
);

type Turn = { id: string; status: string; error?: { message: string } | null };
type Notice = { threadId: string; turnId?: string; turn?: Turn; item?: Item; error?: { message: string }; willRetry?: boolean };

function taskEvent(method: string, notice: Notice): RunEvent | undefined {
  if (method === 'error' && !notice.willRetry && notice.error) return { type: 'error', message: notice.error.message };
  const item = notice.item;
  const done = method === 'item/completed';
  if ((!done && method !== 'item/started') || !item) return;
  if (done && item.type === 'agentMessage') {
    return { type: 'item.completed', item: { type: 'agent_message', id: item.id, text: item.text } };
  }
  if (item.type === 'commandExecution') {
    return { type: done ? 'item.completed' : 'item.started', item: { type: 'command_execution', id: item.id,
      command: item.command, exit_code: item.exitCode ?? undefined, aggregated_output: item.aggregatedOutput ?? '',
      status: done ? (item.status === 'completed' ? 'completed' : 'failed') : 'in_progress' } };
  }
  if (done && item.type === 'fileChange' && item.status === 'completed') {
    return { type: 'item.completed', item: { type: 'file_change', id: item.id, status: 'completed',
      changes: item.changes.map((change) => ({ path: change.path, kind: change.kind.type })) } };
  }
}

export class UnsupportedAppServer extends Error {}

export async function* runConfiguredTurn(runtime: CodexRuntime, cwd: string, prompt: string, threadId: string | undefined,
  signal: AbortSignal, settings: RunSettings): AsyncGenerator<RunEvent> {
  const rpc = new AppServer(runtime.executable, cwd, signal);
  try {
    const init = await rpc.request<{ userAgent: string }>('initialize', {
      clientInfo: { name: 'graviweave', version: '0.5.1' }, capabilities: { experimentalApi: true },
    });
    const version = /\/(\d+)\.(\d+)\./.exec(init.userAgent);
    if (!version || (Number(version[1]) === 0 && Number(version[2]) < 151)) {
      throw new UnsupportedAppServer('按次选择 Codex 设置需要支持单轮速度档位的 Codex CLI 0.151.0 或更高版本。');
    }
    rpc.notify('initialized');
    const options = { sandbox: 'workspace-write', approvalPolicy: 'never' };
    const resumed = threadId ? await rpc.request<Session>('thread/resume', { ...options, cwd, threadId, excludeTurns: true }) : undefined;
    if (resumed && resumed.thread.id !== threadId) throw new Error('Codex 返回的会话 ID 与请求续做的会话不一致。');
    // A resumed thread can carry old overrides. Resolve the current defaults in
    // its workspace/provider without sending a prompt or persisting a new thread.
    // The process already runs in cwd. Explicit thread/start.cwd can grant
    // persistent project trust when the workspace is writable.
    const defaults = await rpc.request<Session>('thread/start', {
      ...options, model: runtime.model ?? undefined, modelProvider: resumed?.modelProvider, ephemeral: !!resumed,
      threadSource: 'exec', allowProviderModelFallback: settings.model ? false : undefined,
    });
    if (!sameDirectory(defaults.cwd, cwd) || (resumed && !sameDirectory(resumed.cwd, cwd))) {
      throw new Error('Codex 返回的工作目录与派工目录不一致。');
    }
    const needsModel = settings.model || settings.reasoning_effort || settings.speed === 'fast' ||
      (threadId && (defaults.reasoningEffort == null || defaults.serviceTier == null));
    const model = needsModel ? await findModel(rpc, defaults.modelProvider, settings.model ?? defaults.model) : undefined;
    validate(settings, defaults, model);
    const id = resumed?.thread.id ?? defaults.thread.id;
    yield { type: 'thread.started', thread_id: id };

    const effort = settings.reasoning_effort ?? (threadId ? defaults.reasoningEffort ?? model?.defaultReasoningEffort : undefined);
    if (!effort && resumed?.reasoningEffort) {
      throw new Error(`无法从模型目录确定 ${defaults.model} 的默认推理强度。请为本轮指定受支持的推理强度。`);
    }
    const defaultTier = defaults.serviceTier ?? model?.defaultServiceTier ?? 'default';
    const speed = settings.speed === 'standard' ? 'default' : settings.speed === 'fast' ? 'priority' : undefined;
    const early: RpcMessage[] = [];
    const { turn } = await rpc.request<{ turn: Turn }>('turn/start', { threadId: id, input: [{ type: 'text', text: prompt }],
      model: defaults.model, effort, serviceTierForTurn: speed ?? (threadId ? defaultTier : undefined),
    }, (message) => early.push(message));
    rpc.activeTurn = { threadId: id, turnId: turn.id };
    yield { type: 'turn.started' };
    for (;;) {
      const message = early.shift() ?? await rpc.receive();
      const notice = message.params as Notice | undefined;
      if (!message.method || notice?.threadId !== id || (notice.turnId ?? notice.turn?.id) !== turn.id) continue;
      if (message.method === 'turn/completed' && notice.turn) {
        if (notice.turn.status === 'completed') yield { type: 'turn.completed' };
        else if (notice.turn.status !== 'interrupted' || !signal.aborted) {
          yield { type: 'turn.failed', error: { message: notice.turn.error?.message ?? 'Codex 任务结束：' + notice.turn.status } };
        }
        return;
      }
      const event = taskEvent(message.method, notice);
      if (event) yield event;
    }
  } finally {
    await rpc.close();
  }
}
