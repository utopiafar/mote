import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test, {type TestContext} from 'node:test';
import {pageHash, type PluginSourceContribution, type ServiceItem} from '@mote/shared';
import {configureLocale} from '@mote/shared/i18n';
import {JSDOM} from 'jsdom';
import React, {act} from 'react';
import {buildApp} from '../../server/src/app';
import {ApiError, type Api} from '../src/api';
import {webFeatures} from '../src/features/registry';
import type {PageProps} from '../src/features/types';
import {readPage, workspaceNavigation} from '../src/navigation';
import {agentAccess} from '../src/plugins/agent-access/plugin';
import {ask} from '../src/plugins/ask/plugin';
import {pluginContributions} from '../src/plugins/default-inventory';
import {connections, sources} from '../src/plugins/sources/plugin';
import {ConnectionsPage} from '../src/plugins/sources/ConnectionsPage';
import {BundledConnector} from '../src/plugins/sources/BundledConnector';
import {connectionTarget} from '../src/plugins/sources/connection-services';
import {resources} from '../src/resource-cache';
import {useHashChoice} from '../src/useHashChoice';
import {NavStateContext, navStateReader, useNavStateRead} from '../src/use-nav-state';
import {WorkspaceSidebar} from '../src/WorkspaceSidebar';

configureLocale(() => 'zh-CN');
const servicesPath = '/api/connections/services';
const scanPath = '/api/assistant/onboarding';
const gmail = {id: 'generated-inbox', name: 'Generated inbox', kind: 'gmail', platform: 'import', deviceId: 'generated-mail'} as const;
const device = {id: 'generated-device-files', name: 'Generated device files', kind: 'local-files', platform: 'macos', deviceId: 'generated-mac'} as const;
const lastRun = '00000000-0000-4000-8000-000000000101';
const newRun = '00000000-0000-4000-8000-000000000102';
const gmailCard: ServiceItem = {id: 'gmail', name: 'Generated Gmail', kind: 'service', state: 'connected',
  jobs: [], tools: [], actions: ['sync', 'dry-run', 'pause', 'remove']};

async function dom(t: TestContext, route = pageHash('connections')) {
  const browser = new JSDOM('<div id="root"></div>', {url: 'https://generated.invalid/' + route, pretendToBeVisual: true});
  const {window} = browser;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries({window, document: window.document, navigator: window.navigator, HTMLElement: window.HTMLElement,
    location: window.location, sessionStorage: window.sessionStorage, IS_REACT_ACT_ENVIRONMENT: true})) {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, {value, configurable: true, writable: true});
  }
  const {createRoot} = await import('react-dom/client');
  const root = createRoot(window.document.getElementById('root')!);
  t.after(async () => {
    await act(async () => root.unmount());
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
    window.close();
  });
  return {window, document: window.document, render: (node: React.ReactNode) => act(async () => root.render(node))};
}

async function central(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'mote-connections-page-'));
  const token = randomUUID() + randomUUID();
  const node = await buildApp({
    path: join(directory, 'mote.yaml'), privateCredential: {token, tokenPath: join(directory, 'owner-token')},
    initialDocument: {version: 1, revision: 0, storage: {dataDir: directory, maxExportBytes: 4 * 1024 * 1024},
      server: {profile: 'test', host: '127.0.0.1', port: 0, allowedOrigins: []}, execution: {insightIntervalHours: 0},
      models: {deployment: {model: '', apiKey: '', allowUnauthenticatedLocal: false, protocol: 'deepseek', reasoningEffort: 'high'}, embedding: {model: '', baseUrl: '', apiKey: ''}},
      connectors: {directory: join(directory, 'connectors'), mcpEnabled: true, mcpReadToken: randomUUID() + randomUUID(), syncIntervalMs: 300_000}},
  }, {backgroundWorker: false, agent: {configured: false, query: async () => {throw new Error('Unexpected model call');}, close: async () => {}}});
  t.after(async () => {await node.app.close(); await rm(directory, {recursive: true, force: true});});
  const writes: Array<{method: string; path: string}> = [];
  async function raw(path: string, init?: RequestInit) {
    init?.signal?.throwIfAborted();
    const method = (init?.method ?? 'GET') as 'GET' | 'POST' | 'PATCH' | 'DELETE';
    if (method !== 'GET') writes.push({method, path});
    const response = await node.app.inject({url: path, method,
      headers: {...Object.fromEntries(new Headers(init?.headers)), authorization: 'Bearer ' + token},
      ...(init?.body ? {payload: JSON.parse(String(init.body))} : {}),
    });
    init?.signal?.throwIfAborted();
    if (response.statusCode >= 400) throw new ApiError('Generated request failed', response.statusCode);
    return new Response(response.body || null, {status: response.statusCode, headers: new Headers(response.headers as Record<string, string>)});
  }
  const api = {raw, request: async (path: string, init?: RequestInit) => (await raw(path, init)).json()} as Api;
  return {node, api, writes};
}

async function installPages(t: TestContext) {
  for (const plugin of [sources, connections, agentAccess]) {
    const installed = await webFeatures.install({id: plugin.id, version: '1', components: []}, pluginContributions(plugin));
    t.after(async () => {await act(async () => installed.dispose());});
  }
}

const readLocationPage = (hash: string) => readPage(hash);
function Workspace({api}: {api: Api}) {
  const nav = useNavStateRead(api);
  const [page] = useHashChoice('page', readLocationPage);
  return React.createElement(NavStateContext.Provider, {value: nav.value},
    React.createElement(WorkspaceSidebar, {groups: workspaceNavigation(), page, onPage: () => {}}),
    webFeatures.page(page)?.render({api, onPage: () => {}, onOpen: () => {}} as PageProps));
}

function find<T extends Element>(document: ParentNode, selector: string) {
  const element = document.querySelector<T>(selector);
  assert.ok(element, `Expected ${selector}`);
  return element;
}

function button(root: ParentNode, label: string) {
  const value = [...root.querySelectorAll('button')].find(element => element.textContent === label);
  assert.ok(value, `Expected action ${label}`);
  return value;
}

async function until(check: () => boolean) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (check()) return;
    await act(async () => {await new Promise(resolve => setTimeout(resolve, 10));});
  }
  assert.fail('Generated interface did not settle');
}

test('CN3-01 CN1 revision replaces expired authorization actions and NV2 lights the Connections badge', async t => {
  const {api, node, writes} = await central(t);
  await installPages(t);
  const {document, render} = await dom(t);
  node.sources.register(gmail);
  node.sources.register(device);
  const at = new Date().toISOString();
  node.sources.reportStatus(gmail.id, {state: 'idle', lastSyncAt: at,
    coverage: {state: 'complete', window: {to: at}, processed: 0, remaining: 0, failed: 0, limitations: [], updatedAt: at}});

  await render(React.createElement(Workspace, {api}));
  await until(() => Boolean(document.querySelector('[data-service-id=gmail]')));
  const card = () => find(document, '[data-service-id=gmail]');
  const actions = () => [...card().querySelectorAll<HTMLElement>('[data-action]')].map(element => element.dataset.action);
  const badge = () => document.querySelector('[data-nav-item=connections] [data-nav-badge=connections]');
  assert.equal(card().getAttribute('data-state'), 'connected');
  assert.deepEqual(actions(), ['sync', 'dry-run', 'settings']);
  assert.equal(find(card(), '[role=switch]').getAttribute('aria-checked'), 'true');
  assert.equal(find(card(), '[data-job-kind=gmail] time').getAttribute('datetime'), at);
  assert.match(find(card(), '[data-job-kind=gmail]').textContent ?? '', /0/);
  assert.equal(document.querySelector('[data-service-id=local-files]'), null);
  assert.equal(document.querySelector('a[href^="#/connections/pair"]'), null);
  assert.equal(badge(), null);
  assert.equal(readPage('#/connections/access/agent'), 'agentView');
  assert.equal(readPage('#/agent?tab=input'), 'agentView');
  assert.equal(webFeatures.page('deviceConnections')?.section, 'connections');

  await act(async () => find<HTMLButtonElement>(card(), '[data-action=dry-run]').click());
  await until(() => Boolean(card().querySelector('p[role=status]')));
  assert.deepEqual(writes, [{method: 'POST', path: `${servicesPath}/gmail/dry-run`}]);

  await act(async () => find<HTMLButtonElement>(card(), '[role=switch]').click());
  await until(() => card().getAttribute('data-state') === 'paused');
  assert.equal(find(card(), '[role=switch]').getAttribute('aria-checked'), 'false');
  assert.deepEqual(actions(), ['settings']);
  await act(async () => find<HTMLButtonElement>(card(), '[role=switch]').click());
  await until(() => card().getAttribute('data-state') === 'connected');
  assert.deepEqual(writes.slice(1), Array.from({length: 2}, () => ({method: 'PATCH', path: '/api/plugin-builds/bundled%3Agmail'})));

  node.sources.reportStatus(gmail.id, {state: 'permission_required', code: 'generated_auth_expired'});
  await act(async () => navStateReader(api).refresh());
  await until(() => Boolean(badge()) && card().getAttribute('data-state') === 'reauth');
  assert.deepEqual(actions(), ['reauth', 'settings']);
  assert.equal(card().querySelector('[role=switch]'), null);
  assert.equal(find(card(), '[data-action=reauth]').getAttribute('href'), pageHash('connections', {setup: 'gmail'}));
});

test('CN3-01 an installed external connector keeps its card and reauthorization when its ID differs from its source kind', async t => {
  const {api, node} = await central(t);
  const kind = 'mote.fixture.research-record', sourceId = 'fixture-research-source';
  const serviceId = 'fixture-research-connector', packageId = 'mote.fixture.research';
  node.sources.capabilities.register(kind, {lifecycle: 'continuous', discovery: 'explicit-selection', listening: 'polling',
    readOriginal: 'none', synchronization: 'revisions', externalWrite: false});
  node.sources.register({id: sourceId, name: 'Generated research source', kind, deviceId: 'generated-import', platform: 'import',
    retention: 'snapshot', enabled: true});
  const at = new Date().toISOString();
  node.sources.reportStatus(sourceId, {state: 'idle', lastSyncAt: at,
    coverage: {state: 'complete', window: {to: at}, processed: 2, remaining: 0, failed: 0, limitations: [], updatedAt: at}});
  const build = node.store.db.prepare("INSERT INTO plugin_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'plugin_build_instance','1','',?,1,?,?)");
  const putBuild = (id: string, json: string) => build.run('pbi:'+id,id,json,at,at);
  putBuild(packageId, JSON.stringify({
    id: packageId, packageId, kind: 'package', desired: null, observed: 'stopped', blockers: [],
    package: {view: {state: 'installed'}, manifest: {
      name: 'Generated research connector',
      sourceCatalog: [{id: serviceId, title: 'Generated research connector', kinds: [kind]}],
      actionCapabilities: [{id: 'fixture.research.tool'}],
    }},
  }));
  putBuild('fixture-research-instance', JSON.stringify({
    id: 'fixture-research-instance', packageId, kind: 'instance',
    desired: {packageId, version: '1', configurationRevision: 1}, observed: 'active', blockers: [],
    instance: {view: {packageId, desired: true, observed: 'ready', issues: [],
      capabilities: [{id: 'fixture.research.tool', state: 'verified'}]}},
  }));

  const {document, render} = await dom(t);
  await render(React.createElement(ConnectionsPage, {api}));
  const card = () => document.querySelector<HTMLElement>(`[data-service-id="${serviceId}"]`);
  const actions = () => [...card()!.querySelectorAll<HTMLElement>('[data-action]')].map(element => element.dataset.action);
  await until(() => Boolean(card()));
  assert.equal(card()!.getAttribute('data-state'), 'connected');
  assert.equal(card()!.querySelector(`[data-job-kind="${kind}"] time`)?.getAttribute('datetime'), at);
  assert.match(card()!.querySelector(`[data-job-kind="${kind}"]`)!.textContent ?? '', /2/);
  assert.equal(card()!.querySelector('[aria-label="助理工具"] code')?.textContent, 'fixture.research.tool');
  assert.deepEqual(actions(), ['dry-run', 'settings']);
  assert.equal(card()!.querySelector('[data-action=reauth]'), null);
  assert.equal(card()!.querySelector('[role=switch]')?.getAttribute('aria-checked'), 'true');

  node.sources.register(gmail);
  node.sources.reportStatus(gmail.id, {state: 'idle', lastSyncAt: at,
    coverage: {state: 'complete', window: {to: at}, processed: 0, remaining: 0, failed: 0, limitations: [], updatedAt: at}});
  node.sources.reportStatus(sourceId, {state: 'permission_required', code: 'generated_auth_expired'});
  await act(async () => resources(api).invalidate(path => path === servicesPath || path === '/api/sources'));
  await until(() => card()?.getAttribute('data-state') === 'reauth' && Boolean(document.querySelector('[data-service-id=gmail]')));
  assert.deepEqual(actions(), ['reauth', 'settings']);
  assert.equal(card()!.querySelector('[role=switch]'), null);
  const href = card()!.querySelector('[data-action=reauth]')?.getAttribute('href');
  assert.equal(href, pageHash('connections', {sourceId}));
  assert.equal(card()!.querySelector('[data-action=settings]')?.getAttribute('href'), href);
});

test('CN3-01 a paused installed connector keeps its card through its declared kinds when no fetch job remains', () => {
  const service: ServiceItem = {id: 'fixture-research-connector', name: 'Generated research connector', kind: 'service',
    state: 'paused', jobs: [], tools: [], actions: ['resume', 'remove']};
  const source = {id: 'fixture-research-source', name: 'Generated research source', kind: 'mote.fixture.research-record',
    deviceId: 'generated-import', platform: 'import', retention: 'snapshot', enabled: false,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z'} as const;
  const contribution: PluginSourceContribution = {packageId: 'mote.fixture.research', packageName: 'Generated research connector',
    contributionId: 'fixture-research-connector', title: 'Generated research connector', body: 'Generated body', note: 'Generated note',
    icon: 'link', kinds: ['mote.fixture.research-record'],
    target: {pageId: 'sources', href: '#/connections?setup=fixture-research-connector'}, state: 'enabled'};
  const target = connectionTarget(service, [source], [contribution]);
  assert.equal(target?.settings, '#/connections?setup=fixture-research-connector');
  assert.deepEqual(target?.control, {packageId: 'mote.fixture.research', contributionId: 'fixture-research-connector'});
});

test('CN3-02 cancelling preserves AI access and confirmation removes the row and revokes the credential', async t => {
  const {api, node, writes} = await central(t);
  node.sources.register(gmail);
  const create = (label: string) => api.request<{credential: {id: string}; config: {mcpServers: {mote: {headers: {Authorization: string}}}}}>(
    '/api/connections/mcp', {method: 'POST', body: JSON.stringify({label, access: 'read', serverUrl: 'https://generated.invalid'})});
  const first = await create('Generated read agent');
  const second = await create('Generated other agent');
  const id = first.credential.id;
  const authorization = first.config.mcpServers.mote.headers.Authorization;
  const {document, render} = await dom(t);
  await render(React.createElement(ConnectionsPage, {api}));
  const row = () => document.querySelector(`[data-access-id="${id}"]`);
  await until(() => Boolean(row()?.querySelector('button:not(:disabled)')));
  assert.ok(!document.body.textContent!.includes(authorization));
  assert.ok(!document.querySelector('textarea'));

  await act(async () => find<HTMLButtonElement>(row()!, 'button').click());
  await act(async () => button(find(document, '[role=dialog]'), '取消').click());
  assert.ok(row() && node.connections.authenticate(authorization));
  assert.equal(writes.filter(write => write.method === 'DELETE').length, 0);

  await act(async () => find<HTMLButtonElement>(row()!, 'button').click());
  const confirm = button(find(document, '[role=dialog]'), '确认撤销');
  await act(async () => {confirm.click(); confirm.click();});
  await until(() => row() === null);
  assert.deepEqual(writes.filter(write => write.method === 'DELETE'), [{method: 'DELETE', path: '/api/connections/' + id}]);
  assert.ok(!node.connections.authenticate(authorization), 'the revoked bearer no longer authenticates');
  assert.ok(node.connections.authenticate(second.config.mcpServers.mote.headers.Authorization), 'the other bearer still authenticates');
  assert.ok(document.querySelector(`[data-access-id="${second.credential.id}"]`));
});

test('CN3-03 CT1 selection links to the real Chat page and its progress follows the generated run', async t => {
  await installPages(t);
  const askInstalled = await webFeatures.install({id: ask.id, version: '1', components: []}, pluginContributions(ask));
  t.after(async () => {await act(async () => askInstalled.dispose());});
  const {document, window, render} = await dom(t, pageHash('connections', {onboarding: lastRun}));
  const chatId = '00000000-0000-4000-8000-000000000103';
  const requests: unknown[] = [];
  let state = 'running';
  const counts = {sources: 1, materials: 7, memories: 2, ideas: 4, feed: 3};
  const api = {request: async (path: string, init?: RequestInit) => {
    if (path === servicesPath) return {revision: 'generated-services', services: [gmailCard]};
    if (path === '/api/sources') return {items: [gmail, device]};
    if (path === `${scanPath}/${lastRun}`) return {state: 'completed', counts};
    if (path === `${scanPath}/${newRun}`) return {state, counts};
    if (path === scanPath && init?.method === 'POST') {
      requests.push(JSON.parse(String(init.body)));
      return {id: newRun, revision: 1};
    }
    if (path === '/api/conversations/main') return {id: chatId};
    if (path === `/api/conversations/${chatId}`) return {id: chatId, scope: {}, revision: 1, turns: []};
    if (path.startsWith('/api/operations/changes?')) return {ids: [], cursor: 0, hasMore: false, reset: false};
    throw new Error('Unexpected generated request ' + path);
  }} as Api;
  const status = {agent: {configured: true, model: null, provider: 'generated'}} as unknown as PageProps['status'];
  const pageProps = {api, status, devices: [], onPage: () => {}, onOpen: () => {}} as unknown as PageProps;
  function Route() {
    const [page] = useHashChoice('page', readLocationPage);
    const entry = webFeatures.page(page);
    return entry ? React.createElement(React.Fragment, null, entry.render(pageProps)) : null;
  }

  await render(React.createElement(Route));
  const summary = find(document, '[data-onboarding-summary]');
  assert.equal(document.querySelector('[data-onboarding-chat-progress], .chat-page, progress'), null);
  await act(async () => button(summary, '再认识一次').click());
  const dialog = find(document, '[role=dialog]');
  const submit = find<HTMLButtonElement>(dialog, 'button[type=submit]');
  assert.equal(submit.disabled, true);
  await act(async () => find<HTMLInputElement>(dialog, `input[value=${gmail.id}]`).click());
  assert.equal(submit.disabled, true);
  const days = find<HTMLInputElement>(dialog, 'input[name=days]');
  const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {setValue.call(days, '14'); days.dispatchEvent(new window.Event('input', {bubbles: true}));});
  assert.equal(submit.disabled, false);
  await act(async () => submit.click());
  await until(() => Boolean(document.querySelector('.chat-page [data-onboarding-chat-progress][data-state=running]')));
  assert.ok(document.querySelector('.chat-page .chat-thread [data-onboarding-chat-progress]'),
    'the real AskPage mounts the progress card in its chat thread');
  assert.deepEqual(requests, [{sources: [gmail.id], window: {days: 14}}]);
  assert.equal(window.location.hash, pageHash('chat', {onboarding: newRun}));
  assert.equal(document.querySelector('[data-onboarding-summary]'), null);
  state = 'completed';
  await act(async () => resources(api).get(`${scanPath}/${newRun}`).refresh());
  assert.ok(document.querySelector('.chat-page [data-onboarding-chat-progress][data-state=completed]'));
});

test('an empty Connections page offers the inspector only while its capabilities are live', async t => {
  await installPages(t);
  const {document, render} = await dom(t);
  let enabled = false;
  const api = {request: async (path: string) => {
    if (path === servicesPath) return {revision: 'generated-services', services: []};
    if (path === '/api/features') return {schemaVersion: 1, capabilities: ['catalog', 'runs'].map(name => ({
      id: 'http:GET:/api/agent-view/' + name, version: '1', state: enabled ? 'active' : 'unavailable',
    }))};
    return {items: []};
  }} as Api;
  await render(React.createElement(ConnectionsPage, {api}));
  for (const available of [false, true, false]) {
    enabled = available;
    await act(async () => resources(api).get('/api/features').refresh());
    assert.ok(document.querySelector('.connection-empty'));
    assert.ok(document.querySelector('a[href="#/connections/add"]'));
    assert.equal(Boolean(document.querySelector('a[href="#/connections/access/agent"]')), available);
  }
});

test('the empty state offers New, and failures withdraw stale service cards and retry only the failed read', async t => {
  const {document, render} = await dom(t);
  let result: ServiceItem[] | Error = [];
  let sourceError = false;
  const reads: string[] = [];
  const api = {request: async (path: string) => {
    reads.push(path);
    if (path === servicesPath) {
      if (result instanceof Error) throw result;
      return {revision: 'generated-services', services: result};
    }
    if (path === '/api/sources') {
      if (sourceError) throw new Error('Generated sources failure');
      return {items: []};
    }
    throw new Error('Unexpected generated request ' + path);
  }} as Api;
  await render(React.createElement(ConnectionsPage, {api}));
  const page = find(document, '.connections-overview');
  assert.ok(page.querySelector('.connection-empty'));
  assert.equal(page.querySelectorAll('a,button').length, 1);
  assert.equal(find(page, 'a').getAttribute('href'), '#/connections/add');

  result = [gmailCard];
  sourceError = true;
  await act(async () => resources(api).invalidate(path => path === servicesPath || path === '/api/sources'));
  assert.equal(page.getAttribute('data-state'), 'partial');
  assert.ok(page.querySelector('[data-service-id=gmail]'));
  sourceError = false;
  reads.length = 0;
  await act(async () => find<HTMLButtonElement>(page, '[role=alert] button').click());
  assert.deepEqual(reads, ['/api/sources']);

  for (const [failure, state] of [[new TypeError('Generated offline'), 'offline'], [new Error('Generated failure'), 'failed'],
    [new ApiError('Generated withdrawn access', 403), 'expired']] as const) {
    result = failure;
    await act(async () => resources(api).get(servicesPath).refresh());
    assert.equal(page.getAttribute('data-state'), state);
    assert.equal(page.querySelector('[data-service-id]'), null);
  }
});

test('connected devices render under 我的设备 with local Mac shortcut, attached sources, and DeviceSheet revocation', async t => {
  const {api, node} = await central(t);
  await installPages(t);
  const macId = 'generated-mac-studio';
  await api.request('/api/devices/heartbeat', {
    method: 'POST',
    body: JSON.stringify({
      deviceId: macId, deviceName: 'Generated Mac Studio', platform: 'macos', status: 'capturing', queueDepth: 3,
      sync: {mode: 'realtime', state: 'idle', intervalMinutes: 15, batchSize: 50, pendingRecords: 3},
    }),
  });
  node.sources.register({id: 'generated-mac-coding', name: 'Coding Agent', kind: 'coding-agent', deviceId: macId, platform: 'macos', retention: 'archive', enabled: true});

  const invite = node.connections.invite({serverUrl: 'https://generated.invalid', label: 'Generated Android Phone'}, 'collector');
  const redeemed = await node.connections.redeem({code: invite.invitation.code, deviceId: 'generated-phone', deviceName: 'Generated Phone', platform: 'android'});
  await api.request('/api/devices/heartbeat', {
    method: 'POST',
    body: JSON.stringify({
      deviceId: 'generated-phone', deviceName: 'Generated Phone', platform: 'android', status: 'paused', queueDepth: 0,
      sync: {mode: 'interval', state: 'idle', intervalMinutes: 15, batchSize: 50, pendingRecords: 0},
    }),
  });

  const {window, document, render} = await dom(t);
  let openedLocal = 0;
  window.moteDesktop = {deviceId: macId, openLocalWindow: () => {openedLocal++;}};
  t.after(() => {delete window.moteDesktop;});

  await render(React.createElement(ConnectionsPage, {api}));
  await until(() => Boolean(document.querySelector(`[data-device-id="${macId}"]`)) && Boolean(document.querySelector('[data-device-id="generated-phone"]')));
  const macCard = find(document, `[data-device-id="${macId}"]`);
  assert.equal(macCard.getAttribute('data-state'), 'online');
  assert.equal(macCard.getAttribute('data-local-device'), macId);
  assert.match(macCard.textContent!, /这台 Mac/);
  assert.match(macCard.textContent!, /Generated Mac Studio/);
  assert.match(macCard.textContent!, /待同步 3 条/);
  assert.match(macCard.textContent!, /编码 Agent 对话/);
  await act(async () => find<HTMLButtonElement>(macCard, '[data-action="local-window"]').click());
  assert.equal(openedLocal, 1);

  const phoneCard = find(document, '[data-device-id="generated-phone"]');
  assert.equal(phoneCard.getAttribute('data-state'), 'paused');
  assert.ok(document.querySelector('a[href="#/connections/pair"]'));
  await act(async () => find<HTMLButtonElement>(phoneCard, '[data-action="settings"]').click());
  const dialog = find(document, '[role=dialog]');
  assert.match(dialog.textContent!, /定时同步/);
  await act(async () => button(dialog, '移除设备').click());
  await act(async () => button(dialog, '确认移除').click());
  await until(() => document.querySelector('[data-device-id="generated-phone"]') === null);
  assert.ok(!node.connections.authenticate('Bearer ' + redeemed.token));
});

test('recording connector settings route stays in Connections with normalized provider id', () => {
  const service: ServiceItem = {
    id: 'feishu-recordings', name: 'Feishu Minutes', kind: 'service', state: 'connected',
    jobs: [], tools: [], actions: ['sync', 'dry-run', 'pause', 'remove'],
  };
  const target = connectionTarget(service, []);
  assert.equal(target?.settings, pageHash('connections', {recordings: 'feishu'}));
});

test('foreground polling transitions a silent device from online to offline without revision changes, and skips when hidden', async t => {
  const {document, render} = await dom(t);
  let hidden = true;
  Object.defineProperty(document, 'hidden', {get: () => hidden, configurable: true});
  t.mock.timers.enable({apis: ['setTimeout', 'setInterval']});
  t.after(() => t.mock.timers.reset());
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));

  let deviceState: 'online' | 'offline' = 'online';
  let reads = 0;
  const api = {request: async (path: string) => {
    if (path === servicesPath) {
      reads++;
      return {
        revision: 'generated-device-' + deviceState,
        services: [],
        devices: [{
          id: 'generated-mac', name: 'Generated Mac', platform: 'macos', state: deviceState,
          lastSeenAt: '2026-11-20T10:00:00Z', syncMode: 'batch', connectionIds: [], sources: [],
        }],
      };
    }
    if (path === '/api/sources') return {items: []};
    if (path === '/api/plugins') return {revision: 1, installation: {supported: false, runtime: 'host', restartRequired: false}, packages: [], instances: [], catalog: [], sourceContributions: []};
    throw new Error('Unexpected request ' + path);
  }} as Api;

  await render(React.createElement(ConnectionsPage, {api}));
  await act(async () => {await flush(); await flush();});
  assert.equal(find(document, '[data-device-id="generated-mac"]').getAttribute('data-state'), 'online');
  const initialReads = reads;

  // DeviceSheet displays authoritative batch sync mode without inventing telemetry.
  await act(async () => find<HTMLButtonElement>(document, '[data-device-id="generated-mac"] [data-action="settings"]').click());
  assert.match(find(document, '[role=dialog]').textContent!, /批量同步/);
  await act(async () => find<HTMLButtonElement>(document, '[role=dialog] button[aria-label="关闭"]').click());

  // While hidden, 30s tick must not poll.
  deviceState = 'offline';
  await act(async () => {t.mock.timers.tick(30_000); await flush();});
  assert.equal(reads, initialReads);
  assert.equal(find(document, '[data-device-id="generated-mac"]').getAttribute('data-state'), 'online');

  // Once visible in foreground, 30s tick revalidates and transitions online -> offline.
  hidden = false;
  await act(async () => {t.mock.timers.tick(30_000); await flush(); await flush();});
  assert.ok(reads > initialReads);
  assert.equal(find(document, '[data-device-id="generated-mac"]').getAttribute('data-state'), 'offline');
});

test('BundledConnector inline enable resets busy state when connector identity changes mid-request', async t => {
  const {document, render} = await dom(t);
  let rejectBuild!: (error: unknown) => void;
  const api = {request: async (path: string) => {
    if (path === '/api/connectors/status') return {pluginStates: {gmail: {enabled: false}, lark: {enabled: false}}};
    if (path === '/api/plugin-builds/bundled%3Agmail') {
      // Deliberately ignore signal abort to exercise late settlement from the previous identity.
      return new Promise((_, reject) => {rejectBuild = reject;});
    }
    throw new Error('Unexpected request ' + path);
  }} as Api;

  await render(React.createElement(BundledConnector, {api, id: 'gmail'}, React.createElement('span', null, 'ok')));
  await until(() => Boolean(document.querySelector('button.button')));
  const firstBtn = find<HTMLButtonElement>(document, 'button.button');
  assert.equal(firstBtn.disabled, false);
  await act(async () => {firstBtn.click();});
  assert.equal(find<HTMLButtonElement>(document, 'button.button').disabled, true, 'busy while gmail enable is pending');

  // Switch connector identity while previous request is in flight.
  await render(React.createElement(BundledConnector, {api, id: 'lark'}, React.createElement('span', null, 'ok')));
  assert.equal(find<HTMLButtonElement>(document, 'button.button').disabled, false, 'new identity must not inherit stuck busy state');
  // Late settlement of old promise cannot corrupt new identity state or surface stale error.
  await act(async () => {rejectBuild(new Error('stale gmail failure'));});
  assert.equal(find<HTMLButtonElement>(document, 'button.button').disabled, false);
  assert.equal(document.querySelector('[role=alert]'), null);
});
