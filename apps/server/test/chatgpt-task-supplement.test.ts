import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {CodexSession} from '@mote/agent';
import {CHATGPT_PROVIDER} from '@mote/shared/models';
import {taskSteeringFixture, until} from './fixtures/assistant-task-steering.js';
import {admitQueryRun} from './helpers/query-run.js';

for (const logout of [false, true]) {
  test(logout ? 'ChatGPT logout preserves a queued explicit supplement to a local Codex task'
    : 'control delivers a queued local task supplement with ChatGPT as the chat default', {timeout: 30_000}, async t => {
    const f = await taskSteeringFixture(t);
    const {app, modelSettings, queryRuns} = f.node;
    const {headers} = f;
    // Stub only the account transport. Central owns revocation and queueing.
    // The local task runs in the steering fixture's separate Codex process.
    let logouts = 0;
    t.mock.method(CodexSession, 'openChatgpt', async () => ({
      startDeviceLogin: async () => ({challenge: {status: 'pending', userCode: 'MOTE-1234',
        verificationUrl: 'https://auth.openai.com/codex/device'}, completed: Promise.resolve(true)}),
      readChatgptAccount: async () => ({status: 'connected', planType: 'plus'}),
      logoutChatgpt: async () => { logouts++; },
      close: async () => {},
    }));
    const account = async (action: 'login' | 'logout' | 'account') => {
      const response = await app.inject({method: action === 'account' ? 'GET' : 'POST',
        url: '/api/model-settings/chatgpt/' + action, headers});
      assert.equal(response.statusCode, 200, response.body);
      return response.json().status;
    };
    assert.equal(await account('login'), 'pending');
    await until(async () => (await account('account')) === 'connected', 'synthetic ChatGPT approval');
    const limit = await app.inject({method: 'PUT', url: '/api/execution-settings', headers,
      payload: {revision: (await f.models()).revision, interactiveConcurrency: 1}});
    assert.equal(limit.statusCode, 200, limit.body);
    const local = modelSettings.select('chat');
    assert.equal(local.settings.provider, 'codex');
    await modelSettings.updateProfile('subscription', {revision: (await f.models()).revision, name: 'Subscription',
      settings: {...local.settings, contextWindow: null, provider: CHATGPT_PROVIDER.id, model: 'generated-subscription'}});
    await f.selectProfile('subscription');
    assert.equal(modelSettings.select('chat').settings.provider, CHATGPT_PROVIDER.id);

    // The current-archive task inherits this one-turn override at acceptance.
    const origin = await f.post('整理上周例会并生成跟进清单', randomUUID(), f.scope, {modelProfileId: local.id});
    const turn = await f.settle(origin.message.id);
    assert.equal(turn.result?.draft?.input, 'current-archive-task', JSON.stringify(turn));
    assert.equal(turn.result.modelSelection?.profileId, local.id);
    await until(f.readOriginal, 'the local task reading its frozen original');
    const [{task}] = (await f.node.assistantTasks.byTurn(f.id, turn.id, f.scope)).items;
    assert.equal(task.state, 'running');
    const pid = Number(await readFile(join(f.root, 'task-entered'), 'utf8'));
    const starts = () => f.rpc().filter(row => row.method === 'turn/start');
    assert.equal(f.rpc().find(row => row.pid === pid && row.method === 'thread/start')?.params.model, local.settings.model);
    const question = 'Generated explicit local task supplement';
    f.setMode('hold-intake');
    const blocker = await admitQueryRun(app, headers, {modelProfileId: local.id, question: 'GENERATED-ORGANIZE-MEETING'});
    let supplement, before;
    try {
      assert.equal(blocker.response.statusCode, 202, blocker.response.body);
      await until(() => starts().some(row => JSON.parse(row.params.input[0].text).request === 'GENERATED-ORGANIZE-MEETING'),
        'local query holding the only interactive slot');
      before = starts().length;
      supplement = await f.post(question, randomUUID(), f.scope, {supplementTaskId: task.id});
      const id = supplement.message.id;
      await until(() => queryRuns.isActive(id), 'supplement admitted to QueryRuns');
      const queued = await queryRuns.get(id);
      assert.equal(queued.execution?.status, 'queued');
      assert.equal(queued.execution?.attempts, 0);
      assert.equal(f.rpc().some(row => row.method === 'turn/steer'), false);
      if (logout) assert.equal(await account('logout'), 'signed_out');
      assert.equal(logouts, Number(logout));
      assert.equal((await queryRuns.get(blocker.id)).status, 'running');
      assert.equal((await f.task(task.id)).state, 'running');
    } finally {
      try { await queryRuns.cancel(blocker.id); }
      finally { f.releaseIntake(); }
    }
    const receipt = await f.settle(supplement.message.id);
    assert.equal(receipt.status, 'completed', JSON.stringify(receipt));
    assert.equal(receipt.taskSteering?.targetTaskId, task.id);
    assert.equal(receipt.taskSteering?.state, 'accepted');
    assert.equal(starts().length, before, 'An explicit target needs no additional model turn');
    const deliveries = f.rpc().filter(row => row.method === 'turn/steer');
    assert.deepEqual(deliveries.map(row => [row.pid, row.params.input[0].text]), [[pid, question]]);
    await until(async () => (await f.task(task.id)).state === 'succeeded', 'original local task completing');
    const {result} = await f.node.assistantTasks.get(task.id, f.scope);
    assert.ok(result?.answer.includes(question));
    assert.deepEqual(result.citations.map(item => item.id), [f.evidenceId]);
  });
}
