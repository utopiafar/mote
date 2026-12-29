import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {chmod, lstat, mkdir, mkdtemp, readFile, symlink, unlink, utimes, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import test, {type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {HostRunControl} from '@mote/agent';
import {CHATGPT_PROVIDER} from '@mote/shared/models';
import {buildApp} from '../src/app.js';
import {appCleanup} from './fixtures/app-cleanup.js';
import {withFixtureOwnerModelWork} from './fixtures/model-authorization.js';
import {testDatabaseUrl} from './helpers/pg-test-harness.js';
import {admitQueryRun, askQuery, waitQueryRun} from './helpers/query-run.js';

const token = 'generated-lifecycle-owner';
const headers = {authorization: 'Bearer ' + token};
const endpoint = '/api/model-settings/chatgpt/';
const question = 'Give a short generated greeting.';
type Mode = 'normal' | 'before-send' | 'before-repair' | 'steer' | 'reject-logout';

// Keep a single awaited poll, including on an expected RED. No independent
// timeout can leave a retry reading a profile after teardown.
async function eventually(check: () => void | Promise<void>, timeoutMs: number) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    try { return await check(); }
    catch (error) {
      if (!(error instanceof assert.AssertionError) || performance.now() >= deadline) throw error;
    }
    await delay(10);
  }
}

async function fixture(t: TestContext, mode: Mode, options: {
  local?: boolean;
  beforeBoot?: (parent: string) => Promise<void>;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mote-account-lifecycle-'));
  const cleanup = appCleanup(t, root);
  const executable = join(root, 'codex.mjs'), home = join(root, 'cli');
  const dataDir = join(root, 'data'), parent = join(dataDir, '.mote-chatgpt'), managed = join(parent, 'account');
  const script = await readFile(new URL('./fixtures/codex-account-lifecycle.mjs', import.meta.url), 'utf8');
  await writeFile(executable, '#!' + process.execPath + '\n' + script, {mode: 0o700});
  await symlink(executable, join(root, 'codex'));
  await mkdir(home, {mode: 0o700});
  await writeFile(join(home, 'auth.json'), '', {mode: 0o600});
  await writeFile(join(root, 'events'), '');
  await writeFile(join(root, 'mode'), mode);
  await mkdir(parent, {recursive: true, mode: 0o700});
  await options.beforeBoot?.(parent);
  const events = async () => (await readFile(join(root, 'events'), 'utf8')).split('\n').filter(Boolean);
  let released: Promise<void> | undefined;
  const release = () => released ??= writeFile(join(root, 'release'), '');
  cleanup.beforeClose(release);
  for (const [key, value] of Object.entries({HOME: root, PATH: root + delimiter + process.env.PATH,
    CODEX_HOME: home, MOTE_CODEX_HOME: home, MOTE_CODEX_BIN: executable})) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const network = t.mock.method(globalThis, 'fetch', async () => { throw Error('Unexpected network request'); });
  cleanup.beforeClose(() => assert.equal(network.mock.callCount(), 0));
  const node = cleanup.own(await buildApp({
    path: join(root, 'mote.yaml'), privateCredential: {token, tokenPath: 'generated'},
    initialDocument: {
      version: 1, revision: 0, storage: {dataDir}, server: {host: '127.0.0.1', port: 0},
      diagnostics: {enabled: false, level: 'silent'},
      models: {codex: {executable, home}, deployment: {
        provider: options.local ? 'codex' : CHATGPT_PROVIDER.id, protocol: 'codex-app-server',
        model: 'generated-lifecycle-model', agentTimeoutMs: 20_000,
      }},
    },
  }, {backgroundWorker: false, databaseUrl: await testDatabaseUrl(dataDir)}));
  await node.app.ready();
  const command = (action: 'login' | 'logout') => node.app.inject({method: 'POST', url: endpoint + action, headers});
  const status = async () => {
    const response = await node.app.inject({url: endpoint + 'account', headers});
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  const login = async (replacement = false) => {
    if (replacement) await writeFile(join(root, 'replace'), '');
    const response = await command('login');
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().status, 'pending');
    await eventually(async () => assert.deepEqual(await status(), {
      status: 'connected', planType: replacement ? 'pro' : 'plus',
    }), 5000);
  };
  const logout = async () => {
    const response = await command('logout');
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json(), {status: 'signed_out'});
    await assert.rejects(lstat(managed), {code: 'ENOENT'});
    assert.ok(existsSync(join(home, 'auth.json')), 'the local CLI login must survive');
  };
  // Observe rejection immediately. A failed admission must surface its own
  // error, and a failed assertion at the barrier must still drain the work.
  const whileHeld = async <T, R>(event: string, work: Promise<T>, action: () => Promise<R>) => {
    let finished = false;
    const settled = Promise.allSettled([work]).then(([result]) => { finished = true; return result; });
    let result: PromiseSettledResult<T>, observation: R;
    try {
      await eventually(async () => {
        const log = await events();
        assert.ok(finished || log.includes('held ' + event), 'Expected paused ' + event + ', got ' + JSON.stringify(log));
      }, 8000);
      if (finished) {
        await work; // rethrow the original admission/transport error
        assert.fail('Work completed before paused ' + event + ', got ' + JSON.stringify(await events()));
      }
      observation = await action();
    } finally {
      await release();
      result = await settled;
    }
    return {result, observation};
  };
  const pausedQuery = async (id: string, action: () => Promise<void>) => {
    const {result} = await whileHeld('query plus', waitQueryRun(node.app, headers, id), action);
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  };
  const deliveries = async () => (await events()).filter(event => event.startsWith('turn/'));
  return {node, parent, managed, events, deliveries, whileHeld, pausedQuery, command, status, login, logout};
}

for (const mode of ['before-send', 'before-repair'] as const) for (const revoke of [false, true]) {
  const step = mode === 'before-send' ? 'first turn' : 'repair';
  test((revoke ? 'withdrawn evidence blocks the ' : 'control permits the authorized ') + step + ' after account/read', async t => {
    const f = await fixture(t, mode);
    await f.login();
    const id = '3c6f0d4e-7b72-4a0a-9c2e-5a1d8f2b7e64', previousSummary = 'GENERATED-SELECTED-CONTEXT';
    await f.node.store.ingest({
      id, deviceId: 'generated-device', deviceName: 'Generated fixture', platform: 'import', source: 'note',
      capturedAt: '2026-10-01T00:00:00Z', durationMs: 0, ocrText: previousSummary,
    });
    let allowed = true, checks = 0, denied = false;
    const failures: unknown[] = [];
    // This is the real Host context fence. Withdraw only this assembled input,
    // without aborting the session or changing the Codex account.
    const running = withFixtureOwnerModelWork(f.node, () => f.node.agent.query({
      question, taskContext: {turns: [], previousSummary},
      contextEvidenceDependencies: {version: 1, complete: true, ids: [id]},
      onTrace(event) { if (event.type === 'validation.failed') failures.push(event.payload); },
      assertContextAuthority() {
        checks++;
        if (!allowed) { denied = true; throw Error('Generated evidence withdrawn'); }
      },
    }));
    const previous = mode === 'before-repair' ? ['turn/start query'] : [];
    const {result} = await f.whileHeld('query plus', running, async () => {
      assert.ok(checks > 0);
      assert.deepEqual(await f.deliveries(), previous);
      assert.deepEqual(failures, mode === 'before-repair' ? [{reason: 'unretrieved_citation'}] : []);
      allowed = !revoke;
    });
    // A rejected publication cannot retract a prompt already sent over stdio.
    assert.deepEqual(await f.deliveries(), revoke ? previous : [...previous, 'turn/start query']);
    assert.equal(denied, revoke);
    assert.equal(result.status, revoke ? 'rejected' : 'fulfilled');
    if (result.status === 'fulfilled') assert.equal(result.value.answer, 'Generated answer');
    assert.equal((await f.events()).includes('selected context delivered'), !revoke || previous.length > 0);
  });
}

test('logout invalidates a successful account read already in flight before the first query turn', async t => {
  const f = await fixture(t, 'before-send');
  await f.login();
  const {id, response} = await admitQueryRun(f.node.app, headers, {question});
  assert.equal(response.statusCode, 202, response.body);
  const run = await f.pausedQuery(id, f.logout);
  assert.deepEqual(await f.deliveries(), []);
  assert.ok(['failed', 'cancelled'].includes(run.status), run.status);
});

test('a prepared ChatGPT query cannot send its repair under a replacement login', async t => {
  const f = await fixture(t, 'before-repair');
  await f.login();
  const {id, response} = await admitQueryRun(f.node.app, headers, {question});
  assert.equal(response.statusCode, 202, response.body);
  const run = await f.pausedQuery(id, async () => {
    assert.deepEqual(await f.deliveries(), ['turn/start query']);
    assert.ok((await f.events()).includes('unretrieved citation returned'));
    await f.logout();
    await f.login(true);
  });
  assert.deepEqual(await f.deliveries(), ['turn/start query']);
  assert.ok(['failed', 'cancelled'].includes(run.status), run.status);
  const fresh = await askQuery(f.node.app, headers, {question});
  assert.equal(fresh.answer, 'Generated answer');
});

test('logout invalidates the outstanding subscription read for a writable import repair', async t => {
  const f = await fixture(t, 'before-repair');
  await f.login();
  const response = await f.node.app.inject({method: 'POST', url: '/api/imports', headers, payload: {
    processing: 'preview', instruction: 'Prepare a generated preview.',
    files: [{name: 'generated.custom', dataBase64: Buffer.from('Generated import text').toString('base64')}],
  }});
  assert.equal(response.statusCode, 202, response.body);
  const id = response.json().id, work = f.node.importServices.importTasks.get(id);
  assert.ok(work);
  await f.whileHeld('import plus', work, async () => {
    assert.deepEqual(await f.deliveries(), ['turn/start import']);
    await f.logout();
  });
  assert.deepEqual(await f.deliveries(), ['turn/start import']);
  const job = await f.node.imports.get(id);
  assert.ok(['failed', 'cancelled', 'needs_configuration'].includes(job.status), job.status);
  assert.equal(job.preview, undefined);
});

for (const [local, logout] of [[false, false], [false, true], [true, true]] as const) {
  const revoked = logout && !local;
  const name = local ? 'control keeps local Codex steering active after ChatGPT logout'
    : revoked ? 'logout blocks steering on an active ChatGPT turn' : 'control permits steering while signed in to ChatGPT';
  test(name, async t => {
    const f = await fixture(t, 'steer', {local});
    await f.login();
    await withFixtureOwnerModelWork(f.node, async () => {
      let control: HostRunControl | undefined, acknowledged = false;
      const running = f.node.agent.query({question, onRuntimeControl(port) { control = port; }});
      const {result, observation: [delivery]} = await f.whileHeld('active turn', running, async () => {
        await eventually(() => assert.ok(control?.current()), 5000);
        const port = control!, target = port.current()!;
        if (logout) await f.logout();
        return Promise.allSettled([port.steer(target, 'Generated owner correction', () => { acknowledged = true; })]);
      });
      assert.deepEqual(await f.deliveries(), revoked ? ['turn/start query'] : ['turn/start query', 'turn/steer']);
      assert.equal(acknowledged, !revoked);
      assert.equal(delivery.status, revoked ? 'rejected' : 'fulfilled');
      assert.equal(result.status, revoked ? 'rejected' : 'fulfilled');
    });
  });
}

// Represent the disk image left by a crash after approval and before promotion.
// Backdate both the marker and directory instead of sleeping through the login TTL.
async function expire(directory: string) {
  const past = new Date(Date.now() - 11 * 60_000);
  for (const path of [join(directory, '.mote-managed'), directory]) await utimes(path, past, past);
}

async function seed(directory: string, marked = true) {
  await mkdir(directory, {mode: 0o700});
  for (const file of ['auth.json', 'config.toml', ...(marked ? ['.mote-managed'] : [])]) {
    await writeFile(join(directory, file), '', {mode: 0o600, flag: 'wx'});
  }
}

test('Central startup reclaims expired approved attempts without another login', async t => {
  const f = await fixture(t, 'normal', {beforeBoot: async parent => {
    const orphan = join(parent, 'pending-Old123');
    await seed(orphan);
    await expire(orphan);
  }});
  await eventually(async () => assert.rejects(lstat(join(f.parent, 'pending-Old123')), {code: 'ENOENT'}), 3000);
  assert.deepEqual(await f.status(), {status: 'signed_out'});
});

test('logout also reclaims an orphan that was fresh at restart and replacement login', async t => {
  const f = await fixture(t, 'normal', {beforeBoot: parent => seed(join(parent, 'pending-New123'))});
  await f.login();
  const orphan = join(f.parent, 'pending-New123');
  // Eager reconciliation by the exclusive owner at startup is also safe.
  if (existsSync(orphan)) await expire(orphan);
  await f.logout();
  await assert.rejects(lstat(orphan), {code: 'ENOENT'});
});

test('control preserves unmarked, non-private and linked directories and unrelated private state', async t => {
  const f = await fixture(t, 'normal', {beforeBoot: async parent => {
    await seed(join(parent, 'pending-Own000'), false);
    const unsafe = join(parent, 'pending-Bad000'), other = join(parent, 'unrelated');
    await seed(unsafe);
    await expire(unsafe);
    await chmod(unsafe, 0o755);
    await seed(other);
    await expire(other);
    await symlink(other, join(parent, 'pending-Lnk000'));
  }});
  await f.login();
  await f.logout();
  for (const name of ['pending-Own000', 'pending-Bad000', 'unrelated']) {
    assert.ok(existsSync(join(f.parent, name, 'auth.json')), name);
  }
  assert.ok((await lstat(join(f.parent, 'pending-Lnk000'))).isSymbolicLink());
});

test('a missing config in the verified managed home permits local logout and fresh device login', async t => {
  const f = await fixture(t, 'normal');
  await f.login();
  await unlink(join(f.managed, 'config.toml'));
  assert.deepEqual(await f.status(), {status: 'unavailable'});
  await f.logout();
  await f.login(true);
  assert.ok((await lstat(join(f.managed, 'config.toml'))).isFile());
});

test('control refuses to remove or claim an account directory without an ownership marker', async t => {
  const f = await fixture(t, 'normal', {beforeBoot: parent => seed(join(parent, 'account'), false)});
  assert.deepEqual(await f.status(), {status: 'unavailable'});
  for (const action of ['logout', 'login'] as const) {
    assert.ok((await f.command(action)).statusCode >= 400);
    assert.ok(existsSync(join(f.managed, 'auth.json')));
    assert.ok(!existsSync(join(f.managed, '.mote-managed')));
  }
  assert.deepEqual(await f.events(), []);
});

test('official account/logout is acknowledged with params omitted, independently of local cleanup', async t => {
  const f = await fixture(t, 'normal');
  await f.login();
  await f.logout();
  assert.deepEqual(await f.events(), ['logout accepted']);
});

test('control disconnects the local subscription after a genuine account/logout RPC failure', async t => {
  const f = await fixture(t, 'reject-logout');
  await f.login();
  await f.logout();
  assert.deepEqual(await f.events(), ['logout rejected']);
  assert.deepEqual(await f.status(), {status: 'signed_out'});
});
