// The SDK calls "<GRAVIWEAVE_CODEX_PATH> exec ...". Tests use Node and copy this script as "exec".
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const thread = randomUUID();
const cwd = process.argv[process.argv.indexOf('--cd') + 1];
const emit = (event) => console.log(JSON.stringify(event));
process.stdin.resume();
emit({ type: 'thread.started', thread_id: thread });
emit({ type: 'item.completed', item: { id: 'check', type: 'command_execution', command: 'x'.repeat(70000), exit_code: 0 } });
const finish = join(cwd, thread + '.finish');
const deadline = Date.now() + 20000;
while (!existsSync(finish) && Date.now() < deadline) await delay(25);
emit({ type: 'turn.completed', usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 } });
