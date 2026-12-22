import test from 'node:test';
import assert from 'node:assert/strict';
import type {ModelSettingsView} from '@mote/shared/models';
import {createModelDraft, modelDraftChanged, modelSettingsRequest, retainedCredentialsNeedConfirmation} from '../src/plugins/models-processing/model-settings-form.js';

const snapshot: ModelSettingsView = {
  version: 1, revision: 3, source: 'file',
  settings: {
    provider: 'custom', protocol: 'openai-completions', baseUrl: 'https://fixture.example/v1', model: 'generated-model',
    reasoningEffort: 'auto', maxTokens: 4096, modelRequestTimeoutMs: 120000, agentTimeoutMs: 120000, allowUnauthenticatedLocal: false,
    apiKeyConfigured: true, headersConfigured: true, extraBodyConfigured: true,
  },
};

test('model defaults carry no existing secrets and omitted operations preserve credentials', () => {
  const draft = createModelDraft(snapshot.settings), request = modelSettingsRequest(snapshot, draft);
  assert.equal(draft.apiKey, ''); assert.equal(draft.headers, ''); assert.equal(draft.extraBody, '');
  assert.equal(modelDraftChanged(draft, snapshot.settings), false);
  assert.equal(request.revision, 3);
  for (const secret of ['apiKey', 'headers', 'extraBody']) assert.equal(Object.hasOwn(request.settings, secret), false);
  assert.equal(Object.hasOwn(request, 'allowCredentialReuse'), false);
});

test('HTTP context windows are optional, validated against the output cap, editable and clearable', () => {
  const draft = createModelDraft(snapshot.settings);
  assert.equal(draft.contextWindow, '');
  const update = (contextWindow: string) => modelSettingsRequest(snapshot, {...draft, contextWindow}).settings;
  assert.equal(update('200000').contextWindow, 200000);
  assert.equal(update('10000000').contextWindow, 10000000);
  for (const value of ['4095', '5000.5', '10000001', 'not-a-number']) assert.throws(() => update(value), /4096/);
  assert.throws(() => update('4096'), /上下文窗口须大于输出 token 上限/);
  const saved = {...snapshot, settings: {...snapshot.settings, contextWindow: 200000}};
  const edited = createModelDraft(saved.settings);
  assert.equal(edited.contextWindow, '200000');
  assert.equal(modelDraftChanged({...edited, contextWindow: ''}, saved.settings), true);
  assert.equal(modelSettingsRequest(saved, {...edited, contextWindow: '128000'}).settings.contextWindow, 128000);
  assert.equal(modelSettingsRequest(saved, {...edited, contextWindow: ''}).settings.contextWindow, null);
});

test('each credential field distinguishes replacing, preserving and clearing', () => {
  const draft = createModelDraft(snapshot.settings);
  const replaced = modelSettingsRequest(snapshot, {...draft, apiKeyAction: 'replace', apiKey: 'generated-key', headersAction: 'replace', headers: '{"X-Fixture":"generated-value"}', extraBodyAction: 'replace', extraBody: '{"temperature":0.7,"nested":{"value":"one\'s \\"quoted\\" text"}}'});
  assert.equal(replaced.settings.apiKey, 'generated-key');
  assert.deepEqual(replaced.settings.headers, {'X-Fixture': 'generated-value'});
  assert.equal(replaced.settings.extraBody?.temperature, 0.7);
  const cleared = modelSettingsRequest(snapshot, {...draft, apiKeyAction: 'clear', headersAction: 'clear', extraBodyAction: 'clear'});
  assert.equal(cleared.settings.apiKey, null); assert.equal(cleared.settings.headers, null); assert.equal(cleared.settings.extraBody, null);
});

test('switching to Codex clears HTTP secrets and ignores hidden HTTP draft fields',()=>{
  const draft={...createModelDraft(snapshot.settings),protocol:'codex-app-server' as const,provider:'codex',apiKeyAction:'replace' as const,apiKey:'',headersAction:'replace' as const,headers:'invalid JSON',extraBodyAction:'replace' as const,extraBody:'invalid JSON',maxTokens:''};
  assert.equal(retainedCredentialsNeedConfirmation(draft,snapshot.settings),false);
  const request=modelSettingsRequest(snapshot,draft);assert.equal(request.settings.baseUrl,'');assert.equal(request.settings.modelRequestTimeoutMs,null);assert.equal(request.settings.agentTimeoutMs,120000);assert.equal(request.settings.apiKey,null);assert.equal(request.settings.headers,null);assert.equal(request.settings.extraBody,null);assert.equal(request.settings.allowUnauthenticatedLocal,false);
});

test('changing a credential destination requires explicit reuse for every retained secret', () => {
  const draft = createModelDraft(snapshot.settings);
  for (const patch of [{provider: 'openai'}, {protocol: 'openai-responses' as const}, {baseUrl: 'https://other.fixture.example/v1'}]) {
    const changed = {...draft, ...patch};
    assert.equal(retainedCredentialsNeedConfirmation(changed, snapshot.settings), true);
    assert.throws(() => modelSettingsRequest(snapshot, changed), /填入、清除或明确复用凭据/);
    assert.equal(modelSettingsRequest(snapshot, {...changed, allowCredentialReuse: true}).allowCredentialReuse, true);
    assert.doesNotThrow(() => modelSettingsRequest(snapshot, {...changed, apiKeyAction: 'clear', headersAction: 'clear', extraBodyAction: 'clear'}));
  }
  const bodyOnly = {...snapshot.settings, apiKeyConfigured: false, headersConfigured: false};
  assert.equal(retainedCredentialsNeedConfirmation({...draft, baseUrl: 'https://other.fixture.example/v1'}, bodyOnly), true);
  assert.equal(retainedCredentialsNeedConfirmation({...draft, baseUrl: 'https://fixture.example/v1/'}, snapshot.settings), true, 'match the server destination comparison even for a trailing slash');
});

test('JSON and credential validation errors never repeat supplied secret values', () => {
  const draft = createModelDraft(snapshot.settings), secret = 'generated-do-not-echo';
  for (const patch of [
    {headersAction: 'replace' as const, headers: `{"broken":"${secret}`},
    {extraBodyAction: 'replace' as const, extraBody: `{"broken":"${secret}`},
    {headersAction: 'replace' as const, headers: JSON.stringify({'X-Fixture': `${secret}\nsecond`})},
    {apiKeyAction: 'replace' as const, apiKey: `${secret}\nsecond`},
  ]) {
    assert.throws(() => modelSettingsRequest(snapshot, {...draft, ...patch}), error => error instanceof Error && !error.message.includes(secret));
  }
  for (const value of ['[]', 'null', '42', '"string"']) assert.throws(() => modelSettingsRequest(snapshot, {...draft, extraBodyAction: 'replace', extraBody: value}), /JSON 对象/);
});

test('endpoint safety and numeric bounds are checked before any request', () => {
  const draft = createModelDraft(snapshot.settings);
  for (const baseUrl of ['https://u:p@fixture.example/v1', 'https://fixture.example/v1?key=secret', 'https://fixture.example/v1#key', 'file:///tmp/fixture', 'http://remote.fixture.example/v1']) assert.throws(() => modelSettingsRequest(snapshot, {...draft, baseUrl, allowCredentialReuse: true}));
  assert.throws(() => modelSettingsRequest(snapshot, {...draft, allowUnauthenticatedLocal: true}), /回环地址/);
  for (const maxTokens of ['', '0', '128001', 'NaN']) assert.throws(() => modelSettingsRequest(snapshot, {...draft, maxTokens}), /token 上限/);
  for (const maxTokens of ['65536','96000','128000']) {const request=modelSettingsRequest(snapshot,{...draft,maxTokens});assert.equal(request.settings.maxTokens,Number(maxTokens));assert.equal(Object.hasOwn(request.settings,'apiKey'),false);}
  for (const timeoutSeconds of ['', '4', '5.5', '601', 'NaN']) assert.throws(() => modelSettingsRequest(snapshot, {...draft, modelRequestTimeoutSeconds: timeoutSeconds}), /模型请求/);
  for (const timeoutSeconds of ['4', '5.5', '3601', 'NaN']) assert.throws(() => modelSettingsRequest(snapshot, {...draft, agentTimeoutSeconds: timeoutSeconds}), /Agent 总运行/);
  assert.equal(modelSettingsRequest(snapshot,{...draft,agentTimeoutSeconds:''}).settings.agentTimeoutMs,null);
  const local = modelSettingsRequest(snapshot, {...draft, baseUrl: 'http://127.0.0.1:11434/v1', allowUnauthenticatedLocal: true, apiKeyAction: 'clear', headersAction: 'clear', extraBodyAction: 'clear'});
  assert.equal(local.settings.modelRequestTimeoutMs, 120000); assert.equal(local.settings.agentTimeoutMs, 120000);
});


test('Codex speed drafts preserve Fast, reject missing tiers and omit tiers for HTTP',()=>{
  const codex={...snapshot,settings:{...snapshot.settings,provider:'codex',protocol:'codex-app-server' as const,baseUrl:'',modelRequestTimeoutMs:null,agentTimeoutMs:null}};
  assert.throws(()=>createModelDraft(codex.settings),/explicit service tier/);codex.settings={...codex.settings,serviceTier:'default'};const legacy=createModelDraft(codex.settings);assert.equal(legacy.serviceTier,'default');assert.equal(modelDraftChanged(legacy,codex.settings),false);
  assert.equal(modelSettingsRequest(codex,{...legacy,serviceTier:'fast'}).settings.serviceTier,'fast');
  const saved={...codex.settings,serviceTier:'fast' as const};assert.equal(createModelDraft(saved).serviceTier,'fast');
  assert.equal(Object.hasOwn(modelSettingsRequest(snapshot,{...createModelDraft(snapshot.settings),serviceTier:'fast'}).settings,'serviceTier'),false);
});
