import assert from 'node:assert/strict';
import fs, {lstat, mkdir, mkdtemp, readFile, realpath, symlink, writeFile} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import test, {type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {CHATGPT_PROVIDER} from '@mote/shared/models';
import {buildApp} from '../src/app.js';
import {deploymentModelSettingsSchema} from '../src/model-settings.js';
import {appCleanup} from './fixtures/app-cleanup.js';
import {testDatabaseUrl} from './helpers/pg-test-harness.js';
import {admitQueryRun, askQuery, readQueryTurn, waitQueryRun} from './helpers/query-run.js';

const token = 'generated-edge-owner';
const headers = {authorization: 'Bearer ' + token};

async function profile(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mote-account-edges-')));
  const cleanup = appCleanup(t, root);
  const dataDir = join(root, 'data'), parent = join(dataDir, '.mote-chatgpt');
  const executable = join(root, 'codex.mjs'), home = join(root, 'cli');
  const script = await readFile(new URL('./fixtures/codex-account-lifecycle.mjs', import.meta.url), 'utf8');
  await writeFile(executable, '#!' + process.execPath + '\n' + script, {mode: 0o700});
  await symlink(executable, join(root, 'codex'));
  await mkdir(home, {mode: 0o700});
  await writeFile(join(home, 'auth.json'), '', {mode: 0o600});
  await writeFile(join(root, 'events'), '');
  await writeFile(join(root, 'mode'), 'steer');
  await mkdir(parent, {recursive: true, mode: 0o700});
  for (const [key, value] of Object.entries({HOME: root, PATH: root + delimiter + process.env.PATH,
    CODEX_HOME: home, MOTE_CODEX_HOME: home, MOTE_CODEX_BIN: executable})) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const network = t.mock.method(globalThis, 'fetch', async () => { throw Error('Unexpected network request'); });
  cleanup.beforeClose(() => assert.equal(network.mock.callCount(), 0));
  const databaseUrl = await testDatabaseUrl(dataDir);
  const start = async (models: Record<string, unknown>) => {
    const node = cleanup.own(await buildApp({
      path: join(root, 'mote.yaml'), privateCredential: {token, tokenPath: 'generated'},
      initialDocument: {
        version: 1, revision: 0, storage: {dataDir}, server: {host: '127.0.0.1', port: 0},
        diagnostics: {enabled: false, level: 'silent'}, execution: {interactiveConcurrency: 1},
        models: {codex: {executable, home}, ...models},
      },
    }, {backgroundWorker: false, databaseUrl}));
    await node.app.ready();
    return node;
  };
  const events = async () => (await readFile(join(root, 'events'), 'utf8')).split('\n').filter(Boolean);
  return {root, parent, start, events};
}

for (const replace of [false, true]) {
  test(replace ? 'a queued ChatGPT query cannot deliver its prompt under a replacement login'
    : 'control delivers a queued ChatGPT query under the original login', async t => {
    const {root, start, events} = await profile(t);
    const local = {provider: 'codex', protocol: 'codex-app-server', model: 'generated-local', agentTimeoutMs: 20_000};
    const {app, queryRuns} = await start({
      deployment: local,
      profiles: [{id: 'subscription', name: 'Subscription', settings: deploymentModelSettingsSchema.parse({
        ...local, provider: CHATGPT_PROVIDER.id, model: 'generated-subscription',
      })}],
    });
    const account = async (action: 'login' | 'logout' | 'account') => {
      const response = await app.inject({method: action === 'account' ? 'GET' : 'POST',
        url: '/api/model-settings/chatgpt/' + action, headers});
      assert.equal(response.statusCode, 200, response.body);
      return response.json();
    };
    const login = async (planType: 'plus' | 'pro') => {
      if (planType === 'pro') await writeFile(join(root, 'replace'), '');
      assert.equal((await account('login')).status, 'pending');
      const deadline = performance.now() + 5000;
      let state = await account('account');
      while (state.status === 'pending' && performance.now() < deadline) {
        await delay(10);
        state = await account('account');
      }
      assert.deepEqual(state, {status: 'connected', planType});
    };
    await login('plus');
    let blocker, queued;
    try {
      blocker = await admitQueryRun(app, headers, {question: 'Hold the local Codex slot.'});
      assert.equal(blocker.response.statusCode, 202, blocker.response.body);
      const deadline = performance.now() + 8000;
      while (!(await events()).includes('held active turn')) {
        const run = await queryRuns.get(blocker.id);
        assert.equal(run.status, 'running', JSON.stringify(run));
        assert.ok(performance.now() < deadline, 'Local Codex did not reach turn/start');
        await delay(10);
      }
      // Only this prompt contains the marker recorded by the synthetic App Server.
      queued = await admitQueryRun(app, headers, {modelProfileId: 'subscription', question: 'Explain GENERATED-SELECTED-CONTEXT.'});
      assert.equal(queued.response.statusCode, 202, queued.response.body);
      const {execution} = await queryRuns.get(queued.id);
      assert.equal(execution?.status, 'queued');
      assert.equal(execution?.attempts, 0);
      if (replace) {
        assert.deepEqual(await account('logout'), {status: 'signed_out'});
        await login('pro');
      }
    } finally {
      await writeFile(join(root, 'release'), '');
    }
    const first = await readQueryTurn(app, headers, await waitQueryRun(app, headers, blocker.id));
    assert.equal(first.modelSelection?.provider, 'codex');
    const run = await waitQueryRun(app, headers, queued.id);
    const log = await events();
    if (replace) {
      const fresh = await askQuery(app, headers, {modelProfileId: 'subscription', question: 'A fresh request.'});
      assert.equal(fresh.modelSelection?.provider, CHATGPT_PROVIDER.id);
      assert.equal(fresh.answer, 'Generated answer');
    }
    assert.equal(log.includes('selected context delivered'), !replace, 'Delivery of the prompt accepted under Plus');
    assert.equal(log.filter(event => event === 'turn/start query').length, replace ? 1 : 2);
    if (replace) {
      assert.ok(['failed', 'cancelled'].includes(run.status), JSON.stringify(run));
    } else {
      const answer = await readQueryTurn(app, headers, run);
      assert.equal(answer.modelSelection?.provider, CHATGPT_PROVIDER.id);
      assert.equal(answer.answer, 'Generated answer');
    }
  });
}

for (const denied of [false, true]) {
  test(denied ? 'Central still serves HTTP model settings when pending login removal fails'
    : 'control reclaims a removable pending login on HTTP model startup', async t => {
    const {parent, start, events} = await profile(t);
    const orphan = join(parent, 'pending-Old123');
    await mkdir(orphan, {mode: 0o700});
    for (const file of ['.mote-managed', 'config.toml', 'auth.json']) {
      await writeFile(join(orphan, file), '', {mode: 0o600});
    }
    // Inject the same unlink failure even when the test owner can bypass mode 0500.
    const remove = fs.rm;
    let attempted = false;
    const removal = t.mock.method(fs, 'rm', async (...args: Parameters<typeof remove>) => {
      if (args[0] === orphan) {
        attempted = true;
        if (denied) throw Object.assign(Error('Generated pending directory removal denied'), {code: 'EACCES'});
      }
      return remove(...args);
    });
    try {
      syncBuiltinESMExports();
      const {app} = await start({deployment: {
        provider: 'openai', protocol: 'openai-responses', baseUrl: 'https://generated.invalid/v1',
        model: 'generated-http', apiKey: 'generated-unused',
      }});
      assert.ok(attempted, 'Startup must encounter the marked pending login');
      const view = await app.inject({url: '/api/model-settings', headers});
      assert.equal(view.statusCode, 200, view.body);
      assert.equal(view.json().settings.provider, 'openai');
      assert.equal(view.json().settings.model, 'generated-http');
      if (!denied) await assert.rejects(lstat(orphan), {code: 'ENOENT'});
      assert.deepEqual(await events(), []);
    } finally {
      removal.mock.restore();
      syncBuiltinESMExports();
    }
  });
}
