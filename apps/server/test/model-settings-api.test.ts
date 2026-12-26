import {readAgentCredential} from './login-fixture.js';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelSettingsView, ModelSettingsInput } from '@mote/shared/models';
import { buildApp } from '../src/app.js';
import type { ConfigurationPlatformOptions } from '../src/config.js';
import type { ModelAgentFactory } from '../src/model-agent.js';
import { testModelConnection } from '../src/model-agent.js';
import {appCleanup} from './fixtures/app-cleanup.js';
import {admitQueryRun,askQuery,readQueryTurn,waitQueryRun} from './helpers/query-run.js';

const owner = 'synthetic-model-settings-owner-token';
const headers = { authorization: `Bearer ${owner}` };
const answer = (model: string) => ({ answer: model, citations: [], trace: [], runId: 'synthetic-run' });
const config = (dataDir: string): ConfigurationPlatformOptions => ({path:(dataDir)+'/mote.yaml',privateCredential:{token:owner,tokenPath:'fixture-only'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:47832,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'original-fixture',baseUrl:'https://model.example.invalid/v1',apiKey:'synthetic-original-key',provider:'custom',protocol:'openai-completions',reasoningEffort:'auto',allowUnauthenticatedLocal:false},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:true}}});
function input(view: ModelSettingsView): ModelSettingsInput {
  const { apiKeyConfigured: _key, headersConfigured: _headers, extraBodyConfigured: _body, ...settings } = view.settings;
  return settings;
}
async function fixture(t: TestContext, factory: ModelAgentFactory) {
  const directory = await mkdtemp(join(tmpdir(), 'mote-model-settings-api-'));
  const cleanup=appCleanup(t,directory);
  const cfg = config(directory), node = cleanup.own(await buildApp(cfg, { createModelAgent: factory }));
  return { ...node, cfg, directory, cleanup };
}

test('owner model saves apply to new queries while an existing query retains its original runtime', async t => {
  let started!: () => void, finish!: () => void;
  const began = new Promise<void>(resolve => { started = resolve; });
  const held = new Promise<void>(resolve => { finish = resolve; });
  const closed: string[] = [];
  const { app, cfg, cleanup } = await fixture(t, async settings => ({ configured: true,
    query: async args => { if (args.question === 'hold fixture') { started(); await held; } return answer(settings.model); },
    close: async () => { closed.push(settings.model); },
  }));
  cleanup.beforeClose(finish);
  const first = await app.inject({ url: '/api/model-settings', headers }), view = first.json<ModelSettingsView>();
  assert.equal(first.headers['cache-control'], 'no-store');
  assert.equal(view.source, 'file'); assert.ok(view.profiles.every(profile => profile.source === 'file'), 'model profiles are backed by the shared configuration file');
  const pending = await admitQueryRun(app, headers, { question: 'hold fixture' });
  assert.equal(pending.response.statusCode, 202, pending.response.body);
  await began;
  const saved = await app.inject({ method: 'PUT', url: '/api/model-settings', headers, payload: {
    revision: view.revision, settings: { ...input(view), model: 'next-fixture', maxTokens: 65536, modelRequestTimeoutMs: 300000, agentTimeoutMs: 600000,
      apiKey: 'synthetic-new-key', headers: { 'x-fixture-secret': 'synthetic-header-key' }, extraBody: { vendor_options: { token: 'synthetic-body-key' } } },
  } });
  assert.equal(saved.statusCode, 200, saved.body); assert.deepEqual(closed, []);
  assert.equal((await askQuery(app, headers, { question: 'next fixture' })).answer, 'next-fixture');
  const status = (await app.inject({ url: '/api/status', headers })).json();
  assert.equal(status.agent.model, 'next-fixture'); assert.equal(status.agent.protocol, 'openai-completions'); assert.equal(status.agent.maxTokens, 65536);
  const current = (await app.inject({ url: '/api/configuration', headers })).json();
  const modelDomain=current.domains.find((domain:any)=>domain.id==='models');
  assert.equal(modelDomain.effective.deployment.model,'original-fixture','the configuration domain describes the deployment profile saved in YAML');
  assert.equal(modelDomain.saved.deployment.model,'original-fixture');
  assert.equal(modelDomain.effective.defaults.chat,'primary');assert.equal(modelDomain.effective.profiles.find((profile:any)=>profile.id==='primary').settings.model,'next-fixture');
  assert.equal(modelDomain.fields.find((field:any)=>field.path==='deployment').effect,'next-request');
  assert.equal(Object.hasOwn(current,'groups'),false);
  assert.equal(cfg.initialDocument!.models.deployment.model, 'original-fixture', 'Hot settings must not mutate the caller configuration snapshot');
  finish(); const completed = await readQueryTurn(app, headers, await waitQueryRun(app, headers, pending.id));
  assert.equal(completed.answer, 'original-fixture'); assert.equal(completed.configuration!.model, 'original-fixture'); assert.ok(completed.configuration!.fingerprint); assert.equal(completed.configuration!.owner, 'models');
  await new Promise(resolve => setImmediate(resolve)); assert.deepEqual(closed, ['original-fixture']);
  for (const route of ['/api/model-settings', '/api/configuration', '/api/status', '/api/support-bundle', '/api/export']) {
    const response = await app.inject({ url: route, headers }); assert.equal(response.statusCode, 200);
    for (const secret of ['synthetic-new-key', 'synthetic-header-key', 'synthetic-body-key']) assert.equal(response.body.includes(secret), false, route);
  }
});

test('model settings enforce owner authorization, optimistic revisions, explicit credential reuse and reset persistence', async t => {
  const factory: ModelAgentFactory = async settings => ({ configured: true, query: async () => answer(settings.model), close: async () => {} });
  const { app, cfg, connections, cleanup } = await fixture(t, factory);
  const invitation = await app.inject({ method: 'POST', url: '/api/connections/invitations', headers, payload: { serverUrl: 'https://synthetic.invalid', label: 'Fixture phone' } });
  const redeemed = await app.inject({ method: 'POST', url: '/api/connections/redeem', payload: { code: invitation.json().invitation.code, deviceId: 'fixture-phone', deviceName: 'Fixture phone', platform: 'android' } });
  assert.equal(redeemed.statusCode, 200);
  const restricted=await readAgentCredential(connections);
  for (const method of ['GET', 'PUT', 'DELETE', 'POST'] as const) {
    const url = '/api/model-settings' + (method === 'POST' ? '/test' : '');
    assert.equal((await app.inject({ method, url })).statusCode, 401);
    assert.equal((await app.inject({ method, url, headers: { authorization: `Bearer ${restricted.token}` } })).statusCode, 403);
  }
  let view = (await app.inject({ url: '/api/model-settings', headers })).json<ModelSettingsView>();
  const payload = { revision: view.revision, settings: { ...input(view), provider: 'qwen', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'fixture-new' } };
  let response = await app.inject({ method: 'PUT', url: '/api/model-settings', headers, payload });
  assert.equal(response.statusCode, 409); assert.equal(response.json().error, 'model_settings_credential_reuse');
  response = await app.inject({ method: 'PUT', url: '/api/model-settings', headers, payload: { ...payload, allowCredentialReuse: true } });
  assert.equal(response.statusCode, 200, response.body); view = response.json();
  assert.equal((await app.inject({ method: 'PUT', url: '/api/model-settings', headers, payload: { ...payload, allowCredentialReuse: true } })).statusCode, 409);
  await app.close();
  const restarted = cleanup.own(await buildApp(cfg, { createModelAgent: factory }));
  assert.equal((await restarted.app.inject({ url: '/api/status', headers })).json().agent.model, 'fixture-new');
  response = await restarted.app.inject({ method: 'DELETE', url: '/api/model-settings', headers, payload: { revision: view.revision } });
  assert.equal(response.statusCode, 200, response.body); assert.equal(response.json().source, 'file');
  assert.equal((await restarted.app.inject({ url: '/api/status', headers })).json().agent.model, 'original-fixture');
});

test('draft probe uses only generated records and neither persists nor exposes provider errors', async t => {
  const seen: string[] = [];
  const { app } = await fixture(t, async (settings, reader) => ({ configured: true,
    query: async () => {
      const records = await reader.search({}); seen.push(...records.map(record => record.ocrText));
      assert.equal(records.length, 1); assert.equal(records[0].id, '7a8f56d1-45de-47b7-90bb-5e84d411c3d6');
      assert.equal((await reader.evidence({ ids: [records[0].id] })).length, 1);
      return { ...answer('fixture connection'), citations: [{ id: records[0].id, appName: records[0].appName, capturedAt: records[0].capturedAt, excerpt: records[0].ocrText }], trace: [{ tool: 'evidence', arguments: { ids: [records[0].id] }, count: 1 }] };
    }, close: async () => {},
  }));
  const note = { id: '11111111-2222-4333-8444-555555555555', deviceId: 'fixture', deviceName: 'Fixture', platform: 'import', client: 'web', capturedAt: '2026-01-01T00:00:00Z', text: 'Synthetic archive sentinel: must never be sent by connection test.' };
  assert.equal((await app.inject({ method: 'POST', url: '/api/notes', headers, payload: note })).statusCode, 201);
  const view = (await app.inject({ url: '/api/model-settings', headers })).json<ModelSettingsView>();
  const response = await app.inject({ method: 'POST', url: '/api/model-settings/test', headers, payload: { revision: view.revision, settings: { ...input(view), model: 'draft-only' } } });
  assert.equal(response.statusCode, 200, response.body); assert.equal(response.json().code, 'ok'); assert.equal(seen.length, 1);
  assert.equal(seen[0].includes('archive sentinel'), false);
  assert.deepEqual((await app.inject({ url: '/api/model-settings', headers })).json(), view);
  const bad = await app.inject({ method: 'PUT', url: '/api/model-settings', headers, payload: { revision: view.revision, settings: { ...input(view), headers: { host: 'synthetic-secret-never-echo' } } } });
  assert.equal(bad.statusCode, 400); assert.equal(bad.body.includes('synthetic-secret-never-echo'), false);
});

test('an owner can persist a long-output profile with a separate context window',async t=>{
  const prepared=new Map<string,number|undefined>();
  const {app}=await fixture(t,async settings=>{
    prepared.set(settings.model,settings.contextWindow);
    return {configured:true,query:async()=>answer(settings.model),close:async()=>{}};
  });
  const get=async()=> (await app.inject({url:'/api/model-settings',headers})).json<ModelSettingsView>();
  const save=(view:ModelSettingsView,settings:ModelSettingsInput)=>app.inject({method:'PUT',url:'/api/model-settings/profiles/generated-long',headers,payload:{revision:view.revision,name:'Generated long profile',settings}});
  const before=await get(),settings={...input(before),model:'generated-long',maxTokens:128000,apiKey:'synthetic-long-key'};
  const invalid=await save(before,{...settings,contextWindow:128000});
  assert.equal(invalid.statusCode,400);
  const saved=await save(before,{...settings,contextWindow:1000000});
  assert.equal(saved.statusCode,200,saved.body);
  const view=saved.json<ModelSettingsView>();
  assert.deepEqual(view.defaults,before.defaults);
  assert.equal(view.profiles.find(profile=>profile.id==='generated-long')?.settings.contextWindow,1000000);
  assert.equal(prepared.get('generated-long'),1000000);
  const {apiKey:_,...retained}=settings;
  const edited=await save(view,{...retained,agentTimeoutMs:600000});
  assert.equal(edited.statusCode,200,edited.body);
  assert.equal((await get()).profiles.find(profile=>profile.id==='generated-long')?.settings.contextWindow,1000000);
  const changed=await save(await get(),{...retained,contextWindow:200000});
  assert.equal(changed.statusCode,200,changed.body);
  assert.equal(prepared.get('generated-long'),200000);
  const cleared=await save(await get(),{...retained,contextWindow:null});
  assert.equal(cleared.statusCode,200,cleared.body);
  const profile=(await get()).profiles.find(profile=>profile.id==='generated-long')!;
  assert.equal(profile.settings.contextWindow,undefined);
  assert.equal(profile.settings.apiKeyConfigured,true);
  assert.equal(prepared.get('generated-long'),undefined);
});

test('connection probe redacts thrown provider text and requires an actual evidence tool result', async () => {
  const settings = { provider: 'custom', protocol: 'openai-completions' as const, baseUrl: 'https://example.invalid/v1', model: 'synthetic', reasoningEffort: 'auto' as const, maxTokens: 8192, modelRequestTimeoutMs: 120000, agentTimeoutMs: 120000, allowUnauthenticatedLocal: false, apiKey: 'synthetic', headers: {}, extraBody: {} };
  let closed = 0;
  const failed = await testModelConnection(settings, async received => {
    assert.equal(received.modelRequestTimeoutMs, 30000); assert.equal(received.agentTimeoutMs, 30000);
    return { configured: true, query: async () => { throw new Error('synthetic-sensitive-provider-response'); }, close: async () => { closed++; } };
  });
  assert.equal(failed.code, 'provider_error'); assert.equal(JSON.stringify(failed).includes('sensitive'), false); assert.equal(closed, 1);
  const unsupported = await testModelConnection(settings, async () => ({ configured: true, query: async () => answer('fixture without tools'), close: async () => {} }));
  assert.equal(unsupported.code, 'invalid_response');
});

test('profile deletion and edits retain scalar and composite YAML credential references',async t=>{
 const {readFile,writeFile}=await import('node:fs/promises'),{parse,stringify}=await import('yaml');
 const variable='MOTE_SYNTHETIC_CONFIG_REFERENCE',previous=process.env[variable];process.env[variable]='synthetic-reference-value-never-materialize';
 t.after(()=>{if(previous===undefined)delete process.env[variable];else process.env[variable]=previous;});
 const node=await fixture(t,async settings=>({configured:true,query:async()=>answer(settings.model),close:async()=>{}})),path=join(node.directory,'mote.yaml'),doc=parse(await readFile(path,'utf8'));
 const referenced={...node.modelSettings.current(),apiKey:'${MOTE_SYNTHETIC_CONFIG_REFERENCE}',headers:{Authorization:'Bearer ${MOTE_SYNTHETIC_CONFIG_REFERENCE}'},extraBody:{vendor_options:{credential:'${MOTE_SYNTHETIC_CONFIG_REFERENCE}'}}};
 doc.models.deployment=structuredClone(referenced);doc.models.profiles=[{id:'first',name:'First fixture',settings:structuredClone(referenced)},{id:'second',name:'Second fixture',settings:structuredClone(referenced)}];
 await writeFile(path,stringify(doc));await node.configService.reload();
 let view=node.modelSettings.view();const removed=await node.app.inject({method:'DELETE',url:'/api/model-settings/profiles/first',headers,payload:{revision:view.revision}});assert.equal(removed.statusCode,200,removed.body);view=removed.json();
 const {apiKey:_key,headers:_headers,extraBody:_body,...parameters}=node.modelSettings.select('chat','second').settings;
 const renamed=await node.app.inject({method:'PUT',url:'/api/model-settings/profiles/second',headers,payload:{revision:view.revision,name:'Renamed fixture',settings:parameters}});assert.equal(renamed.statusCode,200,renamed.body);
 const disk=await readFile(path,'utf8');assert.equal(disk.includes(process.env[variable]!),false);const saved=parse(disk);assert.equal(saved.models.profiles[0].id,'second');assert.equal(saved.models.profiles[0].settings.apiKey,'${MOTE_SYNTHETIC_CONFIG_REFERENCE}');assert.equal(saved.models.profiles[0].settings.headers.Authorization,'Bearer ${MOTE_SYNTHETIC_CONFIG_REFERENCE}');assert.equal(saved.models.profiles[0].settings.extraBody.vendor_options.credential,'${MOTE_SYNTHETIC_CONFIG_REFERENCE}');
 assert.equal(renamed.body.includes(process.env[variable]!),false);
});

test('explicit configuration reload hot-swaps models while old requests keep their generation and invalid edits keep the last valid model',async t=>{
 const {readFile,writeFile}=await import('node:fs/promises'),{parse,stringify}=await import('yaml');
 let release!:()=>void,started!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;}),began=new Promise<void>(resolve=>{started=resolve;}),closed:string[]=[];
 const node=await fixture(t,async settings=>({configured:true,query:async input=>{if(input.question==='hold file generation'){started();await held;}return answer(settings.model);},close:async()=>{closed.push(settings.model);}}));
 node.cleanup.beforeClose(release);
 const restricted=await readAgentCredential(node.connections);
 assert.equal((await node.app.inject({method:'POST',url:'/api/configuration/reload'})).statusCode,401);
 assert.equal((await node.app.inject({method:'POST',url:'/api/configuration/reload',headers:{authorization:`Bearer ${restricted.token}`}})).statusCode,403);
 const pending=await admitQueryRun(node.app,headers,{question:'hold file generation'});assert.equal(pending.response.statusCode,202,pending.response.body);await began;
 const path=join(node.directory,'mote.yaml'),doc=parse(await readFile(path,'utf8'));doc.models.deployment.model='file-hot-model';await writeFile(path,stringify(doc));
 const reloaded=await node.app.inject({method:'POST',url:'/api/configuration/reload',headers});
 assert.equal(reloaded.statusCode,200,reloaded.body);assert.equal(node.modelSettings.current().model,'file-hot-model');
 assert.equal((await askQuery(node.app,headers,{question:'new file generation'})).answer,'file-hot-model');assert.equal(closed.includes('original-fixture'),false);
 const committed=await readFile(path,'utf8');await writeFile(path,committed);
 assert.equal((await node.app.inject({method:'POST',url:'/api/configuration/reload',headers})).statusCode,200);
 assert.equal(node.modelSettings.view().revision,1,'identical self and external writes do not rebuild resources or advance revision');
 await writeFile(path,'version: 1\nrevision: 1\nmodels: [invalid]\n');
 const invalid=await node.app.inject({method:'POST',url:'/api/configuration/reload',headers});
 assert.equal(invalid.statusCode,400);assert.equal(node.configService.view().lastError?.code,'config_invalid');assert.equal(node.modelSettings.current().model,'file-hot-model');
 release();assert.equal((await readQueryTurn(node.app,headers,await waitQueryRun(node.app,headers,pending.id))).answer,'original-fixture');await new Promise(resolve=>setImmediate(resolve));assert.equal(closed.includes('original-fixture'),true);
});
