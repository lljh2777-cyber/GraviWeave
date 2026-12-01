import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { Codex, type ThreadEvent } from '@openai/codex-sdk';
import { runConfiguredTurn, UnsupportedAppServer } from './codex-turn.js';

export type RunSettings = {
  model?: string;
  reasoning_effort?: string;
  speed?: 'standard' | 'fast';
};

export type RunEvent = ThreadEvent | { type: 'turn.completed' };

export type CodexRuntime = {
  executable: string;
  model: string | null;
};

export function getCodexRuntime(): CodexRuntime {
  const configured = process.env.GRAVIWEAVE_CODEX_PATH?.trim();
  if (configured && !isAbsolute(configured)) {
    throw new Error('GRAVIWEAVE_CODEX_PATH 必须是 Codex 可执行文件的绝对路径。');
  }

  const executableName = process.platform === 'win32' ? 'codex.exe' : 'codex';
  const candidates = configured ? [configured] : (process.env.PATH ?? '')
    .split(delimiter)
    .map((directory) => directory.replace(/^"|"$/g, ''))
    .filter(isAbsolute)
    .map((directory) => join(directory, executableName));

  for (const candidate of candidates) {
    try {
      const executable = realpathSync(candidate);
      if (!statSync(executable).isFile()) continue;
      accessSync(executable, constants.X_OK);
      return { executable, model: process.env.GRAVIWEAVE_MODEL?.trim() || null };
    } catch {
      // Try the next installed executable on PATH.
    }
  }
  throw new Error(configured
    ? `无法访问指定的 Codex 可执行文件：${configured}`
    : '找不到本机 Codex 可执行文件。请将它加入 PATH，或设置 GRAVIWEAVE_CODEX_PATH。');
}

export async function* runCodex(
  runtime: CodexRuntime,
  cwd: string,
  prompt: string,
  threadId: string | undefined,
  signal: AbortSignal,
  settings: RunSettings = {},
): AsyncGenerator<RunEvent> {
  const customized = !!(settings.model || settings.reasoning_effort || settings.speed);
  if (threadId || customized) {
    try {
      yield* runConfiguredTurn(runtime, cwd, prompt, threadId, signal, settings);
      return;
    } catch (error) {
      // Older CLIs can still resume ordinary jobs through the original SDK path.
      if (!(error instanceof UnsupportedAppServer) || customized || signal.aborted) throw error;
    }
  }
  const codex = new Codex({ codexPathOverride: runtime.executable });
  const options = {
    workingDirectory: cwd,
    skipGitRepoCheck: true,
    sandboxMode: 'workspace-write' as const,
    approvalPolicy: 'never' as const,
    model: runtime.model ?? undefined,
  };
  const thread = threadId ? codex.resumeThread(threadId, options) : codex.startThread(options);
  const { events } = await thread.runStreamed(prompt, { signal });
  yield* events;
}

export function codexError(message: string, detailLimit = 1600): string {
  if (/not logged in|missing bearer|authentication required|unauthenticated|invalid_grant|token_expired|\b401 Unauthorized\b/i.test(message)) {
    return 'Codex 登录不可用，请在本机完成登录后再试。';
  }
  const detail = message.trim().slice(0, detailLimit);
  if (/EACCES|EPERM|permission denied|access is denied|sandbox.*(?:denied|failed|setup)|approval.*never/i.test(message)) {
    return `当前权限不允许 Codex 执行这项操作。${detail}`;
  }
  return detail || 'Codex 退出时未提供错误信息。';
}
