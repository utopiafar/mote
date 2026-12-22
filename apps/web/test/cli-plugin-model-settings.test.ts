import test from 'node:test';
import assert from 'node:assert/strict';
import React, {act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {configureLocale} from '@mote/shared/i18n';
import type {Api} from '../src/api.js';
import {ModelSettingsEditor} from '../src/plugins/models-processing/ModelSettingsEditor.js';
import {createModelDraft, modelSettingsRequest} from '../src/plugins/models-processing/model-settings-form.js';
import {modelView} from './fixtures/model-settings.js';

configureLocale(() => 'zh-CN');

async function fixture(t: import('node:test').TestContext) {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {url: 'http://localhost/#/system/models', pretendToBeVisual: true});
  const before = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom.window,
    location: dom.window.location,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    before.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {value, configurable: true, writable: true});
  }
  const root = createRoot(dom.window.document.getElementById('root')!);
  t.after(async () => {
    await act(async () => root.unmount());
    for (const [key, value] of before) {
      if (value) Object.defineProperty(globalThis, key, value);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  });
  return {root, d: dom.window.document, w: dom.window};
}

test('modelSettingsRequest validates cli-plugin instance binding and clears HTTP credentials', () => {
  const snapshot = {
    ...modelView(),
    cliRuntimes: [{
      instanceId: 'qoder-inst-1',
      packageId: 'mote.official.qoder-cli',
      driverId: 'mote.official.qoder-cli',
      name: '本机 Qoder CLI',
      description: 'Qoder CLI',
      defaultModel: 'efficient',
      capabilities: {tools: true, images: false, importWorkspace: true},
    }],
  };
  const missing = {...createModelDraft(snapshot.settings), provider: 'cli-plugin', protocol: 'cli-plugin' as const, pluginInstanceId: '', model: 'efficient'};
  assert.throws(() => modelSettingsRequest(snapshot, missing), /CLI 插件实例/);

  const valid = {...missing, pluginInstanceId: 'qoder-inst-1', agentTimeoutSeconds: ''};
  const req = modelSettingsRequest(snapshot, valid);
  assert.equal(req.settings.protocol, 'cli-plugin');
  assert.equal(req.settings.pluginInstanceId, 'qoder-inst-1');
  assert.equal(req.settings.model, 'efficient');
  assert.equal(req.settings.baseUrl, '');
  assert.equal(req.settings.apiKey, null);
  assert.equal(req.settings.modelRequestTimeoutMs, null);
  assert.equal(req.settings.agentTimeoutMs, null);
});

test('ModelSettingsEditor lists enabled CLI plugins and renders friendly quick model picker like Codex', async t => {
  const {root, d, w} = await fixture(t);
  const view = {
    ...modelView(),
    cliRuntimes: [{
      instanceId: 'qoder-inst-1',
      packageId: 'mote.official.qoder-cli',
      driverId: 'mote.official.qoder-cli',
      name: '本机 Qoder CLI',
      description: '使用本机 qodercli 推理。',
      defaultModel: 'efficient',
      capabilities: {tools: true, images: false, importWorkspace: true},
    }],
  };

  const savedBodies: unknown[] = [];
  const api = {
    request: async (path: string, init?: RequestInit) => {
      if (path === '/api/model-settings' && !init?.method) return view;
      if (path === '/api/model-settings/models') {
        return {
          items: [
            {id: 'efficient', name: '经济 · Efficient', reasoningEfforts: ['low', 'medium', 'high']},
            {id: 'auto', name: '自动 · Auto', reasoningEfforts: ['low', 'medium', 'high']},
            {id: 'performance', name: '性能 · Performance'},
          ],
        };
      }
      if (path === '/api/model-settings' && init?.method === 'PUT') {
        const parsed = JSON.parse(String(init.body));
        savedBodies.push(parsed);
        return {...view, revision: view.revision + 1, settings: {...view.settings, ...parsed.settings, apiKeyConfigured: false, headersConfigured: false, extraBodyConfigured: false}};
      }
      return {};
    },
  } as Api;

  await act(async () => root.render(React.createElement(ModelSettingsEditor, {api, revision: 1, onApplied: () => {}})));
  const providerSelect = d.querySelector<HTMLSelectElement>('select[aria-label="服务商类型"]')!;
  const qoderOption = Array.from(providerSelect.options).find(opt => opt.value === 'cli-plugin:qoder-inst-1');
  assert.ok(qoderOption, 'enabled Qoder CLI plugin should appear directly in provider dropdown');
  assert.equal(qoderOption.textContent, '本机 Qoder CLI');

  // Switch provider to Qoder CLI plugin.
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(w.HTMLSelectElement.prototype, 'value')!.set!;
    setter.call(providerSelect, 'cli-plugin:qoder-inst-1');
    providerSelect.dispatchEvent(new w.Event('change', {bubbles: true}));
  });

  assert.equal(d.querySelector('input[aria-label="上下文窗口（tokens）"]'), null);
  // HTTP API key section must be hidden for local CLI plugin.
  assert.equal(d.querySelector('select[aria-label="API key 操作"]'), null);
  assert.equal(d.querySelector<HTMLInputElement>('input[aria-label="模型名称"]')!.value, 'efficient');
  const pluginSettingsLink = Array.from(d.querySelectorAll<HTMLAnchorElement>('a')).find(a => a.textContent?.includes('配置插件并发与参数'));
  assert.ok(pluginSettingsLink, 'should render direct link to CLI plugin concurrency settings');
  assert.match(pluginSettingsLink.getAttribute('href') ?? '', /tab=installed&package=mote\.official\.qoder-cli/);

  // Wait for debounced catalog probe to populate friendly quick model picker.
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 600)); });
  const quickPicker = d.querySelector<HTMLSelectElement>('select[aria-label="快捷选择模型"]');
  assert.ok(quickPicker, 'friendly quick model picker should appear for local CLI catalog');
  assert.ok(Array.from(quickPicker.options).some(opt => opt.value === 'efficient' && /经济/.test(opt.textContent ?? '')));

  // Switch model via quick picker to auto, then back to efficient and save.
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(w.HTMLSelectElement.prototype, 'value')!.set!;
    setter.call(quickPicker, 'auto');
    quickPicker.dispatchEvent(new w.Event('change', {bubbles: true}));
  });
  assert.equal(d.querySelector<HTMLInputElement>('input[aria-label="模型名称"]')!.value, 'auto');

  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(w.HTMLSelectElement.prototype, 'value')!.set!;
    setter.call(quickPicker, 'efficient');
    quickPicker.dispatchEvent(new w.Event('change', {bubbles: true}));
  });

  const saveBtn = Array.from(d.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.includes('保存并应用'))!;
  await act(async () => saveBtn.click());
  assert.equal(savedBodies.length, 1);
  const payload = savedBodies[0] as {settings: {protocol: string; pluginInstanceId: string; model: string}};
  assert.equal(payload.settings.protocol, 'cli-plugin');
  assert.equal(payload.settings.pluginInstanceId, 'qoder-inst-1');
  assert.equal(payload.settings.model, 'efficient');
});
