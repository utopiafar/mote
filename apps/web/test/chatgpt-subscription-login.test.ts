import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import test, {type TestContext} from 'node:test';
import React, {act} from 'react';
import type {ModelSettingsView} from '@mote/shared/models';
import {buildApp} from '../../server/src/app.js';
import {appCleanup} from '../../server/test/fixtures/app-cleanup.js';
import {askQuery, runQuery} from '../../server/test/helpers/query-run.js';
import {readAgentCredential} from '../../server/test/login-fixture.js';
import type {Api} from '../src/api';
import {ModelProfiles} from '../src/plugins/models-processing/ModelProfiles';
import {chatDom, injectedApi} from './fixtures/chat-dom';

const verificationUrl = 'https://auth.openai.com/codex/device';
const login = '/api/model-settings/chatgpt/login';
const account = '/api/model-settings/chatgpt/account';
const token = 'generated-model-settings-owner';
const headers = {authorization: 'Bearer ' + token};

async function central(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'mote-chatgpt-login-'));
  const cleanup = appCleanup(t, directory);
  const executable = join(directory, 'codex.mjs'), home = join(directory, 'cli');
  const script = await readFile(new URL('./fixtures/codex-device-login.mjs', import.meta.url), 'utf8');
  await writeFile(executable, '#!' + process.execPath + '\n' + script, {mode: 0o700});
  await symlink(executable, join(directory, 'codex'));
  await mkdir(home, {mode: 0o700});
  await writeFile(join(home, 'auth.json'), '', {mode: 0o600});
  await writeFile(join(directory, 'events'), '');

  // Even an accidental fallback must stay on the generated CLI and profile.
  const overrides = {PATH: directory + delimiter + process.env.PATH, HOME: directory,
    CODEX_HOME: home, MOTE_CODEX_HOME: home, MOTE_CODEX_BIN: executable};
  for (const [key, value] of Object.entries(overrides)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const network = t.mock.method(globalThis, 'fetch', async () => { throw Error('Unexpected external request'); });
  const node = cleanup.own(await buildApp({
    path: join(directory, 'mote.yaml'), privateCredential: {token, tokenPath: 'generated'},
    initialDocument: {
      version: 1, revision: 0, storage: {dataDir: join(directory, 'data')},
      server: {host: '127.0.0.1', port: 0}, diagnostics: {enabled: false, level: 'silent'},
      models: {codex: {executable, home}, deployment: {
        provider: 'openai', protocol: 'openai-responses', baseUrl: 'https://generated.invalid/v1',
        model: 'existing-http-model', apiKey: 'generated-http-key',
      }},
    },
  }, {backgroundWorker: false}));
  await node.app.ready();
  return {
    node, network, directory,
    approve: () => writeFile(join(directory, 'approve-device'), ''),
    switchToKey: () => writeFile(join(directory, 'switch-to-key'), ''),
    events: () => readFile(join(directory, 'events'), 'utf8'),
  };
}

async function newConnection(t: TestContext) {
  const {root, d, w, waitFor, click, element} = await chatDom(t, '#/system/models');
  w.scrollTo = () => {};
  const fixture = await central(t);
  const {app} = fixture.node;
  const api = injectedApi(app, headers) as Api;
  const settings = () => api.request<ModelSettingsView>('/api/model-settings');
  const before = await settings();
  let saved = false;
  await act(async () => root.render(React.createElement(ModelProfiles, {
    api, revision: before.revision, onApplied: () => { saved = true; },
  })));
  await waitFor(() => d.querySelector('.model-connections-heading button:enabled'), 'load model connections');
  await click('.model-connections-heading button');
  const provider = 'select[aria-label="服务商类型"]';
  await waitFor(() => d.querySelector(provider), 'open new connection editor');
  const providerMenu = element<HTMLSelectElement>(provider);
  async function select(selector: string, value: string) {
    const menu = element<HTMLSelectElement>(selector);
    await act(async () => {
      menu.value = value;
      assert.equal(menu.value, value);
      menu.dispatchEvent(new w.Event('change', {bubbles: true}));
    });
  }
  async function saveAndAsk(type: 'apiKey' | 'chatgpt') {
    const picker = 'select[aria-label="快捷选择模型"]', model = 'fixture-' + type;
    await waitFor(() => d.querySelector(picker + ' option[value="' + model + '"]'), 'catalog for ' + type);
    await select(picker, model);
    const selectedProvider = providerMenu.value;
    saved = false;
    await click('.config-draft-footer button.primary');
    await waitFor(() => saved, 'save the new connection');
    // Leave settings so the query cannot rely on a mounted login or catalog UI.
    await act(async () => root.render(null));
    const view = await settings();
    assert.deepEqual(view.defaults, before.defaults);
    assert.deepEqual(view.profiles.find(p => p.readOnly), before.profiles.find(p => p.readOnly));
    assert.equal(view.settings.apiKeyConfigured, true);
    assert.doesNotMatch(JSON.stringify(view), /generated-http-key|MOTE-7429|generated@example\.invalid/);
    const profile = view.profiles.find(p => !p.readOnly && p.settings.model === model);
    assert.ok(profile);
    assert.equal(profile.settings.provider, selectedProvider);
    assert.equal(profile.settings.protocol, 'codex-app-server');
    assert.equal(profile.settings.apiKeyConfigured, false);
    assert.equal(profile.settings.baseUrl, '');
    const input = {question: 'Give a short generated greeting.', modelProfileId: profile.id};
    const result = await askQuery(app, headers, input);
    assert.equal(result.modelSelection?.profileId, profile.id);
    assert.equal(result.answer, 'Generated reply from ' + type + ' using ' + model);
    assert.equal(fixture.network.mock.callCount(), 0);
    return input;
  }
  return {...fixture, d, waitFor, element, provider: providerMenu,
    choose: (value: string) => select(provider, value), saveAndAsk};
}

test('existing OpenAI API key and local Codex presets still work without a device login', async t => {
  const f = await newConnection(t);
  await f.choose('openai');
  assert.equal(f.element<HTMLSelectElement>('select[aria-label="接口协议"]').value, 'openai-responses');
  assert.ok(f.d.querySelector('select[aria-label="API key 操作"]'));
  await f.choose('codex');
  await f.saveAndAsk('apiKey');
  assert.doesNotMatch(await f.events(), /account\/login/);
});

test('a ChatGPT subscription signs in by device code and runs a saved model with that account only', async t => {
  const f = await newConnection(t);
  const subscription = Array.from(f.provider.options).find(option => /ChatGPT/i.test(option.text));
  assert.ok(subscription, 'Model settings must offer ChatGPT subscription separately from OpenAI API key');
  assert.notEqual(subscription.value, 'openai');
  assert.notEqual(subscription.value, 'codex');
  await f.choose(subscription.value);
  assert.equal(f.d.querySelector('select[aria-label="API key 操作"]'), null);
  const button = () => Array.from(f.d.querySelectorAll('button')).find(b => /登录/.test(b.textContent!) && !b.disabled);
  await f.waitFor(button, 'offer ChatGPT sign-in');
  assert.doesNotMatch(await f.events(), /account\/login/);
  await act(async () => button()!.click());
  await f.waitFor(() => f.d.body.textContent!.includes('MOTE-7429'), 'display the one-time code');
  assert.ok(f.d.querySelector('a[href="' + verificationUrl + '"]'));
  assert.doesNotMatch(f.d.body.textContent!, /已登录|已连接/);
  assert.match(await f.events(), /account\/login\/start chatgptDeviceCode/);
  await f.approve();
  await f.waitFor(() => /已登录|已连接/.test(f.d.body.textContent!), 'show verified ChatGPT login');
  assert.match(f.d.body.textContent!, /Plus/i);
  assert.doesNotMatch(f.d.body.textContent!, /MOTE-7429/);
  assert.match(await f.events(), /account\/read chatgpt/);
  assert.doesNotMatch(await f.events(), /turn\/start/);
  const input = await f.saveAndAsk('chatgpt');
  assert.doesNotMatch(await readFile(join(f.directory, 'mote.yaml'), 'utf8'), /MOTE-7429|generated@example\.invalid/);

  // Simulate a changed CLI auth mode after saving. No paid turn may start.
  await f.switchToKey();
  const offset = (await f.events()).length;
  const denied = await runQuery(f.node.app, headers, input);
  assert.equal(denied.run?.status, 'failed');
  const subsequent = (await f.events()).slice(offset);
  assert.match(subsequent, /account\/read apiKey/);
  assert.doesNotMatch(subsequent, /thread\/start|turn\/start/);
  assert.equal(f.network.mock.callCount(), 0);
});

test('only the owner can start or inspect login and a success notification alone cannot confirm a subscription', async t => {
  const f = await central(t);
  const {app, connections} = f.node;
  const start = await app.inject({method: 'POST', url: login, headers});
  assert.equal(start.statusCode, 200, start.body);
  assert.equal(start.headers['cache-control'], 'no-store');
  assert.deepEqual(start.json(), {status: 'pending', verificationUrl, userCode: 'MOTE-7429'});
  const agent = await readAgentCredential(connections);
  for (const [method, url] of [['POST', login], ['GET', account]] as const) {
    assert.equal((await app.inject({method, url})).statusCode, 401);
    assert.equal((await app.inject({method, url, headers: {authorization: 'Bearer ' + agent.token}})).statusCode, 403);
  }
  const status = async () => {
    const reply = await app.inject({url: account, headers});
    assert.equal(reply.statusCode, 200, reply.body);
    assert.equal(reply.headers['cache-control'], 'no-store');
    assert.doesNotMatch(reply.body, /MOTE-7429|generated-http-key/);
    return reply.json().status;
  };
  assert.equal(await status(), 'pending');
  await f.switchToKey();
  await f.approve();
  await t.waitFor(async () => assert.equal(await status(), 'failed'), {timeout: 5000});
  assert.match(await f.events(), /account\/read apiKey/);
  assert.doesNotMatch(await f.events(), /thread\/start|turn\/start/);
});
