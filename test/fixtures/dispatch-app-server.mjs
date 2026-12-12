import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';

const send = (message) => console.log(JSON.stringify(message));
const threadId = 'fixture-thread', turnId = 'fixture-turn';
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  const reply = (result) => send({ id, result });
  const done = (item, ids = {}) => send({ method: 'item/completed', params: { threadId, turnId, item, ...ids } });
  switch (method) {
    case 'initialize': reply({ userAgent: 'codex/0.172.0' }); break;
    case 'thread/start':
      assert.equal(params.cwd, undefined);
      assert.equal(params.approvalPolicy, 'never');
      assert.equal(params.sandbox, 'workspace-write');
      reply({ thread: { id: threadId }, cwd: process.cwd(), model: params.model, modelProvider: 'fixture', reasoningEffort: 'low' });
      break;
    case 'model/list':
      reply(params.cursor ? { data: [{ id: 'plugin-model', model: 'plugin-model', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }],
        defaultReasoningEffort: 'low', serviceTiers: [] }] } : { data: [], nextCursor: 'page2' });
      break;
    case 'turn/start':
      assert.equal(params.model, 'plugin-model');
      assert.equal(params.effort, 'medium');
      assert.equal(params.serviceTierForTurn, 'default');
      done({ type: 'commandExecution', command: 'other thread' }, { threadId: 'unrelated' });
      done({ type: 'commandExecution', command: 'other turn' }, { turnId: 'earlier' });
      done({ type: 'commandExecution', id: 'cmd', command: 'check', exitCode: 7, status: 'failed',
        aggregatedOutput: 'check failed\n' });
      reply({ turn: { id: turnId, status: 'inProgress' } });
      done({ type: 'fileChange', id: 'patch', status: 'completed', changes: [{ path: 'one.txt', kind: { type: 'add' } }] });
      done({ type: 'agentMessage', id: 'last', text: 'done' });
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
      break;
  }
}
