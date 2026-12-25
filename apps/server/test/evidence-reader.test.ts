import {insertMemoryRow} from '../src/memory-storage-schema.js';
import {setFixtureModelProcessing,withFixtureOwnerModelWork} from './fixtures/model-authorization.js';
import {memorySchema} from '../src/memory-schema.js';
import {memoryEvidenceFingerprint} from '../src/memory.js';
import {readAgentCredential} from './login-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type {ContextReader} from '@mote/agent';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {parseEvidenceRef} from '../src/evidence-reader.js';
import type {EvidenceStore} from '../src/evidence-store.js';
const token='generated-context-owner-token-123456789',readToken='generated-context-mcp-token-123456789';
const headers={authorization:`Bearer ${token}`};

async function fixture(t:any,embedding={model:'',baseUrl:'',apiKey:''}){
 const dir=mkdtempSync(join(tmpdir(),'mote-shared-reader-'));let agentReader!:ContextReader;
 const config:ConfigurationPlatformOptions={path:(dir)+'/mote.yaml',privateCredential:{token:token,tokenPath:'fixture-only'},initialDocument:{version:1,revision:0,storage:{dataDir:dir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'fixture-model',baseUrl:'https://synthetic.invalid',apiKey:'synthetic-key',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding},connectors:{directory:join(dir,'connectors'),mcpEnabled:true,mcpReadToken:readToken}}};
 const node=await buildApp(config,{createModelAgent:async(_settings,reader)=>{agentReader=reader;return {configured:true,query:async()=>({answer:'fixture',citations:[],trace:[],runId:randomUUID()}),close:async()=>{}};}});
 const client=new Client({name:'generated-reader-test',version:'1.0'});
 // Register cleanup before transport setup: a failed MCP handshake must not
 // leave a listening fixture behind and keep the whole test process alive.
 t.after(async()=>{try{await client.close();}finally{try{await node.app.close();}finally{rmSync(dir,{recursive:true,force:true});}}});
 await node.app.listen({host:'127.0.0.1',port:0});
 await client.connect(new StreamableHTTPClientTransport(new URL('/mcp',node.app.listeningOrigin),{requestInit:{headers:{authorization:`Bearer ${readToken}`}}}));
 const call=async(name:string,args:Record<string,unknown>)=>{const result=await client.callTool({name,arguments:args});assert.ok(!result.isError,JSON.stringify(result));return result.structuredContent??JSON.parse((result.content as any[])[0].text);};
 // Direct adapter calls represent one explicit owner read; HTTP/MCP retain their own guards.
 return {...node,agentReader,call,client,ownerRead:<T>(task:()=>Promise<T>)=>withFixtureOwnerModelWork(node,task)};
}


/** Complete generated storage fixture; the reader still enforces its original-evidence policy. */
async function seedMemory(store:EvidenceStore,id:string,evidenceIds:string[],createdAt:string,details:{title:string;statement:string;uncertainty:string}){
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

test('direct Agent expansion preserves the source protocol through bounded evidence projection',async t=>{
 const {app,agentReader,ownerRead}=await fixture(t),id=randomUUID(),text='Generated note: media notification screen are quoted words, not the source protocol.';
 const response=await app.inject({method:'POST',url:'/api/notes',headers:{...headers,'x-mote-ingress-version':'2'},payload:{client:'web',id,deviceId:'generated-notes',deviceName:'Generated',platform:'import',capturedAt:'2026-09-20T00:00:00Z',text}});
 assert.equal(response.statusCode,201,response.body);
 const expanded=(await ownerRead(()=>agentReader.evidence({ids:[id]})))[0];
 assert.equal(expanded.sourceType,'note');assert.equal(expanded.ocrText,text);assert.equal(expanded.ref,'capture:'+id);
 const {startBridge}=await import('../../../packages/agent/dist/bridge.js');
 const bridge=await ownerRead(()=>startBridge(agentReader,{question:'Extract generated note',skill:'memory-extraction',evidenceIds:[id],evidenceRanges:[{id,offset:0,length:text.length}]},4));t.after(()=>bridge.close());
 assert.equal(bridge.seedEvidence[0].sourceType,'note');assert.equal(bridge.seedEvidence[0].ocrText,text);
 assert.deepEqual(await ownerRead(()=>agentReader.evidence({ids:[id],deviceId:'another-device'})),[]);
});

test('shared read grants agree across HTTP MCP and Agent while owner archive access retains unexposed and withdrawn originals',async t=>{
 const {app,store,sources,materialOrganizer,agentReader,call,ownerRead}=await fixture(t);
 materialOrganizer.tick=async()=>0;
 await sources.register({id:'generated-port-source',name:'Generated read-port source',kind:'custom',deviceId:'generated-device',platform:'import'});
 const item={externalId:'generated-port-item',revision:'1',observedAt:'2026-09-20T01:00:00.000Z',title:'Generated common original',text:'Generated common-grant body',kind:'message',layer:'original'};
 const original=await sources.upsert('generated-port-source',item),ref='capture:'+original.id;
 const owner=await app.inject({url:'/api/captures/'+original.id+'?deviceId=generated-device',headers});
 assert.equal(owner.statusCode,200,owner.body);
 const mcp=(await call('mote_read',{refs:[ref],view:'evidence',deviceId:'generated-device'}) as any).items,agent=await ownerRead(()=>agentReader.evidence({ids:[original.id],deviceId:'generated-device'}));
 assert.deepEqual(mcp.map((record:any)=>({id:record.id,text:record.text})),[{id:original.id,text:owner.json().ocrText}]);
 assert.deepEqual(agent.map(record=>({id:record.id,text:record.ocrText})),[{id:original.id,text:item.text}]);
 const contextRead=async(ref:string,deviceId?:string)=>{
  const response=await app.inject({method:'POST',url:'/api/context/read',headers,payload:{refs:[ref],...(deviceId?{deviceId}:{})}});
  assert.equal(response.statusCode,200,response.body);return response.json();
 };
 const commonContext=await contextRead(ref,'generated-device');
 assert.equal(commonContext.items[0].text,item.text);
 assert.deepEqual(await call('mote_read',{refs:[ref],deviceId:'generated-device'}),commonContext,
  'the composed owner ContextQuery and MCP query adapter agree on the common grant');
 assert.deepEqual((await contextRead(ref,'outside')).items,[]);
 assert.deepEqual((await call('mote_read',{refs:[ref],deviceId:'outside'})).items,[]);
 assert.equal((await app.inject({url:'/api/captures/'+original.id+'?deviceId=outside',headers})).statusCode,404);
 assert.deepEqual((await call('mote_read',{refs:[ref],view:'evidence',deviceId:'outside'}) as any).items,[]);
 assert.deepEqual(await ownerRead(()=>agentReader.evidence({ids:[original.id],deviceId:'outside'})),[]);

 const screen=randomUUID();
 await store.ingest({id:screen,deviceId:'generated-device',deviceName:'Generated device',platform:'macos',source:'screen',capturedAt:'2026-09-20T02:00:00.000Z',durationMs:1000,ocrText:'Generated undisclosed screen body'});
 const ownerScreen=await app.inject({url:'/api/captures/'+screen,headers});
 assert.equal(ownerScreen.statusCode,200,ownerScreen.body);assert.equal(ownerScreen.json().ocrText,'Generated undisclosed screen body');
 assert.equal((await contextRead('capture:'+screen)).items[0].text,ownerScreen.json().ocrText,
  'owner ContextQuery preserves its archive audience for an undisclosed raw original');
 assert.deepEqual((await call('mote_read',{refs:['capture:'+screen]})).items,[],
  'MCP cannot reuse the owner ContextQuery archive authority');
 assert.deepEqual((await call('mote_read',{refs:['capture:'+screen],view:'evidence'}) as any).items,[],'MCP has no trusted original-expansion grant for a known screen UUID');
 assert.deepEqual(await ownerRead(()=>agentReader.evidence({ids:[screen]})),[],'the internal Agent also needs its own current Material or segment expansion grant');

 // Historical Material membership must not continue authorizing a removed raw screenshot UUID.
 const {materialId}=await import('../src/materials.js');
 const matId=materialId('generated-port-source','screen-history');
 const firstRev=await store.db.get("SELECT 1 FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname='material_heads'")
  ? (await import('../src/materials.js')).MaterialStore
  : undefined;
 if(firstRev){
  const mats=new firstRev(store);
  const rev1=await mats.publish({id:matId,kind:'mote.message',schemaVersion:1,title:'Screen rev 1',origin:{sourceId:'generated-port-source',externalId:'screen-history'},members:[{id:screen,kind:'capture',ref:'capture:'+screen}],blocks:[{id:'b1',kind:'text',format:'plain',text:'Generated undisclosed screen body',memberIds:[screen]}],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}});
  assert.equal((await ownerRead(()=>agentReader.evidence({ids:[screen]}))).length,1,'current Material revision grants internal Agent screen expansion');
  assert.deepEqual((await call('mote_read',{refs:['capture:'+screen],view:'evidence'}) as any).items,[],'external MCP never expands raw screenshot UUIDs');
  await mats.publish({id:matId,kind:'mote.message',schemaVersion:1,title:'Screen rev 2',origin:{sourceId:'generated-port-source',externalId:'screen-history'},members:[{id:original.id,kind:'capture',ref:ref}],blocks:[{id:'b2',kind:'text',format:'plain',text:item.text,memberIds:[original.id]}],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}},{expectedRevision:rev1.revision});
  assert.deepEqual((await call('mote_read',{refs:['capture:'+screen],view:'evidence'}) as any).items,[],'removing screenshot from newer Material revision keeps external MCP expansion denied');
  assert.deepEqual(await ownerRead(()=>agentReader.evidence({ids:[screen]})),[],'Agent also cannot expand removed historical screenshot UUID');
 }

 await sources.upsert('generated-port-source',{...item,revision:'2',observedAt:'2026-09-20T03:00:00.000Z',text:'',deleted:true});
 const retained=await app.inject({url:'/api/captures/'+original.id,headers});
 assert.equal(retained.statusCode,200,retained.body);assert.equal(retained.json().ocrText,item.text,'owner history retains the exact immutable original');
 assert.equal((await contextRead(ref)).items[0].text,item.text,'owner ContextQuery retains the immutable archived original');
 assert.deepEqual((await contextRead(ref,'outside')).items,[],'owner archive reads retain the requested device scope');
 assert.deepEqual((await call('mote_read',{refs:[ref]})).items,[],'MCP rechecks withdrawal after ContextQuery resolves the archived ref');
 assert.deepEqual((await call('mote_read',{refs:[ref],view:'evidence'}) as any).items,[],'a source tombstone revokes external model disclosure');
 assert.deepEqual(await ownerRead(()=>agentReader.evidence({ids:[original.id]})),[],'a source tombstone also revokes internal model disclosure');
});

test('source catalog route pages current file entries through the catalog-only read capability',async t=>{
 const {app,sources}=await fixture(t),sourceId='generated-catalog-source';
 await sources.register({id:sourceId,name:'Generated catalog source',kind:'custom',deviceId:'catalog-device',platform:'import'});
 const items=Array.from({length:3},(_,index)=>({externalId:'file-'+index,revision:'1',observedAt:'2026-09-20T00:00:00.000Z',
  title:'Generated file '+index,text:'Generated catalog text '+index,kind:'file',layer:'snapshot',uri:`nas://generated/docs/${index}.txt`}));
 const receipts=await sources.upsertBatch(sourceId,items);
 const url='/api/sources/'+sourceId+'/catalog';
 assert.equal((await app.inject({url})).statusCode,401);
 const directories=await app.inject({url,headers});assert.equal(directories.statusCode,200,directories.body);
 assert.equal(directories.json().directories[0].files,3);
 const parent=directories.json().directories[0].parent,seen:Array<{id:string;evidenceId:string}>=[];let cursor:string|null=null;
 do{
  const response:import('fastify').LightMyRequestResponse=await app.inject({url:url+'?'+new URLSearchParams({parent,limit:'1',...(cursor?{cursor}:{})}),headers});
  assert.equal(response.statusCode,200,response.body);const page=response.json();seen.push(...page.items);cursor=page.nextCursor;
 }while(cursor);
 assert.deepEqual(seen.map(item=>item.id),items.map(item=>item.externalId));
 assert.deepEqual(seen.map(item=>item.evidenceId),receipts.receipts.map(item=>item.id));
 await sources.upsert(sourceId,{...items[0],revision:'2',observedAt:'2026-09-20T01:00:00.000Z',deleted:true,text:''});
 const current=await app.inject({url:url+'?'+new URLSearchParams({parent}),headers});
 assert.equal(current.statusCode,200,current.body);assert.deepEqual(current.json().items.map((item:{id:string})=>item.id),['file-1','file-2']);
 assert.equal((await app.inject({url:'/api/sources/generated-missing/catalog',headers})).statusCode,404);
});

test('Web, MCP and Agent share ranked refs and scoped expansions across 400 generated days',async t=>{
 const {app,store,sources,materialOrganizer,agentReader,call,client,ownerRead}=await fixture(t);
 // This test pages raw source items. Keep the timer from replacing that corpus
 // with Material cards between cursor requests under a busy parallel suite.
 materialOrganizer.tick=async()=>0;
 for(const device of ['a','b'])await sources.register({id:`source-${device}`,name:`Generated ${device}`,kind:'custom',deviceId:device,platform:'import'});
 const batches=new Map<string,any[]>([['source-a',[]],['source-b',[]]]);
 for(let i=0;i<400;i++){
  const input={externalId:`item-${i}`,revision:'1',observedAt:new Date(Date.UTC(2024,0,1+i)).toISOString(),title:`Generated ${i}`,text:`SHARED_READER_ANCHOR ${i}`,kind:'message',layer:'original'};
  const source=`source-${i%2?'a':'b'}`;
  // Exercise both one-at-a-time and batch source writes without personal data.
  if(i<200)await sources.upsert(source,input);else batches.get(source)!.push(input);
 }
 for(const [source,items] of batches)await sources.upsertBatch(source,items);
 const scope={deviceId:'a',after:'2024-06-01T00:00:00.000Z',before:'2024-12-01T00:00:00.000Z',query:'SHARED_READER_ANCHOR',limit:20};
 const web=await app.inject({url:'/api/context/retrieve?'+new URLSearchParams(Object.entries(scope).map(([k,v])=>[k,String(v)])),headers});assert.equal(web.statusCode,200,web.body);
 const mcp:any=await call('mote_search',{...scope,mode:'retrieve'}),agent=await ownerRead(()=>agentReader.search(scope));
 assert.deepEqual(web.json().items.map((r:any)=>r.id),agent.map(r=>r.id));assert.deepEqual(mcp.items,web.json().items);
 assert.equal(agent.length,20);
 for(const mode of ['browse','search','retrieve'] as const){
  const query=mode==='browse'?undefined:'SHARED_READER_ANCHOR';
  const found:string[]=[];let cursor:string|null=null,firstCursor:string|null=null;
  for(let pageNumber=0;pageNumber<100;pageNumber++){
   const page:any=await call('mote_search',{mode,...(query?{query}:{}),limit:17,...(cursor?{cursor}:{})});
   found.push(...page.items.map((item:any)=>item.id));
   if(pageNumber===0)firstCursor=page.nextCursor;
   cursor=page.nextCursor;
   if(!cursor)break;
   assert.ok(pageNumber<99,`${mode} pagination did not terminate`);
  }
  assert.equal(found.length,400,`${mode} lost query-visible records`);
  assert.equal(new Set(found).size,400,`${mode} duplicated a record across pages`);
  assert.ok(firstCursor,`${mode} must return a continuation cursor`);
  const denied=await client.callTool({name:'mote_search',arguments:{mode,...(query?{query}:{}),limit:17,cursor:firstCursor,deviceId:'other-device'}});
  assert.equal(denied.isError,true,`${mode} cursor must bind the query scope`);
  if(mode==='search'){
   const modeDenied=await client.callTool({name:'mote_search',arguments:{mode:'browse',query,limit:17,cursor:firstCursor}});
   assert.equal(modeDenied.isError,true,'a search cursor cannot be replayed as a browse cursor');
   const normalized:any=await call('mote_search',{mode,query:'  SHARED_READER_ANCHOR  ',limit:17,cursor:firstCursor});
   assert.ok(normalized.items.length,'query whitespace normalization must preserve the cursor');
  }
 }
 const budgeted:string[]=[];let budgetCursor:string|null=null;
 for(let pageNumber=0;pageNumber<40;pageNumber++){
  const page:any=await call('mote_search',{query:'SHARED_READER_ANCHOR',limit:100,...(budgetCursor?{cursor:budgetCursor}:{})});
  budgeted.push(...page.items.map((item:any)=>item.id));budgetCursor=page.nextCursor;
  if(!budgetCursor)break;
 }
 assert.equal(budgeted.length,400,'response-budget page shrinking must preserve every record');
 assert.equal(new Set(budgeted).size,400);
 const refs=web.json().items.slice(0,5).map((r:any)=>r.ref);
 const readScope={deviceId:'a',after:scope.after,before:scope.before};
 const webRead=(await app.inject({method:'POST',url:'/api/context/read',headers,payload:{refs,...readScope}})).json();
 assert.deepEqual(await call('mote_read',{refs,...readScope}),webRead);
 assert.deepEqual((await ownerRead(()=>agentReader.evidence({ids:refs.map((ref:string)=>parseEvidenceRef(ref)!.id),...readScope}))).map(r=>r.id).sort(),webRead.items.map((r:any)=>r.id).sort());
 const denied:any=await call('mote_read',{refs,deviceId:'b'});assert.equal(denied.items.length,0);assert.deepEqual(denied.missingRefs,refs);
 // A shared service never retains the previous request's filter.
 assert.equal((await call('mote_read',{refs}) as any).items.length,5);
 const navigation=(await call('mote_search',{...scope,mode:'browse',query:undefined}) as any).items[0];
 const webNavigation=(await app.inject({method:'POST',url:'/api/context/read',headers,payload:{refs:[navigation.ref],...readScope}})).json();
 assert.equal(webNavigation.items[0].kind,'message');
 assert.deepEqual(await call('mote_read',{refs:[navigation.ref],...readScope}),webNavigation);
 assert.equal((await call('mote_read',{refs:[navigation.ref],deviceId:'b'}) as any).items.length,0);
 const id=webRead.items[0].id;await store.delete(id);
 assert.equal((await call('mote_read',{refs:[`capture:${id}`]}) as any).items.length,0);
 assert.equal((await ownerRead(()=>agentReader.evidence({ids:[id]}))).length,0);
 assert.equal((await app.inject({method:'POST',url:'/api/context/read',headers,payload:{refs:[`capture:${id}`]}})).json().items.length,0);
});

test('context routes require owner access and immutable references never silently resolve the head',async t=>{
 const {app,sources,call,connections}=await fixture(t);
 await sources.register({id:'versions',name:'Generated versions',kind:'custom',deviceId:'generated',platform:'import'});
 const input={externalId:'item',revision:'1',observedAt:'2024-01-01T00:00:00.000Z',title:'Generated',text:'Original immutable version',kind:'message',layer:'original'};
 await sources.upsert('versions',input);const old=(await sources.getItem('versions','item'))!.captureId;
 await sources.upsert('versions',{...input,revision:'2',text:'New version'});const current=(await sources.getItem('versions','item'))!.captureId;
 assert.notEqual(old,current);
 // Direct context is current-only. Explicit source history resolves the
 // exact retained reference without ever substituting the live revision.
 assert.deepEqual(await call('mote_read',{refs:[`capture:${old}`]}),{items:[],missingRefs:[`capture:${old}`],truncated:false});
 const versions=(await call('mote_sources',{view:'history',sourceId:'versions',externalId:'item'}) as any).items;
 assert.equal(versions.length,2);
 const original=versions.find((row:{captureId:string})=>row.captureId===old);
 assert.equal(original.text,input.text);assert.equal(original.current,false);assert.equal(original.revision,input.revision);
 assert.equal((await call('mote_read',{refs:[`capture:${current}`]}) as any).items[0].text,'New version');
 assert.equal((await app.inject({url:'/api/context/search'})).statusCode,401);
 const invitation=(await app.inject({method:'POST',url:'/api/connections/invitations',headers,payload:{serverUrl:'https://synthetic.invalid',label:'fixture'}})).json();
 const credential=(await app.inject({method:'POST',url:'/api/connections/redeem',payload:{code:invitation.invitation.code,deviceId:'fixture',deviceName:'fixture',platform:'android'}})).json();
 const restricted=await readAgentCredential(connections);
 const collector={authorization:`Bearer ${restricted.token}`};
 for(const url of ['/api/operations','/api/operations/changes','/api/operations/file%3Afixture']){assert.equal((await app.inject({url})).statusCode,401);assert.equal((await app.inject({url,headers:collector})).statusCode,403);}
 for(const url of ['/api/operations?limit=101','/api/operations?cursor=-1','/api/operations?state=unknown','/api/operations/changes?since=9007199254740992'])assert.equal((await app.inject({url,headers})).statusCode,400,url);
 for(const path of ['search','browse','bundle','retrieve'])assert.equal((await app.inject({url:'/api/context/'+path,headers:collector})).statusCode,403,path);
 assert.equal((await app.inject({method:'POST',url:'/api/context/read',headers:collector,payload:{refs:[old]}})).statusCode,403);
 for(const ref of ['session:'+old,'collection:'+old,'capture:memory:'+old,'../'+old])assert.equal(parseEvidenceRef(ref),undefined);
 assert.deepEqual(parseEvidenceRef('capture:'+old),{kind:'capture',id:old});
});

test('typed Memory refs cannot select a capture with the same UUID; adapters recheck all original scopes',async t=>{
 const {app,store,sources,agentReader,call,ownerRead}=await fixture(t);
 await sources.register({id:'typed',name:'Generated typed refs',kind:'custom',deviceId:'typed-device',platform:'import'});
 await sources.upsert('typed',{externalId:'original',revision:'1',observedAt:'2024-06-01T00:00:00.000Z',title:'Generated',text:'Memory support',kind:'message',layer:'original'});
 const evidence=(await sources.getItem('typed','original'))!.captureId,record=(await store.evidence([evidence]))[0],id=randomUUID(),createdAt='2024-06-02T00:00:00.000Z';
 await store.ingest({id,deviceId:record.deviceId,deviceName:'Generated device',platform:'import',capturedAt:record.capturedAt,durationMs:0,source:record.source,appId:record.appId,appName:record.appName,privacy:record.privacy,ocrText:'Different capture in another namespace'});
 await seedMemory(store,id,[evidence],createdAt,{title:'Generated memory',statement:'Supported fixture',uncertainty:'fixture'});
 const ref=`MEMORY:${id.toUpperCase()}`;
 const web=(await app.inject({method:'POST',url:'/api/context/read',headers,payload:{refs:[ref]}})).json();
 assert.equal(web.items[0].kind,'memory');assert.equal(web.items[0].ref,`memory:${id}`);assert.match(web.items[0].text,/Supported fixture/);
 assert.deepEqual(await call('mote_read',{refs:[ref]}),web);
 assert.equal((await call('mote_memories',{id:ref}) as any).items[0].id,id);
 const memoryId=(item:unknown)=>{
  assert.ok(item&&typeof item==='object'&&'id' in item);
  assert.equal(item.id,id);
  return item.id;
 };
 memoryId((await ownerRead(()=>agentReader.memories!({id}))).items[0]);
 const listed=await ownerRead(()=>agentReader.memories!({sourceId:'typed'})),listedId=memoryId(listed.items[0]);
 const detail=await ownerRead(()=>agentReader.memories!({id:listedId,includeEvidence:true,sourceId:'typed'}));
 memoryId(detail.items[0]);assert.equal(detail.sourceSpans!.length,1);
 assert.equal(detail.sourceSpans![0].record.id,evidence);assert.equal(detail.sourceSpans![0].record.ocrText,record.ocrText);
 assert.deepEqual(detail.sourceCoverage,{references:1,delivered:1,partial:false});
 for(const suffix of ['', '/text','/evidence']){
  const url=`/api/memories/${id}${suffix}`;
  assert.equal((await app.inject({url,headers})).statusCode,200);
  assert.equal((await app.inject({url:url+'?appId=outside',headers})).statusCode,404);
 }
 assert.equal((await app.inject({url:'/api/memories?appId=outside',headers})).json().items.length,0);
 const captureRef=`CAPTURE:${id.toUpperCase()}`;
 assert.equal((await call('mote_read',{refs:[captureRef],view:'evidence'}) as any).items[0].text,'Different capture in another namespace');
 assert.equal((await ownerRead(()=>agentReader.evidence({ids:[id]})))[0].id,id);
 assert.equal((await app.inject({url:'/api/captures/'+id,headers})).json().id,id);
 assert.equal((await app.inject({url:'/api/captures/'+encodeURIComponent(ref),headers})).statusCode,400);
 assert.equal((await app.inject({url:'/api/captures/'+id+'?source=note',headers})).statusCode,404);
 await assert.rejects(ownerRead(()=>agentReader.evidence({ids:[ref]})),/uuid/,'internal capture adapter only accepts UUIDs');
 for(const invalid of ['opaque-memory-id',captureRef,ref])await assert.rejects(ownerRead(()=>agentReader.memories!({id:invalid,includeEvidence:true})),/uuid/,'internal Memory adapter rejects non-UUIDs');
 for(const scope of [{appId:'different-app'},{source:'note' as const},{deviceId:'other'},{before:'2024-01-01T00:00:00.000Z'}]){
  assert.equal((await call('mote_memories',{id:ref,...scope}) as any).items.length,0);
  assert.equal((await ownerRead(()=>agentReader.memories!({id,...scope}))).items.length,0);
  assert.equal((await call('mote_memories',scope) as any).items.length,0);
  assert.equal((await ownerRead(()=>agentReader.memories!(scope))).items.length,0);
  assert.equal((await call('mote_context',scope) as any).stableMemories.length,0);
 }
 assert.equal((await call('mote_memories',{id:ref,appId:record.appId}) as any).items.length,1);
 await store.delete(evidence);
 assert.equal((await call('mote_memories',{id:ref,appId:record.appId,includeStale:true,status:'stale'}) as any).items.length,0);
});

test('shared source item expansion preserves calendar planned-time overlap',async t=>{
 const {sources,agentReader,ownerRead}=await fixture(t);
 await sources.register({id:'calendar',name:'Generated calendar',kind:'local-calendar',deviceId:'calendar-device',platform:'import'});
 await sources.upsert('calendar',{externalId:'event',revision:'1',observedAt:'2024-01-01T00:00:00.000Z',title:'Generated future plan',text:'A plan only',kind:'calendar',layer:'snapshot',calendar:{start:'2026-11-01T00:00:00-04:00',end:'2026-11-02T00:00:00-05:00',allDay:true,timeZone:'America/New_York',status:'confirmed'}});
 const scope={after:'2026-11-01T23:00:00Z',before:'2026-11-02T01:00:00Z'};
 const result:any=await ownerRead(()=>agentReader.sourceItems!(scope));assert.equal(result.items.length,1);assert.equal(result.items[0].source,'calendar');
 assert.equal((await ownerRead(()=>agentReader.sourceItems!({...scope,deviceId:'other'})) as any).items.length,0);
 assert.equal((await ownerRead(()=>agentReader.sourceItems!({after:'2027-01-01T00:00:00Z'})) as any).items.length,0);
});

test('artifact refs pin revisions across Web/MCP/Agent and scope every transitive original',async t=>{
 const {app,store,sources,agentReader,call,ownerRead}=await fixture(t);
 for(const sourceId of ['artifact-a','artifact-b']){
  await sources.register({id:sourceId,name:'Generated derived scope',kind:'custom',deviceId:'artifact-device',platform:'import'});
  await sources.upsert(sourceId,{externalId:'item',revision:'1',observedAt:'2024-06-01T00:00:00.000Z',title:'Generated original',text:sourceId+' original',kind:'message',layer:'original'});
 }
 const a=(await sources.getItem('artifact-a','item'))!.captureId,b=(await sources.getItem('artifact-b','item'))!.captureId;
 await store.archive.aggregate(100);
 const parent=(await store.archive.page({})).items.find(item=>item?.members.includes(a))!;
 const child=await store.archive.save('generated-child','generated-group','revision:1',{kind:'episode',text:'Derived fixture, verify the original',metadata:{}},[],'generated','1','config',[],[{id:parent.id,revision:parent.revision}]);
 const page:any=await call('mote_segments',{id:child.id});assert.equal(page.items.length,1);
 const ref=page.items[0].ref;assert.match(ref,/^artifact:/);
 assert.ok(!JSON.stringify(page).includes(a),'MCP segment listings omit original capture identifiers');
 assert.equal((await call('mote_segments',{id:ref}) as any).items[0].id,child.id);
 assert.equal((await ownerRead(()=>agentReader.segments!({id:ref}))).items[0].id,child.id);assert.deepEqual((await ownerRead(()=>agentReader.segments!({id:ref}))).items[0].members,[a]);
 assert.equal((await app.inject({url:'/api/context/segments?'+new URLSearchParams({id:ref,sourceId:'artifact-b'}),headers})).json().items.length,0);
 const web=(await app.inject({method:'POST',url:'/api/context/read',headers,payload:{refs:[ref],sourceId:'artifact-a'}})).json();
 assert.equal(web.items[0].kind,'artifact');assert.equal(web.items[0].text,'Derived fixture, verify the original');assert.deepEqual(web.items[0].evidenceRefs,[`capture:${a}`]);
 const mcpRead:any=await call('mote_read',{refs:[ref],sourceId:'artifact-a'});
 assert.equal(mcpRead.items[0].text,web.items[0].text);assert.ok(!JSON.stringify(mcpRead).includes(a));
 for(const scope of [{sourceId:'artifact-b'},{deviceId:'other'},{after:'2025-01-01T00:00:00.000Z'},{appId:'other-app'}]){
  assert.equal((await call('mote_read',{refs:[ref],...scope}) as any).items.length,0);
  assert.equal((await call('mote_segments',{id:ref,...scope}) as any).items.length,0);
 }
 await store.archive.save(child.id,'generated-group','revision:2',{kind:'episode',text:'New derived version',metadata:{}},[],'generated','1','config',[],[{id:parent.id,revision:parent.revision}]);
 assert.equal((await call('mote_read',{refs:[ref]}) as any).items.length,0);
 assert.equal((await call('mote_segments',{id:ref}) as any).items.length,0);
 const current=(await call('mote_segments',{id:child.id}) as any).items[0].ref;assert.notEqual(current,ref);
 const mixed=await store.archive.save('generated-mixed','mixed','1',{kind:'episode',text:'Mixed derived fixture',metadata:{}},await Promise.all([a,b].map(async id=>({id,fingerprint:(await store.archive.fingerprint(id))!}))),'generated','1','config');
 const mixedRef=(await call('mote_segments',{id:mixed.id}) as any).items[0].ref;
 assert.equal((await call('mote_read',{refs:[mixedRef],sourceId:'artifact-a'}) as any).items.length,0);
 assert.equal((await call('mote_segments',{sourceId:'artifact-a'}) as any).items.some((item:any)=>item.id===mixed.id),false);
 assert.equal(((await ownerRead(()=>agentReader.catalog!({path:'/context/episodes',appId:'other-app'}))) as any).entries.length,0);
 await store.delete(a);
 assert.equal((await call('mote_read',{refs:[current,mixedRef]}) as any).items.length,0);
});

test('artifact listing and direct expansion use original authored time instead of later import time',async t=>{
 const {sources,store,agentReader,call,ownerRead}=await fixture(t);
 await sources.register({id:'authored',name:'Generated authored dates',kind:'custom',deviceId:'authored-device',platform:'import'});
 await sources.upsert('authored',{externalId:'old-note',revision:'1',observedAt:'2026-09-01T00:00:00.000Z',title:'Generated historical note',text:'Authored in 2024',kind:'message',layer:'original',document:{recordedAt:'2024-06-01T00:00:00.000Z'}});
 await store.archive.aggregate(100);
 const scope={after:'2024-01-01T00:00:00.000Z',before:'2025-01-01T00:00:00.000Z'};
 const page=await ownerRead(()=>agentReader.segments!(scope));assert.equal(page.items.length,1);assert.equal(page.items[0].firstAt,'2024-06-01T00:00:00.000Z');assert.equal(page.items[0].lastAt,'2024-06-01T00:00:00.000Z');
 assert.equal((await call('mote_read',{refs:[page.items[0].ref],...scope}) as any).items.length,1);
 assert.equal((await call('mote_segments',{id:page.items[0].ref,after:'2026-01-01T00:00:00.000Z'}) as any).items.length,0);
});

test('large artifact lineages expose bounded original refs with explicit coverage',async t=>{
 const {sources,store,agentReader,call,ownerRead}=await fixture(t);
 await sources.register({id:'bounded-lineage',name:'Generated bounded lineage',kind:'custom',deviceId:'lineage-device',platform:'import'});
 const input=Array.from({length:100},(_,i)=>({externalId:`item-${i}`,revision:'1',observedAt:new Date(Date.UTC(2024,0,1+i)).toISOString(),text:`Generated original ${i}`,kind:'message',layer:'original'}));
 for(const item of input.slice(0,50))await sources.upsert('bounded-lineage',item);
 await sources.upsertBatch('bounded-lineage',input.slice(50));
 const ids=await Promise.all(input.map(async item=>(await sources.getItem('bounded-lineage',item.externalId))!.captureId));
 const artifact=await store.archive.save('generated-large','generated-large','1',{kind:'episode',text:'Bounded generated derived view',metadata:{}},await Promise.all(ids.map(async id=>({id,fingerprint:(await store.archive.fingerprint(id))!}))),'generated','1','config');
 const detail=await ownerRead(()=>agentReader.segments!({id:artifact.id}));assert.equal(detail.items[0].members.length,30);assert.equal(detail.items[0].evidenceCount,100);assert.equal(detail.items[0].membersTruncated,true);
 const read:any=await call('mote_read',{refs:[detail.items[0].ref]});assert.equal(read.items[0].text,'Bounded generated derived view');assert.deepEqual(read.items[0].evidenceRefs,[]);
 assert.equal((await call('mote_read',{refs:[detail.items[0].ref],after:'2024-02-01T00:00:00.000Z'}) as any).items.length,0,'a partial date overlap never discloses the whole derived claim');
 await store.delete(ids.at(-1)!);
 assert.equal((await call('mote_read',{refs:[detail.items[0].ref]}) as any).items.length,0,'a dependency outside the preview still fences the whole claim');
});

test('direct owner retrieval authorizes only its query embedding and rechecks scope on cold and cached reads',async t=>{
 const embedding={model:'generated-embedding',baseUrl:'https://embedding.invalid/v1',apiKey:''};
 const f=await fixture(t,embedding),calls:string[]=[];
 t.mock.method(globalThis,'fetch',async(url:string,init:RequestInit)=>{
  assert.equal(url,embedding.baseUrl+'/embeddings');
  const body=JSON.parse(String(init.body));assert.equal(body.model,embedding.model);
  calls.push(body.input);
  if(body.input==='throttled')return new Response('{}',{status:429});
  if(body.input==='timeout')return new Promise<Response>((_,reject)=>init.signal!.addEventListener('abort',()=>reject(init.signal!.reason),{once:true}));
  return Response.json({data:[{embedding:[1,0,0]}]});
 });
 const id=randomUUID(),deviceId='embedding-scope',query='semantic-only';
 await f.store.ingest({id,deviceId,deviceName:'Generated',platform:'import',source:'note',capturedAt:new Date().toISOString(),durationMs:0,ocrText:'Generated original with separate vocabulary'});
 await f.indexer.tick();assert.equal(calls.length,1);assert.equal((await f.store.evidence([id]))[0].indexingStatus,'indexed');
 const path='/api/context/retrieve?'+new URLSearchParams({deviceId,query});
 const restricted=await readAgentCredential(f.connections);
 assert.equal((await f.app.inject({url:path})).statusCode,401);
 assert.equal((await f.app.inject({url:path,headers:{authorization:'Bearer '+restricted.token}})).statusCode,403);
 assert.equal((await f.app.inject({url:path+'&ownerQueryOperation=forged',headers})).statusCode,400);
 assert.deepEqual((await f.app.inject({url:path.replace('retrieve','search'),headers})).json().items,[]);
 assert.equal(calls.length,1);
 const read=async(url:string)=>{
  const response=await f.app.inject({url,headers});assert.equal(response.statusCode,200,response.body);return response.json();
 };
 const cold=await read(path);assert.equal(cold.retrieval.mode,'hybrid');assert.deepEqual(cold.items.map((item:any)=>item.id),[id]);
 assert.deepEqual(calls.slice(1),[query]);
 const warm=await read(path.replace(deviceId,'unrelated'));assert.equal(warm.retrieval.mode,'hybrid');assert.deepEqual(warm.items,[]);
 assert.deepEqual((await read(path+'&sourceId=outside')).items,[]);
 assert.equal(calls.length,2,'the cached vector still runs a fresh scoped search');
 assert.equal(f.modelAuthorization.currentId,undefined);
 for(const term of [query,'uncached-unprivileged']){
  const unscoped=await f.indexer.search({deviceId,query:term});
  assert.equal(unscoped.retrieval.reason,'background_model_authorization_required');
  assert.equal(unscoped.length,0);
 }
 assert.equal(calls.length,2);
 await setFixtureModelProcessing(f,'off');
 const manual=await read(path.replace(query,'another-owner-query'));
 assert.equal(manual.retrieval.mode,'hybrid','the background switch controls automatic work');
 assert.equal(calls.at(-1),'another-owner-query');
 const fallback=await read(path.replace(query,'throttled'));
 assert.equal(fallback.retrieval.mode,'lexical');assert.equal(fallback.retrieval.reason,'embedding_unavailable');
 const slow=await read(path.replace(query,'timeout'));
 assert.equal(slow.retrieval.mode,'lexical');assert.equal(slow.retrieval.reason,'retrieval_timeout');
 assert.ok(!calls.some(value=>value.includes('uncached-unprivileged')));
});
