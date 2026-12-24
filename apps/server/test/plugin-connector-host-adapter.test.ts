import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify from 'fastify';
import type {SourceCapabilityDescriptor} from '@mote/shared';
import {PluginResourceScope} from '../src/runtime-scope.js';
import type {HostScope} from '../src/runtime-scope.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {createDynamicHttpDispatcher} from '../src/plugins/dynamic-http-dispatcher.js';
import {createConnectorHostAdapter,type ConnectorInstanceScope} from '../src/plugins/connector-host-adapter.js';
import {Context} from '@deepseek-ai/cordis';
import type {ConnectorManifest} from '../src/connectors/registry.js';
import type {ConnectorContext} from '../src/connectors/types.js';
import {connectorReader} from './fixtures/connector-reader.js';

const capabilities:SourceCapabilityDescriptor={lifecycle:'one-shot',discovery:'explicit-selection',listening:'none',readOriginal:'none',synchronization:'import-only',externalWrite:false};
type TestScope=ConnectorInstanceScope&{resources:PluginResourceScope};
function instanceScope(name:string):TestScope {
  const resources=new PluginResourceScope(undefined,'generated connector scope disposal failed');
  const cordis=new Context();
  resources.retire(()=>cordis.fiber.dispose());
  const scope:HostScope=Object.freeze({
    identity:{packageId:'generated.connector',installationId:'generated-install',instanceId:name,activationId:'generated-'+name,host:{kind:'central' as const,id:'generated-host'}},
    signal:resources.signal,cordis,
    assertCurrent:()=>resources.assertCurrent(),
    defer:dispose=>resources.defer(dispose),
    run:work=>resources.run(work),
    every:(ms,work)=>resources.every(ms,work),
    retire:dispose=>resources.retire(dispose),
  });
  return {resources,scope,fence:()=>resources.stop(),close:()=>resources.close()};
}
function manifest(id:string,options:{prefix?:string;statusKey?:string;onClose?:()=>void|Promise<void>;onInit?:()=>void|Promise<void>;kind?:string;stringKind?:boolean;capabilities?:SourceCapabilityDescriptor}={}):ConnectorManifest {
  const kind=options.kind??'generated.connector';
  return {apiVersion:1,id,sourceKinds:[options.stringKind?kind:{kind,capabilities:options.capabilities??capabilities}],...(options.statusKey?{statusKey:options.statusKey}:{}),
    create:()=>({
      ...(options.onInit?{init:options.onInit}:{}),
      status:()=>({id}),
      configure:host=>{
        host.ownerRoute({method:'GET',path:`/api/connectors/${id}`,handler:()=>id});
        host.oauthCallback({path:'/oauth/shared/callback',...(options.prefix?{statePrefix:options.prefix}:{}),complete:async()=>{},successMessage:id,failureMessage:`${id}-fail`});
      },
      close:()=>options.onClose?.(),
    })};
}
async function fixture(t:import('node:test').TestContext){
  const directory=mkdtempSync(join(tmpdir(),'mote-connector-adapter-')),store=await openTestStore(directory),sources=new SourceStore(store);
  const context:ConnectorContext={evidenceReader:connectorReader(store,sources),sources,store,config:{dataDir:directory,token:'generated-owner-token',allowedOrigins:[],connectors:{directory:join(directory,'connectors')}}};
  const app=Fastify(),dispatcher=createDynamicHttpDispatcher({authorize:request=>request.headers.authorization==='Bearer generated-owner'});
  dispatcher.attach(app);
  t.after(async()=>{await app.close();await store.close();rmSync(directory,{recursive:true,force:true});});
  return {directory,store,sources,context,app,dispatcher};
}
const headers={authorization:'Bearer generated-owner'};

test('adapter registers routes/OAuth/status through the dispatcher and releases per-instance scopes',async t=>{
  const f=await fixture(t),closed:string[]=[],scopes:TestScope[]=[];
  const statusScope=instanceScope('status');scopes.push(statusScope);
  const adapter=createConnectorHostAdapter({manifests:[manifest('generated-a',{statusKey:'a',onClose:()=>closed.push('a')}),manifest('generated-b',{statusKey:'b',prefix:'b.',stringKind:true,onClose:()=>closed.push('b')})],
    context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const scope=instanceScope(m.id);scopes.push(scope);return scope;}});
  t.after(async()=>{for(const scope of scopes)await scope.close().catch(()=>{});});
  await adapter.start();
  assert.equal(f.sources.capabilities.has('generated.connector'),true);
  assert.deepEqual(adapter.inventory().map(item=>item.id),['generated-a','generated-b']);
  assert.equal((await f.app.inject({url:'/api/connectors/generated-a',headers})).body,'generated-a');
  assert.deepEqual((await f.app.inject({url:'/api/connectors/status',headers})).json(),{a:{id:'generated-a'},b:{id:'generated-b'}});
  assert.equal((await f.app.inject(`/oauth/shared/callback?state=b.${'a'.repeat(24)}&code=generated-code`)).body,'generated-b');
  assert.equal((await f.app.inject(`/oauth/shared/callback?state=${'a'.repeat(24)}&code=generated-code`)).body,'generated-a');
  await adapter.stop('generated-a');
  assert.equal((await f.app.inject({url:'/api/connectors/generated-a',headers})).statusCode,404);
  assert.equal((await f.app.inject({url:'/api/connectors/generated-b',headers})).body,'generated-b');
  assert.deepEqual((await f.app.inject({url:'/api/connectors/status',headers})).json(),{b:{id:'generated-b'}});
  assert.equal(f.sources.capabilities.has('generated.connector'),true,'the sibling install keeps the capability');
  await adapter.stop('generated-b');
  assert.equal(f.sources.capabilities.has('generated.connector'),false);
  assert.equal((await f.app.inject({url:'/api/connectors/generated-b',headers})).statusCode,404);
  assert.deepEqual((await f.app.inject({url:'/api/connectors/status',headers})).json(),{});
  await adapter.close();
  assert.deepEqual(closed.sort(),['a','b']);
});

test('hot install/restart adds and removes one connector with shared OAuth',async t=>{
  const f=await fixture(t),scopes:TestScope[]=[],statusScope=instanceScope('status');scopes.push(statusScope);
  const adapter=createConnectorHostAdapter({manifests:[manifest('generated-hot-a',{statusKey:'a'})],context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const scope=instanceScope(m.id);scopes.push(scope);return scope;}});
  t.after(async()=>{for(const scope of scopes)await scope.close().catch(()=>{});});
  await adapter.start();
  await adapter.install(manifest('generated-hot-b',{statusKey:'b',prefix:'hot-b.'}));
  assert.equal((await f.app.inject({url:'/api/connectors/generated-hot-b',headers})).body,'generated-hot-b');
  assert.equal((await f.app.inject(`/oauth/shared/callback?state=hot-b.${'a'.repeat(24)}&code=generated-code`)).body,'generated-hot-b');
  assert.deepEqual((await f.app.inject({url:'/api/connectors/status',headers})).json(),{a:{id:'generated-hot-a'},b:{id:'generated-hot-b'}});
  await adapter.stop('generated-hot-b');
  assert.equal((await f.app.inject({url:'/api/connectors/generated-hot-b',headers})).statusCode,404);
  assert.equal((await f.app.inject({url:'/api/connectors/generated-hot-a',headers})).body,'generated-hot-a');
  await adapter.restart('generated-hot-b');
  assert.equal((await f.app.inject({url:'/api/connectors/generated-hot-b',headers})).body,'generated-hot-b');
  assert.equal((await f.app.inject(`/oauth/shared/callback?state=hot-b.${'a'.repeat(24)}&code=generated-code`)).body,'generated-hot-b');
  await adapter.close();
});

test('concurrent install/restart of the same id rejects instead of double activation',async t=>{
  const f=await fixture(t),scopes:TestScope[]=[],statusScope=instanceScope('status');scopes.push(statusScope);
  const adapter=createConnectorHostAdapter({manifests:[manifest('generated-concurrent-a',{statusKey:'a'})],context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const scope=instanceScope(m.id);scopes.push(scope);return scope;}});
  t.after(async()=>{for(const scope of scopes)await scope.close().catch(()=>{});});
  await adapter.start();
  const duplicate=manifest('generated-concurrent-b',{statusKey:'b',prefix:'concurrent-b.'});
  const first=adapter.install(duplicate);const second=adapter.install(duplicate);
  await assert.rejects(second,/already known/);await first;
  assert.equal(adapter.inventory().filter(item=>item.id==='generated-concurrent-b'&&item.state==='active').length,1);
  await adapter.stop('generated-concurrent-b');
  const restartFirst=adapter.restart('generated-concurrent-b');const restartSecond=adapter.restart('generated-concurrent-b');
  await assert.rejects(restartSecond,/already started/);await restartFirst;
  assert.equal(adapter.inventory().filter(item=>item.id==='generated-concurrent-b'&&item.state==='active').length,1);
  await adapter.close();
});

test('hot install init failure rolls back only its instance and siblings serve',async t=>{
  const f=await fixture(t),scopes:TestScope[]=[],statusScope=instanceScope('status');scopes.push(statusScope);
  let releaseInit!:()=>void,enteredInit!:()=>void;
  const held=new Promise<void>(resolve=>{releaseInit=resolve;}),entered=new Promise<void>(resolve=>{enteredInit=resolve;});
  const adapter=createConnectorHostAdapter({manifests:[manifest('generated-hot-ok',{statusKey:'ok'})],context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const scope=instanceScope(m.id);scopes.push(scope);return scope;}});
  t.after(async()=>{releaseInit();for(const scope of scopes)await scope.close().catch(()=>{});});
  await adapter.start();
  const installing=adapter.install(manifest('generated-hot-init-fail',{statusKey:'fail',prefix:'init.' ,onInit:async()=>{enteredInit();await held;throw new Error('generated init failure');}}));
  await entered;
  assert.equal((await f.app.inject({url:'/api/connectors/generated-hot-ok',headers})).body,'generated-hot-ok');
  releaseInit();
  await assert.rejects(installing,/generated init failure/);
  assert.equal((await f.app.inject({url:'/api/connectors/generated-hot-init-fail',headers})).statusCode,404);
  assert.equal((await f.app.inject({url:'/api/connectors/generated-hot-ok',headers})).body,'generated-hot-ok');
  assert.deepEqual((await f.app.inject({url:'/api/connectors/status',headers})).json(),{ok:{id:'generated-hot-ok'}});
  const failed=adapter.inventory().find(item=>item.id==='generated-hot-init-fail');assert.equal(failed?.state,'failed');assert.equal(failed?.active,false);assert.equal(failed?.error,'connector_failed');
  await adapter.close();
});

test('hot stop close failure removes only that instance and siblings serve',async t=>{
  const f=await fixture(t),scopes:TestScope[]=[],statusScope=instanceScope('status');scopes.push(statusScope);
  const adapter=createConnectorHostAdapter({manifests:[manifest('generated-close-ok',{statusKey:'ok'})],context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const scope=instanceScope(m.id);scopes.push(scope);return scope;}});
  t.after(async()=>{for(const scope of scopes)await scope.close().catch(()=>{});});
  await adapter.start();
  await adapter.install(manifest('generated-close-fail',{statusKey:'fail',prefix:'close-fail.',onClose:()=>{throw new Error('generated close failure');}}));
  await assert.rejects(adapter.stop('generated-close-fail'),/Connector instance stop failed/);
  assert.equal((await f.app.inject({url:'/api/connectors/generated-close-fail',headers})).statusCode,404);
  assert.equal((await f.app.inject({url:'/api/connectors/generated-close-ok',headers})).body,'generated-close-ok');
  assert.deepEqual((await f.app.inject({url:'/api/connectors/status',headers})).json(),{ok:{id:'generated-close-ok'}});
  const failed=adapter.inventory().find(item=>item.id==='generated-close-fail');assert.equal(failed?.state,'failed');assert.equal(failed?.active,false);assert.equal(failed?.error,'connector_failed');
  await adapter.close();
});

test('hot install partial descriptor conflict rolls back earlier new kind',async t=>{
  const f=await fixture(t),scopes:TestScope[]=[],statusScope=instanceScope('status');scopes.push(statusScope);
  const adapter=createConnectorHostAdapter({manifests:[manifest('generated-partial-owner',{statusKey:'owner'})],context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const scope=instanceScope(m.id);scopes.push(scope);return scope;}});
  t.after(async()=>{for(const scope of scopes)await scope.close().catch(()=>{});});
  await adapter.start();
  const bad:ConnectorManifest={apiVersion:1,id:'generated-partial',sourceKinds:[
    {kind:'generated.partial-new',capabilities},
    {kind:'generated.connector',capabilities:{...capabilities,synchronization:'revisions'}},
  ],create:()=>({status:()=>({id:'generated-partial'}),configure:()=>{},close:()=>{}})};
  await assert.rejects(adapter.install(bad),/Connector source capability conflict/);
  assert.equal(f.sources.capabilities.has('generated.partial-new'),false,'the partially registered descriptor is rolled back');
  assert.equal(f.sources.capabilities.has('generated.connector'),true,'the owner capability remains');
  const failed=adapter.inventory().find(item=>item.id==='generated-partial');assert.equal(failed?.state,'failed');
  await adapter.close();
});

test('adapter close joins a pending hot install and its late cleanup',async t=>{
  const f=await fixture(t),scopes:TestScope[]=[],statusScope=instanceScope('status');scopes.push(statusScope);
  let resolveCreate!:()=>void,enteredCreate!:()=>void,releaseLate!:()=>void;
  const held=new Promise<void>(resolve=>{resolveCreate=resolve;}),entered=new Promise<void>(resolve=>{enteredCreate=resolve;}),lateClose=new Promise<void>(resolve=>{releaseLate=resolve;});
  let initialized=0,closed=0;
  const late:ConnectorManifest={apiVersion:1,id:'generated-hot-late',sourceKinds:[{kind:'generated.hot-late',capabilities}],create:async()=>{enteredCreate();await held;return {init:async()=>{initialized++;},close:()=>{closed++;return lateClose;}};}};
  const adapter=createConnectorHostAdapter({manifests:[manifest('generated-hot-late-ok',{statusKey:'ok'})],context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const scope=instanceScope(m.id);scopes.push(scope);return scope;}});
  t.after(async()=>{releaseLate();resolveCreate();for(const scope of scopes)await scope.close().catch(()=>{});});
  await adapter.start();
  const installing=adapter.install(late);await entered;
  const closing=adapter.close();let settled=false;void closing.then(()=>{settled=true;},()=>{settled=true;});
  await new Promise<void>(resolve=>setImmediate(resolve));assert.equal(settled,false,'close joins the pending hot factory');
  resolveCreate();await new Promise<void>(resolve=>setImmediate(resolve));assert.equal(settled,false,'close joins the held late cleanup');
  releaseLate();await closing;
  await assert.rejects(installing);
  assert.equal(initialized,0);assert.equal(closed,1);
});

test('stop during a pending hot install prevents late activation',async t=>{
  const f=await fixture(t),scopes:TestScope[]=[],statusScope=instanceScope('status');scopes.push(statusScope);
  let resolveCreate!:()=>void,enteredCreate!:()=>void;
  const held=new Promise<void>(resolve=>{resolveCreate=resolve;}),entered=new Promise<void>(resolve=>{enteredCreate=resolve;});
  let initialized=0;
  const late:ConnectorManifest={apiVersion:1,id:'generated-hot-stop',sourceKinds:[{kind:'generated.hot-stop',capabilities}],create:async()=>{enteredCreate();await held;return {init:async()=>{initialized++;},close:()=>{}};}};
  const adapter=createConnectorHostAdapter({manifests:[manifest('generated-hot-stop-ok',{statusKey:'ok'})],context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const scope=instanceScope(m.id);scopes.push(scope);return scope;}});
  t.after(async()=>{resolveCreate();for(const scope of scopes)await scope.close().catch(()=>{});});
  await adapter.start();
  const installing=adapter.install(late);await entered;
  const stopping=adapter.stop('generated-hot-stop');resolveCreate();
  await assert.rejects(installing);await stopping;
  assert.equal(initialized,0);
  assert.equal(adapter.inventory().some(item=>item.id==='generated-hot-stop'&&item.state==='active'),false);
  assert.equal((await f.app.inject({url:'/api/connectors/generated-hot-stop-ok',headers})).body,'generated-hot-stop-ok');
  await adapter.close();
});

test('stop without fence starts scope close before shutdown and close joins it',async t=>{
  const f=await fixture(t),scopes:TestScope[]=[],statusScope=instanceScope('status');scopes.push(statusScope);
  let releaseClose!:()=>void,enteredClose!:()=>void;
  const held=new Promise<void>(resolve=>{releaseClose=resolve;}),started=new Promise<void>(resolve=>{enteredClose=resolve;});
  const adapter=createConnectorHostAdapter({manifests:[
    manifest('generated-no-fence',{statusKey:'nf',onClose:async()=>{enteredClose();await held;}}),
    manifest('generated-no-fence-sibling',{statusKey:'sib',prefix:'sib.'}),
  ],context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const scope=instanceScope(m.id);if(m.id==='generated-no-fence')delete (scope as {fence?:unknown}).fence;scopes.push(scope);return scope;}});
  t.after(async()=>{releaseClose();for(const scope of scopes)await scope.close().catch(()=>{});});
  await adapter.start();
  const stopping=adapter.stop('generated-no-fence');await started;
  assert.ok([404,503].includes((await f.app.inject({url:'/api/connectors/generated-no-fence',headers})).statusCode));
  assert.equal((await f.app.inject({url:'/api/connectors/generated-no-fence-sibling',headers})).body,'generated-no-fence-sibling');
  const closing=adapter.close();let settled=false;void closing.then(()=>{settled=true;},()=>{settled=true;});
  await new Promise<void>(resolve=>setImmediate(resolve));assert.equal(settled,false,'close joins the in-progress stop');
  releaseClose();await stopping;await closing;assert.equal(settled,true);
});

test('late disposal failure during close is aggregated',async t=>{
  const f=await fixture(t),scopes:TestScope[]=[],statusScope=instanceScope('status');scopes.push(statusScope);
  let resolveCreate!:()=>void,enteredCreate!:()=>void;
  const held=new Promise<void>(resolve=>{resolveCreate=resolve;}),entered=new Promise<void>(resolve=>{enteredCreate=resolve;});
  const late:ConnectorManifest={apiVersion:1,id:'generated-close-cleanup-fail',sourceKinds:[{kind:'generated.close-cleanup',capabilities}],create:async()=>{enteredCreate();await held;return {close:()=>{throw new Error('generated late cleanup failure');}};}};
  const adapter=createConnectorHostAdapter({manifests:[manifest('generated-close-cleanup-ok',{statusKey:'ok'})],context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const scope=instanceScope(m.id);scopes.push(scope);return scope;}});
  t.after(async()=>{resolveCreate();for(const scope of scopes)await scope.close().catch(()=>{});});
  await adapter.start();
  const installing=adapter.install(late);await entered;
  const closing=adapter.close();resolveCreate();
  await assert.rejects(closing,/Connector host adapter disposal failed/);
  await assert.rejects(installing);
});

test('late disposal failure during stop is aggregated',async t=>{
  const f=await fixture(t),scopes:TestScope[]=[],statusScope=instanceScope('status');scopes.push(statusScope);
  let resolveCreate!:()=>void,enteredCreate!:()=>void;
  const held=new Promise<void>(resolve=>{resolveCreate=resolve;}),entered=new Promise<void>(resolve=>{enteredCreate=resolve;});
  const late:ConnectorManifest={apiVersion:1,id:'generated-stop-cleanup-fail',sourceKinds:[{kind:'generated.stop-cleanup',capabilities}],create:async()=>{enteredCreate();await held;return {close:()=>{throw new Error('generated late stop cleanup failure');}};}};
  const adapter=createConnectorHostAdapter({manifests:[manifest('generated-stop-cleanup-ok',{statusKey:'ok'})],context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const scope=instanceScope(m.id);scopes.push(scope);return scope;}});
  t.after(async()=>{resolveCreate();for(const scope of scopes)await scope.close().catch(()=>{});});
  await adapter.start();
  const installing=adapter.install(late);await entered;
  const stopping=adapter.stop('generated-stop-cleanup-fail');resolveCreate();
  await assert.rejects(stopping,/Connector instance stop failed/);
  await assert.rejects(installing);
});

test('stop closes a non-idempotent scope exactly once',async t=>{
  const f=await fixture(t),scopes:TestScope[]=[],statusScope=instanceScope('status');scopes.push(statusScope);
  let closes=0;
  const adapter=createConnectorHostAdapter({manifests:[manifest('generated-single-close',{statusKey:'s'})],context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const base=instanceScope(m.id);const scope:TestScope={...base,close:()=>{closes++;return closes>1?Promise.reject(new Error('generated double close')):base.close();}};scopes.push(scope);return scope;}});
  t.after(async()=>{for(const scope of scopes)await scope.close().catch(()=>{});});
  await adapter.start();await adapter.stop('generated-single-close');
  assert.equal(closes,1);
  assert.equal((await f.app.inject({url:'/api/connectors/generated-single-close',headers})).statusCode,404);
  await adapter.close();
});

test('stop during held create closes a non-idempotent scope once',async t=>{
  const f=await fixture(t),scopes:TestScope[]=[],statusScope=instanceScope('status');scopes.push(statusScope);
  let resolveCreate!:()=>void,enteredCreate!:()=>void,closes=0;
  const held=new Promise<void>(resolve=>{resolveCreate=resolve;}),entered=new Promise<void>(resolve=>{enteredCreate=resolve;});
  const late:ConnectorManifest={apiVersion:1,id:'generated-held-stop-ni',sourceKinds:[{kind:'generated.held-stop',capabilities}],create:async()=>{enteredCreate();await held;return {close:()=>{}};}};
  const adapter=createConnectorHostAdapter({manifests:[manifest('generated-held-stop-ok',{statusKey:'ok'})],context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const base=instanceScope(m.id);const scope:TestScope=m.id==='generated-held-stop-ni'?{...base,close:()=>{closes++;return closes>1?Promise.reject(new Error('generated double close')):base.close();}}:base;scopes.push(scope);return scope;}});
  t.after(async()=>{resolveCreate();for(const scope of scopes)await scope.close().catch(()=>{});});
  await adapter.start();
  const installing=adapter.install(late);await entered;
  const stopping=adapter.stop('generated-held-stop-ni');resolveCreate();
  await assert.rejects(installing);await stopping;
  assert.equal(closes,1);
  await adapter.close();
});

test('close during held create closes a non-idempotent scope once',async t=>{
  const f=await fixture(t),scopes:TestScope[]=[],statusScope=instanceScope('status');scopes.push(statusScope);
  let resolveCreate!:()=>void,enteredCreate!:()=>void,closes=0;
  const held=new Promise<void>(resolve=>{resolveCreate=resolve;}),entered=new Promise<void>(resolve=>{enteredCreate=resolve;});
  const late:ConnectorManifest={apiVersion:1,id:'generated-held-close-ni',sourceKinds:[{kind:'generated.held-close',capabilities}],create:async()=>{enteredCreate();await held;return {close:()=>{}};}};
  const adapter=createConnectorHostAdapter({manifests:[manifest('generated-held-close-ok',{statusKey:'ok'})],context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const base=instanceScope(m.id);const scope:TestScope=m.id==='generated-held-close-ni'?{...base,close:()=>{closes++;return closes>1?Promise.reject(new Error('generated double close')):base.close();}}:base;scopes.push(scope);return scope;}});
  t.after(async()=>{resolveCreate();for(const scope of scopes)await scope.close().catch(()=>{});});
  await adapter.start();
  const installing=adapter.install(late);await entered;
  const closing=adapter.close();resolveCreate();
  await closing;await assert.rejects(installing);
  assert.equal(closes,1);
});

test('late cleanup failure settled before close is retained for shutdown',async t=>{
  const f=await fixture(t),scopes:TestScope[]=[],statusScope=instanceScope('status');scopes.push(statusScope);
  let resolveCreate!:()=>void,enteredCreate!:()=>void;
  const held=new Promise<void>(resolve=>{resolveCreate=resolve;}),entered=new Promise<void>(resolve=>{enteredCreate=resolve;});
  const late:ConnectorManifest={apiVersion:1,id:'generated-retained-cleanup',sourceKinds:[{kind:'generated.retained',capabilities}],create:async()=>{enteredCreate();await held;return {close:()=>{throw new Error('generated retained cleanup failure');}};}};
  const adapter=createConnectorHostAdapter({manifests:[manifest('generated-retained-ok',{statusKey:'ok'})],context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const scope=instanceScope(m.id);scopes.push(scope);return scope;}});
  t.after(async()=>{resolveCreate();for(const scope of scopes)await scope.close().catch(()=>{});});
  await adapter.start();
  const installing=adapter.install(late);await entered;
  const stopping=adapter.stop('generated-retained-cleanup');resolveCreate();
  await assert.rejects(stopping,/Connector instance stop failed/);
  await assert.rejects(installing);
  await assert.rejects(adapter.close(),/Connector host adapter disposal failed/);
});

test('hot restart while old scope close is held keeps the replacement route and OAuth',async t=>{
  const f=await fixture(t),scopes:TestScope[]=[],statusScope=instanceScope('status');scopes.push(statusScope);
  let releaseOld!:()=>void,enteredOld!:()=>void,firstClose=true;
  const held=new Promise<void>(resolve=>{releaseOld=resolve;}),started=new Promise<void>(resolve=>{enteredOld=resolve;});
  const adapter=createConnectorHostAdapter({manifests:[manifest('generated-replace',{statusKey:'r',onClose:()=>{if(firstClose){firstClose=false;enteredOld();return held;}}})],context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const scope=instanceScope(m.id);scopes.push(scope);return scope;}});
  t.after(async()=>{releaseOld();for(const scope of scopes)await scope.close().catch(()=>{});});
  await adapter.start();
  const stopping=adapter.stop('generated-replace');await started;
  await adapter.restart('generated-replace');
  assert.equal((await f.app.inject({url:'/api/connectors/generated-replace',headers})).body,'generated-replace');
  assert.equal((await f.app.inject(`/oauth/shared/callback?state=${'a'.repeat(24)}&code=generated-code`)).body,'generated-replace');
  releaseOld();await stopping;
  assert.equal((await f.app.inject({url:'/api/connectors/generated-replace',headers})).body,'generated-replace','old scope cleanup must not delete the replacement route');
  assert.equal((await f.app.inject(`/oauth/shared/callback?state=${'a'.repeat(24)}&code=generated-code`)).body,'generated-replace','old cleanup must not delete the replacement callback');
  await adapter.close();
});

test('initial start init failure leaves siblings serving',async t=>{
  const f=await fixture(t),scopes:TestScope[]=[],statusScope=instanceScope('status');scopes.push(statusScope);
  const adapter=createConnectorHostAdapter({manifests:[
    manifest('generated-start-ok',{statusKey:'ok'}),
    manifest('generated-start-fail',{statusKey:'fail',prefix:'start-fail.',onInit:async()=>{throw new Error('generated initial init failure');}}),
  ],context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const scope=instanceScope(m.id);scopes.push(scope);return scope;}});
  t.after(async()=>{for(const scope of scopes)await scope.close().catch(()=>{});});
  await adapter.start();
  assert.equal((await f.app.inject({url:'/api/connectors/generated-start-ok',headers})).body,'generated-start-ok');
  assert.equal((await f.app.inject({url:'/api/connectors/generated-start-fail',headers})).statusCode,404);
  assert.deepEqual((await f.app.inject({url:'/api/connectors/status',headers})).json(),{ok:{id:'generated-start-ok'}});
  const inventory=adapter.inventory(),ok=inventory.find(item=>item.id==='generated-start-ok'),failed=inventory.find(item=>item.id==='generated-start-fail');
  assert.equal(ok?.state,'active');assert.equal(failed?.state,'failed');assert.equal(failed?.active,false);assert.equal(failed?.error,'connector_failed');
  await adapter.close();
});

test('an initial init failure clears that activation timer while siblings serve',async t=>{
  const f=await fixture(t),scopes:TestScope[]=[];t.mock.timers.enable({apis:['setInterval']});
  let ticks=0;
  const statusScope=instanceScope('status');scopes.push(statusScope);
  const adapter=createConnectorHostAdapter({manifests:[
    manifest('generated-timer-ok',{statusKey:'ok'}),
    manifest('generated-timer-fail',{statusKey:'fail',onInit:async()=>{throw new Error('generated timer init failure');}}),
  ],context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const scope=instanceScope(m.id);if(m.id==='generated-timer-fail')scope.resources.every(1000,()=>{ticks++;});scopes.push(scope);return scope;}});
  t.after(async()=>{for(const scope of scopes)await scope.close().catch(()=>{});});
  await adapter.start();
  t.mock.timers.tick(5000);
  assert.equal(ticks,0,'the failed connector scope cleared its timer');
  assert.equal((await f.app.inject({url:'/api/connectors/generated-timer-ok',headers})).body,'generated-timer-ok');
  assert.equal((await f.app.inject({url:'/api/connectors/generated-timer-fail',headers})).statusCode,404);
  assert.equal(adapter.inventory().find(item=>item.id==='generated-timer-fail')?.state,'failed');
  await adapter.close();
});

test('initial start with all failures keeps diagnostic inventory and a restartable container',async t=>{
  const f=await fixture(t),scopes:TestScope[]=[],statusScope=instanceScope('status');scopes.push(statusScope);
  let attempts=0;
  const adapter=createConnectorHostAdapter({manifests:[
    manifest('generated-all-fail-a',{statusKey:'a',onInit:()=>{attempts++;if(attempts===1)throw new Error('generated fail a');}}),
    manifest('generated-all-fail-b',{statusKey:'b',prefix:'all-fail-b.',onInit:async()=>{throw new Error('generated fail b');}}),
  ],context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const scope=instanceScope(m.id);scopes.push(scope);return scope;}});
  t.after(async()=>{for(const scope of scopes)await scope.close().catch(()=>{});});
  await adapter.start();
  assert.deepEqual(adapter.inventory().map(item=>[item.id,item.state]),[['generated-all-fail-a','failed'],['generated-all-fail-b','failed']]);
  assert.deepEqual((await f.app.inject({url:'/api/connectors/status',headers})).json(),{});
  await adapter.stop('generated-all-fail-a');
  await adapter.restart('generated-all-fail-a');
  assert.equal(attempts,2);
  assert.equal((await f.app.inject({url:'/api/connectors/generated-all-fail-a',headers})).body,'generated-all-fail-a');
  assert.deepEqual((await f.app.inject({url:'/api/connectors/status',headers})).json(),{a:{id:'generated-all-fail-a'}});
  assert.equal(adapter.inventory().find(item=>item.id==='generated-all-fail-b')?.state,'failed');
  await adapter.close();
});

test('restart retries a failed inventory entry with a fresh scope',async t=>{
  const f=await fixture(t),scopes:TestScope[]=[],statusScope=instanceScope('status');scopes.push(statusScope);
  const adapter=createConnectorHostAdapter({manifests:[manifest('generated-retry-ok',{statusKey:'ok'})],context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const scope=instanceScope(m.id);scopes.push(scope);return scope;}});
  t.after(async()=>{for(const scope of scopes)await scope.close().catch(()=>{});});
  await adapter.start();
  let attempts=0;
  const retry=manifest('generated-retry',{statusKey:'retry',prefix:'retry.',onInit:()=>{attempts++;if(attempts===1)throw new Error('generated transient init');}});
  await assert.rejects(adapter.install(retry),/generated transient init/);
  assert.equal(adapter.inventory().find(item=>item.id==='generated-retry')?.state,'failed');
  await adapter.stop('generated-retry');
  assert.equal(adapter.inventory().some(item=>item.id==='generated-retry'),false,'stop clears the failed fact');
  await adapter.restart('generated-retry');
  assert.equal(attempts,2);
  assert.equal((await f.app.inject({url:'/api/connectors/generated-retry',headers})).body,'generated-retry');
  assert.equal(adapter.inventory().find(item=>item.id==='generated-retry')?.state,'active');
  assert.equal(scopes.filter(scope=>scope.scope.identity.instanceId==='generated-retry').length,2,'restart uses a fresh scope');
  await adapter.close();
});

test('adapter rejects conflicting source capability descriptors before instances start',async t=>{
  const f=await fixture(t),scopes:TestScope[]=[],statusScope=instanceScope('status');scopes.push(statusScope);
  const conflict={...capabilities,synchronization:'revisions' as const};
  const adapter=createConnectorHostAdapter({manifests:[manifest('generated-conflict-a',{kind:'generated.conflict'}),manifest('generated-conflict-b',{kind:'generated.conflict',capabilities:conflict})],
    context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const scope=instanceScope(m.id);scopes.push(scope);return scope;}});
  t.after(async()=>{for(const scope of scopes)await scope.close().catch(()=>{});});
  await assert.rejects(adapter.start(),/Connector source capability conflict/);
  assert.equal(f.sources.capabilities.has('generated.conflict'),false);
  await adapter.close();
});

test('adapter rejects a descriptor conflicting with a preinstalled capability',async t=>{
  const f=await fixture(t),scopes:TestScope[]=[],statusScope=instanceScope('status');scopes.push(statusScope);
  f.sources.capabilities.register('generated.preinstalled-conflict',capabilities);
  const adapter=createConnectorHostAdapter({manifests:[manifest('generated-pre-conflict',{kind:'generated.preinstalled-conflict',capabilities:{...capabilities,synchronization:'revisions'}})],context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const scope=instanceScope(m.id);scopes.push(scope);return scope;}});
  t.after(async()=>{for(const scope of scopes)await scope.close().catch(()=>{});});
  await assert.rejects(adapter.start(),/Connector source capability conflict/);
  assert.equal(f.sources.capabilities.has('generated.preinstalled-conflict'),true,'the externally owned capability remains');
  await adapter.close();
});

test('adapter never unregisters a preinstalled capability it did not create',async t=>{
  const f=await fixture(t),scopes:TestScope[]=[],statusScope=instanceScope('status');scopes.push(statusScope);
  f.sources.capabilities.register('generated.preinstalled',capabilities);
  const adapter=createConnectorHostAdapter({manifests:[manifest('generated-pre',{kind:'generated.preinstalled'})],context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const scope=instanceScope(m.id);scopes.push(scope);return scope;}});
  t.after(async()=>{for(const scope of scopes)await scope.close().catch(()=>{});});
  await adapter.start();await adapter.stop('generated-pre');await adapter.close();
  assert.equal(f.sources.capabilities.has('generated.preinstalled'),true);
});

test('stop fences admission before awaiting connector shutdown',async t=>{
  const f=await fixture(t),scopes:TestScope[]=[],statusScope=instanceScope('status');scopes.push(statusScope);
  const order:string[]=[];let fenced=false;
  const adapter=createConnectorHostAdapter({manifests:[manifest('generated-fence',{onClose:()=>{order.push('close');assert.equal(fenced,true);}})],context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const scope=instanceScope(m.id),fence=scope.fence!;scope.fence=()=>{fenced=true;order.push('fence');return fence();};scopes.push(scope);return scope;}});
  t.after(async()=>{for(const scope of scopes)await scope.close().catch(()=>{});});
  await adapter.start();await adapter.stop('generated-fence');await adapter.close();
  assert.deepEqual(order,['fence','close']);
});

test('stop rejects new admission while connector shutdown is pending and keeps siblings',async t=>{
  const f=await fixture(t),scopes:TestScope[]=[],statusScope=instanceScope('status');scopes.push(statusScope);
  let releaseClose!:()=>void,enteredClose!:()=>void;
  const held=new Promise<void>(resolve=>{releaseClose=resolve;}),started=new Promise<void>(resolve=>{enteredClose=resolve;});
  const adapter=createConnectorHostAdapter({manifests:[
    manifest('generated-pending-a',{onClose:async()=>{enteredClose();await held;}}),
    manifest('generated-pending-b',{prefix:'pending-b.'}),
  ],context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const scope=instanceScope(m.id);scopes.push(scope);return scope;}});
  t.after(async()=>{releaseClose();for(const scope of scopes)await scope.close().catch(()=>{});});
  await adapter.start();
  const stopping=adapter.stop('generated-pending-a');await started;
  const aScope=scopes.find(scope=>scope.scope.identity.instanceId==='generated-pending-a')!;
  assert.equal(aScope.scope.signal.aborted,true,'scope cancellation starts before connector teardown');
  assert.ok([404,503].includes((await f.app.inject({url:'/api/connectors/generated-pending-a',headers})).statusCode),'owner route admission is fenced while connector close is pending');
  assert.ok([400,404].includes((await f.app.inject(`/oauth/shared/callback?state=${'a'.repeat(24)}&code=generated-code`)).statusCode),'OAuth admission is fenced while connector close is pending');
  assert.equal((await f.app.inject({url:'/api/connectors/generated-pending-b',headers})).body,'generated-pending-b');
  releaseClose();await stopping;
  assert.equal((await f.app.inject({url:'/api/connectors/generated-pending-a',headers})).statusCode,404);
  assert.equal((await f.app.inject({url:'/api/connectors/generated-pending-b',headers})).body,'generated-pending-b');
  await adapter.close();
});

test('close during a pending connector create disposes the late instance without init',async t=>{
  const f=await fixture(t),scopes:TestScope[]=[],statusScope=instanceScope('status');scopes.push(statusScope);
  let resolveCreate!:()=>void,enteredCreate!:()=>void,releaseLate!:()=>void;
  const held=new Promise<void>(resolve=>{resolveCreate=resolve;}),entered=new Promise<void>(resolve=>{enteredCreate=resolve;}),lateClose=new Promise<void>(resolve=>{releaseLate=resolve;});
  let initialized=0,closed=0;
  const late:ConnectorManifest={apiVersion:1,id:'generated-late',sourceKinds:[{kind:'generated.late',capabilities}],create:async()=>{enteredCreate();await held;return {init:async()=>{initialized++;},close:()=>{closed++;return lateClose;}};}};
  const adapter=createConnectorHostAdapter({manifests:[late],context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const scope=instanceScope(m.id);scopes.push(scope);return scope;}});
  t.after(async()=>{releaseLate();resolveCreate();for(const scope of scopes)await scope.close().catch(()=>{});});
  const starting=adapter.start();await entered;
  const startResult=starting.then(()=>({error:undefined}),error=>({error}));
  const closing=adapter.close();let closeSettled=false;void closing.then(()=>{closeSettled=true;},()=>{closeSettled=true;});
  await new Promise<void>(resolve=>setImmediate(resolve));assert.equal(closeSettled,false,'close joins the pending factory');
  resolveCreate();
  await new Promise<void>(resolve=>setImmediate(resolve));assert.equal(closeSettled,false,'close joins the held late instance cleanup');
  releaseLate();
  await closing;
  assert.ok((await startResult).error,'start rejects after the closed registry');
  assert.equal(initialized,0,'a late instance must not initialize after close');
  assert.equal(closed,1,'the late instance is disposed and awaited by close');
});

test('teardown rejection during pending init is handled and aggregated',async t=>{
  const f=await fixture(t),scopes:TestScope[]=[],statusScope=instanceScope('status');scopes.push(statusScope);
  let resolveInit!:()=>void,enteredInit!:()=>void;
  const held=new Promise<void>(resolve=>{resolveInit=resolve;}),entered=new Promise<void>(resolve=>{enteredInit=resolve;});
  let initCalls=0;
  const initializing:ConnectorManifest={apiVersion:1,id:'generated-init-cleanup',sourceKinds:[{kind:'generated.init-cleanup',capabilities}],create:()=>({init:async()=>{initCalls++;enteredInit();await held;},close:()=>{}})};
  const adapter=createConnectorHostAdapter({manifests:[initializing],context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const scope=instanceScope(m.id);scopes.push(scope);return scope;}});
  t.after(async()=>{resolveInit();for(const scope of scopes)await scope.close().catch(()=>{});});
  const starting=adapter.start();await entered;
  const startResult=starting.then(()=>({error:undefined}),error=>({error}));
  scopes.find(scope=>scope.scope.identity.instanceId==='generated-init-cleanup')!.resources.defer(()=>{throw new Error('generated cleanup failure');});
  const closing=adapter.close();const closingResult=closing.then(()=>({error:undefined}),error=>({error}));
  await new Promise<void>(resolve=>setImmediate(resolve));
  resolveInit();
  const result=await closingResult;
  assert.ok(result.error instanceof AggregateError,'teardown failure is aggregated');
  assert.ok((await startResult).error,'startup still rejects after init');
  assert.equal(initCalls,1);
});

test('an early close-only scope rejection is handled and aggregated',async t=>{
  const f=await fixture(t),scopes:TestScope[]=[],statusScope=instanceScope('status');scopes.push(statusScope);
  let releaseClose!:()=>void,enteredClose!:()=>void;
  const held=new Promise<void>(resolve=>{releaseClose=resolve;}),started=new Promise<void>(resolve=>{enteredClose=resolve;});
  const noFence=instanceScope('generated-unhandled');delete (noFence as {fence?:unknown}).fence;scopes.push(noFence);
  const adapter=createConnectorHostAdapter({manifests:[manifest('generated-unhandled',{onClose:async()=>{enteredClose();await held;}})],context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:()=>noFence});
  t.after(async()=>{releaseClose();for(const scope of scopes)await scope.close().catch(()=>{});});
  await adapter.start();
  noFence.resources.defer(()=>{throw new Error('generated cleanup failure');});
  const closing=adapter.close();await started;
  await new Promise<void>(resolve=>setImmediate(resolve));
  releaseClose();
  await assert.rejects(closing,/Connector host adapter disposal failed/);
});

test('close during connector init closes the instance only once',async t=>{
  const f=await fixture(t),scopes:TestScope[]=[],statusScope=instanceScope('status');scopes.push(statusScope);
  let resolveInit!:()=>void,enteredInit!:()=>void;
  const held=new Promise<void>(resolve=>{resolveInit=resolve;}),entered=new Promise<void>(resolve=>{enteredInit=resolve;});
  let initCalls=0,closeCalls=0;
  const initializing:ConnectorManifest={apiVersion:1,id:'generated-init',sourceKinds:[{kind:'generated.init',capabilities}],create:()=>({init:async()=>{initCalls++;enteredInit();await held;},close:()=>{closeCalls++;}})};
  const adapter=createConnectorHostAdapter({manifests:[initializing],context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const scope=instanceScope(m.id);scopes.push(scope);return scope;}});
  t.after(async()=>{resolveInit();for(const scope of scopes)await scope.close().catch(()=>{});});
  const starting=adapter.start();await entered;
  const startResult=starting.then(()=>({error:undefined}),error=>({error}));
  const closing=adapter.close();let closeSettled=false;void closing.then(()=>{closeSettled=true;},()=>{closeSettled=true;});
  await new Promise<void>(resolve=>setImmediate(resolve));assert.equal(closeSettled,false,'close joins the pending init');
  resolveInit();await closing;
  assert.ok((await startResult).error,'start rejects after the closed registry');
  assert.equal(initCalls,1);assert.equal(closeCalls,1,'registry owns the single shutdown');
});

test('adapter close fences every instance before connector shutdown',async t=>{
  const f=await fixture(t),scopes:TestScope[]=[],statusScope=instanceScope('status');scopes.push(statusScope);
  const order:string[]=[];let fenced=false;
  const adapter=createConnectorHostAdapter({manifests:[manifest('generated-close-fence',{onClose:()=>{order.push('close');assert.equal(fenced,true);}})],context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const scope=instanceScope(m.id),fence=scope.fence!;scope.fence=()=>{fenced=true;order.push('fence');return fence();};scopes.push(scope);return scope;}});
  t.after(async()=>{for(const scope of scopes)await scope.close().catch(()=>{});});
  await adapter.start();await adapter.close();
  assert.deepEqual(order,['fence','close']);
});

test('adapter startup installs capability once and close is idempotent',async t=>{
  const f=await fixture(t),closed:string[]=[],scopes:TestScope[]=[];
  const statusScope=instanceScope('status');scopes.push(statusScope);
  const adapter=createConnectorHostAdapter({manifests:[manifest('generated-c',{statusKey:'c',onClose:()=>closed.push('c')})],context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const scope=instanceScope(m.id);scopes.push(scope);return scope;}});
  t.after(async()=>{for(const scope of scopes)await scope.close().catch(()=>{});});
  await adapter.start();
  await adapter.close();await adapter.close();
  assert.equal((await f.app.inject({url:'/api/connectors/generated-c',headers})).statusCode,404);
  assert.equal((await f.app.inject({url:'/api/connectors/status',headers})).statusCode,404,'status registration is released even while its shared scope stays open');
  const replacement=createConnectorHostAdapter({manifests:[manifest('generated-c',{statusKey:'c',onClose:()=>closed.push('c')})],context:f.context,dispatcher:f.dispatcher,statusScope:statusScope.scope,
    scopeFor:m=>{const scope=instanceScope(m.id);scopes.push(scope);return scope;}});
  await replacement.start();
  assert.deepEqual((await f.app.inject({url:'/api/connectors/status',headers})).json(),{c:{id:'generated-c'}});
  await replacement.close();await statusScope.close();
  assert.equal((await f.app.inject({url:'/api/connectors/status',headers})).statusCode,404);
  assert.deepEqual(closed,['c','c']);
  assert.equal(f.sources.capabilities.has('generated.connector'),false);
});

test('installed connectors have no vault, deployment secrets, owner history or cross-kind source access',async t=>{
  const f=await fixture(t),status=instanceScope('status');
  const adapter=createConnectorHostAdapter({manifests:[],context:f.context,dispatcher:f.dispatcher,
    statusScope:status.scope,scopeFor:m=>instanceScope(m.id)});
  t.after(async()=>{await adapter.close();await status.close();});
  await f.sources.register({id:'other-source',kind:'custom',name:'Other',deviceId:'generated',platform:'import',retention:'snapshot',enabled:true});
  await adapter.start();
  let host!:import('../src/connectors/registry.js').InstalledConnectorContext;
  await adapter.install({...manifest('generated-restricted'),create(context){host=context as unknown as typeof host;return {};}},
    {configuration:{},secrets:{},catalog:[{kinds:['generated.connector']}]});
  for(const key of ['store','evidenceReader','files','ownerAuthorization'])assert.equal(key in host,false);
  for(const key of ['token','dataDir'])assert.equal(key in host.config,false);
  for(const key of ['store','db','ownerHistory','sourceForUpdate','capabilities'])assert.equal(key in host.sources,false);
  await assert.rejects(host.sources.getSource('other-source'),{code:'connector_source_forbidden'});
  await assert.rejects(host.sources.update('other-source',{enabled:false}),{code:'connector_source_forbidden'});
  assert.equal((await f.sources.getSource('other-source')).enabled,true);
  const previous=host.sources;
  await adapter.stop('generated-restricted');
  await assert.rejects(previous.getSource('other-source'));
  await assert.rejects(adapter.restart('generated-restricted'),/activation does not match/);
  await adapter.restart('generated-restricted',{configuration:{},secrets:{},catalog:[{kinds:['generated.connector']}]});
  assert.notEqual(host.sources,previous);
  assert.equal('store' in host,false);
  await assert.rejects(host.sources.getSource('other-source'),{code:'connector_source_forbidden'});
  await assert.rejects(previous.getSource('other-source'));
});
