import {rejectPgWrites} from './fixtures/pg-writer.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import {testRegisterConnectors as registerConnectors} from './fixtures/plugin-storage.js';
import {CODING_DIALOGUE_SCHEMA_VERSION} from '@mote/shared';
import {mcpContext,remoteMcpContext} from '../src/connectors/mcp-context.js';
import {googleCalendarContext} from '../src/connectors/google-oauth.js';
import {fixtureCaptureRefs} from './fixtures/evidence-refs.js';
import {memorySchema} from '../src/memory-schema.js';
import {memoryEvidenceFingerprint} from '../src/memory.js';
import {insertMemoryRow} from '../src/memory-storage-schema.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,stat,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomUUID,createHash} from 'node:crypto';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import Fastify from 'fastify';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {OAuth2Client} from 'google-auth-library';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {MaterialStore,materialId} from '../src/materials.js';
import {MaterialOrganizerRuntime} from '../src/material-organizers.js';
import {SourceStore} from '../src/sources.js';

import {recordingManifest,type RecordingProvider} from '../src/plugins/recording-sources.js';
import type {ConnectorManifest} from '../src/connectors/registry.js';
import {connectorRegistryHost} from './fixtures/connector-host.js';
import {RemoteMcp,registerMcp} from '../src/connectors/mcp.js';
import {GoogleCalendarConnector,calendarBoundary,googleItem,type GoogleDependencies} from '../src/connectors/google.js';
import {gmailScope} from '../src/connectors/gmail.js';
import type {LarkRunner} from '../src/connectors/lark-cli.js';
import {MemoryInputAuthorization} from '../src/memory-input-authorization.js';
import {publicAddress,remoteUrl,restrictedFetch} from '../src/connectors/network.js';
import type {ConnectorContext} from '../src/connectors/types.js';
import {connectorReader} from './fixtures/connector-reader.js';

const owner='synthetic-owner-credential-123456789';
const readToken='synthetic-read-credential-123456789';
const writeToken='synthetic-write-credential-123456789';
const jsonResult=(result:any)=>JSON.parse(result.content[0].text);
async function fixture(t:any){
  const directory=await mkdtemp(join(tmpdir(),'mote-connectors-')),store=await openTestStore(join(directory,'vault')),sources=new SourceStore(store);
  const ctx:ConnectorContext={store,sources,get evidenceReader(){return connectorReader(store,sources,{files:ctx.files,materials:ctx.materials,sourcePipelines:ctx.sourcePipelines,materialOrganizers:ctx.materialOrganizers});},config:{dataDir:join(directory,'vault'),token:owner,allowedOrigins:['https://synthetic.invalid'],connectors:{directory:join(directory,'private'),mcpEnabled:true,mcpReadToken:readToken,mcpWriteEnabled:true,mcpWriteToken:writeToken,mcpWriteSourceIds:['allowed'],googleClientId:'synthetic-client',googleClientSecret:'synthetic-secret',googleRedirectUri:'http://127.0.0.1/oauth/google/callback'}}};
  await sources.register({id:'allowed',name:'Synthetic source',kind:'custom',deviceId:'synthetic-device',platform:'import'});
  await sources.register({id:'other',name:'Other synthetic source',kind:'custom',deviceId:'synthetic-other',platform:'import'});
  t.after(async()=>{await ctx.materialOrganizers?.close();await store.close();await rm(directory,{recursive:true,force:true});});return {ctx,directory,store,sources};
}
const item=(text='Synthetic evidence')=>({externalId:'synthetic-item',revision:randomUUID(),observedAt:new Date().toISOString(),title:'Synthetic item',text,kind:'file',layer:'original'});


/** Complete generated storage fixture; the reader still enforces its original-evidence policy. */
async function seedMemory(store:Store,id:string,evidenceIds:string[],createdAt:string,details:{title:string;statement:string;uncertainty:string}){
 const records=await store.evidence(evidenceIds);assert.equal(records.length,evidenceIds.length);
 const value=memorySchema.parse({version:1,id,domain:'personal',tier:'episode',kind:'episodic',...details,
  status:'published',createdAt,evidenceIds,model:'generated-fixture',runId:randomUUID(),skillVersion:'generated-fixture@1',
  admission:{layer:'memory',reason:'Generated model selected evidence for this fixture',scope:'Generated fixture only',attribution:'observed'},
  fingerprint:memoryEvidenceFingerprint(records[0]),
  evidence:records.map(record=>({id:record.id,deviceId:record.deviceId,sourceId:record.provenance?.sourceId,externalId:record.provenance?.externalId,revision:record.provenance?.revision,
   capturedAt:record.capturedAt,receivedAt:record.receivedAt,offset:0,length:record.ocrText.length,quote:record.ocrText,contentHash:memoryEvidenceFingerprint(record)})),
  scopeRefs:records.flatMap(record=>{const c=record.provenance?.document?.coding;return c?[{sourceId:record.provenance?.sourceId,deviceId:record.deviceId,provider:c.provider,projectKey:c.projectKey,sessionId:c.sessionId}]:[]})});
 await insertMemoryRow(store.db,id,createdAt,value);
 for(const evidenceId of evidenceIds)await store.db.run("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('memory',$1,'item',$2,'evidence','{}',now())", [id,evidenceId]);
 return value;
}

test('a third-party recording manifest contributes owner routes, source capabilities and generic settings metadata and releases its runtime',async t=>{
 const {ctx,sources}=await fixture(t),app=Fastify();let accounts=0,closed=0;
 const provider:RecordingProvider={id:'generated',version:'fixture@1',account:async()=>{accounts++;return {id:'generated-owner'};},discover:async()=>({ids:[]}),metadata:async()=>({id:'generated-recording',title:'Generated',durationMs:0}),transcript:async()=>{throw Error('Unused generated fixture');},media:async()=>{throw Error('Unused generated fixture');},close:async()=>{closed++;}};
 const host=connectorRegistryHost(app,ctx,[recordingManifest('generated',()=>provider,{label:'Generated recording plugin',setup:{command:'generated login'}})]);
 await host.registry.start();
 t.after(async()=>{await host.close();await app.close();});
 assert.equal(accounts,0);assert.equal(sources.capabilities.has('generated.recordings'),true);
 const denied=await app.inject('/api/connectors/status');assert.equal(denied.statusCode,401);
 const result=await app.inject({url:'/api/connectors/status',headers:{authorization:'Bearer '+owner}});const status=result.json()['generated-recordings'];assert.equal(status.category,'recordings');assert.equal(status.provider,'generated');assert.equal(status.label,'Generated recording plugin');assert.equal(status.setup.command,'generated login');assert.equal(accounts,0);
 await host.registry.close();assert.equal(closed,1);assert.equal(sources.capabilities.has('generated.recordings'),false);
});

test('trusted assembly connector manifests register new source kinds and owner routes without core edits',async t=>{
  const {ctx,directory,sources,store}=await fixture(t),modulePath=join(directory,'synthetic-connector.mjs');
  const materials=new MaterialStore(store),organizers=new MaterialOrganizerRuntime(store,materials);ctx.materials=materials;ctx.materialOrganizers=organizers;
  await assert.rejects(Promise.resolve().then(async ()=>await sources.register({id:'synthetic-notes',name:'Synthetic notes',kind:'synthetic.notes',deviceId:'synthetic-notes',platform:'import'})),/Source adapter is not installed/);
  await writeFile(modulePath,`import {createHash} from 'node:crypto';
export const events=[];
const materialId=(sourceId,externalId)=>'mat_'+createHash('sha256').update(JSON.stringify([sourceId,externalId])).digest('hex');
export default {
  apiVersion:1,id:'synthetic',statusKey:'synthetic',
  sourceKinds:[{kind:'synthetic.notes',capabilities:{lifecycle:'one-shot',discovery:'explicit-selection',listening:'none',readOriginal:'none',synchronization:'import-only',externalWrite:false}}],
  create(ctx){events.push('create');let unregisterOrganizer;return {
    async init(){unregisterOrganizer=ctx.materialOrganizers.registry.register({
      id:'synthetic.note-bundle',version:'1',slot:'source-item',priority:10,
      select:record=>record.provenance?.sourceId==='synthetic-notes'?{sourceId:record.provenance.sourceId,externalId:record.provenance.externalId}:undefined,
      identity:group=>materialId(group.sourceId,group.externalId),
      async build(reader,group){const record=await reader.sourceHead();if(!record)return;
        return {id:materialId(group.sourceId,group.externalId),kind:'synthetic.note-bundle',schemaVersion:1,title:record.windowTitle||'Synthetic',origin:{...group,deviceId:record.deviceId,firstAt:record.capturedAt,lastAt:record.capturedAt},
          blocks:[{id:'body',kind:'text',format:'plain',text:record.ocrText,memberIds:[record.id]}],members:[{id:record.id,kind:'capture',ref:'capture:'+record.id}],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}};}
    });await ctx.sources.register({id:'synthetic-notes',name:'Synthetic notes',kind:'synthetic.notes',deviceId:'synthetic-notes',platform:'import'});events.push('init');},
    status(){return {ready:true};},
    configure(host){host.ownerRoute({method:'POST',path:'/api/connectors/synthetic/sync',handler:request=>ctx.sources.upsert('synthetic-notes',{externalId:'note-1',revision:'v1',observedAt:'2026-09-01T00:00:00Z',title:'Synthetic',text:String(request.body.text),kind:'file',layer:'original'})});host.oauthCallback({path:'/oauth/synthetic/callback',complete:async(state,code)=>{if(!state.startsWith('synthetic.')||code!=='valid')throw Error('invalid');events.push('callback');},successMessage:'Connected',failureMessage:'Invalid callback'});},
    close(){unregisterOrganizer?.();events.push('close');}
  };}
};`);
  const module=await import(pathToFileURL(modulePath).href) as {default:ConnectorManifest};
  const app=Fastify(),connectors=await registerConnectors(app,ctx,undefined,[module.default]);
  t.after(async()=>{await connectors.close();await app.close();});
  assert.ok(organizers.registry.list().some(value=>value.id==='synthetic.note-bundle'));
  const route='/api/connectors/synthetic/sync';
  assert.equal((await app.inject({method:'POST',url:route,headers:{'content-type':'application/json'},payload:'{"'})).statusCode,401);
  assert.equal((await app.inject({url:'/api/connectors/status',headers:{authorization:`Bearer ${owner}`}})).json().synthetic.ready,true);
  const synced=await app.inject({method:'POST',url:route,headers:{authorization:`Bearer ${owner}`},payload:{text:'Generated fixture note'}});
  assert.equal(synced.statusCode,200);assert.equal((await sources.getItem('synthetic-notes','note-1'))?.text,'Generated fixture note');
  await organizers.tick();const organized=(await materials.list({sourceId:'synthetic-notes'})).items;
  assert.equal(organized.length,1);assert.equal(organized[0].kind,'synthetic.note-bundle');
  assert.equal((await materials.read(organized[0].ref)).text,'Generated fixture note\n');
  const invalid=await app.inject({url:'/oauth/synthetic/callback?state=short&code=valid'});assert.equal(invalid.statusCode,400);assert.equal(invalid.headers['content-security-policy'],"default-src 'none'; style-src 'none'");
  const callback=await app.inject({url:`/oauth/synthetic/callback?state=synthetic.${'a'.repeat(32)}&code=valid`});assert.equal(callback.statusCode,200);assert.equal(callback.body,'Connected');
  const loaded=await import(pathToFileURL(modulePath).href) as {events:string[]};assert.deepEqual(loaded.events,['create','init','callback']);
  await connectors.close();assert.deepEqual(module.events,['create','init','callback','close']);
  assert.ok(!organizers.registry.list().some(value=>value.id==='synthetic.note-bundle'));
  assert.equal((await sources.getSource('synthetic-notes')).enabled,false);assert.equal((await sources.getSource('synthetic-notes')).status?.code,'source_adapter_unavailable');
  await assert.rejects(sources.upsert('synthetic-notes',item()),/Source is paused/);
});

test('connector registry rejects duplicate manifests and disposes a failed initializer',async t=>{
  const {ctx}=await fixture(t),app=Fastify(),events:string[]=[];
  const manifest:ConnectorManifest={apiVersion:1,id:'synthetic-failure',sourceKinds:[{kind:'synthetic.failure',capabilities:{lifecycle:'one-shot',discovery:'explicit-selection',listening:'none',readOriginal:'none',synchronization:'import-only',externalWrite:false}}],create:()=>({init:async()=>{events.push('init');throw Error('Synthetic initialization failure');},close:()=>{events.push('close');}})};
  const host=connectorRegistryHost(app,ctx,[manifest]);t.after(async()=>{await host.close();await app.close();});
  assert.throws(()=>host.registry.register(manifest),/already registered/);
  await assert.rejects(host.registry.start(),/Synthetic initialization failure/);
  assert.deepEqual(events,['init','close']);assert.equal(ctx.sources.capabilities.has('synthetic.failure'),false);
});

test('shared OAuth callback paths dispatch declared state prefixes and keep callback responses restrictive',async t=>{
  const {ctx}=await fixture(t),app=Fastify(),seen:string[]=[];
  const host=connectorRegistryHost(app,ctx,[
    {apiVersion:1,id:'default-oauth',sourceKinds:[],create:()=>({configure:host=>host.oauthCallback({path:'/oauth/shared/callback',complete:async()=>{seen.push('default');},successMessage:'Default connected',failureMessage:'Default rejected'})})},
    {apiVersion:1,id:'prefixed-oauth',sourceKinds:[],create:()=>({configure:host=>host.oauthCallback({path:'/oauth/shared/callback',statePrefix:'mail.',complete:async()=>{seen.push('mail');},successMessage:'Mail connected',failureMessage:'Mail rejected'})})},
  ]);
  t.after(async()=>{await host.close();await app.close();});
  await host.registry.start();
  const mail=await app.inject({url:`/oauth/shared/callback?state=mail.${'a'.repeat(32)}&code=fixture`});
  assert.equal(mail.statusCode,200);assert.equal(mail.body,'Mail connected');assert.equal(mail.headers['cache-control'],'no-store');assert.equal(mail.headers['content-security-policy'],"default-src 'none'; style-src 'none'");
  const general=await app.inject({url:`/oauth/shared/callback?state=${'b'.repeat(32)}&code=fixture`});
  assert.equal(general.statusCode,200);assert.equal(general.body,'Default connected');assert.deepEqual(seen,['mail','default']);
});

test('MCP rejects unauthorized bodies before parsing and preserves authenticated requests',async t=>{
  const {ctx}=await fixture(t),app=Fastify({bodyLimit:12*1024*1024});let parsed=0;
  app.addHook('preParsing',async(_req,_reply,payload)=>{parsed++;return payload;});
  const connectors=registerMcp(app,mcpContext(ctx));t.after(async()=>{await connectors.close();await app.close();});
  const malformed={method:'POST' as const,url:'/mcp',payload:'{"',headers:{'content-type':'application/json'}};
  for(const token of [undefined,owner]){
    const reply=await app.inject({...malformed,headers:{...malformed.headers,...(token?{authorization:`Bearer ${token}`}:{})}});
    assert.equal(reply.statusCode,401);
  }
  assert.equal((await app.inject({...malformed,headers:{...malformed.headers,authorization:`Bearer ${readToken}`,origin:'https://attacker.invalid'}})).statusCode,403);
  ctx.config.connectors!.mcpEnabled=false;assert.equal((await app.inject(malformed)).statusCode,503);ctx.config.connectors!.mcpEnabled=true;
  assert.equal(parsed,0,'Authorization failures must never enter the body parser');
  const headers={...malformed.headers,authorization:`Bearer ${readToken}`,accept:'application/json, text/event-stream'};
  assert.equal((await app.inject({...malformed,headers})).statusCode,400);
  assert.equal(parsed,1,'Only authorized requests may enter the body parser');
  const next=await app.inject({method:'POST',url:'/mcp',headers,payload:{jsonrpc:'2.0',id:1,method:'tools/list',params:{}}});
  assert.equal(next.statusCode,200);assert.ok(next.json().result.tools.length);
  const status=await app.inject({method:'POST',url:'/mcp',headers,payload:{jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'mote_status',arguments:{}}}});
  assert.equal(status.statusCode,200);
  const result=status.json().result;
  assert.ok(result.structuredContent,'Structured tool output is required');
  assert.deepEqual(JSON.parse(result.content[0].text),result.structuredContent,'Text and structured tool output agree');
});

test('MCP context continues visible records with its scoped cursor',async t=>{
  const {ctx,sources}=await fixture(t),app=Fastify(),connector=registerMcp(app,mcpContext(ctx));
  t.after(async()=>{await connector.close();await app.close();});
  for(let i=0;i<3;i++)await sources.upsert('allowed',{...item(`Generated page ${i}`),externalId:`page-${i}`,
    observedAt:`2026-09-20T00:00:0${i}.000Z`});
  let cursor:string|null=null;const ids:string[]=[];
  for(let pageNumber=0;pageNumber<10;pageNumber++){
    const response=await app.inject({method:'POST',url:'/mcp',headers:{authorization:`Bearer ${readToken}`,
      'content-type':'application/json',accept:'application/json, text/event-stream'},payload:{jsonrpc:'2.0',id:pageNumber+1,
      method:'tools/call',params:{name:'mote_context',arguments:{limit:1,maxCharacters:1000,...(cursor?{cursor}:{})}}}});
    assert.equal(response.statusCode,200);
    const page=jsonResult(response.json().result);
    assert.ok(JSON.stringify(page).length<=1000);
    assert.ok(page.recentRecords.length<=1);ids.push(...page.recentRecords.map((record:{id:string})=>record.id));
    cursor=page.nextCursor;
    if(!cursor)break;
  }
  assert.equal(ids.length,3);
  assert.equal(new Set(ids).size,3);
  assert.equal(cursor,null);
});

test('MCP material tools expose bounded formal revisions without original member IDs',async t=>{
  const {ctx,store,sources}=await fixture(t),materials=new MaterialStore(store);ctx.materials=materials;
  const original=await sources.upsert('allowed',{...item('Generated evidence body'),externalId:'synthetic-material'});
  const id=materialId('allowed','synthetic-material');
  const saved=await materials.publish({id,kind:'document',schemaVersion:1,title:'Generated note',origin:{sourceId:'allowed',externalId:'synthetic-material'},blocks:[{id:'body',kind:'text',format:'plain',text:'Generated evidence body',memberIds:[original.id]}],members:[{id:original.id,kind:'capture',ref:`capture:${original.id}`,locator:{line:1}}],coverage:{state:'complete'},fidelity:{state:'derived'},retention:{original:'retained',policy:'keep'}});
  const app=Fastify(),connector=registerMcp(app,mcpContext(ctx));t.after(async()=>{await connector.close();await app.close();});
  const call=async(token:string,id:number,method:string,params:Record<string,unknown>={})=>{
    const result=await app.inject({method:'POST',url:'/mcp',headers:{authorization:`Bearer ${token}`,'content-type':'application/json',accept:'application/json, text/event-stream'},payload:{jsonrpc:'2.0',id,method,params}});
    assert.equal(result.statusCode,200);return result.json().result;
  };
  const readerTools=(await call(readToken,1,'tools/list')).tools.map((tool:{name:string})=>tool.name);
  assert.deepEqual([...readerTools].sort(),['mote_activity','mote_context','mote_materials','mote_memories','mote_read','mote_search','mote_segments','mote_sources','mote_status']);
  assert.deepEqual((await call(writeToken,2,'tools/list')).tools.map((tool:{name:string})=>tool.name),['mote_put_item']);
  const catalog=jsonResult(await call(readToken,3,'tools/call',{name:'mote_materials',arguments:{sourceId:'allowed'}}));
  assert.equal(catalog.items[0].ref,saved.ref);assert.equal(catalog.items[0].textLength,'Generated evidence body\n'.length);
  const readResp=await call(readToken,4,'tools/call',{name:'mote_read',arguments:{refs:[saved.ref],offset:0,length:9}});
  assert.deepEqual(jsonResult(readResp),readResp.structuredContent);
  const read=jsonResult(readResp);
  assert.equal(read.items[0].text,'Generated');assert.ok(!JSON.stringify(read).includes(original.id));
  const mixed=jsonResult(await call(readToken,5,'tools/call',{name:'mote_read',arguments:{refs:[saved.ref,`capture:${original.id}`]}}));
  assert.equal(mixed.items.length,2);assert.equal(mixed.items[0].ref,saved.ref);assert.equal(mixed.items[1].ref,`capture:${original.id}`);assert.deepEqual(mixed.missingRefs,[]);
  const oldAnchor=(await materials.evidenceIds(saved.ref))[0];
  const revised=await materials.publish({id,kind:'document',schemaVersion:1,title:'Generated corrected note',origin:{sourceId:'allowed',externalId:'synthetic-material'},
    blocks:[{id:'body',kind:'text',format:'plain',text:'Generated corrected body',memberIds:[original.id]}],
    members:[{id:original.id,kind:'capture',ref:`capture:${original.id}`}],coverage:{state:'complete'},fidelity:{state:'derived'},retention:{original:'retained',policy:'keep'}},
    {expectedRevision:saved.revision});
  const mixedWithStale=jsonResult(await call(readToken,13,'tools/call',{name:'mote_read',arguments:{refs:[revised.ref,`capture:${oldAnchor}`]}}));
  assert.equal(mixedWithStale.items.length,1);assert.equal(mixedWithStale.items[0].ref,revised.ref);assert.deepEqual(mixedWithStale.missingRefs,[`capture:${oldAnchor}`]);
  assert.deepEqual(jsonResult(await call(readToken,6,'tools/call',{name:'mote_read',arguments:{refs:[saved.ref]}})),{items:[],missingRefs:[saved.ref],truncated:false});
  assert.deepEqual(jsonResult(await call(readToken,7,'tools/call',{name:'mote_read',arguments:{refs:[saved.ref],view:'metadata'}})),{items:[],missingRefs:[saved.ref],truncated:false});
  assert.deepEqual(jsonResult(await call(readToken,8,'tools/call',{name:'mote_read',arguments:{refs:fixtureCaptureRefs([oldAnchor]),view:'evidence'}})).items,[]);
  assert.deepEqual(jsonResult(await call(readToken,9,'tools/call',{name:'mote_read',arguments:{refs:[`capture:${oldAnchor}`]}})).items,[]);
  assert.match(jsonResult(await call(readToken,10,'tools/call',{name:'mote_read',arguments:{refs:[revised.ref]}})).items[0].text,/corrected body/);
  assert.equal((await call(readToken,11,'tools/call',{name:'mote_read',arguments:{refs:[`capture:${oldAnchor}`],view:'metadata'}})).isError,true);
  assert.equal((await call(readToken,12,'tools/call',{name:'mote_read',arguments:{refs:[revised.ref],view:'evidence'}})).isError,true);
  const largeOne=await sources.upsert('allowed',{...item('A'.repeat(12000)),externalId:'large-1'});
  const largeTwo=await sources.upsert('allowed',{...item('B'.repeat(12000)),externalId:'large-2'});
  const largeMat=await materials.publish({id:materialId('allowed','large-1'),kind:'document',schemaVersion:1,title:'Large generated material',
    origin:{sourceId:'allowed',externalId:'large-1'},blocks:[{id:'body',kind:'text',format:'plain',text:'A'.repeat(12000),memberIds:[largeOne.id]}],
    members:[{id:largeOne.id,kind:'capture',ref:`capture:${largeOne.id}`}],coverage:{state:'complete'},fidelity:{state:'derived'},retention:{original:'retained',policy:'keep'}});
  const budgetedMixedResp=await call(readToken,14,'tools/call',{name:'mote_read',arguments:{refs:[largeMat.ref,`capture:${largeTwo.id}`],length:12000}});
  assert.equal(budgetedMixedResp.isError,undefined,JSON.stringify(budgetedMixedResp));
  const budgetedMixed=jsonResult(budgetedMixedResp);
  assert.equal(budgetedMixed.items.length,2);assert.equal(budgetedMixed.truncated,true);
  assert.equal(budgetedMixed.items[0].textRange.nextOffset,budgetedMixed.items[0].text.length);
  assert.ok(budgetedMixed.items[1].text.length<=4000&&budgetedMixed.items[1].textRange.nextOffset===budgetedMixed.items[1].text.length);
  const validEmptyChunks=jsonResult(await call(readToken,15,'tools/call',{name:'mote_read',arguments:{refs:[`capture:${largeTwo.id}`],view:'chunks',offset:30}}));
  assert.deepEqual(validEmptyChunks,{items:[{ref:`capture:${largeTwo.id}`,id:largeTwo.id,kind:'file_chunks',chunks:[],nextOffset:null}],missingRefs:[],truncated:false});
});

test('MCP model reads cannot discover or expand generated screen and Coding originals',async t=>{
  const {ctx,store,sources}=await fixture(t),materials=new MaterialStore(store);ctx.materials=materials;
  const screenId=randomUUID(),at='2026-09-20T01:00:00.000Z';
  await store.ingest({id:screenId,deviceId:'generated-screen',deviceName:'Generated screen',platform:'macos',source:'screen',
    capturedAt:at,durationMs:5000,appId:'generated.app',appName:'Generated App',ocrText:'MCP_SCREEN_RAW_SECRET'});
  const screen=await materials.publish({id:materialId('screen:generated','group'),kind:'mote.screen-segment',schemaVersion:1,title:'Generated screen summary',
    origin:{sourceId:'screen:generated',externalId:'group',deviceId:'generated-screen',firstAt:at,lastAt:at},
    blocks:[{id:'summary',kind:'text',format:'plain',text:'Generated screen summary',memberIds:[screenId]}],
    members:[{id:screenId,kind:'capture',ref:`capture:${screenId}`}],coverage:{state:'partial'},fidelity:{state:'derived'},retention:{original:'retained',policy:'keep'}});
  await sources.register({id:'generated-coding',name:'Generated Coding',kind:'coding-agent',deviceId:'generated-coding',platform:'import'});
  const coding=await sources.upsert('generated-coding',{externalId:'event-1',revision:'1',observedAt:at,title:'Generated Coding event',
    text:'MCP_CODING_RAW_SECRET',kind:'message',layer:'original',document:{coding:{version:1,provider:'codex',projectKey:'generated-project',sessionId:'generated-session',eventId:'event-1',role:'user',part:0,parts:1}}});
  const segment=await store.archive.save('generated-screen-segment','generated-screen-segment','1',
    {kind:'segment',text:'Generated processed screen segment',metadata:{complete:true,citations:[screenId]}},
    [{id:screenId,fingerprint:(await store.archive.fingerprint(screenId))!}],'fixture','1','fixture');
  const app=Fastify(),connector=registerMcp(app,mcpContext(ctx));t.after(async()=>{await connector.close();await app.close();});
  let sequence=0;
  const call=async(name:string,args:Record<string,unknown>={})=>{
    const response=await app.inject({method:'POST',url:'/mcp',headers:{authorization:`Bearer ${readToken}`,'content-type':'application/json',accept:'application/json, text/event-stream'},
      payload:{jsonrpc:'2.0',id:++sequence,method:'tools/call',params:{name,arguments:args}}});
    assert.equal(response.statusCode,200);return response.json().result;
  };
  const tools=(await app.inject({method:'POST',url:'/mcp',headers:{authorization:`Bearer ${readToken}`,'content-type':'application/json',accept:'application/json, text/event-stream'},
    payload:{jsonrpc:'2.0',id:100,method:'tools/list',params:{}}})).json().result.tools.map((tool:{name:string})=>tool.name);
  assert.deepEqual([...tools].sort(),['mote_activity','mote_context','mote_materials','mote_memories','mote_read','mote_search','mote_segments','mote_sources','mote_status']);
  for(const [name,args] of [
    ['mote_search',{mode:'search',query:'MCP_SCREEN_RAW_SECRET'}],
    ['mote_search',{mode:'retrieve',query:'MCP_SCREEN_RAW_SECRET'}],
    ['mote_search',{mode:'browse',query:'MCP_SCREEN_RAW_SECRET'}],
    ['mote_search',{mode:'timeline'}],
    ['mote_context',{query:'MCP_SCREEN_RAW_SECRET'}],
    ['mote_sources',{view:'items'}],
  ] as [string,Record<string,unknown>][]){
    const result=jsonResult(await call(name,args));
    assert.ok(!JSON.stringify(result).includes(screenId),`${name} disclosed screen ID`);
    assert.ok(!JSON.stringify(result).includes(coding.id),`${name} disclosed Coding ID`);
  }
  assert.deepEqual(jsonResult(await call('mote_read',{refs:fixtureCaptureRefs([screenId,coding.id]),view:'evidence'})).items,[]);
  const rawRead=jsonResult(await call('mote_read',{refs:[`capture:${screenId}`,`capture:${coding.id}`]}));
  assert.deepEqual(rawRead.items,[]);
  assert.deepEqual(jsonResult(await call('mote_sources',{view:'history',sourceId:'generated-coding',externalId:'event-1'})).items,[]);
  assert.equal((await call('mote_sources',{view:'files',sourceId:'generated-coding'})).isError,true);
  assert.deepEqual(jsonResult(await call('mote_read',{refs:[`capture:${coding.id}`],view:'chunks'})).items,[]);
  const catalog=jsonResult(await call('mote_materials',{}));assert.ok(catalog.items.some((value:any)=>value.ref===screen.ref));
  const metadata=jsonResult(await call('mote_read',{refs:[screen.ref],view:'metadata'}));assert.equal(metadata.items.length,1);assert.ok(!JSON.stringify(metadata).includes(screenId));
  const materialRead=jsonResult(await call('mote_read',{refs:[screen.ref]}));assert.match(materialRead.items[0].text,/Generated screen summary/);
  assert.ok(!JSON.stringify(materialRead).includes(screenId));
  const segments=jsonResult(await call('mote_segments',{id:segment.id}));assert.equal(segments.items[0].id,segment.id);
  assert.ok(!JSON.stringify(segments).includes(screenId));
  const artifactRead=jsonResult(await call('mote_read',{refs:[segments.items[0].ref]}));assert.ok(!JSON.stringify(artifactRead).includes(screenId));
  assert.deepEqual(jsonResult(await call('mote_read',{refs:fixtureCaptureRefs([screenId]),view:'evidence'})).items,[],'MCP material expansion never creates a cross-request raw grant');
});

test('MCP pages ordinary, screen and Coding Materials with one raw pending fallback',async t=>{
  const {ctx,store,sources}=await fixture(t),materials=new MaterialStore(store),organizers=new MaterialOrganizerRuntime(store,materials);
  ctx.materials=materials;ctx.materialOrganizers=organizers;
  const at='2026-09-20T01:00:00.000Z',expected=new Set<string>();
  for(let n=0;n<3;n++){
    const externalId=`page-item-${n}`,receipt=await sources.upsert('allowed',{externalId,revision:'1',observedAt:at,
      title:`Generated ${n}`,text:`PAGE_TOKEN original ${n}`,kind:'message',layer:'original'});
    if(n===2){expected.add(receipt.id);continue;}
    const id=materialId('allowed',externalId),material=await materials.publish({id,kind:'mote.message',schemaVersion:1,title:`Generated material ${n}`,
      origin:{sourceId:'allowed',externalId,deviceId:'synthetic-device',firstAt:at,lastAt:at},
      blocks:[{id:'body',kind:'text',format:'plain',text:`PAGE_TOKEN processed ${n}`,memberIds:[receipt.id]}],
      members:[{id:receipt.id,kind:'capture',ref:`capture:${receipt.id}`}],coverage:{state:'complete'},fidelity:{state:'derived'},retention:{original:'retained',policy:'keep'}});
    await materials.setSearchable(id,true);expected.add((await materials.evidenceIds(material.ref))[0]);
  }
  const screenId=randomUUID();await store.ingest({id:screenId,deviceId:'generated-screen',deviceName:'Generated screen',platform:'macos',source:'screen',
    capturedAt:at,durationMs:5000,appId:'generated.app',appName:'Generated App',ocrText:'PAGE_TOKEN raw screen'});
  const screenIdMaterial=materialId('screen:generated','page-screen'),screen=await materials.publish({id:screenIdMaterial,kind:'mote.screen-segment',schemaVersion:1,title:'Generated compressed screen',
    origin:{sourceId:'screen:generated',externalId:'page-screen',deviceId:'generated-screen',firstAt:at,lastAt:at},
    blocks:[{id:'summary',kind:'text',format:'plain',text:'PAGE_TOKEN compressed screen summary',memberIds:[screenId]}],
    members:[{id:screenId,kind:'capture',ref:`capture:${screenId}`}],coverage:{state:'partial'},fidelity:{state:'derived'},retention:{original:'retained',policy:'keep'}});
  await materials.setSearchable(screen.id,true);expected.add((await materials.evidenceIds(screen.ref))[0]);
  await sources.register({id:'page-coding',name:'Generated Coding',kind:'coding-agent',deviceId:'coding-device',platform:'import'});
  const codingRaw=await sources.upsert('page-coding',{externalId:'event-1',revision:'1',observedAt:at,title:'Generated Coding raw',
    text:'PAGE_TOKEN Coding raw',kind:'message',layer:'original',document:{coding:{version:1,provider:'codex',projectKey:'page-project',sessionId:'page-session',eventId:'event-1',role:'user',part:0,parts:1}}});
  const codingId=materialId('page-coding','page-session'),coding=await materials.publish({id:codingId,kind:'mote.coding-session',schemaVersion:CODING_DIALOGUE_SCHEMA_VERSION,title:'Generated Coding session',
    origin:{sourceId:'page-coding',externalId:'page-session',deviceId:'coding-device',firstAt:at,lastAt:at,provider:'codex',projectKey:'page-project',sessionId:'page-session'},
    blocks:[{id:'session',kind:'text',format:'markdown-fragment',text:'PAGE_TOKEN whole Coding session',memberIds:['archive-member']}],
    members:[{id:'archive-member',kind:'archive',ref:'archive:page-coding/page-session'}],coverage:{state:'partial'},
    artifacts:[{key:'conversation',state:'ready',revision:'generated-clean-conversation-1'}],
    fidelity:{state:'derived',limitations:['tool_bodies_omitted','host_context_omitted']},retention:{original:'retained',policy:'keep'}});
  await materials.setSearchable(coding.id,true);expected.add((await materials.evidenceIds(coding.ref))[0]);
  await materials.index!.tick();
  const app=Fastify(),connector=registerMcp(app,mcpContext(ctx));t.after(async()=>{await connector.close();await app.close();});
  let sequence=0;
  const call=async(name:string,args:Record<string,unknown>)=>{
    const response=await app.inject({method:'POST',url:'/mcp',headers:{authorization:`Bearer ${readToken}`,'content-type':'application/json',accept:'application/json, text/event-stream'},
      payload:{jsonrpc:'2.0',id:++sequence,method:'tools/call',params:{name,arguments:args}}});
    assert.equal(response.statusCode,200);const result=response.json().result;assert.ok(!result.isError,JSON.stringify(result));return jsonResult(result);
  };
  for(const mode of ['search','retrieve','browse'] as const){
    const ids:string[]=[];let cursor:string|null=null;
    for(let i=0;i<10;i++){
      const page=await call('mote_search',{mode,...(mode==='browse'?{}:{query:'PAGE_TOKEN'}),limit:2,...(cursor?{cursor}:{})});
      ids.push(...page.items.map((value:any)=>value.id));cursor=page.nextCursor;if(!cursor)break;
    }
    assert.deepEqual(new Set(ids),expected,`${mode} should include each authoritative Material and one pending raw record`);
    assert.equal(ids.length,expected.size,`${mode} must not duplicate Material at the raw phase boundary`);
    assert.ok(!ids.includes(screenId));assert.ok(!ids.includes(codingRaw.id));
  }
  const codingResults=await call('mote_search',{query:'whole Coding session',limit:2});
  assert.ok((await Promise.all(codingResults.items.map(async (value:any)=>value.id===(await materials.evidenceIds(coding.ref))[0]))).some(Boolean));
  const materialRead=await call('mote_read',{refs:[coding.ref]});assert.match(materialRead.items[0].text,/whole Coding session/);
  const anchorRead=await call('mote_read',{refs:[`capture:${(await materials.evidenceIds(coding.ref))[0]}`]});
  assert.match(anchorRead.items[0].text,/whole Coding session/);assert.ok(!JSON.stringify(anchorRead).includes(codingRaw.id));
});

test('MCP real SDK isolates read/write credentials, scopes writes and exposes bounded complete archive reads',async t=>{
  const {ctx,store,sources}=await fixture(t),app=Fastify();
  const connectors=await registerConnectors(app,ctx);
  await app.listen({host:'127.0.0.1',port:0});
  const endpoint=new URL('/mcp',app.listeningOrigin);
  const clients:Client[]=[];
  t.after(async()=>{await Promise.all(clients.map(c=>c.close()));await connectors.close();await app.close();});
  assert.equal((await app.inject({url:'/api/connectors/status'})).statusCode,401);
  assert.equal((await app.inject({url:'/api/connectors/status',headers:{authorization:`Bearer ${owner}`}})).statusCode,200);
  for(const token of [undefined,owner])assert.equal((await app.inject({method:'POST',url:'/mcp',headers:token?{authorization:`Bearer ${token}`}:{},payload:{}})).statusCode,401);
  assert.equal((await app.inject({method:'POST',url:'/mcp',headers:{authorization:`Bearer ${readToken}`,origin:'https://attacker.invalid'},payload:{}})).statusCode,403);
  const connect=async(token:string)=>{const client=new Client({name:'synthetic-client',version:'1'});clients.push(client);await client.connect(new StreamableHTTPClientTransport(endpoint,{requestInit:{headers:{Authorization:`Bearer ${token}`}}}));return client;};
  const reader=await connect(readToken),writer=await connect(writeToken);
  const names=(await reader.listTools()).tools.map(tool=>tool.name);
  assert.deepEqual([...names].sort(),['mote_activity','mote_context','mote_memories','mote_read','mote_search','mote_segments','mote_sources','mote_status']);
  assert.deepEqual((await writer.listTools()).tools.map(tool=>tool.name),['mote_put_item']);
  const otherBefore=JSON.stringify(await sources.getSource('other'));
  const refused=await writer.callTool({name:'mote_put_item',arguments:{sourceId:'other',item:item()}});assert.equal(refused.isError,true);assert.equal((await sources.listItems({sourceId:'other'})).items.length,0);
  assert.equal(jsonResult(refused).error,'mcp_write_scope_denied');
  assert.equal(JSON.stringify(await sources.getSource('other')),otherBefore,'a denied write leaves the target source untouched');
  assert.equal((await store.db.get('SELECT COUNT(*) AS count FROM memories') as {count:number}).count,0,'a denied write admits no Memory');
  const event={...item('x'.repeat(14000)),metadata:{version:1,file:{sizeBytes:14000,createdAt:'2026-09-01T00:00:00Z'}}};
  const written=jsonResult(await writer.callTool({name:'mote_put_item',arguments:{sourceId:'allowed',item:event}}));assert.equal(written.duplicate,false);
  assert.equal(jsonResult(await writer.callTool({name:'mote_put_item',arguments:{sourceId:'allowed',item:event}})).duplicate,true);
  const original=await reader.callTool({name:'mote_read',arguments:{refs:fixtureCaptureRefs([written.id]),view:'evidence',offset:12000,length:2000}});
  assert.deepEqual(jsonResult(original),original.structuredContent);
  assert.equal(jsonResult(original).items[0].text.length,2000);assert.equal(jsonResult(original).items[0].textRange.nextOffset,null);
  assert.deepEqual(jsonResult(original).items[0].provenance.metadata,event.metadata);
  const revised={...event,revision:randomUUID(),text:'a😀b',observedAt:new Date(Date.now()+1000).toISOString()};
  const revision=jsonResult(await writer.callTool({name:'mote_put_item',arguments:{sourceId:'allowed',item:revised}}));
  const unicode=jsonResult(await reader.callTool({name:'mote_read',arguments:{refs:fixtureCaptureRefs([revision.id]),view:'evidence',offset:2,length:1}})).items[0];
  assert.equal(unicode.text,'😀');assert.equal(unicode.textRange.offset,1);assert.equal(unicode.textRange.nextOffset,3);
  const listedSources=await reader.callTool({name:'mote_sources',arguments:{}});
  assert.deepEqual(jsonResult(listedSources),listedSources.structuredContent);
  assert.ok(jsonResult(listedSources).items.some((s:{id:string})=>s.id==='allowed'));
  assert.equal(jsonResult(await reader.callTool({name:'mote_sources',arguments:{view:'sources',sourceId:'allowed'}})).error,'invalid_sources_filter');
  assert.equal(jsonResult(await reader.callTool({name:'mote_sources',arguments:{view:'history',sourceId:'allowed'}})).error,'source_history_target_required');
  assert.equal(jsonResult(await reader.callTool({name:'mote_sources',arguments:{view:'files'}})).error,'file_catalog_source_required');
  const historyResp=await reader.callTool({name:'mote_sources',arguments:{view:'history',sourceId:'allowed',externalId:event.externalId}});
  assert.deepEqual(jsonResult(historyResp),historyResp.structuredContent);
  const history=jsonResult(historyResp).items;
  assert.equal(history.length,2);assert.equal(history.filter((v:any)=>v.current).length,1);
  assert.equal(jsonResult(await reader.callTool({name:'mote_sources',arguments:{view:'items',deviceId:'synthetic-other'}})).items.length,0);
  await writer.callTool({name:'mote_put_item',arguments:{sourceId:'allowed',item:{...revised,revision:randomUUID(),observedAt:new Date(Date.now()+2000).toISOString(),deleted:true,text:''}}});
  assert.equal(jsonResult(await reader.callTool({name:'mote_sources',arguments:{view:'items'}})).items.length,0);
  assert.deepEqual(jsonResult(await reader.callTool({name:'mote_sources',arguments:{view:'history',sourceId:'allowed',externalId:event.externalId}})).items,[]);
  assert.equal(jsonResult(await reader.callTool({name:'mote_sources',arguments:{view:'items',includeDeleted:true}})).items.length,0,
    'a model read credential cannot expand a tombstoned source item');
  assert.deepEqual(jsonResult(await reader.callTool({name:'mote_read',arguments:{refs:fixtureCaptureRefs([revision.id]),view:'evidence'}})).items,[],
    'the tombstone also revokes exact expansion of prior raw revisions');
  assert.ok(!names.includes('mote_updates'));
  const noteId=randomUUID();await store.ingest({id:noteId,deviceId:'synthetic-notes',deviceName:'Synthetic notes',platform:'import',capturedAt:new Date().toISOString(),durationMs:0,appId:'notes',appName:'Notes',source:'note',ocrText:'Authored synthetic diary'});
  const timelineResp=await reader.callTool({name:'mote_search',arguments:{mode:'timeline'}});
  assert.deepEqual(jsonResult(timelineResp),timelineResp.structuredContent);
  const timeline=jsonResult(timelineResp);assert.ok(timeline.items.some((e:any)=>e.id===noteId));assert.ok(timeline.items.every((e:any)=>e.text.length<=2000));
  assert.equal(jsonResult(await reader.callTool({name:'mote_search',arguments:{mode:'timeline',query:'Authored'}})).error,'invalid_timeline_filter');
  const found=jsonResult(await reader.callTool({name:'mote_search',arguments:{query:'Authored'}}));assert.equal(found.items[0].id,noteId);
  const activityId=randomUUID(),metadata={version:1,observedAt:new Date(Date.now()-1000).toISOString(),state:{batteryPercent:35}};
  await store.ingest({id:activityId,deviceId:'synthetic-activity',deviceName:'Synthetic activity',platform:'android',capturedAt:new Date().toISOString(),durationMs:15000,appId:'synthetic.activity',appName:'Synthetic activity',source:'activity',ocrText:'',privacy:{collection:'activity'},metadata});
  const scoped=jsonResult(await reader.callTool({name:'mote_search',arguments:{mode:'timeline',appId:'synthetic.activity',source:'activity',collection:'activity'}}));
  assert.equal(scoped.items.length,1);assert.equal(scoped.items[0].id,activityId);assert.equal(scoped.items[0].text,'');assert.equal(scoped.items[0].durationMs,15000);assert.deepEqual(scoped.items[0].metadata,metadata);
  assert.equal(jsonResult(await reader.callTool({name:'mote_search',arguments:{query:'Synthetic',collection:'activity',appId:'synthetic.activity'}})).items.length,1);
  const activity=jsonResult(await reader.callTool({name:'mote_activity',arguments:{collection:'activity',appId:'synthetic.activity'}}));assert.equal(activity.totalDurationMs,15000);assert.equal(activity.activityEvents,1);assert.equal(activity.contentCaptures,0);
  assert.equal(jsonResult(await reader.callTool({name:'mote_activity',arguments:{kind:'screen',screenLocked:true}})).error,'invalid_activity_filter');
  const mediaId=randomUUID(),media={status:'available',sessions:[{sessionId:'generated-session',appId:'generated.player',appName:'Generated player',playbackState:'playing',appVisibility:'background',playbackType:'local',title:'Generated audiobook chapter'}]};
  await store.ingest({id:mediaId,deviceId:'synthetic-media',deviceName:'Generated phone',platform:'android',capturedAt:new Date().toISOString(),durationMs:15000,appId:'generated.player',appName:'Generated player',source:'media',metadata:{version:1,observedAt:new Date().toISOString(),state:{screenLocked:true},media}});
  const mediaTotalsResp=await reader.callTool({name:'mote_activity',arguments:{kind:'media',deviceId:'synthetic-media',screenLocked:true,appVisibility:'background'}});
  assert.deepEqual(jsonResult(mediaTotalsResp),mediaTotalsResp.structuredContent);
  const mediaTotals=jsonResult(mediaTotalsResp);
  assert.equal(mediaTotals.totalDurationMs,15000);assert.equal(mediaTotals.screenLock.locked,15000);assert.deepEqual(mediaTotals.evidenceIds,[mediaId]);
  const mediaEvidence=jsonResult(await reader.callTool({name:'mote_read',arguments:{refs:fixtureCaptureRefs([mediaId]),view:'evidence'}})).items[0];assert.deepEqual(mediaEvidence.metadata.media,media);assert.equal(mediaEvidence.text,'');
  assert.equal(jsonResult(await reader.callTool({name:'mote_search',arguments:{source:'media',query:'audiobook'}})).items[0].id,mediaId);
  assert.equal(jsonResult(await reader.callTool({name:'mote_activity',arguments:{deviceId:'synthetic-media'}})).totalDurationMs,0);
  assert.equal((await reader.callTool({name:'mote_activity',arguments:{kind:'media',source:'screen'}})).isError,true);
  assert.equal((await writer.callTool({name:'mote_activity',arguments:{kind:'media'}})).isError,true,'Write-only MCP credentials cannot read private media');
  assert.equal((await reader.readResource({uri:'mote://sources'})).contents[0].mimeType,'application/json');
});

test('stopping the MCP transport closes its session, restart reuses the mounted route and other HTTP sources stay available',async t=>{
  const {ctx,sources}=await fixture(t),app=Fastify();
  const sibling:ConnectorManifest={apiVersion:1,id:'fixture-http-source',sourceKinds:[],create:()=>({configure:host=>{host.ownerRoute({method:'GET',path:'/api/connectors/fixture-http-source',handler:()=>({available:true})});}})};
  const connectors=await registerConnectors(app,ctx,undefined,[sibling]);
  await app.listen({host:'127.0.0.1',port:0});
  const endpoint=new URL('/mcp',app.listeningOrigin),clients:Client[]=[];
  const connect=async()=>{const client=new Client({name:'synthetic-mcp-lifecycle',version:'1'});clients.push(client);await client.connect(new StreamableHTTPClientTransport(endpoint,{requestInit:{headers:{Authorization:`Bearer ${readToken}`}}}));return client;};
  t.after(async()=>{await Promise.allSettled(clients.map(client=>client.close()));await connectors.close();await app.close();});
  const record=await sources.upsert('allowed',item('Generated MCP lifecycle evidence'));
  const reader=await connect();
  const evidence=jsonResult(await reader.callTool({name:'mote_read',arguments:{refs:fixtureCaptureRefs([record.id]),view:'evidence'}})).items;
  assert.equal(evidence[0].text,'Generated MCP lifecycle evidence');
  const names=(await reader.listTools()).tools.map(tool=>tool.name);
  assert.ok(names.includes('mote_read'));
  assert.ok(!names.includes('mote_put_item')&&names.every(name=>!name.startsWith('mote_control')),'a read credential exposes no control or write capability');
  await connectors.stop('mcp');
  const denied={method:'POST' as const,url:'/mcp',headers:{authorization:`Bearer ${readToken}`,'content-type':'application/json',accept:'application/json, text/event-stream'},payload:{jsonrpc:'2.0',id:99,method:'tools/list',params:{}}};
  assert.equal((await app.inject(denied)).statusCode,503,'a stopped transport rejects admission instead of replaying the old session');
  await assert.rejects(reader.listTools(),'the stopped session is closed');
  assert.deepEqual((await app.inject({url:'/api/connectors/fixture-http-source',headers:{authorization:`Bearer ${owner}`}})).json(),{available:true},'stopping MCP leaves another HTTP source available');
  await connectors.restart('mcp');
  const restarted=await connect();
  const restored=jsonResult(await restarted.callTool({name:'mote_read',arguments:{refs:fixtureCaptureRefs([record.id]),view:'evidence'}})).items;
  assert.equal(restored[0].text,'Generated MCP lifecycle evidence','restart restores reads without re-registering the route');
});

test('remote MCP uses official HTTP SDK, selected resources, explicit readonly tools and restoration revisions',async t=>{
  const {ctx,sources}=await fixture(t);ctx.config.connectors!.allowLocalMcp=true;
  await sources.register({id:'remote',name:'Synthetic remote',kind:'mcp',deviceId:'remote-fixture',platform:'import'});
  let text='Version A',mutations=0,resourceReads=0,toolReads=0;const remoteApp=Fastify();
  remoteApp.all('/mcp',async(req,reply)=>{
    assert.equal(req.headers.authorization,'Bearer synthetic-remote-token');
    if(req.method!=='POST')return reply.code(405).send();
    const server=new McpServer({name:'synthetic-external',version:'1'});
    server.registerResource('document','fixture://document',{mimeType:'text/plain'},async()=>{resourceReads++;return {contents:[{uri:'fixture://document',mimeType:'text/plain',text}]};});
    server.registerTool('read-note',{annotations:{readOnlyHint:true}},async()=>{toolReads++;return {content:[{type:'text',text:'Synthetic selected tool result'}]};});
    server.registerTool('unsafe-write',{annotations:{readOnlyHint:false}},async()=>{mutations++;return {content:[]};});
    const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});await server.connect(transport);reply.hijack();try{await transport.handleRequest(req.raw,reply.raw,req.body);}finally{await server.close();}
  });
  await remoteApp.listen({host:'127.0.0.1',port:0});const remote=new RemoteMcp(remoteMcpContext(ctx));t.after(async()=>{await remote.close();await remoteApp.close();});
  const target={url:remoteApp.listeningOrigin+'/mcp',token:'synthetic-remote-token'};
  const discovery=await remote.discover(target);assert.equal(discovery.resources.length,1);assert.equal(discovery.tools.find(t=>t.name==='unsafe-write')?.readOnly,false);
  const input={...target,sourceId:'remote',resourceUris:['fixture://document']};
  assert.equal((await remote.import(input)).imported,1);assert.equal((await remote.import(input)).duplicates,1);
  const first=(await sources.listItems({sourceId:'remote'})).items[0];text='Version B';await remote.import(input);text='Version A';await remote.import(input);
  const current=(await sources.listItems({sourceId:'remote'})).items[0];assert.equal(current.text,'Version A');assert.notEqual(current.revision,first.revision);assert.equal((await sources.history('remote',current.externalId)).length,3);
  await assert.rejects(remote.import({...target,sourceId:'remote',tool:{name:'unsafe-write',arguments:{},confirmedReadOnly:true}}),/mcp_tool_not_readonly/);assert.equal(mutations,0);
  assert.equal((await remote.import({...target,sourceId:'remote',tool:{name:'read-note',arguments:{},confirmedReadOnly:true}})).imported,1);
  await assert.rejects(remote.import({...target,sourceId:'remote',tool:{name:'read-note',arguments:{}}}));
  await sources.register({id:'reference',name:'Metadata only',kind:'mcp',deviceId:'reference',platform:'import',retention:'reference'});
  const reads=resourceReads,toolCalls=toolReads;
  assert.equal((await remote.import({...input,sourceId:'reference'})).imported,1);
  assert.equal(resourceReads,reads,'Reference import must not read the resource body');assert.equal((await sources.listItems({sourceId:'reference'})).items[0].text,'');
  await assert.rejects(remote.import({...target,sourceId:'reference',tool:{name:'read-note',arguments:{},confirmedReadOnly:true}}),/reference_tool_denied/);assert.equal(toolReads,toolCalls);
  const external=JSON.stringify(await sources.listItems({sourceId:'remote'}));assert.ok(!external.includes(target.token));
  await remote.close();await assert.rejects(remote.discover(target),/connector_closed/);
});

test('remote MCP reconciles complete resource membership across shrink, empty, failure and restart',async t=>{
  const {ctx,sources,store}=await fixture(t);ctx.config.connectors!.allowLocalMcp=true;
  await sources.register({id:'manifest',name:'Generated resource',kind:'mcp',deviceId:'fixture',platform:'import'});
  let parts=['Generated first','Generated tail','Generated final'],fail=false;
  const remoteApp=Fastify();remoteApp.all('/mcp',async(req,reply)=>{
    if(req.method!=='POST')return reply.code(405).send();
    const server=new McpServer({name:'generated-membership',version:'1'});
    server.registerResource('document','fixture://membership',{},async()=>{if(fail)throw Error('Generated read failure');return {contents:parts.map(text=>({uri:'fixture://membership',text,mimeType:'text/plain'}))};});
    const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});await server.connect(transport);reply.hijack();try{await transport.handleRequest(req.raw,reply.raw,req.body);}finally{await server.close();}
  });
  await remoteApp.listen({host:'127.0.0.1',port:0});let remote=new RemoteMcp(remoteMcpContext(ctx));t.after(async()=>{await remote.close();await remoteApp.close();});
  const input={url:remoteApp.listeningOrigin+'/mcp',sourceId:'manifest',resourceUris:['fixture://membership']};
  await remote.import(input);assert.equal((await sources.listItems({sourceId:'manifest'})).items.length,3);
  const old=(await sources.listItems({sourceId:'manifest'})).items;
  parts=['Generated revised'];fail=true;await assert.rejects(remote.import(input));
  assert.equal((await sources.listItems({sourceId:'manifest'})).items.length,3,'failed read cannot retract members');fail=false;
  await remote.close();remote=new RemoteMcp(remoteMcpContext(ctx));await remote.import(input);
  assert.deepEqual((await sources.listItems({sourceId:'manifest'})).items.map(item=>item.text),['Generated revised']);
  assert.equal((await sources.listItems({sourceId:'manifest',includeDeleted:true})).items.filter(item=>item.deleted).length,2);
  for(const prior of old.filter(item=>item.text!=='Generated first'))assert.equal((await sources.getItem('manifest',prior.externalId))?.deleted,true);
  const restore=await rejectPgWrites(store,'plugin_kv','UPDATE');
  parts=['Generated retry','Generated added'];await assert.rejects(remote.import(input));
  assert.deepEqual((await sources.listItems({sourceId:'manifest'})).items.map(item=>item.text),['Generated revised'],'member writes and manifest roll back together');
  await restore();await remote.import(input);assert.equal((await sources.listItems({sourceId:'manifest'})).items.length,2);
  parts=[];await remote.import(input);assert.equal((await sources.listItems({sourceId:'manifest'})).items.length,0);
  assert.deepEqual(await remote.import(input),{imported:0,duplicates:0});
  parts=['Generated restored'];await remote.import(input);assert.deepEqual((await sources.listItems({sourceId:'manifest'})).items.map(item=>item.text),parts);
});

test('remote MCP import closes a disconnected session without replaying an unknown submission and only an explicit restart retries',async t=>{
  const {ctx,sources}=await fixture(t);ctx.config.connectors!.allowLocalMcp=true;
  await sources.register({id:'remote-disconnect',name:'Generated disconnect source',kind:'mcp',deviceId:'remote-disconnect',platform:'import'});
  let reads=0,mode:'ok'|'drop'|'hang'='drop';
  let started!:()=>void,start=new Promise<void>(resolve=>started=resolve);
  let closed!:()=>void,closedSignal=new Promise<void>(resolve=>closed=resolve);
  const remoteApp=Fastify();
  remoteApp.all('/mcp',async(req,reply)=>{
    if(req.method!=='POST')return reply.code(405).send();
    const server=new McpServer({name:'generated-remote-disconnect',version:'1'});
    server.registerResource('document','fixture://document',{},async()=>{
      reads++;started();
      if(mode==='ok')return {contents:[{uri:'fixture://document',text:'Generated imported after explicit retry',mimeType:'text/plain'}]};
      const socket=req.raw.socket,sessionClosed=new Promise<void>(resolve=>{if(!socket||socket.destroyed)resolve();else socket.once('close',resolve);});
      if(mode==='drop'){reply.raw.destroy();await sessionClosed;closed();throw Error('Generated remote disconnect');}
      await sessionClosed;closed();
      throw Error('Generated remote session closed');
    });
    const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
    await server.connect(transport);reply.hijack();
    try{await transport.handleRequest(req.raw,reply.raw,req.body);}catch{}finally{await server.close();}
  });
  await remoteApp.listen({host:'127.0.0.1',port:0});
  const remote=new RemoteMcp(remoteMcpContext(ctx));t.after(async()=>{await remote.close();await remoteApp.close();});
  const input={url:remoteApp.listeningOrigin+'/mcp',sourceId:'remote-disconnect',resourceUris:['fixture://document']};
  await assert.rejects(remote.import(input),(error:any)=>error.code==='mcp_network_error'&&error.statusCode===502);
  await closedSignal;
  assert.equal(reads,1,'a disconnected read result is unknown and must not be retried');
  assert.equal((await sources.listItems({sourceId:'remote-disconnect'})).items.length,0);
  assert.equal((await sources.getSource('remote-disconnect')).status?.state,'error');
  await new Promise(resolve=>setTimeout(resolve,50));assert.equal(reads,1,'the failed import stays single-shot');
  mode='hang';reads=0;start=new Promise<void>(resolve=>started=resolve);closedSignal=new Promise<void>(resolve=>closed=resolve);
  const pending=remote.import(input);
  await start;
  await remote.close();
  await assert.rejects(pending,(error:any)=>error.code==='mcp_import_failed'&&error.statusCode===502);
  await closedSignal;
  assert.equal(reads,1,'stopping the client mid-import closes the session without a blind replay');
  assert.equal((await sources.listItems({sourceId:'remote-disconnect'})).items.length,0,'an abandoned import commits no source item');
  mode='ok';reads=0;
  const restarted=new RemoteMcp(remoteMcpContext(ctx));t.after(async()=>{await restarted.close();});
  assert.deepEqual(await restarted.import(input),{imported:1,duplicates:0},'only an explicit retry after restart resumes the import');
  assert.deepEqual((await sources.listItems({sourceId:'remote-disconnect'})).items.map(item=>item.text),['Generated imported after explicit retry']);
  assert.equal((await sources.getSource('remote-disconnect')).status?.state,'idle');
});

test('remote fetch allows LAN/Tailscale and bounded redirects while rejecting credentials, metadata IPs and redirect loops',async t=>{
  for(const ip of ['127.0.0.1','169.254.169.254','::1','fe80::1'])assert.equal(publicAddress(ip),false);
  for(const ip of ['8.8.8.8','10.1.2.3','192.168.1.10','100.64.0.5','fd00::1'])assert.equal(publicAddress(ip),true);
  assert.equal(remoteUrl('http://192.168.1.10:8080/mcp').hostname,'192.168.1.10');
  assert.throws(()=>remoteUrl('https://x:y@host.invalid/mcp'));
  assert.throws(()=>remoteUrl('https://host.invalid/mcp?token=synthetic'));
  const app=Fastify();
  app.get('/mcp',(_,reply)=>reply.redirect('/final'));
  app.get('/final',()=>({ok:true}));
  app.get('/loop',(_,reply)=>reply.redirect('/loop'));
  await app.listen({host:'127.0.0.1',port:0});t.after(()=>app.close());
  const endpoint=new URL('/mcp',app.listeningOrigin);
  assert.deepEqual(await (await restrictedFetch(endpoint,true)(endpoint)).json(),{ok:true});
  const loop=new URL('/loop',app.listeningOrigin);
  await assert.rejects(restrictedFetch(loop,true)(loop),/redirect_rejected/);
});

test('malformed remote HTTP status rejects without an uncaught callback error or process failure',async t=>{
  let status=600;
  const remote=createServer((_req,res)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end('{"fixture":true}');});
  t.after(async()=>{remote.closeAllConnections();await new Promise<void>((resolve,reject)=>remote.close(error=>error?reject(error):resolve()));});
  await new Promise<void>((resolve,reject)=>{remote.once('error',reject);remote.listen(0,'127.0.0.1',resolve);});
  const endpoint=new URL(`http://127.0.0.1:${(remote.address() as AddressInfo).port}/mcp`),request=restrictedFetch(endpoint,true);
  for(const invalid of [600,999]){status=invalid;await assert.rejects(request(endpoint),(error:any)=>error.code==='mcp_response_invalid'&&error.statusCode===502);}
  status=200;assert.deepEqual(await (await request(endpoint)).json(),{fixture:true});
});

function googleFixture(ctx:ConnectorContext,handle:(url:URL)=>Response|Promise<Response>){
  let exchanges=0,accesses=0,receivedVerifier='';
  const oauth=new OAuth2Client({clientId:'synthetic-client',clientSecret:'synthetic-secret',redirectUri:ctx.config.connectors!.googleRedirectUri});
  oauth.getToken=(async(options:any)=>{exchanges++;receivedVerifier=options.codeVerifier;return {tokens:{refresh_token:'synthetic-refresh-private',access_token:'synthetic-access-private',scope:'https://www.googleapis.com/auth/calendar.calendarlist.readonly https://www.googleapis.com/auth/calendar.events.readonly'}};}) as any;
  oauth.getAccessToken=(async()=>{accesses++;oauth.credentials={...oauth.credentials,access_token:'synthetic-access-private'};return {token:'synthetic-access-private'};}) as any;
  const deps:GoogleDependencies={oauthFactory:()=>oauth,fetch:(async(input,init)=>{assert.equal(new Headers(init?.headers).get('authorization'),'Bearer synthetic-access-private');return handle(new URL(String(input)));}) as typeof fetch};
  const connector=new GoogleCalendarConnector(googleCalendarContext(ctx),deps);
  const authorize=async()=>{const started=await connector.start(),url=new URL(started.authorizationUrl);assert.equal(url.searchParams.get('access_type'),'offline');assert.equal(url.searchParams.get('code_challenge_method'),'S256');await connector.callback(url.searchParams.get('state')!,'synthetic-code');assert.equal(createHash('sha256').update(receivedVerifier).digest('base64url'),url.searchParams.get('code_challenge'));return url.searchParams.get('state')!;};
  return {connector,authorize,counts:()=>({exchanges,accesses})};
}
const calendar={id:'synthetic-calendar',summary:'Synthetic calendar',timeZone:'America/New_York',primary:true};
const googleEvent=(id:string,summary:string)=>({id,etag:summary,summary,start:{dateTime:new Date(Date.now()+86400000).toISOString()},end:{dateTime:new Date(Date.now()+90000000).toISOString()},status:'confirmed'});

test('Google provider counters and page order retain evidence across restart while meaningful times and status stay versioned',async t=>{
  const {ctx,sources,store}=await fixture(t);
  const first={...googleEvent('stable-first','Generated stable event'),created:'2025-01-01T00:00:00Z',updated:'2026-09-01T00:00:00Z'};
  let events=[first,{...googleEvent('stable-second','Generated second event')}],reverse=false;
  const deps=googleFixture(ctx,url=>{
    if(url.pathname.endsWith('/calendarList'))return Response.json({items:[calendar]});
    const ordered=reverse?[...events].reverse():events;
    return url.searchParams.has('pageToken')?Response.json({items:[ordered[1]],nextSyncToken:'generated-sync'}):Response.json({items:[ordered[0]],nextPageToken:reverse?'different-page-token':'generated-page'});
  });
  let connector=deps.connector;t.after(()=>connector.close());await connector.init();await deps.authorize();await connector.select({calendarIds:[calendar.id]});
  assert.equal((await connector.sync()).imported,2);const source=(await sources.listSources()).find(s=>s.kind==='google-calendar')!,initial=(await sources.getItem(source.id,first.id))!;
  reverse=true;events=events.map(e=>({...e,etag:'different-provider-counter'}));
  assert.deepEqual(await connector.sync(),{imported:0,duplicates:2,calendars:1});assert.deepEqual(await sources.getItem(source.id,first.id),initial);
  assert.equal((await store.db.get("SELECT count(*) n FROM changes WHERE operation='supersede'"))!.n,0);
  // Recreate the connector using the persisted OAuth/checkpoint state and the same fixture transport.
  await connector.close();const restarted=googleFixture(ctx,url=>{
    if(url.pathname.endsWith('/calendarList'))return Response.json({items:[calendar]});
    return Response.json({items:events,nextSyncToken:'generated-next-sync'});
  });connector=restarted.connector;await connector.init();
  assert.equal((await connector.sync()).imported,0);
  let prior=(await sources.getItem(source.id,first.id))!;
  for(const patch of [{updated:'2026-09-02T00:00:00Z'},{created:'2025-01-02T00:00:00Z'},{status:'tentative'},{summary:'Generated changed title'},{description:'Generated changed body'},{start:{dateTime:new Date(Date.parse(first.start.dateTime)+60000).toISOString()}},{htmlLink:'https://calendar.google.com/generated-event'},{status:'cancelled'}]){
    events[0]={...events[0],...patch};assert.equal((await connector.sync()).imported,1);
    const next=(await sources.getItem(source.id,first.id))!;assert.notEqual(next.revision,prior.revision);assert.notEqual(next.captureId,prior.captureId);
    assert.equal((await connector.sync()).imported,0);prior=next;
  }
  events[0]=first;await connector.sync();assert.notEqual((await sources.getItem(source.id,first.id))!.revision,initial.revision);
});

test('saving Google selection preserves paused originals and requires an explicit source resume',async t=>{
  const {ctx,sources,store}=await fixture(t),second={...calendar,id:'generated-new-calendar',summary:'Generated newly selected calendar'},eventReads:string[]=[];
  let listed=[calendar];
  const {connector,authorize}=googleFixture(ctx,url=>{if(url.pathname.endsWith('/calendarList'))return Response.json({items:listed});eventReads.push(url.pathname);return Response.json({items:[googleEvent('generated-event','Generated retained original')],nextSyncToken:'generated-sync'});});
  await connector.init();t.after(()=>connector.close());await authorize();await connector.select({calendarIds:[calendar.id]});
  assert.equal((await connector.sync()).imported,1);const originalSource=(await sources.listSources()).find(source=>source.kind==='google-calendar')!,original=(await sources.getItem(originalSource.id,'generated-event'))!;
  await sources.update(originalSource.id,{enabled:false,initialSync:'new_only'});const context=await sources.updateContext(originalSource.id,{expectedVersion:0,description:'Generated independent paused source description'});
  listed=[{...calendar,summary:'Generated renamed existing calendar'},second];eventReads.length=0;
  await connector.select({calendarIds:[calendar.id,second.id]});
  const paused=await sources.getSource(originalSource.id);assert.equal(paused.enabled,false);assert.equal(paused.initialSync,'new_only');assert.deepEqual(paused.sourceContext,{version:context.version,fingerprint:context.fingerprint});assert.deepEqual(await sources.contexts.current(originalSource.id),context);assert.match(paused.name,/Generated renamed existing calendar/);
  assert.equal((await sources.listSources()).filter(source=>source.kind==='google-calendar'&&source.enabled).length,1,'A genuinely new selected calendar retains normal enabled registration');
  assert.equal((await connector.sync()).calendars,1);assert.equal(eventReads.length,1);assert.ok(eventReads[0].includes(encodeURIComponent(second.id)),'The paused calendar is never read');assert.equal(await sources.getItem(originalSource.id,'generated-event'),undefined,'paused content stays hidden');
  assert.equal((await store.ownerArchiveEvidence([original.captureId]))[0].id,original.captureId);
  await authorize();await connector.select({calendarIds:[calendar.id]});assert.equal((await sources.getSource(originalSource.id)).enabled,false,'Reauthorization and saving cannot restore an archived source');eventReads.length=0;assert.deepEqual(await connector.sync(),{imported:0,duplicates:0,calendars:0});assert.deepEqual(eventReads,[]);
  await sources.update(originalSource.id,{enabled:true});assert.equal((await sources.getItem(originalSource.id,'generated-event'))!.captureId,original.captureId);assert.equal((await connector.sync()).calendars,1,'The existing explicit source resume remains effective');assert.equal(eventReads.length,1);
});

test('Google OAuth state/PKCE, private refresh persistence, calendar selection and disconnect isolation',async t=>{
  const {ctx,directory,sources}=await fixture(t);
  const {connector,authorize,counts}=googleFixture(ctx,()=>Response.json({items:[calendar]}));await connector.init();t.after(()=>connector.close());
  await assert.rejects(connector.callback('missing-state','synthetic-code'),/state_invalid/);assert.equal(counts().exchanges,0);
  const state=await authorize();await assert.rejects(connector.callback(state,'synthetic-code'),/state_invalid/);assert.equal(counts().exchanges,1);
  const path=join(directory,'private/google-calendar.json');assert.equal((await stat(path)).mode&0o777,0o600);assert.equal((await stat(join(directory,'private'))).mode&0o777,0o700);
  assert.equal(connector.status().connected,true);assert.ok(!JSON.stringify(connector.status()).includes('synthetic-refresh'));
  await connector.select({calendarIds:[calendar.id]});assert.equal((await sources.listSources()).filter(s=>s.kind==='google-calendar').length,1);
  assert.equal((await connector.calendars()).calendars[0].selected,true);assert.ok(counts().accesses>=2);
  await assert.rejects(connector.select({calendarIds:['not-permitted']}),/not_found/);
  await authorize();assert.equal((await sources.listSources()).find(s=>s.kind==='google-calendar')?.enabled,false,'Replacing the account pauses its prior sources');
  await connector.select({calendarIds:[calendar.id]});
  await connector.disconnect();assert.equal(connector.status().connected,false);assert.equal((await sources.listSources()).find(s=>s.kind==='google-calendar')?.enabled,false);await assert.rejects(readFile(path),{code:'ENOENT'});
});

test('Google full pagination, incremental token invariants, 410 rebuild, cancellation times and failed-page checkpoint',async t=>{
  const {ctx,sources,directory}=await fixture(t);let mode='full';const queries:URL[]=[];
  const {connector,authorize}=googleFixture(ctx,url=>{
    if(url.pathname.endsWith('/calendarList'))return Response.json({items:[calendar]});queries.push(url);
    if(mode==='full')return url.searchParams.has('pageToken')?Response.json({items:[googleEvent('second','Second')],nextSyncToken:'sync-one'}):Response.json({items:[googleEvent('first','First')],nextPageToken:'page-two'});
    if(mode==='incremental')return Response.json({items:[{id:'first',status:'cancelled'}],nextSyncToken:'sync-two'});
    if(mode==='expired')return url.searchParams.has('syncToken')?new Response('',{status:410}):Response.json({items:[googleEvent('third','Third')],nextSyncToken:'sync-three'});
    if(mode==='failure')return new Response('',{status:503});
    throw Error('Unexpected fixture mode');
  });await connector.init();t.after(()=>connector.close());await authorize();await connector.select({calendarIds:[calendar.id]});
  assert.deepEqual(await connector.sync(),{imported:2,duplicates:0,calendars:1});const source=(await sources.listSources()).find(s=>s.kind==='google-calendar')!;
  assert.equal(queries.length,2);assert.equal(queries[0].searchParams.get('timeMin'),queries[1].searchParams.get('timeMin'));
  const plan=(await sources.getItem(source.id,'first'))!.calendar;mode='incremental';await connector.sync();
  assert.equal(queries.at(-1)!.searchParams.get('syncToken'),'sync-one');for(const key of ['timeMin','timeMax','orderBy','q','updatedMin'])assert.equal(queries.at(-1)!.searchParams.has(key),false);
  const cancelled=(await sources.getItem(source.id,'first'))!;assert.equal(cancelled.deleted,true);assert.deepEqual(cancelled.calendar,{...plan,status:'cancelled'});
  assert.ok((await sources.listItems({sourceId:source.id,after:plan!.start,before:plan!.end,includeDeleted:true})).items.some(item=>item.externalId==='first'));
  mode='expired';await connector.sync();assert.equal((await sources.getItem(source.id,'second'))!.deleted,true);assert.equal((await sources.getItem(source.id,'third'))!.deleted,false);
  const saved=JSON.parse(await readFile(join(directory,'private/google-calendar.json'),'utf8'));assert.equal(saved.checkpoints[calendar.id].syncToken,'sync-three');
  mode='failure';await assert.rejects(connector.sync(),/rate_limited/);
  assert.equal(JSON.parse(await readFile(join(directory,'private/google-calendar.json'),'utf8')).checkpoints[calendar.id].syncToken,'sync-three');assert.equal(connector.status().state,'error');
});

test('Google all-day boundaries retain calendar time zone across DST and timestamp offsets stay explicit',()=>{
  assert.equal(calendarBoundary('2026-03-08','America/New_York'),'2026-03-08T05:00:00.000Z');
  assert.equal(calendarBoundary('2026-03-09','America/New_York'),'2026-03-09T04:00:00.000Z');
  const value=googleItem({id:'day',summary:'Synthetic day',start:{date:'2026-03-08'},end:{date:'2026-03-09'}},calendar);
  assert.equal(Date.parse(value.calendar!.end)-Date.parse(value.calendar!.start),23*3600000);assert.equal(value.calendar!.allDay,true);
  const precise=googleItem({id:'offset',start:{dateTime:'2026-09-14T01:00:00+14:00'},end:{dateTime:'2026-09-14T02:00:00+14:00'}},calendar);assert.equal(precise.calendar!.start,'2026-09-14T01:00:00+14:00');
});

test('Google failed final page preserves checkpoint and reference retention excludes original body',async t=>{
  const {ctx,sources,directory}=await fixture(t);let fail=true;
  const event={...googleEvent('reference-only','Synthetic visible title'),description:'synthetic-body-never-persisted'};
  const {connector,authorize}=googleFixture(ctx,url=>{
    if(url.pathname.endsWith('/calendarList'))return Response.json({items:[calendar]});
    if(url.searchParams.has('pageToken'))return fail?new Response('',{status:503}):Response.json({items:[],nextSyncToken:'committed-after-final-page'});
    return Response.json({items:[event],nextPageToken:'final'});
  });await connector.init();t.after(()=>connector.close());await authorize();await connector.select({calendarIds:[calendar.id]});
  const source=(await sources.listSources()).find(s=>s.kind==='google-calendar')!;await sources.update(source.id,{retention:'reference'});
  await assert.rejects(connector.sync(),/rate_limited/);assert.equal((await sources.listItems({sourceId:source.id})).items.length,0);
  assert.equal(JSON.parse(await readFile(join(directory,'private/google-calendar.json'),'utf8')).checkpoints[calendar.id],undefined);
  fail=false;await connector.sync();const record=(await sources.getItem(source.id,event.id))!;assert.equal(record.layer,'reference');assert.equal(record.text,'');
  assert.ok(!JSON.stringify((await ctx.store.evidence([record.captureId]))[0]).includes('synthetic-body-never-persisted'));
});

test('Google disconnect waits for token-refresh work and cannot resurrect credentials',async t=>{
  const {ctx,directory}=await fixture(t);let block=false,release:()=>void=()=>{},entered:()=>void=()=>{};
  const gate=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});
  const {connector,authorize}=googleFixture(ctx,async()=>{if(block){entered();await gate;}return Response.json({items:[calendar]});});
  await connector.init();t.after(()=>connector.close());await authorize();block=true;
  const reading=connector.calendars();await started;const disconnect=connector.disconnect();release();await reading;await disconnect;
  assert.equal(connector.status().connected,false);await assert.rejects(readFile(join(directory,'private/google-calendar.json')),{code:'ENOENT'});
});

test('stopping the Google instance mid-poll drops late results, restart replays them and Gmail keeps working',async t=>{
  const {ctx,sources,directory}=await fixture(t),event=googleEvent('late-page','Generated late page');
  let gated=true,entered!:()=>void,release!:()=>void;
  const waiting=new Promise<void>(resolve=>entered=resolve),hold=new Promise<void>(resolve=>release=resolve);
  const googleOauth=new OAuth2Client({clientId:'synthetic-client',clientSecret:'synthetic-secret',redirectUri:ctx.config.connectors!.googleRedirectUri});
  googleOauth.getToken=(async()=>({tokens:{refresh_token:'synthetic-refresh-private',access_token:'synthetic-access-private',scope:'https://www.googleapis.com/auth/calendar.calendarlist.readonly https://www.googleapis.com/auth/calendar.events.readonly'}})) as never;
  googleOauth.getAccessToken=(async()=>({token:'synthetic-access-private'})) as never;
  const google:GoogleDependencies={oauthFactory:()=>googleOauth,fetch:(async(input,init)=>{
    const url=new URL(String(input));
    if(url.pathname.endsWith('/calendarList'))return Response.json({items:[calendar]});
    if(gated){
      entered();
      await new Promise<void>((resolve,reject)=>{
        init?.signal?.addEventListener('abort',()=>reject(new DOMException('The operation was aborted.','AbortError')),{once:true});
        void hold.then(resolve);
      });
    }
    return Response.json({items:[event],nextSyncToken:'generated-replay'});
  }) as typeof fetch};
  const gmailOauth=new OAuth2Client({clientId:'synthetic-client',clientSecret:'synthetic-secret',redirectUri:ctx.config.connectors!.googleRedirectUri});
  gmailOauth.getToken=(async()=>({tokens:{refresh_token:'synthetic-gmail-refresh',access_token:'synthetic-gmail-access',scope:gmailScope}})) as never;
  gmailOauth.getAccessToken=(async()=>({token:'synthetic-gmail-access'})) as never;
  const gmail:GoogleDependencies={oauthFactory:()=>gmailOauth,fetch:(async(input)=>{
    const url=new URL(String(input));
    if(url.pathname.endsWith('/profile'))return Response.json({emailAddress:'generated@example.invalid',historyId:'1'});
    if(url.pathname.endsWith('/messages'))return Response.json({messages:[{id:'generated-message'}]});
    if(url.pathname.endsWith('/messages/generated-message'))return Response.json({id:'generated-message',threadId:'generated-thread',historyId:'1',internalDate:'1767225600000',payload:{mimeType:'text/plain',headers:[{name:'subject',value:'Generated gmail evidence'}],body:{data:Buffer.from('Generated gmail body').toString('base64url')}}});
    throw Error('Unexpected Gmail fixture URL: '+url.pathname);
  }) as typeof fetch};
  const app=Fastify(),connectors=await registerConnectors(app,ctx,{google,gmail});
  t.after(async()=>{await connectors.close();await app.close();});
  const headers={authorization:`Bearer ${owner}`};
  const started=await app.inject({method:'POST',url:'/api/connectors/google/start',headers});
  const state=new URL(started.json().authorizationUrl).searchParams.get('state')!;
  assert.equal((await app.inject({url:`/oauth/google/callback?state=${state}&code=generated-code`})).statusCode,200);
  assert.equal((await app.inject({method:'PUT',url:'/api/connectors/google/calendars',headers,payload:{calendarIds:[calendar.id]}})).statusCode,200);
  const source=(await sources.listSources()).find(s=>s.kind==='google-calendar')!;
  const syncing=app.inject({method:'POST',url:'/api/connectors/google/sync',headers});
  await waiting;
  await connectors.stop('google-calendar');
  gated=false;release();
  assert.equal((await syncing).statusCode,502);
  assert.equal((await sources.listItems({sourceId:source.id})).items.length,0,'a stopped poll never commits its late results');
  assert.equal(JSON.parse(await readFile(join(directory,'private/google-calendar.json'),'utf8')).checkpoints[calendar.id],undefined,'the stopped poll cannot skip unpublished items');
  const gmailStart=await app.inject({method:'POST',url:'/api/connectors/gmail/start',headers});
  const gmailState=new URL(gmailStart.json().authorizationUrl).searchParams.get('state')!;
  assert.equal((await app.inject({url:`/oauth/google/callback?state=${gmailState}&code=generated-code`})).statusCode,200);
  assert.deepEqual((await app.inject({method:'POST',url:'/api/connectors/gmail/sync',headers})).json(),{imported:1,duplicates:0,hasMore:false});
  const gmailSource=(await sources.listSources()).find(s=>s.kind==='gmail')!;
  assert.equal((await sources.getItem(gmailSource.id,'generated-message:0'))!.text,'Generated gmail body');
  await connectors.restart('google-calendar');
  assert.deepEqual((await app.inject({method:'POST',url:'/api/connectors/google/sync',headers})).json(),{imported:1,duplicates:0,calendars:1});
  assert.equal((await sources.getItem(source.id,event.id))!.text,'Generated late page');
  assert.deepEqual((await app.inject({method:'POST',url:'/api/connectors/google/sync',headers})).json(),{imported:0,duplicates:1,calendars:1},'the replayed page dedupes instead of archiving twice');
});

test('stopping the Gmail instance mid-page drops the late response, restart resumes the confirmed cursor and Google keeps working',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'mote-connectors-')),store=await openTestStore(join(directory,'vault'));
  const sources=new SourceStore(store,undefined,new MemoryInputAuthorization(store,()=>true));
  const ctx:ConnectorContext={store,sources,evidenceReader:connectorReader(store,sources),config:{dataDir:join(directory,'vault'),token:owner,allowedOrigins:['https://synthetic.invalid'],connectors:{directory:join(directory,'private'),googleClientId:'synthetic-client',googleClientSecret:'synthetic-secret',googleRedirectUri:'http://127.0.0.1/oauth/google/callback'}}};
  t.after(async()=>{await store.close();await rm(directory,{recursive:true,force:true});});
  const gmailMessage=(id:string)=>({id,threadId:`generated-thread-${id}`,historyId:'9',internalDate:'1767225600000',labelIds:['INBOX'],payload:{mimeType:'text/plain',headers:[{name:'subject',value:`Generated ${id}`}],body:{data:Buffer.from(`Generated ${id} body`).toString('base64url')}}});
  let gated=true,entered!:()=>void,release!:()=>void;
  const waiting=new Promise<void>(resolve=>entered=resolve),hold=new Promise<void>(resolve=>release=resolve);
  const pageTokens:(string|null)[]=[];
  const gmailOauth=new OAuth2Client({clientId:'synthetic-client',clientSecret:'synthetic-secret',redirectUri:ctx.config.connectors!.googleRedirectUri});
  gmailOauth.getToken=(async()=>({tokens:{refresh_token:'synthetic-gmail-refresh',access_token:'synthetic-gmail-access',scope:gmailScope}})) as never;
  gmailOauth.getAccessToken=(async()=>({token:'synthetic-gmail-access'})) as never;
  const gmail:GoogleDependencies={oauthFactory:()=>gmailOauth,fetch:(async(input,init)=>{
    const url=new URL(String(input));
    if(url.pathname.endsWith('/profile'))return Response.json({emailAddress:'generated@example.invalid',historyId:'7'});
    if(url.pathname.endsWith('/messages')){
      pageTokens.push(url.searchParams.get('pageToken'));
      return url.searchParams.get('pageToken')==='generated-page-2'?Response.json({messages:[]}):Response.json({messages:[{id:'generated-message'},{id:'late-message'}],nextPageToken:'generated-page-2'});
    }
    if(url.pathname.endsWith('/messages/late-message')){
      if(gated){entered();await hold;assert.equal(init?.signal?.aborted,true,'the late response must arrive after the stopped instance cancelled its request');}
      return Response.json(gmailMessage('late-message'));
    }
    if(url.pathname.endsWith('/messages/generated-message'))return Response.json(gmailMessage('generated-message'));
    throw Error('Unexpected Gmail fixture URL: '+url.pathname);
  }) as typeof fetch};
  const googleOauth=new OAuth2Client({clientId:'synthetic-client',clientSecret:'synthetic-secret',redirectUri:ctx.config.connectors!.googleRedirectUri});
  googleOauth.getToken=(async()=>({tokens:{refresh_token:'synthetic-refresh-private',access_token:'synthetic-access-private',scope:'https://www.googleapis.com/auth/calendar.calendarlist.readonly https://www.googleapis.com/auth/calendar.events.readonly'}})) as never;
  googleOauth.getAccessToken=(async()=>({token:'synthetic-access-private'})) as never;
  const event=googleEvent('generated-sibling','Generated sibling event');
  const google:GoogleDependencies={oauthFactory:()=>googleOauth,fetch:(async(input)=>{
    const url=new URL(String(input));
    if(url.pathname.endsWith('/calendarList'))return Response.json({items:[calendar]});
    return Response.json({items:[event],nextSyncToken:'generated-replay'});
  }) as typeof fetch};
  const app=Fastify(),connectors=await registerConnectors(app,ctx,{google,gmail});
  t.after(async()=>{await connectors.close();await app.close();});
  const headers={authorization:`Bearer ${owner}`};
  const started=await app.inject({method:'POST',url:'/api/connectors/gmail/start',headers});
  const state=new URL(started.json().authorizationUrl).searchParams.get('state')!;
  assert.equal((await app.inject({url:`/oauth/google/callback?state=${state}&code=generated-code`})).statusCode,200);
  const gmailSource=(await sources.listSources()).find(s=>s.kind==='gmail')!;
  const grants=async ()=>await store.db.all('SELECT * FROM memory_input_authorizations WHERE source_id=$1 ORDER BY input_key', [gmailSource.id]);
  const syncing=app.inject({method:'POST',url:'/api/connectors/gmail/sync',headers});
  await waiting;
  const stopping=connectors.stop('gmail');
  gated=false;release();
  await stopping;
  assert.equal((await syncing).statusCode,503,'a stopped poll reports its cancellation, never a partial page');
  assert.equal((await sources.getItem(gmailSource.id,'generated-message:0'))!.text,'Generated generated-message body');
  assert.equal(await sources.getItem(gmailSource.id,'late-message:0'),undefined,'a stopped poll never commits its late response');
  assert.equal((await store.db.get("SELECT count(*) n FROM items WHERE kind='archived_file'"))!.n,1,'the late response archived nothing');
  assert.equal((await grants()).length,1,'no semantic admission was minted for the dropped response');
  const saved=JSON.parse(await readFile(join(directory,'private/gmail.json'),'utf8'));
  assert.equal(saved.historyId,undefined);assert.equal(saved.full.pageToken,undefined,'the failed page cannot skip unconfirmed mail');
  assert.equal((await app.inject({method:'POST',url:'/api/connectors/gmail/sync',headers})).statusCode,404,'a stopped instance releases its routes');
  const googleStart=await app.inject({method:'POST',url:'/api/connectors/google/start',headers});
  const googleState=new URL(googleStart.json().authorizationUrl).searchParams.get('state')!;
  assert.equal((await app.inject({url:`/oauth/google/callback?state=${googleState}&code=generated-code`})).statusCode,200);
  assert.equal((await app.inject({method:'PUT',url:'/api/connectors/google/calendars',headers,payload:{calendarIds:[calendar.id]}})).statusCode,200);
  assert.deepEqual((await app.inject({method:'POST',url:'/api/connectors/google/sync',headers})).json(),{imported:1,duplicates:0,calendars:1},'Google keeps syncing while Gmail is stopped');
  const prior=(await sources.getItem(gmailSource.id,'generated-message:0'))!;
  await connectors.restart('gmail');
  assert.deepEqual((await app.inject({method:'POST',url:'/api/connectors/gmail/sync',headers})).json(),{imported:1,duplicates:1,hasMore:true});
  assert.deepEqual(await sources.getItem(gmailSource.id,'generated-message:0'),prior,'the replayed page keeps the confirmed source revision');
  const late=(await sources.getItem(gmailSource.id,'late-message:0'))!;
  assert.equal(late.text,'Generated late-message body');
  assert.equal(late.document?.originalMetadata?.messageId,'late-message');
  assert.equal(late.document?.originalMetadata?.threadId,'generated-thread-late-message');
  assert.match(late.revision,/^[0-9a-f]{64}$/);
  assert.equal((await grants()).length,2,'replaying the confirmed page mints no duplicate model admission');
  assert.equal((await store.db.get("SELECT count(*) n FROM items WHERE kind='archived_file'"))!.n,2);
  assert.equal(JSON.parse(await readFile(join(directory,'private/gmail.json'),'utf8')).full.pageToken,'generated-page-2','the confirmed cursor advanced exactly one page');
  assert.deepEqual((await app.inject({method:'POST',url:'/api/connectors/gmail/sync',headers})).json(),{imported:0,duplicates:0,hasMore:false});
  assert.equal(JSON.parse(await readFile(join(directory,'private/gmail.json'),'utf8')).historyId,'7');
  assert.deepEqual(pageTokens,[null,null,'generated-page-2'],'the restart resumed the page at the last confirmed cursor');
});

test('cancelling or stopping the Lark instance mid-fetch drops late CLI results and restart resumes sync',async t=>{
  const {ctx,sources}=await fixture(t),app=Fastify();
  let gated=true,fetches=0,aborts=0;
  const body=JSON.stringify({data:{document:{document_id:'GeneratedDoc123',revision_id:1,title:'Generated document',content:'Generated late body'}}});
  const lark:LarkRunner=async(command,options={})=>{
    switch(command.kind){
      case 'version':return 'lark-cli version 1.0.85';
      case 'status':return JSON.stringify({appId:'cli_generated',identities:{user:{available:true,openId:'generated-lark-owner',userName:'Generated owner',scope:'docx:document:readonly wiki:wiki:readonly search:docs:read drive:drive:readonly'}}});
      case 'login':return JSON.stringify({verification_url:'https://accounts.feishu.cn/authorize?generated=fixture',device_code:'generated-device-code',expires_in:600});
      case 'complete':return '{}';
      case 'document':
        fetches++;
        if(gated)return new Promise<string>(resolve=>{
          // The abort kills the child process, but a stale buffered result may
          // still resolve the runner late; the connector fence must drop it.
          options.signal?.addEventListener('abort',()=>{aborts++;setImmediate(()=>resolve(body));},{once:true});
        });
        return body;
      default:return '{}';
    }
  };
  const connectors=await registerConnectors(app,ctx,{lark});
  t.after(async()=>{await connectors.close();await app.close();});
  const headers={authorization:`Bearer ${owner}`};
  const status=async()=>(await app.inject({method:'GET',url:'/api/connectors/lark',headers})).json();
  const settle=async()=>{for(let i=0;i<300;i++){const view=await status();if(!['waiting','running'].includes(view.job?.state??''))return view;await new Promise(resolve=>setTimeout(resolve,2));}throw Error('Generated lark job did not settle');};
  const fetchEntered=async(count:number)=>{for(let i=0;i<300&&fetches<count;i++)await new Promise(resolve=>setTimeout(resolve,2));assert.equal(fetches,count);};
  assert.equal((await app.inject({method:'POST',url:'/api/connectors/lark/check',headers})).statusCode,200);
  assert.equal((await app.inject({method:'POST',url:'/api/connectors/lark/login',headers})).statusCode,200);
  assert.equal((await settle()).job?.state,'completed');
  const selection={documents:['https://fixture.feishu.cn/docx/GeneratedDoc123'],calendarIds:[],pastDays:30,futureDays:90,timeZone:'Asia/Shanghai',autoSync:false};
  assert.equal((await app.inject({method:'PUT',url:'/api/connectors/lark/selection',headers,payload:selection})).statusCode,200);
  const source=(await sources.listSources()).find(value=>value.kind==='lark-docs')!;
  await app.inject({method:'POST',url:'/api/connectors/lark/sync',headers});
  await fetchEntered(1);
  await app.inject({method:'POST',url:'/api/connectors/lark/cancel',headers});
  assert.equal((await settle()).job?.state,'cancelled');
  assert.equal(aborts,1,'cancel must close the gated CLI child');
  assert.equal((await sources.listItems({sourceId:source.id})).items.length,0,'a CLI result arriving after cancel must not commit');
  await app.inject({method:'POST',url:'/api/connectors/lark/sync',headers});
  await fetchEntered(2);
  await connectors.stop('lark');
  assert.equal(aborts,2,'stopping the instance must close the gated CLI child');
  assert.equal((await sources.listItems({sourceId:source.id})).items.length,0,'a CLI result arriving after stop must not commit');
  assert.equal((await app.inject({method:'GET',url:'/api/connectors/lark',headers})).statusCode,404);
  gated=false;
  await connectors.restart('lark');
  await app.inject({method:'POST',url:'/api/connectors/lark/sync',headers});
  const synced=await settle();
  assert.equal(synced.job?.state,'completed');assert.equal(synced.job?.result?.imported,1);
  const item=(await sources.getItem(source.id,'GeneratedDoc123'))!;
  assert.equal(item.text,'Generated late body');assert.equal(fetches,3);
  await app.inject({method:'POST',url:'/api/connectors/lark/sync',headers});
  assert.equal((await settle()).job?.result?.duplicates,1);
  assert.equal((await sources.getItem(source.id,'GeneratedDoc123'))!.revision,item.revision,'an unchanged provider revision must not move the material revision');
  assert.equal((await sources.history(source.id,'GeneratedDoc123')).length,1,'the replayed fetch dedupes instead of archiving twice');
});

test('Google real provider timestamps remain distinct from observation and metadata-only changes create revisions',async t=>{
  const {sources,store}=await fixture(t),event={...googleEvent('metadata-event','Synthetic calendar record'),created:'2025-01-01T01:00:00Z',updated:'2026-09-01T02:00:00Z'},first=googleItem(event,calendar);
  await sources.upsert('allowed',first);const original=(await sources.getItem('allowed',event.id))!;
  assert.deepEqual(original.metadata,{version:1,provider:{createdAt:event.created,updatedAt:event.updated}});
  assert.equal(original.modifiedAt,event.updated);assert.notEqual(original.observedAt,event.updated);assert.notEqual(original.calendar!.start,original.observedAt);
  const next=googleItem({...event,created:'2025-01-02T01:00:00Z'},calendar,original);assert.notEqual(next.revision,first.revision);await sources.upsert('allowed',next);
  assert.equal((await sources.history('allowed',event.id)).length,2);assert.deepEqual((await store.historicalEvidence([original.captureId]))[0].provenance!.metadata,original.metadata);
  const prior=(await sources.getItem('allowed',event.id))!,cancel=googleItem({id:event.id,status:'cancelled'},calendar,prior);await sources.upsert('allowed',cancel);
  assert.deepEqual(cancel.metadata,prior.metadata);assert.equal(cancel.modifiedAt,prior.modifiedAt);assert.equal(cancel.calendar!.status,'cancelled');assert.equal(cancel.text,'');
  const unknown=googleItem(googleEvent('unknown-timestamps','Synthetic unknown'),calendar);assert.equal(unknown.metadata,undefined);assert.equal(unknown.modifiedAt,undefined);
  const reference=googleItem(event,calendar,undefined,true);assert.equal(reference.text,'');assert.deepEqual(reference.metadata,first.metadata);
});

test('MCP context pages every published memory under a small serialized budget',async t=>{
 const {ctx,store,sources}=await fixture(t),app=Fastify(),connector=registerMcp(app,mcpContext(ctx));t.after(async()=>{await connector.close();await app.close();});
 const expected=new Set<string>();
 for(let i=0;i<7;i++){
   const original=await sources.upsert('allowed',{...item('Generated memory evidence '+i),externalId:'memory-page-'+i});const id=randomUUID(),at=new Date().toISOString();expected.add(id);
   await seedMemory(store,id,[original.id],at,{title:'Generated memory '+i,statement:'Generated memory prose '.repeat(30),uncertainty:'Fixture only'});
 }
 const seen:string[]=[];let cursor:string|undefined;
 for(let pageNumber=0;pageNumber<30;pageNumber++){
  const response=await app.inject({method:'POST',url:'/mcp',headers:{authorization:`Bearer ${readToken}`,'content-type':'application/json',accept:'application/json, text/event-stream'},payload:{jsonrpc:'2.0',id:pageNumber+1,method:'tools/call',params:{name:'mote_context',arguments:{maxCharacters:1000,limit:20,...(cursor?{cursor}:{})}}}});
  const result=response.json().result;assert.ok(!result.isError,JSON.stringify(result));const page=jsonResult(result);assert.ok(JSON.stringify(page).length<=1000);seen.push(...page.stableMemories.map((row:{id:string})=>row.id));if(!page.nextCursor){cursor=undefined;break;}assert.notEqual(page.nextCursor,cursor);cursor=page.nextCursor;
 }
 assert.equal(cursor,undefined);assert.equal(seen.length,expected.size);assert.deepEqual(new Set(seen),expected);
});


test('connector initialization retains its cause and aggregates every failed cleanup',async t=>{
 const {ctx}=await fixture(t),app=Fastify(),events:string[]=[];
 const failure=Error('Generated init failure'),first=Error('Generated first close failure'),second=Error('Generated second close failure');
 const host=connectorRegistryHost(app,ctx,[
  {apiVersion:1,id:'generated-first',sourceKinds:['custom'],create:()=>({close:()=>{events.push('first');throw first;}})},
  {apiVersion:1,id:'generated-second',sourceKinds:['custom'],create:()=>({init:async()=>{throw failure;},close:()=>{events.push('second');throw second;}})},
 ]);
 t.after(async()=>{await host.close().catch(()=>{});await app.close();});
 await assert.rejects(host.registry.start(),(error:unknown)=>{assert.ok(error instanceof AggregateError);assert.equal(error.cause,failure);assert.equal(error.errors[0],failure);assert.ok(error.errors[1] instanceof AggregateError);assert.deepEqual(error.errors[1].errors,[second,first]);return true;});
 assert.deepEqual(events,['second','first']);await assert.rejects(host.registry.close(),AggregateError);assert.deepEqual(events,['second','first']);
});

test('concurrent connector closes await the same in-progress transport shutdown',async t=>{
 const {ctx}=await fixture(t),app=Fastify();let release!:()=>void,closed=0;
 const held=new Promise<void>(resolve=>release=resolve);
 const host=connectorRegistryHost(app,ctx,[{apiVersion:1,id:'generated-held',sourceKinds:['custom'],create:()=>({close:async()=>{closed++;await held;}})}]);
 t.after(async()=>{release();await host.close();await app.close();});
 await host.registry.start();
 const closing=host.registry.close();assert.equal(host.registry.close(),closing);let settled=false;void closing.then(()=>settled=true);
 await new Promise<void>(resolve=>setImmediate(resolve));assert.equal(settled,false);assert.equal(closed,1);
 release();await closing;assert.equal(closed,1);
});


test('calendar adapter receives working source capabilities without an owner token, database access or unrelated services',async t=>{
 const {ctx,sources}=await fixture(t),projected=googleCalendarContext(ctx);
 assert.equal(Reflect.has(projected,'store'),false);assert.equal(Reflect.has(projected.configuration,'token'),false);assert.equal(Reflect.has(projected.configuration,'mcpReadToken'),false);assert.equal(Reflect.has(projected.sources,'store'),false);assert.equal(Reflect.has(projected.sources,'capabilities'),false);
 await projected.sources.register({id:'generated-calendar-projection',name:'Generated calendar capability',kind:'google-calendar',deviceId:'generated-calendar',platform:'import',retention:'snapshot'});
 await projected.sources.upsert('generated-calendar-projection',googleItem(googleEvent('generated-event','Generated calendar projection fixture'),calendar));
 assert.equal((await projected.sources.getItem('generated-calendar-projection','generated-event'))?.text,'Generated calendar projection fixture');
 await projected.sources.update('generated-calendar-projection',{enabled:false});assert.equal((await sources.getSource('generated-calendar-projection')).enabled,false);
 const connector=new GoogleCalendarConnector(projected);await connector.init();await connector.close();
});

test('MCP projection separates read tools and scoped writes without global Store, owner token or unrelated connector settings',async t=>{
 const {ctx,sources}=await fixture(t),local=mcpContext(ctx),remote=remoteMcpContext(ctx);
 for(const object of [local,local.read,local.read.reader,local.read.sources,local.read.context,local.read.activity,local.write,remote,remote.sources,remote.manifests]){
  assert.equal('store' in object,false);assert.equal('db' in object,false);assert.equal('config' in object,false);assert.equal('token' in object,false);assert.equal('capabilities' in object,false);
 }
 assert.equal('upsert' in local.read.sources,false);assert.equal('putItem' in local.read,false);assert.equal('reader' in local.write,false);
 assert.deepEqual(Object.keys(local.configuration()).sort(),['mcpEnabled','mcpReadToken','mcpWriteEnabled','mcpWriteSourceIds','mcpWriteToken']);
 assert.equal(JSON.stringify(local.configuration()).includes(owner),false);assert.equal(JSON.stringify(local.configuration()).includes('synthetic-secret'),false);
 const record=await sources.upsert('allowed',item('Generated projected MCP evidence'));
 const records=await local.read.queryReader(()=>undefined).evidence({ids:[record.id]});
 assert.deepEqual(records.map(value=>value.id),[record.id]);assert.equal(records[0].ocrText,'Generated projected MCP evidence');
 ctx.config.connectors!.mcpEnabled=false;assert.equal(local.configuration().mcpEnabled,false,'selected configuration remains live for transport admission');
 assert.equal((await remote.sources.getItem('allowed','synthetic-item'))?.captureId,record.id);
});

test('mote_sources budgets the complete directory page and resumes by source ID after deletion or loss of access',async t=>{
  const {ctx,sources}=await fixture(t),context=mcpContext(ctx),app=Fastify();
  const template=(await sources.listSources())[0];
  const all=Array.from({length:90},(_,i)=>({...template,id:'fixture:'+String(i).padStart(3,'0'),name:'多语言😀'.repeat(35)+i}));
  let visible=all.slice().reverse();
  context.read.sources.listSources=async()=>visible;
  const connector=registerMcp(app,context);t.after(async()=>{await connector.close();await app.close();});
  const call=async(args:Record<string,unknown>,token=readToken)=>{
    const response=await app.inject({method:'POST',url:'/mcp',headers:{authorization:'Bearer '+token,accept:'application/json, text/event-stream'},
      payload:{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'mote_sources',arguments:args}}});
    if(token!==readToken){assert.equal(response.statusCode,401);return;}
    assert.equal(response.statusCode,200,response.body);
    const {result}=response.json(),text=result.content[0].text;
    assert.ok(text.length<=24000&&Buffer.byteLength(text)<=96000);
    if(!result.isError)assert.deepEqual(result.structuredContent,JSON.parse(text));
    return JSON.parse(text);
  };
  const first=await call({});
  assert.ok(first.items.length>0&&first.items.length<all.length&&first.nextCursor);
  assert.deepEqual(first.items,all.slice(0,first.items.length));
  const page=await call({view:'sources',limit:8});assert.deepEqual(page.items,all.slice(0,8));assert.ok(page.nextCursor);
  const seen=page.items.slice();
  visible=visible.filter(source=>source.id!==all[7].id&&source.id!==all[10].id);
  await call({cursor:page.nextCursor},'revoked-generated-token');
  let cursor=page.nextCursor;
  for(let i=0;cursor&&i<all.length;i++){
    const next=await call({cursor,limit:8});
    assert.ok(next.items.length>0&&next.items.length<=8);assert.notEqual(next.nextCursor,cursor);
    seen.push(...next.items);cursor=next.nextCursor;
  }
  assert.equal(cursor,null);
  assert.deepEqual(seen,all.filter(item=>item.id!==all[10].id));
  assert.equal((await call({cursor:'not-a-directory-cursor'})).error,'invalid_sources_cursor');
  assert.equal((await call({sourceId:all[0].id,limit:1})).error,'invalid_sources_filter');
  visible=[{...all[0],name:'超'.repeat(24000)}];
  assert.equal((await call({limit:1})).error,'source_entry_too_large');
  visible=[];assert.deepEqual(await call({cursor:page.nextCursor}),{items:[],nextCursor:null});
});

test('Google rejects late pages and empty cursors after pause and resume',async t=>{
  const {ctx,sources}=await fixture(t);
  let interrupt=true,empty=false;
  const tokens:(string|null)[]=[];
  const {connector,authorize}=googleFixture(ctx,async url=>{
    if(url.pathname.endsWith('/calendarList'))return Response.json({items:[calendar]});
    tokens.push(url.searchParams.get('syncToken'));
    if(interrupt){
      const source=(await sources.listSources()).find(s=>s.kind==='google-calendar')!;
      await sources.update(source.id,{enabled:false});await sources.update(source.id,{enabled:true});
      await sources.reportStatus(source.id,{state:'idle',code:'fresh'});
    }
    return Response.json({items:empty?[]:[googleEvent('generated','Generated')],nextSyncToken:interrupt?'old':'good'});
  });
  await connector.init();t.after(()=>connector.close());await authorize();await connector.select({calendarIds:[calendar.id]});
  await assert.rejects(connector.sync());
  const source=(await sources.listSources()).find(s=>s.kind==='google-calendar')!;
  assert.equal(source.status?.code,'fresh');assert.equal(await sources.getItem(source.id,'generated'),undefined);
  interrupt=false;assert.equal((await connector.sync()).imported,1);
  empty=true;interrupt=true;await assert.rejects(connector.sync());
  interrupt=false;await connector.sync();assert.deepEqual(tokens,[null,null,'good','good']);
});

test('Google never retries a stale 410 under a changed scope or overwrites fresh status',async t=>{
  const {ctx,sources}=await fixture(t);
  let stale=false;
  const tokens:(string|null)[]=[];
  const {connector,authorize}=googleFixture(ctx,async url=>{
    if(url.pathname.endsWith('/calendarList'))return Response.json({items:[calendar]});
    tokens.push(url.searchParams.get('syncToken'));
    if(stale){
      stale=false;
      const source=(await sources.listSources()).find(s=>s.kind==='google-calendar')!;
      await sources.resetCoverage(source.id);
      await sources.reportStatus(source.id,{state:'idle',code:'new_scope'});
      return new Response('',{status:410});
    }
    return Response.json({items:[],nextSyncToken:'confirmed'});
  });
  await connector.init();t.after(()=>connector.close());await authorize();await connector.select({calendarIds:[calendar.id]});
  await connector.sync();stale=true;await assert.rejects(connector.sync());
  assert.deepEqual(tokens,[null,'confirmed']);
  assert.equal((await sources.listSources()).find(s=>s.kind==='google-calendar')?.status?.code,'new_scope');
  await connector.sync();
  assert.deepEqual(tokens,[null,'confirmed','confirmed']);
});

test('Google rejects late pages and empty cursors after retention changes back',async t=>{
  const {ctx,sources}=await fixture(t);
  let interrupt=true,empty=false;
  const tokens:(string|null)[]=[];
  const {connector,authorize}=googleFixture(ctx,async url=>{
    if(url.pathname.endsWith('/calendarList'))return Response.json({items:[calendar]});
    tokens.push(url.searchParams.get('syncToken'));
    if(interrupt){
      const source=(await sources.listSources()).find(s=>s.kind==='google-calendar')!;
      await sources.update(source.id,{retention:'reference'});await sources.update(source.id,{retention:source.retention});
      await sources.reportStatus(source.id,{state:'idle',code:'fresh'});
    }
    return Response.json({items:empty?[]:[googleEvent('generated','Generated')],nextSyncToken:interrupt?'old':'good'});
  });
  await connector.init();t.after(()=>connector.close());await authorize();await connector.select({calendarIds:[calendar.id]});
  await assert.rejects(connector.sync());
  const source=(await sources.listSources()).find(s=>s.kind==='google-calendar')!;
  assert.equal(source.status?.code,'fresh');assert.equal(await sources.getItem(source.id,'generated'),undefined);
  interrupt=false;assert.equal((await connector.sync()).imported,1);
  empty=true;interrupt=true;await assert.rejects(connector.sync());
  interrupt=false;await connector.sync();assert.deepEqual(tokens,[null,null,'good','good']);
});
