import {buffer} from 'node:stream/consumers';
import {interruptLarkCheckpoint,materialMemoryRequests,storedManifest,storedOriginal} from './fixtures/lark-storage.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import {larkContext} from '../src/connectors/lark-context.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {FileStore} from '../src/files.js';
import {LarkConnector,LARK_SCOPES} from '../src/connectors/lark.js';
import {larkArguments,type LarkCommand,type LarkRunner} from '../src/connectors/lark-cli.js';
import {ConnectorError,type ConnectorContext} from '../src/connectors/types.js';
import {connectorReader} from './fixtures/connector-reader.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {FileObservationReader} from '../src/file-observations.js';
import type {LarkSelection} from '../src/connectors/lark-contract.js';
const json=JSON.stringify;
const url=(id:string)=>`https://fixture.feishu.cn/docx/${id}`;
const selection:LarkSelection={documents:[],calendarIds:[],pastDays:30,futureDays:90,timeZone:'Asia/Shanghai',autoSync:true,documentDiscovery:{created:true,edited:true,opened:true,firstSyncDays:30}};
async function done(c:LarkConnector){for(let n=0;n<500;n++){if(!['running','waiting'].includes((await c.status()).job?.state??''))return await c.status();await new Promise(r=>setTimeout(r,2));}throw Error('connector did not settle');}
async function fixture(t:any){
 const dir=await mkdtemp(join(tmpdir(),'mote-lark-docs-')),store=await openTestStore(join(dir,'vault')),sources=new SourceStore(store),files=new FileStore(store,sources);
 const ctx:ConnectorContext={evidenceReader:connectorReader(store,sources),store,sources,files,config:{dataDir:dir,token:'fixture-owner-token-12345678901234567890',allowedOrigins:[]}},calls:LarkCommand[]=[];
 const state={account:'fixture-user',documentRevision:1,content:new Map([['DocumentDiary123','# Generated diary\nI prepared an outline and felt calmer.'],['DocumentMeeting123','# Generated meeting\nTeam agreed on read-only sync.']]),fail:new Set<string>(),searchPages:[] as Array<{results:Array<any>;has_more:boolean;page_token?:string}>,searchFailureToken:undefined as string|undefined,afterFetch:undefined as (()=>void|Promise<void>)|undefined};
 const runner:LarkRunner=async command=>{
  calls.push(command);
  switch(command.kind){
   case 'version':return 'lark-cli version 1.0.85';
   case 'status':return json({appId:'cli_fixture',identities:{user:{available:true,openId:state.account,scope:[...LARK_SCOPES,'drive:drive:readonly','calendar:calendar:readonly'].join(' ')}}});
   case 'login':return json({verification_url:'https://accounts.feishu.cn/authorize?fixture',device_code:'fixture-private-code',expires_in:600});
   case 'complete':return '{}';
   case 'calendars':return json({data:{calendar_list:[{calendar_id:'GeneratedCalendar123',role:'owner'}],has_more:false}});
   case 'events':return json({data:{items:[]}});
   case 'documents-search':if(command.pageToken&&state.searchFailureToken===command.pageToken)throw new ConnectorError('lark_command_failed');return json(state.searchPages[command.pageToken?Number(command.pageToken):0]??{results:[],has_more:false});
   case 'document':{const id=command.document.split('/').at(-1)!;if(state.fail.has(id))throw new ConnectorError('lark_permission_required');await state.afterFetch?.();return json({data:{document:{document_id:id,revision_id:state.documentRevision,title:id,content:state.content.get(id)??'Generated fixture body'}}});}
   case 'folder-list':return json({data:{files:[{token:'DocumentDiary123',type:'docx',name:'Generated diary'},{token:'OtherSheet123',type:'sheet',name:'Referenced sheet'}],has_more:false}});
   case 'wiki-node':return json({data:{node:{node_token:'WikiRootFixture123',obj_type:'docx',obj_token:'DocumentDiary123',space_id:'fixture-space',has_child:false}}});
   default:return '{}';
  }
 };
 const c=new LarkConnector(larkContext(ctx),runner);await c.init();await c.refresh();c.login();assert.equal((await done(c)).job?.state,'completed');
 t.after(async()=>{await c.close();await files.close();await store.close();await rm(dir,{recursive:true,force:true});});
 return {dir,store,sources,files,ctx,c,runner,calls,state};
}
function matches(...ids:string[]){return {results:ids.map(id=>({title:`Generated ${id}`,result_meta:{url:url(id)}})),has_more:false};}

test('a real Lark long-body producer resumes a new revision after Central history deletion with no readable prior file',async t=>{
 const f=await fixture(t);f.state.content.set('DocumentDiary123','Generated original long document. '.repeat(6000));await f.c.select({...selection,documentDiscovery:undefined,documents:[url('DocumentDiary123')]});f.c.startSync();assert.equal((await done(f.c)).job?.state,'completed');
 const source=(await f.sources.listSources())[0],first=(await f.sources.getItem(source.id,'DocumentDiary123'))!;assert.ok(first);const manifest=await storedManifest(f.files,first.captureId);assert.equal((await f.files.deleteArchive(first.captureId)).deleted,1);assert.equal(await f.sources.getItem(source.id,'DocumentDiary123'),undefined);assert.deepEqual(await f.files.syncHead(source.id,'DocumentDiary123'),{revision:first.revision,forgotten:false});
 f.state.documentRevision++;const replacement='Generated next long document. '.repeat(6000);f.state.content.set('DocumentDiary123',replacement);f.c.startSync();assert.equal((await done(f.c)).job?.state,'completed');
 const current=(await f.sources.getItem(source.id,'DocumentDiary123'))!;assert.ok(current);assert.notEqual(current.captureId,first.captureId);assert.equal((await storedManifest(f.files,current.captureId)).previousRevision,null,'the existing producer has no readable old file and is not rewritten');assert.equal((await buffer(f.files.bytes(current.captureId))).toString(),replacement);
 await assert.rejects(async ()=>await f.files.begin(manifest,()=>{}),{statusCode:410});f.c.startSync();assert.equal((await done(f.c)).job?.state,'completed');assert.equal((await f.sources.getItem(source.id,'DocumentDiary123'))?.captureId,current.captureId);assert.equal((await f.sources.history(source.id,'DocumentDiary123')).length,1);
});

test('fixed native discovery operations are read-only and never request a calendar scope for documents',()=>{
 const command:LarkCommand={kind:'documents-search',action:'created',start:'2026-10-01T00:00:00.000Z',end:'2026-10-15T00:00:00.000Z',pageToken:'opaque; $(ignored)'};
 const args=larkArguments(command);assert.ok(args.includes('--created-by-me'));assert.ok(args.includes('--created-since'));assert.ok(args.includes('--created-until'));assert.equal(args[args.indexOf('--page-token')+1],command.pageToken);assert.ok(args.includes('user'));assert.ok(!args.includes('--mine'));
 for(const action of ['edited','opened'] as const){const a=larkArguments({...command,action});assert.ok(a.includes(`--${action}-since`));assert.ok(!a.includes('--created-by-me'));}
});

test('scope preview reads metadata only; first confirmation archives generated bodies and bounded activity independently',async t=>{
 const f=await fixture(t);assert.equal((await f.sources.listSources()).length,0);assert.ok(!f.calls.find(c=>c.kind==='login')!.scopes.includes('calendar:calendar:readonly'));
 f.c.startSync(undefined,true);await done(f.c);assert.equal((await f.sources.listSources()).length,0);assert.equal(f.calls.some(c=>c.kind==='documents-search'),false);
 f.state.searchPages=[matches('DocumentDiary123','DocumentMeeting123')];await f.c.select(selection);f.c.startSync(undefined,true);await done(f.c);assert.equal(f.calls.some(c=>c.kind==='document'),false);assert.equal((await f.c.status()).lastSyncAt,undefined);f.c.startPreview();let status=await done(f.c);assert.equal(status.documentSync?.previewTotal,2);assert.equal(f.calls.filter(c=>c.kind==='documents-search').length,3);
 assert.equal(f.calls.some(c=>c.kind==='document'),false);assert.equal((await f.sources.listItems()).items.length,0);
 f.state.fail.add('DocumentMeeting123');f.c.startSync();status=await done(f.c);assert.equal(status.job?.error,'lark_partial_failure');assert.equal(status.documentSync?.failed,1);assert.equal(status.documentSync?.pending,1);
 const source=(await f.sources.listSources())[0],items=(await f.sources.listItems({sourceId:source.id})).items;
 assert.equal(items.filter(i=>i.kind==='file').length,1);assert.ok(items.filter(i=>i.kind==='event').length===6);
 const opened=items.find(i=>i.document?.activity?.action==='opened')!;assert.equal(opened.document?.activity?.evidenceBasis,'search-predicate');assert.ok(opened.document?.activity?.limitations?.includes('provider-open-may-include-connector-access'));assert.equal(opened.document?.recordedAt,undefined);assert.ok(opened.text.includes('human reading is not established'));assert.equal(items.find(i=>i.kind==='file')?.document?.contentRole,'other');
 f.state.fail.clear();f.c.startSync(url('DocumentMeeting123'));status=await done(f.c);assert.equal(status.job?.state,'completed');assert.equal(status.documentSync?.failed,0);assert.equal((await f.sources.listItems({kind:'file'})).items.length,2);
});

test('file observations retain real provider activity as separate scoped, versioned evidence',async t=>{
 const f=await fixture(t);f.state.searchPages=[matches('DocumentDiary123')];await f.c.select(selection);f.c.startSync();await done(f.c);
 const source=(await f.sources.listSources())[0],first=(await f.sources.getItem(source.id,'DocumentDiary123'))!;
 const events=(await f.sources.listItems({sourceId:source.id,kind:'event'})).items.filter(item=>item.document?.activity?.documentId==='DocumentDiary123');
 const reader=new FileObservationReader(new EvidenceReader(f.store,f.sources,f.files)),activityIds=events.map(event=>event.captureId);
 const observation=await reader.read({captureId:first.captureId,scope:{kind:'all'},activityIds});
 assert.deepEqual(observation.changes,['discovered']);assert.equal(observation.current.revision,first.revision);assert.equal(observation.activities.length,events.length);
 const opened=observation.activities.find(item=>item.activity.action==='opened')!,original=events.find(item=>item.captureId===opened.captureId)!;
 assert.deepEqual(opened.activity,original.document!.activity);assert.equal(opened.revision,original.revision);
 assert.equal(opened.activity.evidenceBasis,'search-predicate');assert.equal(opened.activity.exactRevision,undefined);assert.ok(opened.activity.limitations?.includes('provider-open-may-include-connector-access'));
 assert.equal((await reader.readBody({captureId:first.captureId,scope:{kind:'all'}})).status,'available');
 const metadataOnly=await f.sources.upsert(source.id,{externalId:'MetadataOnlyDocument',revision:'one',observedAt:first.observedAt,title:'Generated metadata',kind:'file',layer:'snapshot',text:'Generated short description',document:{contentRole:'other'}});
 assert.equal((await reader.read({captureId:metadataOnly.id,scope:{kind:'all'}})).current.coverage.extraction.status,'pending');
 assert.equal((await reader.readBody({captureId:metadataOnly.id,scope:{kind:'all'}})).status,'unavailable');
 const metadataReads:string[]=[],readMetadata=f.store.evidenceMetadata.bind(f.store);f.store.evidenceMetadata=async ids=>{metadataReads.push(...ids);return await readMetadata(ids);};
 const limited=await reader.read({captureId:first.captureId,scope:{kind:'selection',evidenceIds:[first.captureId]},activityIds});f.store.evidenceMetadata=readMetadata;
 assert.deepEqual(limited.activities,[]);assert.ok(activityIds.every(id=>!metadataReads.includes(id)));
 f.state.content.set('DocumentDiary123','# Generated diary\nA revised outline.');f.c.startSync();await done(f.c);
 const second=(await f.sources.getItem(source.id,'DocumentDiary123'))!,changed=await reader.read({captureId:second.captureId,previousCaptureId:first.captureId,scope:{kind:'all'},activityIds});
 assert.notEqual(second.revision,first.revision);assert.equal(changed.previous?.revision,first.revision);assert.ok(changed.changes.includes('content_changed'));
 assert.equal(changed.comparison.status,'available');assert.equal(changed.activities.find(item=>item.captureId===opened.captureId)?.activity.exactRevision,undefined);
});

for(const calendarState of ['idle','syncing'] as const)test(`retrying one document preserves source failure with calendar state ${calendarState} until every failed document is recovered`,async t=>{
 const f=await fixture(t),ids=['DocumentDiary123','DocumentMeeting123'];
 await f.c.select({...selection,documentDiscovery:undefined,documents:ids.map(url),calendarIds:['GeneratedCalendar123']});
 f.c.startSync();let status=await done(f.c);assert.equal(status.job?.state,'completed');
 const source=(await f.sources.listSources()).find(source=>source.kind==='lark-docs')!,lastSyncAt=status.lastSyncAt;assert.ok(lastSyncAt);
 for(const id of ids)f.state.fail.add(id);
 f.c.startSync();status=await done(f.c);assert.equal(status.job?.error,'lark_partial_failure');assert.equal(status.documentSync?.failed,2);
 const calendar=(await f.sources.listSources()).find(source=>source.kind==='lark-calendar')!;
 if(calendarState==='syncing')await f.sources.reportStatus(calendar.id,{state:'syncing'});
 const calendarStatus=(await f.sources.getSource(calendar.id)).status;
 f.state.fail.delete(ids[0]);f.c.startSync(url(ids[0]));status=await done(f.c);
 assert.equal(status.documentSync?.failed,1);assert.equal(status.documentSync?.pending,1);
 assert.equal(status.job?.state,'failed');assert.equal(status.job?.error,'lark_partial_failure');
 assert.equal((await f.sources.getSource(source.id)).status?.state,'error');assert.equal((await f.sources.getSource(source.id)).status?.code,'lark_partial_failure');
 assert.equal((await f.sources.getSource(source.id)).status?.lastSyncAt,undefined,'a successful individual retry is not a successful source sync');
 assert.equal(status.lastSyncAt,lastSyncAt,'remaining failed documents must not advance connector success time');
 assert.deepEqual((await f.sources.getSource(calendar.id)).status,calendarStatus,'a document retry does not sync or fail an unrelated calendar');
 f.state.fail.delete(ids[1]);f.c.startSync(url(ids[1]));status=await done(f.c);
 assert.equal(status.job?.state,'completed');assert.equal(status.documentSync?.failed,0);assert.equal(status.documentSync?.pending,0);
 assert.equal((await f.sources.getSource(source.id)).status?.state,'idle');assert.ok((await f.sources.getSource(source.id)).status?.lastSyncAt);assert.ok(status.lastSyncAt);
 assert.deepEqual((await f.sources.getSource(calendar.id)).status,calendarStatus,'recovering the last document does not leave an unrelated calendar syncing');
 for(const id of ids)assert.equal((await f.sources.history(source.id,id)).length,1,'retries preserve archived document revisions');
});

test('pagination resumes the exact fixed predicate after restart, including earlier successful discoveries',async t=>{
 const f=await fixture(t);await f.c.select({...selection,documentDiscovery:{created:false,edited:true,opened:false,firstSyncDays:30}});
 f.state.searchPages=[{...matches('DocumentDiary123'),has_more:true,page_token:'1'},matches('DocumentMeeting123')];f.state.searchFailureToken='1';f.c.startPreview();assert.equal((await done(f.c)).job?.state,'failed');
 const attempted=f.calls.filter(c=>c.kind==='documents-search');assert.equal(attempted.length,2);await f.c.close();f.state.searchFailureToken=undefined;
 const resumed=new LarkConnector(larkContext(f.ctx),f.runner);await resumed.init();t.after(()=>resumed.close());resumed.startPreview();assert.equal((await done(resumed)).job?.state,'completed');
 const requests=f.calls.filter(c=>c.kind==='documents-search');assert.equal(requests[2].pageToken,'1');assert.equal(requests[2].start,requests[1].start);assert.equal(requests[2].end,requests[1].end);assert.equal((await resumed.status()).documentSync?.previewTotal,2);
 resumed.startSync();await done(resumed);assert.equal((await f.sources.listItems({kind:'file'})).items.length,2);
});

test('settings and reauthorization preserve owner pause; a pause during fetch fences late publication',async t=>{
 const f=await fixture(t);await f.c.select({...selection,documentDiscovery:undefined,documents:[url('DocumentDiary123')]});const source=(await f.sources.listSources())[0];await f.sources.update(source.id,{enabled:false});
 await f.c.select({...selection,documentDiscovery:undefined,documents:[url('DocumentDiary123'),'DocumentMeeting123']});assert.equal((await f.sources.getSource(source.id)).enabled,false);
 f.c.login();await done(f.c);assert.equal((await f.sources.getSource(source.id)).enabled,false);
 await f.sources.update(source.id,{enabled:true});f.state.afterFetch=async ()=>{await f.sources.update(source.id,{enabled:false});};f.c.startSync();assert.equal((await done(f.c)).job?.state,'failed');assert.equal((await f.sources.listItems()).items.length,0);
});

test('account changes while a body is read cannot publish a late snapshot',async t=>{
 const f=await fixture(t);await f.c.select({...selection,documentDiscovery:undefined,documents:[url('DocumentDiary123')]});f.state.afterFetch=()=>{f.state.account='other-account';};f.c.startSync();assert.equal((await done(f.c)).job?.error,'lark_account_changed');assert.equal((await f.sources.listItems()).items.length,0);
});

test('explicit folder and wiki roots share canonical document identity; exact exclusions are enforced',async t=>{
 const f=await fixture(t);const pins={...selection,documentDiscovery:undefined,documents:[url('DocumentDiary123')],folders:['FolderFixture123'],wikiRoots:['https://fixture.feishu.cn/wiki/WikiRootFixture123']};await f.c.select(pins);f.c.startSync();assert.equal((await done(f.c)).job?.state,'completed');const source=(await f.sources.listSources())[0];assert.equal((await f.sources.listItems({kind:'file'})).items.length,1);assert.equal((await f.sources.history(source.id,'DocumentDiary123')).length,1);
 await f.c.select({...pins,excludedDocuments:['https://fixture.feishu.cn/wiki/WikiRootFixture123']});const before=f.calls.filter(c=>c.kind==='document').length;f.c.startSync();await done(f.c);assert.equal(f.calls.filter(c=>c.kind==='document').length,before);
});

test('large generated Markdown uses the existing original-file upload lifecycle with its complete bytes',async t=>{
 const f=await fixture(t),body='# Generated long document\n\n'+('cell | value\n'.repeat(12000));f.state.content.set('DocumentDiary123',body);await f.c.select({...selection,documentDiscovery:undefined,documents:[url('DocumentDiary123')]});f.c.startSync();assert.equal((await done(f.c)).job?.state,'completed');
 const source=(await f.sources.listSources())[0],item=(await f.sources.getItem(source.id,'DocumentDiary123'))!;assert.equal(item.layer,'original');assert.equal(item.text,'');assert.equal((await storedManifest(f.files,item.captureId)).sizeBytes,Buffer.byteLength(body));assert.equal((await storedOriginal(f.store,f.files,item.captureId)).toString(),body);
 f.c.startSync();assert.equal((await done(f.c)).job?.result?.duplicates,1);assert.equal((await f.sources.history(source.id,'DocumentDiary123')).length,1);
});

test('overlapping polls across hour boundaries do not turn one provider signal into multiple activities',async t=>{
 const f=await fixture(t);f.state.searchPages=[matches('DocumentDiary123')];await f.c.select({...selection,documentDiscovery:{created:false,edited:false,opened:true,firstSyncDays:30}});
 // Keep new Date() observations and Date.now() validation on the same fixture clock.
 let clock=Date.parse('2026-10-15T10:13:00.000Z');t.mock.timers.enable({apis:['Date'],now:clock});
 f.c.startSync();await done(f.c);assert.equal((await f.sources.listItems({kind:'event'})).items.length,1);
 clock+=20*60000;t.mock.timers.setTime(clock);f.c.startSync();await done(f.c);assert.equal((await f.sources.listItems({kind:'event'})).items.length,1);
 clock+=40*60000;t.mock.timers.setTime(clock);f.c.startSync();await done(f.c);assert.equal((await f.sources.listItems({kind:'event'})).items.length,1);
 assert.equal((await f.sources.listItems({kind:'file'})).items.length,1);
 // Polls still fetch current body, without keeping a once-opened document pinned forever.
 assert.equal(f.calls.filter(c=>c.kind==='document').length,3);
});

test('a changed CLI account cannot contaminate durable metadata discoveries under the old actor',async t=>{
 const f=await fixture(t);await f.c.select({...selection,documentDiscovery:{created:false,edited:true,opened:false,firstSyncDays:30}});f.state.searchPages=[matches('DocumentDiary123')];
 const runner:LarkRunner=async(command,options)=>{const output=await f.runner(command,options);if(command.kind==='documents-search')f.state.account='wrong-fixture-account';return output;};
 await f.c.close();const changed=new LarkConnector(larkContext(f.ctx),runner);await changed.init();t.after(()=>changed.close());changed.startPreview();assert.equal((await done(changed)).job?.error,'lark_account_changed');assert.equal((await changed.status()).documentSync?.previewTotal,undefined);assert.equal((await changed.status()).documentSync?.documents,0);
 f.state.account='fixture-user';changed.startSync();await done(changed);assert.equal((await f.sources.listItems({kind:'event'})).items.length,0);
});

test('more than thirty explicit documents are accepted without a lifetime discovery quota',async t=>{
 const f=await fixture(t);await f.c.select({...selection,documentDiscovery:undefined,documents:Array.from({length:35},(_,i)=>url(`DocumentFixture${String(i).padStart(3,'0')}`))});f.c.startSync();assert.equal((await done(f.c)).job?.state,'completed');assert.equal((await f.sources.listItems({kind:'file',limit:100})).items.length,35);
});

test('existing snapshot retention is preserved and a long body can be retried after explicit archive consent',async t=>{
 const f=await fixture(t);await f.c.select({...selection,documentDiscovery:undefined,documents:[url('DocumentDiary123')]});const source=(await f.sources.listSources())[0];await f.sources.update(source.id,{retention:'snapshot'});f.state.content.set('DocumentDiary123','Generated long fixture. '.repeat(6000));f.c.startSync();assert.equal((await done(f.c)).documentSync?.errors[0]?.code,'lark_document_archive_required');assert.equal((await f.sources.getSource(source.id)).retention,'snapshot');assert.equal((await f.sources.listItems({kind:'file'})).items.length,0);
 await f.sources.update(source.id,{retention:'archive'});f.c.startSync(url('DocumentDiary123'));assert.equal((await done(f.c)).job?.state,'completed');assert.equal((await f.sources.listItems({kind:'file'})).items.length,1);
});

test('forgetting a generated long document also blocks later short versions and activity until explicit allow-again',async t=>{
 const f=await fixture(t);f.state.content.set('DocumentDiary123','Generated long fixture. '.repeat(6000));await f.c.select({...selection,documentDiscovery:undefined,documents:[url('DocumentDiary123')]});f.c.startSync();await done(f.c);const source=(await f.sources.listSources())[0],item=(await f.sources.getItem(source.id,'DocumentDiary123'))!;await f.files.forget(item.captureId);
 f.state.content.set('DocumentDiary123','Generated short replacement must stay forgotten.');f.state.searchPages=[matches('DocumentDiary123')];await f.c.select({...selection,documentDiscovery:{created:true,edited:true,opened:true,firstSyncDays:30},documents:[url('DocumentDiary123')]});f.c.startPreview();let status=await done(f.c);assert.equal(status.documentSync?.previewTotal,0);f.c.startSync();await done(f.c);assert.equal((await f.sources.listItems()).items.length,0);
 await f.files.allowAgain(source.id,'DocumentDiary123');f.c.startSync();status=await done(f.c);assert.equal(status.job?.state,'completed');assert.equal((await f.sources.listItems({kind:'file'})).items[0]?.text,'Generated short replacement must stay forgotten.');
});

test('replaying an accepted immutable activity repairs the overlap ledger after an interrupted checkpoint',async t=>{
 const f=await fixture(t);f.state.searchPages=[matches('DocumentDiary123')];await f.c.select({...selection,documentDiscovery:{created:false,edited:false,opened:true,firstSyncDays:30}});f.c.startSync();await done(f.c);const activity=(await f.sources.listItems({kind:'event'})).items[0].document!.activity!;
 const repaired=await interruptLarkCheckpoint(f.store,url('DocumentDiary123'),activity);
 f.c.startSync(url('DocumentDiary123'));await done(f.c);assert.ok(await repaired());
 f.c.startSync();await done(f.c);assert.equal((await f.sources.listItems({kind:'event'})).items.length,1);
});

test('a generated long Feishu Markdown becomes complete readable Material and eligible automatic personal Memory through real processing',async t=>{
 const {buildApp}=await import('../src/app.js'),{materialId}=await import('../src/materials.js');
 const f=await fixture(t),directory=await mkdtemp(join(tmpdir(),'mote-lark-long-material-')),owner='generated-long-document-owner-token';
 const body='# Generated long Feishu document\n\n| Milestone | Status |\n| --- | --- |\n| Intake | Verified |\n\n'+Array.from({length:6500},(_,i)=>`Generated paragraph ${i}: this is synthetic evidence.\n`).join('')+'\nTAIL_GENERATED_ACCEPTANCE_MARKER: the end is preserved.\n';
 f.state.content.set('DocumentDiary123',body);let modelCalls=0;
 const config:import('../src/config.js').ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:owner,tokenPath:join(directory,'token')},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:2_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'generated-disabled',provider:'custom',protocol:'openai-completions',baseUrl:'http://127.0.0.1:1234/v1',apiKey:'',allowUnauthenticatedLocal:false,reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
 const node=await buildApp(config,{backgroundWorker:false,connectorTesting:{lark:f.runner},agent:{configured:false,query:async()=>{modelCalls++;throw Error('No semantic model belongs in this deterministic long-document test');},close:async()=>{}}});await node.app.ready();
 t.after(async()=>{await node.app.close();await rm(directory,{recursive:true,force:true});});
 const request=async(method:'GET'|'POST'|'PUT',path:string,payload?:unknown)=>{const response=await node.app.inject({method,url:path,headers:{authorization:'Bearer '+owner},...(payload===undefined?{}:{payload:payload as any})});assert.equal(response.statusCode,200,response.body);return response.json();};
 const settle=async()=>{for(let i=0;i<500;i++){const status=await request('GET','/api/connectors/lark');if(!['running','waiting'].includes(status.job?.state??'')){assert.equal(status.job?.state,'completed',JSON.stringify(status));return;}await new Promise(resolve=>setTimeout(resolve,2));}throw Error('Generated connector did not settle');};
 await request('POST','/api/connectors/lark/check');await request('POST','/api/connectors/lark/login');await settle();await request('PUT','/api/connectors/lark/selection',{...selection,documentDiscovery:undefined,documents:[url('DocumentDiary123')],autoSync:false});await request('POST','/api/connectors/lark/preview');await settle();await request('POST','/api/connectors/lark/sync');await settle();
 const source=(await node.sources.listSources()).find(item=>item.kind==='lark-docs')!,original=(await node.sources.getItem(source.id,'DocumentDiary123'))!;assert.equal(original.text,'');assert.equal(original.layer,'original');assert.ok(body.length>100000);
 // Use the same text processor and organizer scheduling as the background worker.
 await node.materialOrganizer.tick(100);await node.processing.tick();
 for(let i=0;i<20;i++){await node.materialOrganizer.tick(100);if(!(await node.materialOrganizer.status()).pendingChanges&&!(await node.materialOrganizer.status()).pendingSteps)break;await new Promise(resolve=>setImmediate(resolve));}
 const id=materialId(source.id,'DocumentDiary123'),material=await request('GET',`/api/materials/${id}`);assert.equal(material.coverage.state,'complete',JSON.stringify(material.coverage));assert.equal(material.memorySource.status,'ready');assert.equal((await node.files.detail(original.captureId)).job?.state,'succeeded');
 let text='',offset:number|null=0;while(offset!==null){const page=await request('GET',`/api/materials/${id}/read?offset=${offset}&length=12000`);text+=page.text;offset=page.textRange.nextOffset;}
 assert.ok(text.includes('| Intake | Verified |'),'native table Markdown must remain readable');assert.ok(text.includes('Generated paragraph 0:'));assert.ok(text.includes('Generated paragraph 6499:'));assert.ok(text.includes('TAIL_GENERATED_ACCEPTANCE_MARKER: the end is preserved.'));
 const input=(await node.materials.input(material.ref,['extracted-text']))!;assert.equal(input.ready,true);assert.ok(input.evidenceIds.length>1);const evidence=(await node.materials.evidence(input.evidenceIds)).map(item=>item.ocrText).join('\n');assert.ok(evidence.includes('TAIL_GENERATED_ACCEPTANCE_MARKER'));
 const rows=await materialMemoryRequests(node.store,id);assert.equal(rows.length,1);
 assert.equal(rows[0].recipeId,'mote.personal-memory-direct');assert.deepEqual(rows[0].required,['extracted-text']);
 assert.equal(rows[0].authorized,1);assert.equal(rows[0].input,original.captureId);assert.equal(modelCalls,0);
});

test('explicit calendar authorization bootstraps native calendar discovery without adding scope to document-only login',async t=>{
 const f=await fixture(t);await f.c.close();let granted=[...LARK_SCOPES],requested=[...granted];
 const runner:LarkRunner=async(command,options)=>{
  if(command.kind==='status')return json({appId:'cli_fixture',identities:{user:{available:true,openId:f.state.account,scope:granted.join(' ')}}});
  if(command.kind==='login')requested=command.scopes;
  if(command.kind==='complete')granted=[...requested];
  if(command.kind==='calendars'){if(!granted.includes('calendar:calendar:readonly'))throw new ConnectorError('lark_permission_required',403);return json({data:{calendar_list:[{calendar_id:'generated-calendar',summary:'Generated calendar',role:'reader'}],has_more:false}});}
  return f.runner(command,options);
 };
 const c=new LarkConnector(larkContext(f.ctx),runner);await c.init();t.after(()=>c.close());c.login();assert.equal((await done(c)).job?.state,'completed');assert.ok(!requested.includes('calendar:calendar:readonly'));await assert.rejects(()=>c.calendars(),/lark_permission_required/);assert.equal((await c.status()).selection.calendarIds.length,0);
 c.login(true);assert.equal((await done(c)).job?.state,'completed');assert.ok(requested.includes('calendar:calendar:readonly'));assert.equal((await c.calendars()).calendars[0].id,'generated-calendar');assert.equal((await c.status()).selection.calendarIds.length,0);assert.equal((await f.sources.listSources()).length,0,'granting calendar read never selects or collects a calendar');
});

for(const large of [false,true])test(`provider revision-only changes preserve Lark ${large?'original-file':'snapshot'} intake across connector restart`,async t=>{
 const f=await fixture(t),id='DocumentDiary123',body=large?'Generated large body\n'.repeat(6000):'Generated snapshot body';
 f.state.content.set(id,body);await f.c.select({...selection,documentDiscovery:undefined,documents:[url(id)]});
 f.c.startSync();assert.equal((await done(f.c)).job?.state,'completed');
 const source=(await f.sources.listSources())[0],first=(await f.sources.getItem(source.id,id))!,deletionRevision=await f.store.deletionRevision();
 await f.c.close();const restarted=new LarkConnector(larkContext(f.ctx),f.runner);await restarted.init();t.after(()=>restarted.close());
 f.state.documentRevision=2;restarted.startSync();let status=await done(restarted);
 assert.equal(status.job?.state,'completed');assert.equal(status.job?.result?.duplicates,1);
 const same=(await f.sources.getItem(source.id,id))!;
 assert.equal(same.captureId,first.captureId);assert.equal(same.document?.originalMetadata?.revisionId,1);
 assert.equal((await f.sources.history(source.id,id)).length,1);assert.equal(await f.store.deletionRevision(),deletionRevision);
 f.state.documentRevision=3;f.state.content.set(id,body+'\nGenerated correction');restarted.startSync();status=await done(restarted);
 assert.equal(status.job?.state,'completed');assert.equal(status.job?.result?.imported,1);
 const changed=(await f.sources.getItem(source.id,id))!;assert.notEqual(changed.captureId,first.captureId);
 assert.equal(changed.document?.originalMetadata?.revisionId,3);assert.equal((await f.sources.history(source.id,id)).length,2);
 if(large){assert.equal((await storedOriginal(f.store,f.files,changed.captureId)).toString(),body+'\nGenerated correction');}
});


test('Lark runtime projection keeps document archive and forgetting fences without global Store or owner credentials',async t=>{
 const f=await fixture(t),context=larkContext(f.ctx);f.state.content.set('DocumentDiary123','Generated long fixture. '.repeat(6000));
 assert.deepEqual(Object.keys(context).sort(),['directory','documentState','files','read','sources','syncIntervalMs']);
 for(const object of [context,context.sources,context.files!,context.read]){
  assert.equal('store' in object,false);assert.equal('config' in object,false);assert.equal('token' in object,false);assert.equal('capabilities' in object,false);
 }
 assert.deepEqual(Object.keys(context.files!).sort(),['begin','commit','part']);
 await f.c.select({...selection,documentDiscovery:undefined,documents:[url('DocumentDiary123')]});
 f.c.startSync();assert.equal((await done(f.c)).job?.state,'completed');
 const source=(await f.sources.listSources())[0],item=(await f.sources.getItem(source.id,'DocumentDiary123'))!;
 assert.ok(await context.read.sourceExists(source.id));assert.equal(await context.read.sourceExists('missing-generated'),false);
 assert.equal(await context.read.forgotten(source.id,item.externalId),false);
 assert.equal((await f.c.status()).documentSync?.documents,1);
 await f.files.forget(item.captureId);
 assert.equal(await context.read.forgotten(source.id,item.externalId),true);
 f.c.startSync();assert.equal((await done(f.c)).job?.state,'completed');
 assert.equal((await f.c.status()).documentSync?.documents,0);assert.equal((await f.c.status()).documentSync?.pending,0);
 assert.equal(await f.sources.getItem(source.id,item.externalId),undefined);
});

test('Lark disconnect stops every selected source and reports an unexpected pause failure',async t=>{
 const f=await fixture(t);
 await f.c.select({...selection,calendarIds:['GeneratedCalendar123'],documents:[url('DocumentDiary123')]});
 await f.c.close();
 const context=larkContext(f.ctx),pause=context.sources.update,fault=Object.assign(Error('Generated storage error'),{statusCode:404});
 context.sources.update=async(id,...args)=>{if(id.startsWith('lark-docs-'))throw fault;return pause(id,...args);};
 const c=new LarkConnector(context,f.runner);await c.init();t.after(()=>c.close());
 assert.equal((await c.refresh()).connected,true);
 await assert.rejects(c.disconnect(),error=>error===fault);
 assert.equal((await c.refresh()).connected,false);
 assert.equal((await f.sources.listSources()).find(source=>source.kind==='lark-calendar')?.enabled,false);
 context.sources.update=pause;
 await c.disconnect();
 assert.ok((await f.sources.listSources()).every(source=>!source.enabled));
});

for(const kind of ['document','events','documents-search'] as const)test(`Lark rejects a paused and resumed source during ${kind} and replays only on a new scan`,async t=>{
 const f=await fixture(t);await f.c.close();
 const calendar=kind==='events',preview=kind==='documents-search';
 const id='DocumentDiary123';
 f.state.searchPages=[matches(id)];
 let interrupted=false;
 const runner:LarkRunner=async(command,options)=>{
  const response=await f.runner(command,options);
  if(!interrupted&&command.kind===kind){
   interrupted=true;
   const [source]=await f.sources.listSources();assert.ok(source);
   await f.sources.update(source.id,{enabled:false});
   await f.sources.update(source.id,{enabled:true});
  }
  return response;
 };
 const c=new LarkConnector(larkContext(f.ctx),runner);await c.init();t.after(()=>c.close());
 await c.select({...selection,autoSync:false,documentDiscovery:preview?{created:true,edited:false,opened:false,firstSyncDays:30}:undefined,
   calendarIds:calendar?['GeneratedCalendar123']:[],documents:calendar||preview?[]:[url(id)]});
 if(preview)c.startPreview();else c.startSync();
 const blocked=await done(c);assert.ok(interrupted);assert.equal(blocked.job?.state,'failed');
 assert.equal(blocked.lastSyncAt,undefined);assert.equal((await f.sources.listItems()).items.length,0);
 if(preview)assert.equal(blocked.documentSync?.previewAt,undefined);
 if(preview)c.startPreview();else c.startSync();
 const fresh=await done(c);assert.equal(fresh.job?.state,'completed');
 if(preview){assert.ok(fresh.documentSync?.previewAt);assert.equal(fresh.documentSync?.previewTotal,1);}
 else if(calendar)assert.ok(fresh.lastSyncAt);
 else assert.equal((await f.sources.listItems({kind:'file'})).items.length,1);
});

test('Lark publishes a failed sync only after its pending source report settles',async t=>{
 const f=await fixture(t);await f.c.close();
 const context=larkContext(f.ctx),report=context.sources.reportStatus;
 let unblock!:()=>void,entered!:()=>void;
 const pending=new Promise<void>(done=>unblock=done),reporting=new Promise<void>(done=>entered=done);
 const fault=new ConnectorError('lark_command_failed',502);
 context.sources.reportStatus=async(id,status,...rest)=>{
  const saved=await report(id,status,...rest);
  if(status.state==='syncing')throw fault;
  if(status.state==='error'){entered();await pending;}
  return saved;
 };
 const c=new LarkConnector(context,f.runner);
 await c.init();t.after(()=>{unblock();return c.close();});
 await c.select({...selection,autoSync:false,documentDiscovery:undefined,calendarIds:['GeneratedCalendar123']});
 c.startSync();
 try{await reporting;assert.equal((await c.status()).job?.state,'running');}finally{unblock();}
 assert.equal((await done(c)).job?.state,'failed');
 await c.disconnect();
});

test('a delayed Lark status read cannot deliver preview titles after the connected identity changes',async t=>{
 const f=await fixture(t);
 f.state.searchPages=[matches('DocumentDiary123')];await f.c.select(selection);
 f.c.startPreview();assert.equal((await done(f.c)).job?.state,'completed');await f.c.close();
 const ctx=larkContext(f.ctx),open=ctx.documentState;
 let entered!:()=>void,release!:()=>void,hold=false;
 const observed=new Promise<void>(resolve=>entered=resolve),pending=new Promise<void>(resolve=>release=resolve);
 ctx.documentState=(...args)=>{
  const state=open(...args);
  return {...state,async currentKinds(){
   const counts=await state.currentKinds();
   if(hold){hold=false;entered();await pending;}
   return counts;
  }};
 };
 const c=new LarkConnector(ctx,f.runner);await c.init();t.after(()=>{release();return c.close();});
 const before=await c.refresh();assert.equal(before.connected,true);assert.match(JSON.stringify(before.documentSync),/DocumentDiary123/);
 hold=true;const reading=c.status();
 try{
  await observed;f.state.account='generated-replacement';
  assert.equal((await c.refresh()).connected,false);
 }finally{release();}
 const after=await reading;assert.equal(after.connected,false);assert.equal(after.documentSync,undefined);
 assert.doesNotMatch(JSON.stringify(after),/DocumentDiary123/);
});

test('a Lark page accepted before withdrawal cannot advance the saved cursor after resume',async t=>{
 const f=await fixture(t);await f.c.close();
 const ctx=larkContext(f.ctx),open=ctx.documentState;
 let paused=false;
 ctx.documentState=(...args)=>{
  const state=open(...args);
  return {...state,async set(key:string,value:unknown){
    const progress=value as {window?:{pageToken?:string}};
    if(!paused&&key==='progress:created'&&progress.window?.pageToken==='1'){
     paused=true;
     await f.sources.update(args[1],{enabled:false});
     await f.sources.update(args[1],{enabled:true});
    }
    return state.set(key,value);
  }};
 };
 f.state.searchPages=[{...matches('DocumentDiary123'),has_more:true,page_token:'1'},matches('DocumentMeeting123')];
 const c=new LarkConnector(ctx,f.runner);await c.init();t.after(()=>c.close());
 await c.select({...selection,documentDiscovery:{created:true,edited:false,opened:false,firstSyncDays:30}});
 c.startPreview();assert.equal((await done(c)).job?.state,'failed');assert.ok(paused);
 c.startPreview();const fresh=await done(c);
 assert.equal(fresh.job?.state,'completed');assert.equal(fresh.documentSync?.previewTotal,2);
 const pages=f.calls.filter(command=>command.kind==='documents-search');
 assert.deepEqual(pages.map(page=>page.pageToken),[undefined,undefined,'1']);
 assert.equal(pages[0].start,pages[1].start);assert.equal(pages[0].end,pages[1].end);
});
