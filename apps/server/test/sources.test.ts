import {openTestStore} from './helpers/pg-test-harness.js';
import {fixtureMemoryResult} from './fixtures/memory-result.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {MemoryStore} from '../src/memory.js';
async function fixture(t:any){const dir=mkdtempSync(join(tmpdir(),'mote-source-'));const store=await openTestStore(dir);const sources=new SourceStore(store);await sources.register({id:'fixture',name:'合成资料',kind:'custom',deviceId:'synthetic',platform:'import',retention:'snapshot'});t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});return {store,sources};}
const item=(revision='r1',observedAt='2026-09-12T10:00:00Z')=>({externalId:'复杂/资料-🌱',revision,observedAt,title:'合成资料：计划、取消与未知结果',text:'我计划下周整理预算，但目前还未完成。\n其他人的话：“我一定做好了”。这不代表我的进度。',kind:'file',layer:'snapshot'});
test('immutable revisions, late delivery, pause, deletion and restoration preserve current pointer',async t=>{
 const {store,sources}=await fixture(t);const first=await sources.upsert('fixture',item());assert.equal((await store.list()).items.length,1);
 assert.equal((await sources.upsert('fixture',{...item(),observedAt:'2026-09-12T10:01:00Z'})).duplicate,true);
 await assert.rejects(sources.upsert('fixture',{...item(),text:'conflicting revision'}),{statusCode:409});
 const second=await sources.upsert('fixture',{...item('r2','2026-09-12T11:00:00Z'),text:'更正：资料仅完成草稿，还没有发出去。'});
 assert.deepEqual((await store.list()).items.map(i=>i.id),[second.id]);assert.equal((await sources.history('fixture',item().externalId)).length,2);
 await sources.upsert('fixture',item('late','2026-09-12T10:30:00Z'));assert.equal((await store.list()).items[0].id,second.id);
 await sources.upsert('fixture',{...item('delete','2026-09-12T12:00:00Z'),deleted:true,text:''});assert.equal((await store.list()).items.length,0);
 assert.equal((await sources.upsert('fixture',item())).duplicate,true);assert.equal((await store.list()).items.length,0);
 await sources.upsert('fixture',item('restore','2026-09-12T13:00:00Z'));assert.equal((await store.list()).items.length,1);
 await sources.update('fixture',{enabled:false});assert.equal((await sources.register({id:'fixture',name:'again',kind:'custom',deviceId:'synthetic',platform:'import'})).enabled,false);await assert.rejects(sources.upsert('fixture',item('blocked')),{statusCode:409});
 assert.deepEqual(await store.evidence([first.id]),[],'superseded versions are not active evidence');
    assert.equal((await store.ownerArchiveEvidence([first.id]))[0].ocrText,item().text);assert.equal((await store.activity()).totalDurationMs,0);
});
test('batch source ingestion validates every receipt and remains idempotent',async t=>{
 const {sources,store}=await fixture(t);const first=item('batch-1'),second={...item('batch-2'),externalId:'second-🌱'};
 const result=await sources.upsertBatch('fixture',[first,second]);assert.equal(result.receipts.length,2);assert.equal((await store.list()).items.length,2);
 const replay=await sources.upsertBatch('fixture',[first,second]);assert.deepEqual(replay.receipts.map(r=>r.duplicate),[true,true]);assert.equal((await store.list()).items.length,2);
 await assert.rejects(sources.upsertBatch('fixture',[first,first]),{statusCode:409});
});
test('calendar event time overlaps independent observation time, with all-day DST and device bounds',async t=>{
 const {store,sources}=await fixture(t);const calendar={start:'2026-11-01T00:00:00-04:00',end:'2026-11-02T00:00:00-05:00',allDay:true,timeZone:'America/New_York',status:'confirmed'};
 await sources.upsert('fixture',{...item(),kind:'calendar',calendar});
 assert.equal((await sources.listItems({after:'2026-11-01T23:00:00Z',before:'2026-11-02T01:00:00Z'})).items.length,1);
 assert.equal((await sources.listItems({deviceId:'other'})).items.length,0);assert.equal((await store.activity()).totalDurationMs,0);
 await assert.rejects(sources.upsert('fixture',{...item('invalid'),kind:'calendar',calendar:{...calendar,end:'2025-01-01T00:00:00Z'}}));
});
test('reference/shadow data never accepts hidden original text and reads metadata without fetching',async t=>{
 const {sources,store}=await fixture(t);await sources.update('fixture',{retention:'reference'});
 await assert.rejects(sources.upsert('fixture',item()),{statusCode:409});
 await assert.rejects(sources.upsert('fixture',{...item(),layer:'reference'}));
 const ack=await sources.upsert('fixture',{...item(),layer:'reference',text:'',uri:'nas://home/documents/预算.txt'});
 assert.equal((await sources.getItem('fixture',item().externalId))?.text,'');assert.equal((await store.evidence([ack.id]))[0].ocrText,'');
 await assert.rejects(sources.upsert('fixture',{...item('unsafe'),layer:'reference',text:'',uri:'https://user:password@example.com/private'}));
});
test('portable archive restores source pointers, history and safe paused connections',async t=>{
 const {store,sources}=await fixture(t);await sources.upsert('fixture',item());await sources.upsert('fixture',item('r2','2026-09-12T11:00:00Z'));
 const dir=mkdtempSync(join(tmpdir(),'mote-source-restore-'));const restored=await openTestStore(dir);t.after(async ()=>{await restored.close();rmSync(dir,{recursive:true,force:true});});
 const archive=await store.exportArchive(1_000_000);await restored.importArchive(archive);const mirror=new SourceStore(restored);
 assert.equal((await mirror.listSources()).length,1);assert.equal((await mirror.getSource('fixture')).enabled,false);
 // Restore retains every revision but must not grant a connector or a model
 // new access. Inspect the owner archive before enabling this generated source.
 const ids=archive.sourceVersions.map(row=>row.capture_id);
 assert.equal(ids.length,2);assert.equal((await restored.ownerArchiveEvidence(ids)).length,2);
 assert.deepEqual((await mirror.listItems()).items,[]);assert.deepEqual((await restored.list()).items,[]);
 await mirror.update('fixture',{enabled:true});
 assert.equal((await mirror.history('fixture',item().externalId)).length,2);assert.equal((await restored.list()).items.length,1);
 assert.equal((await mirror.listItems()).items[0].revision,'r2');
});
test('model memories disclose overview/detail/evidence and invalidate on revision or deletion',async t=>{
 const {store,sources}=await fixture(t),memories=new MemoryStore(store);const ack=await sources.upsert('fixture',item());
 const result={answer:JSON.stringify({memories:[{title:'合成资料尚未完成',statement:`当前仍是计划 [${ack.id}]`,uncertainty:'未有完成证据',evidenceIds:[ack.id]}]}),citations:[{id:ack.id,capturedAt:item().observedAt,appName:'fixture',excerpt:'计划'}],trace:[],runId:'fixture-run'};
 const saved=await memories.extract(await fixtureMemoryResult(memories,result),'fixture-model');assert.equal(saved.items.length,1);assert.ok(!('statement' in (await memories.list())[0]));assert.equal((await memories.get(saved.items[0].id)).statement,saved.items[0].statement);
 assert.equal((await memories.extract(await fixtureMemoryResult(memories,{...result,answer:JSON.stringify({...JSON.parse(result.answer),citationIds:[ack.id]})}),'fixture-model')).items[0].id,saved.items[0].id);
 await assert.rejects(async ()=>await memories.extract(await fixtureMemoryResult(memories,{...result,answer:JSON.stringify({...JSON.parse(result.answer),citationIds:[]})}),'fixture-model'),{statusCode:502});
 assert.equal((await memories.list({deviceId:'other'})).length,0);await memories.publish(saved.items[0].id);
 await sources.upsert('fixture',item('r2','2026-09-12T11:00:00Z'));assert.equal((await memories.list()).length,0);assert.equal((await memories.get(saved.items[0].id)).status,'stale');await assert.rejects(async ()=>await memories.publish(saved.items[0].id),{statusCode:409});
 await store.delete(ack.id);assert.equal((await memories.list({includeStale:true})).length,0);
 await assert.rejects(async ()=>await memories.extract(await fixtureMemoryResult(memories,{...result,answer:'invented'}),'fixture'),{statusCode:502});
});

test('registered source capabilities distinguish one-time imports without changing shared archive behavior',async t=>{
 const {sources,store}=await fixture(t);
 for(const kind of ['local-files','local-calendar','coding-agent','google-calendar','gmail','lark-docs','lark-calendar','mcp','upload','custom'] as const){
  const source=await sources.register({id:'cap-'+kind,name:'Generated '+kind,kind,deviceId:'cap-device',platform:'macos',retention:'reference'});
  assert.equal(source.capabilities?.initialBody,'metadata-only');assert.equal(source.capabilities?.externalWrite,false);
  assert.equal(source.capabilities?.codingEvidenceFieldsVersion,kind==='coding-agent'?1:undefined);
  if(kind==='mcp'||kind==='upload'){assert.equal(source.capabilities?.lifecycle,'one-shot');assert.equal(source.capabilities?.listening,'none');}
  const ack=await sources.upsert(source.id,{...item(),text:'',layer:'reference'});
  assert.equal((await sources.listItems({sourceId:source.id})).items[0].captureId,ack.id);
  assert.equal((await store.evidence([ack.id]))[0].ocrText,'');
  assert.equal((await sources.update(source.id,{enabled:false})).capabilities?.initialBody,'metadata-only');
  assert.equal((await sources.getSource(source.id)).capabilities?.codingEvidenceFieldsVersion,kind==='coding-agent'?1:undefined);
  assert.equal(JSON.parse(String((await store.db.get('SELECT config_json::text AS json FROM sources WHERE id=$1', [source.id]))!.json)).capabilities,undefined);
 }
 const android=await sources.register({id:'cap-android',name:'Generated Android',kind:'local-files',deviceId:'cap-device',platform:'android',retention:'reference'});
 assert.equal(android.capabilities?.readOriginal,'none');assert.equal(android.capabilities?.listening,'polling');
 await assert.rejects(async ()=>await sources.register({id:'pretend-write',name:'Generated',kind:'custom',deviceId:'cap-device',platform:'import',capabilities:{externalWrite:true}}));
});

test('source registration and portable archive merge cross former cumulative limits without weakening identity checks',async t=>{
 const {store,sources}=await fixture(t);
 for(let i=0;i<500;i++)await sources.register({id:'generated-history-'+i,name:'Generated historical source',kind:'custom',deviceId:'synthetic',platform:'import',enabled:false});
 const archive=await store.exportArchive(10_000_000);
 const dir=mkdtempSync(join(tmpdir(),'mote-source-many-restore-')),restored=await openTestStore(dir);t.after(async ()=>{await restored.close();rmSync(dir,{recursive:true,force:true});});
 await new SourceStore(restored).register({id:'destination',name:'Generated destination source',kind:'custom',deviceId:'synthetic',platform:'import'});
 await restored.importArchive(archive);assert.equal((await new SourceStore(restored).listSources()).length,502);
 sources.listSources=()=>{throw Error('Registration must use indexed identity lookup, not deserialize the archive catalogue');};
 assert.equal((await sources.register({id:'generated-current',name:'Generated current source',kind:'custom',deviceId:'synthetic',platform:'import'})).enabled,true);
 assert.equal((await sources.register({id:'fixture',name:'Repeat',kind:'custom',deviceId:'synthetic',platform:'import'})).id,'fixture');
 await assert.rejects(async ()=>await sources.register({id:'fixture',name:'Conflicting identity',kind:'custom',deviceId:'other',platform:'import'}),{statusCode:409});
});

test('source coverage remains independent of execution, validates completion and resets on history-policy changes',async t=>{
 const {sources,store}=await fixture(t),coverage={state:'partial' as const,window:{to:'2026-11-15T00:00:00.000Z'},processed:100,remaining:null,failed:0,limitations:['pagination_pending','content_partial'] as const,updatedAt:'2026-11-15T00:00:00.000Z'};
 assert.equal((await sources.getSource('fixture')).status?.coverage,undefined,'legacy sources have unknown coverage');
 await sources.reportStatus('fixture',{state:'idle',coverage:{...coverage,limitations:[...coverage.limitations]}});
 for(const state of ['syncing','idle','error'] as const){await sources.reportStatus('fixture',{state});assert.equal((await sources.getSource('fixture')).status?.state,state);assert.deepEqual((await sources.getSource('fixture')).status?.coverage,coverage);}
 assert.equal(JSON.parse(String((await store.db.get("SELECT config_json::text AS json FROM sources WHERE id='fixture'"))!.json)).status.coverage.remaining,null);
 const restored=new SourceStore(store);assert.deepEqual((await restored.getSource('fixture')).status?.coverage,coverage,'the persisted status retains unknown remaining work');
 for(const invalid of [{state:'complete',remaining:null,limitations:[]},{state:'complete',remaining:0,failed:1,limitations:[]},{state:'complete',remaining:0,limitations:['content_partial']},{window:{from:'2026-11-16T00:00:00.000Z',to:coverage.window.to}}])await assert.rejects(async ()=>await restored.reportStatus('fixture',{state:'idle',coverage:{...coverage,...invalid} as any}));
 const complete={...coverage,state:'complete' as const,remaining:0,limitations:[]};await restored.reportStatus('fixture',{state:'idle',coverage:complete});
 await restored.update('fixture',{enabled:false});await restored.update('fixture',{enabled:true});assert.deepEqual((await restored.getSource('fixture')).status?.coverage,complete,'pausing does not discard coverage');
 await restored.update('fixture',{initialSync:'new_only'});assert.equal((await restored.getSource('fixture')).status?.coverage,undefined,'a new selection policy cannot inherit old complete coverage');
 await restored.reportStatus('fixture',{state:'syncing'});assert.equal((await restored.getSource('fixture')).status?.coverage,undefined);
 await restored.reportStatus('fixture',{state:'idle',coverage:complete});await restored.resetCoverage('fixture');assert.equal((await restored.getSource('fixture')).status?.coverage,undefined);assert.equal((await restored.getSource('fixture')).status?.state,'idle','explicit range reset leaves execution state independent');
});

test('host-only sync scope versions fence ABA status writes and advance only for effective range changes',async t=>{
 const {store,sources}=await fixture(t),original=await sources.getSource('fixture'),version=original.syncScopeVersion??0,policy=original.syncPolicyVersion??0;
 assert.equal(policy,0);
 await assert.rejects(async ()=>await sources.register({id:'forged-version',name:'Generated',kind:'custom',deviceId:'synthetic',platform:'import',syncScopeVersion:500}),{statusCode:403});
 await assert.rejects(async ()=>await sources.register({id:'forged-policy',name:'Generated',kind:'custom',deviceId:'synthetic',platform:'import',syncPolicyVersion:500}),{statusCode:403});
 await assert.rejects(async ()=>await sources.update('fixture',{syncScopeVersion:500} as any),{statusCode:403});
 await assert.rejects(async ()=>await sources.update('fixture',{syncPolicyVersion:500} as any),{statusCode:403});
 await sources.reportStatus('fixture',{state:'syncing'},version);await sources.reportStatus('fixture',{state:'idle'},version);assert.equal((await sources.getSource('fixture')).syncScopeVersion,version);
 await sources.update('fixture',{enabled:false});await sources.update('fixture',{enabled:true});await sources.update('fixture',{initialSync:'all'});assert.equal((await sources.getSource('fixture')).syncPolicyVersion,policy);
 await sources.update('fixture',{initialSync:'new_only'});await sources.update('fixture',{initialSync:'all'});assert.equal((await sources.getSource('fixture')).initialSync,'all');assert.equal((await sources.getSource('fixture')).syncScopeVersion,version+2);
 assert.equal((await sources.getSource('fixture')).syncPolicyVersion,policy+2,'mode ABA has its own durable owner policy identity');
 await assert.rejects(async ()=>await sources.reportStatus('fixture',{state:'idle',coverage:{state:'complete',window:{to:'2026-11-16T00:00:00.000Z'},processed:1,remaining:0,failed:0,limitations:[],updatedAt:'2026-11-16T00:00:00.000Z'}},version),{statusCode:409});assert.equal((await sources.getSource('fixture')).status?.coverage,undefined);
 await sources.resetCoverage('fixture');assert.equal((await sources.getSource('fixture')).syncScopeVersion,version+3,'an explicit authorization/range reset fences work even when coverage is already unknown');
 assert.equal((await sources.getSource('fixture')).syncPolicyVersion,policy+2,'reauthorization withdraws the read generation without changing the approved history policy');
 const restored=new SourceStore(store);assert.equal((await restored.getSource('fixture')).syncPolicyVersion,policy+2);assert.equal((await restored.getSource('fixture')).syncScopeVersion,version+3);
 // A failed owner policy write cannot commit just one of the two versions.
 await store.db.exec("CREATE FUNCTION generated_policy_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF new.id='fixture' THEN RAISE EXCEPTION 'generated owner policy failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER generated_policy_failure BEFORE UPDATE ON sources FOR EACH ROW EXECUTE FUNCTION generated_policy_failure();");
 await assert.rejects(async ()=>await sources.update('fixture',{initialSync:'new_only'}),/generated owner policy failure/);await store.db.exec('DROP TRIGGER generated_policy_failure ON sources; DROP FUNCTION generated_policy_failure()');assert.equal((await restored.getSource('fixture')).syncScopeVersion,version+3);assert.equal((await restored.getSource('fixture')).syncPolicyVersion,policy+2);
});

test('a late asynchronous denial rolls back status, coverage and withdrawal without publishing a new grant',async t=>{
  const {sources}=await fixture(t);
  const before=await sources.getSource('fixture');
  for(const change of [
    (check:()=>Promise<void>)=>sources.reportStatus('fixture',{state:'syncing'},before.syncScopeVersion,check),
    (check:()=>Promise<void>)=>sources.resetCoverage('fixture',check),
    (check:()=>Promise<void>)=>sources.withdrawSync('fixture','permission_required',check),
  ]){
    let checks=0;
    await assert.rejects(change(async()=>{await Promise.resolve();if(++checks===2)throw Error('generated denial');}),/generated denial/);
    assert.equal(checks,2);
    assert.deepEqual(await sources.getSource('fixture'),before);
  }
});
