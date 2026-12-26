import {withFixtureOwnerModelWork} from './fixtures/model-authorization.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createBackup,restoreBackup} from '../../../scripts/vault-backup.mjs';
import {syncContextArtifactEdges} from '../src/evidence-links.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';
import {checkInstallRetry,assertNativeSearchIndexes} from './helpers/pg-catalog.js';
import type {QueryInput} from '@mote/agent';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {defaultLifecycleSettings} from '../src/memory-lifecycle.js';
import {askQuery} from './helpers/query-run.js';

const token='generated-cache-history-owner',headers={authorization:`Bearer ${token}`,'content-type':'application/json'};
const config=(dataDir:string):ConfigurationPlatformOptions=>({path:(dataDir)+'/mote.yaml',privateCredential:{token:token,tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}}}});
const result=(ids:string[],answer='Generated answer based on the first interpretation.')=>({answer,citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1 as const,complete:true,ids}});
async function fixture(t:any){
 const directory=await mkdtemp(join(tmpdir(),'mote-cache-history-integration-'));let ids:string[]=[],calls=0,hook:(()=>Promise<unknown>)|undefined;const seen:QueryInput[]=[];
 const agent={configured:true,close:async()=>{},query:async(input:QueryInput)=>{calls++;seen.push(input);await hook?.();return result(ids);}};
 let node=await buildApp(config(directory),{backgroundWorker:false,agent}),base=await node.app.listen({host:'127.0.0.1',port:0});
 t.after(async()=>{await node.app.close();await rm(directory,{recursive:true,force:true});});
 const request=async(path:string,payload?:unknown)=>{const response=await fetch(base+path,{headers,...(payload?{method:'POST',body:JSON.stringify(payload)}:{})});return {status:response.status,body:await response.json() as any};};
 const runQueryHttp=async(input:Record<string,unknown>)=>{
  const id=randomUUID(),admitted=await request('/api/query-runs',{id,input});
  assert.equal(admitted.status,202,JSON.stringify(admitted.body));
  for(let attempt=0;attempt<500;attempt++){
   const run=(await request('/api/query-runs/'+id)).body;
   if(run.status!=='running')return run;
   await new Promise(resolve=>setTimeout(resolve,10));
  }
  throw Error('Generated query run did not settle');
 };
 const original=randomUUID();await node.store.ingest({id:original,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-10-01T00:00:00Z',durationMs:0,ocrText:'Generated original evidence.'});
 const artifactId='a'.repeat(64),inputs=[{id:original,fingerprint:(await node.store.archive.fingerprint(original))!}],save=(revision='1'.repeat(64),text='Generated first interpretation.')=>node.store.archive.save(artifactId,'generated-group',revision,{kind:'semantic',text,metadata:{}},inputs,'generated','1','generated');
 await save();ids=[artifactId];
 const saved=await runQueryHttp({question:'Generated initial question'});assert.equal(saved.status,'completed',JSON.stringify(saved));
 return {get node(){return node;},original,artifactId,save,request,runQueryHttp,conversationId:saved.conversationId as string,seen,calls:()=>calls,setIds:(value:string[])=>{ids=value;},setHook:(value?:()=>Promise<unknown>)=>{hook=value;},async restart(){await node.app.close();node=await buildApp(config(directory),{backgroundWorker:false,agent});base=await node.app.listen({host:'127.0.0.1',port:0});}};
}

for(const operation of ['replacement','eviction','parent-cascade'] as const)test(`context ${operation} preserves historical HTTP answers and committed working summaries, revokes snapshots, and retains submitted dialogue on ordinary original deletion`,async t=>{
 const f=await fixture(t),history=async()=>(await f.request('/api/conversations/'+f.conversationId)).body;
 const before=await history();await f.save();assert.deepEqual(await history(),before,'exact replay must not expire dialogue');
 await f.node.working.compact(f.conversationId,{...defaultLifecycleSettings,recentTurns:0},async()=>result([],'Generated historical summary.'));
 assert.ok((await f.node.working.get(await f.node.conversations.get(f.conversationId))));
 const frozen=await f.node.working.context(await f.node.conversations.get(f.conversationId),defaultLifecycleSettings);
 if(operation==='replacement')await f.save('2'.repeat(64),'Generated corrected interpretation.');
 else if(operation==='eviction')await f.node.store.archive.evict([f.artifactId]);
 else {
  const parent=await f.node.store.archive.save('b'.repeat(64),'generated-parent','1'.repeat(64),{kind:'semantic',text:'Generated parent',metadata:{}},[{id:f.original,fingerprint:(await f.node.store.archive.fingerprint(f.original))!}],'generated','1','generated');
  await syncContextArtifactEdges(f.node.store.db,f.artifactId,[{id:f.original}],[parent],[]);
  assert.deepEqual((await f.node.store.archive.evict([parent.id])).sort(),[f.artifactId,parent.id]);
 }
 const after=await history();assert.deepEqual(after.turns[0].result,before.turns[0].result);assert.equal(after.turns[0].evidenceDeleted,undefined);assert.equal(after.turns[0].evidenceStale,true);assert.ok(after.revision>before.revision);
 assert.equal((await f.node.working.get(await f.node.conversations.get(f.conversationId)))?.text,'Generated historical summary.','non-destructive context updates keep committed working summaries');
 const calls=f.calls();await assert.rejects(withFixtureOwnerModelWork(f.node,()=>f.node.featureServices.queryAgent({question:'Generated frozen replay',conversation:frozen})),/Conversation changed/);assert.equal(f.calls(),calls,'expired snapshots never enter the provider');
 f.setIds([]);await f.restart();const followup=await f.runQueryHttp({conversationId:f.conversationId,question:'Discuss the earlier proposal'});assert.equal(followup.status,'completed',JSON.stringify(followup));assert.equal(f.seen.at(-1)!.conversation!.workingMemory?.text,'Generated historical summary.');
 await f.node.store.delete(f.original);const retained=await history();assert.ok(retained.turns.every((turn:any)=>turn.evidenceUnavailable&&!turn.evidenceDeleted));assert.ok(retained.turns.every((turn:any)=>turn.result.answer==='Generated answer based on the first interpretation.'));assert.deepEqual(await f.node.store.evidence([f.original]),[]);assert.equal((await f.node.working.get(await f.node.conversations.get(f.conversationId)))?.text,'Generated historical summary.','ordinary single-record delete preserves committed working summary');
 // Explicit privacy invalidation remains distinct from the approved ordinary-delete policy.
 await f.node.store.invalidateConversationAnswers([f.original],true);const erased=await history();assert.ok(erased.turns.every((turn:any)=>turn.evidenceDeleted));assert.doesNotMatch(JSON.stringify(erased),/Generated answer based/);assert.equal((await f.node.working.get(await f.node.conversations.get(f.conversationId))),undefined);
});

for(const stage of ['model-result','summary'] as const)test(`changed context rejects a late ${stage} against the frozen conversation`,async t=>{
 const f=await fixture(t),change=()=>f.save('2'.repeat(64),'Generated corrected interpretation.');f.setIds([]);
 if(stage==='model-result'){
  f.setHook(change);const run=await f.runQueryHttp({conversationId:f.conversationId,question:'Generated in-flight follow-up'});assert.equal(run.status,'failed',JSON.stringify(run));f.setHook();
 }else await assert.rejects(f.node.working.compact(f.conversationId,{...defaultLifecycleSettings,recentTurns:0},async()=>{await change();return result([],'Generated late summary.');}),/Conversation changed/);
 const conversation=await f.node.conversations.get(f.conversationId);assert.equal(conversation.turns.filter(turn=>turn.result).length,1);assert.equal(conversation.turns[0].evidenceStale,true);assert.equal(await f.node.working.get(conversation),undefined);
});

test('startup installs the context-history lifecycle and a failed expiry rolls back the artifact and dialogue together',async t=>{
 const f=await fixture(t);
 await f.node.store.db.exec('DROP INDEX evidence_links_target');
 await f.restart();
 const store=f.node.store,before=await f.node.conversations.get(f.conversationId),artifact=await store.archive.get(f.artifactId);
 assert.ok(await store.db.get("SELECT FROM pg_indexes WHERE indexname='evidence_links_target'"));
 const restore=await rejectPgWrites(store,'conversations','UPDATE');
 await assert.rejects(f.save('2'.repeat(64),'Generated corrected interpretation.'),{code:'P0001'});
 assert.deepEqual(await f.node.conversations.get(f.conversationId),before,'failed deletion cannot commit partial history invalidation');
 assert.deepEqual(await store.archive.get(f.artifactId),artifact,'the previous artifact remains intact for retry');
 await restore();
 await f.save('2'.repeat(64),'Generated corrected interpretation.');
 assert.equal((await f.node.conversations.get(f.conversationId)).turns[0].evidenceStale,true);
});

// The SQLite deletion hook is now an explicit transaction following evidence_links.
// Fault its actual reverse-index installation and verify the previous graph survives.
for(const nested of [false,true])test(`failed history index installation preserves context dependencies (${nested?'nested':'standalone'})`,async t=>{
 const f=await fixture(t),db=f.node.store.db;
 const links=()=>db.all('SELECT * FROM evidence_links WHERE owner_id=$1',[f.artifactId]);
 const before=await links();assert.ok(before.length);
 await db.exec('DROP INDEX evidence_links_target');
 await checkInstallRetry(db,'evidence_links_target',nested);
 assert.deepEqual(await links(),before);
 await f.save('2'.repeat(64),'Generated corrected interpretation.');
 assert.equal((await f.node.conversations.get(f.conversationId)).turns[0].evidenceStale,true);
});

test('real backup and restore retain conversation authority while transactional PostgreSQL cache eviction stays atomic and later ordinary deletion preserves submitted generations',async t=>{
 const f=await fixture(t),directory=await mkdtemp(join(tmpdir(),'mote-context-history-backup-')),snapshot=join(directory,'snapshot'),target=join(directory,'restored');
 let restored:Awaited<ReturnType<typeof buildApp>>|undefined;
 t.after(async()=>{await restored?.app.close();await rm(directory,{recursive:true,force:true});});
 const childId='c'.repeat(64);await f.node.store.archive.save(childId,'generated-child','1'.repeat(64),{kind:'semantic',text:'Generated child context',metadata:{}},[],'generated','1','generated',[],[{id:f.artifactId,revision:'1'.repeat(64)}]);
 await f.node.working.compact(f.conversationId,{...defaultLifecycleSettings,recentTurns:0},async()=>result([],'Generated retained summary.'));
 const before=await f.node.conversations.get(f.conversationId);await f.node.app.close();
 await createBackup(f.node.store.directory,snapshot);
 await restoreBackup(target,snapshot);
 const seen:QueryInput[]=[],agent={configured:true,close:async()=>{},query:async(input:QueryInput)=>{seen.push(input);return result([]);}};
 restored=await buildApp(config(target),{backgroundWorker:false,agent});
 const ask=async()=>{await askQuery(restored!.app,headers,{conversationId:f.conversationId,question:'Discuss the retained generated proposal'});};
 assert.deepEqual(await restored.conversations.get(f.conversationId),before);await ask();assert.match(seen.at(-1)!.conversation!.workingMemory!.text,/retained summary/);
 const {db,archive}=restored.store;
 await assertNativeSearchIndexes(db);
 const turns=()=>db.all('SELECT id,json FROM conversation_turns ORDER BY id');
 const revision=()=>db.get('SELECT json FROM conversations WHERE id=$1',[f.conversationId]);
 const artifacts=()=>db.all("SELECT id FROM item_outputs WHERE kind='ctx_artifact' AND id=ANY($1) ORDER BY id",[[f.artifactId,childId]]);
 const summary=()=>db.get('SELECT value FROM runtime_state WHERE key=$1',['wm:'+f.conversationId]);
 const savedTurns=await turns(),savedRevision=await revision(),savedSummary=await summary();
 assert.ok(savedSummary);
 const restore=await rejectPgWrites(restored.store,'conversation_turns','UPDATE');
 await db.transaction(async()=>{
  await assert.rejects(archive.evict([f.artifactId]),{code:'P0001'});
  assert.equal(db.inTransaction,true);
  assert.deepEqual(await turns(),savedTurns);
  assert.deepEqual(await revision(),savedRevision);
  assert.deepEqual(await artifacts(),[{id:f.artifactId},{id:childId}]);
  assert.deepEqual(await summary(),savedSummary);
 });
 await restore();
 await archive.evict([f.artifactId]);
 assert.deepEqual(await artifacts(),[]);
 assert.deepEqual(await summary(),savedSummary,'eviction preserves committed working summaries');
 const changed=await restored.conversations.get(f.conversationId);assert.ok(changed.turns.every(turn=>turn.evidenceStale&&!turn.evidenceDeleted));assert.deepEqual(changed.turns[0].result,before.turns[0].result);
 await restored.app.close();restored=await buildApp(config(target),{backgroundWorker:false,agent});await ask();assert.equal(seen.at(-1)!.conversation!.workingMemory?.text,'Generated retained summary.');
 await restored.store.delete(f.original);const retained=await restored.conversations.get(f.conversationId);assert.equal(retained.turns.length,3);assert.ok(retained.turns.every(turn=>turn.evidenceUnavailable&&!turn.evidenceDeleted));assert.ok(retained.turns.every(turn=>turn.result?.answer==='Generated answer based on the first interpretation.'));assert.deepEqual(await restored.store.evidence([f.original]),[]);assert.equal((await restored.working.get(retained))?.text,'Generated retained summary.');
 await restored.store.invalidateConversationAnswers([f.original],true);const erased=await restored.conversations.get(f.conversationId);assert.ok(erased.turns.every(turn=>turn.evidenceDeleted));assert.doesNotMatch(JSON.stringify(erased),/Generated answer based|Generated retained summary/);assert.equal(await restored.working.get(erased),undefined);
});
