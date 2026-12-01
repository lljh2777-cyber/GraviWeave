import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';

export type RpcMessage = {
  method?: string;
  id?: number | string;
  params?: unknown;
  result?: unknown;
  error?: { message: string };
};

// This client owns one stdio process and issues one setup request at a time.
// Keep a single reader so notifications interleaved with responses stay ordered.
export class AppServer {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly lines: AsyncIterator<string>;
  private readonly closed: Promise<void>;
  private sequence = 0;
  private stderr = '';
  private failure?: Error;
  private killTimer?: NodeJS.Timeout;
  activeTurn?: { threadId: string; turnId: string };

  constructor(executable: string, cwd: string, private readonly signal: AbortSignal) {
    signal.throwIfAborted();
    this.child = spawn(executable, ['app-server'], { cwd, windowsHide: true, stdio: 'pipe' });
    this.lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
    this.child.stderr.setEncoding('utf8').on('data', (chunk: string) => { this.stderr = (this.stderr + chunk).slice(-4096); });
    this.child.on('error', (error) => { this.failure = error; });
    this.child.stdin.on('error', (error) => { this.failure ??= error; });
    this.closed = new Promise((resolve) => this.child.once('close', () => resolve()));
    signal.addEventListener('abort', this.interrupt, { once: true });
  }

  private send(message: object) {
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }

  private stopAfterGrace() {
    this.killTimer ??= setTimeout(() => this.child.kill(), 3000);
    this.killTimer.unref();
  }

  private interrupt = () => {
    if (this.activeTurn && this.child.stdin.writable) {
      this.send({ id: ++this.sequence, method: 'turn/interrupt', params: this.activeTurn });
    } else {
      this.child.stdin.end();
    }
    this.stopAfterGrace();
  };

  async receive(): Promise<RpcMessage> {
    for (;;) {
      const line = await this.lines.next();
      if (line.done) {
        await this.closed;
        throw this.failure ?? new Error(this.stderr.trim() || 'Codex App Server 在返回任务结果前退出。');
      }
      const message: RpcMessage = JSON.parse(line.value);
      if (message.id === undefined || !message.method) return message;
      // Dispatches use non-interactive approval. Reply to unsupported server
      // requests so an elicitation cannot leave the worktree occupied forever.
      this.send({ id: message.id, error: { code: -32601, message: 'GraviWeave 不支持交互请求 ' + message.method } });
    }
  }

  notify(method: string) {
    this.send({ method });
  }

  async request<T>(method: string, params: object, onNotice?: (message: RpcMessage) => void): Promise<T> {
    this.signal.throwIfAborted();
    const id = ++this.sequence;
    this.send({ id, method, params });
    for (;;) {
      const message = await this.receive();
      if (message.id === id) {
        if (message.error) throw new Error(method + '：' + message.error.message);
        return message.result as T;
      }
      if (message.method) onNotice?.(message);
    }
  }

  async close() {
    this.signal.removeEventListener('abort', this.interrupt);
    this.child.stdin.end();
    this.stopAfterGrace();
    await this.closed;
    clearTimeout(this.killTimer);
  }
}
