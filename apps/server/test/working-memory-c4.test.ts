import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {AgentTimeoutError,calculateContextBudget,estimateSerializedTokens,type QueryInput} from '@mote/agent';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {Conversations} from '../src/conversations.js';
import {WorkingMemory} from '../src/working-memory.js';
import {defaultLifecycleSettings} from '../src/memory-lifecycle.js';

const result=(answer:string,ids:string[]=[])=>({answer,citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1 as const,complete:true,ids}});
const settings={...defaultLifecycleSettings,contextCharacters:4000,summaryCharacters:1000,recentTurns:1};

async function fixture(t:test.TestContext){
 const dir=mkdtempSync(join(tmpdir(),'mote-working-c4-'));let store=await openTestStore(dir);
 t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
 const open=()=>{const conversations=new Conversations(store);return {store,conversations,working:new WorkingMemory(store,conversations)};};
 return {...open(),async restart(){await store.close();store=await openTestStore(dir);return open();}};
}

test('absolute prefix boundary survives gaps and appends but not edits or deletion inside its covered range',async t=>{
 const {store,conversations,working}=await fixture(t),id=(await conversations.main()).id;
 for(let i=0;i<4;i++)await conversations.append(await conversations.get(id),{question:'Generated question '+i},result('Generated answer '+i));
 await store.db.run('DELETE FROM conversation_turns WHERE conversation_id=$1 AND idx=1', [id]);
 const batches:string[][]=[];
 const summarize=async(input:QueryInput)=>{batches.push(input.taskContext!.turns.map(turn=>String(turn.question)));return result('Generated summary');};
 await working.compact(id,settings,summarize);
 assert.equal((await working.get(await conversations.get(id)))?.coveredThroughSeq,2);
 const old=await working.get(await conversations.get(id));
 await conversations.append(await conversations.get(id),{question:'Generated later question'},result('Generated later answer'));
 assert.deepEqual(await working.get(await conversations.get(id)),old,'appending beyond the covered prefix does not invalidate it');
 await working.compact(id,settings,summarize);
 assert.equal((await working.get(await conversations.get(id)))?.coveredThroughSeq,3);
 assert.deepEqual(batches,[['Generated question 0','Generated question 2'],['Generated question 3']]);
 await store.db.run("UPDATE conversation_turns SET json=jsonb_set(json,'{question}',to_jsonb('Generated changed question'::text)) WHERE conversation_id=$1 AND idx=2", [id]);
 assert.equal(await working.get(await conversations.get(id)),undefined);
 await working.compact(id,settings,summarize);
 await store.db.run('DELETE FROM conversation_turns WHERE conversation_id=$1 AND idx=0', [id]);
 assert.equal(await working.get(await conversations.get(id)),undefined,'a deleted earlier turn cannot shift the absolute coverage boundary');
 assert.deepEqual((await conversations.page(id,{limit:10})).turns.map(turn=>turn.seq),[2,3,4]);
});

test('small batches commit durable progress, retain the latest tail, and resume after timeout and restart',async t=>{
 const f=await fixture(t);let {conversations,working}=f;const id=(await conversations.main()).id;
 for(let i=0;i<7;i++)await conversations.append(await conversations.get(id),{question:'Generated question '+i},result('answer '+i+' '.repeat(5)+'x'.repeat(1400)));
 let calls=0;const first:string[]=[];
 await assert.rejects(working.compact(id,settings,async input=>{
   calls++;if(calls===2)throw new AgentTimeoutError();
   first.push(...input.taskContext!.turns.map(turn=>String(turn.question)));return result('Generated checkpoint');
 }),/timeout/i);
 const checkpoint=await working.get(await conversations.get(id));assert.ok(checkpoint);assert.ok(checkpoint.coveredThroughSeq<5);
 assert.equal((await conversations.page(id,{limit:20})).turns.length,7,'all original turns remain pageable');
 ({conversations,working}=await f.restart());
 assert.deepEqual(await working.get(await conversations.get(id)),checkpoint);
 const rest:string[]=[];await working.compact(id,settings,async input=>{assert.equal(input.taskContext?.previousSummary,'Generated checkpoint');rest.push(...input.taskContext!.turns.map(turn=>String(turn.question)));return result('Generated checkpoint');});
 assert.deepEqual([...first,...rest],Array.from({length:6},(_,i)=>'Generated question '+i));
 assert.equal((await working.get(await conversations.get(id)))?.coveredThroughSeq,5);
 assert.deepEqual((await working.context(await conversations.get(id),settings)).turns.map(turn=>turn.question),['Generated question 6']);
});

test('the whole request triggers compaction above 80% and reduces history toward 55%',async t=>{
 const {conversations,working}=await fixture(t),id=(await conversations.main()).id;
 for(let i=0;i<8;i++)await conversations.append(await conversations.get(id),{question:'Generated '+i},result('generated '.repeat(70)));
 const limits={...settings,contextCharacters:20000};
 const history=await working.context(await conversations.get(id),limits);
 const used=estimateSerializedTokens({turns:history.turns}).tokens;
 const window=6000;
 const budget=(currentInputTokens:number)=>calculateContextBudget({contextWindow:window,outputLimit:200,usage:{systemTokens:150,toolSchemaTokens:100,currentInputTokens,toolReserveTokens:50,historyTokens:0}});
 const atThreshold=window*0.8-500-used;
 const unchanged=await working.prepare(await conversations.get(id),limits,'Continue',async()=>assert.fail('80% still fits'),undefined,budget(atThreshold));
 assert.equal(unchanged.turns.length,8);
 let calls=0;const over=budget(atThreshold+1);
 const context=await working.prepare(await conversations.get(id),limits,'Continue',async()=>{calls++;return result('Generated compact summary');},undefined,over);
 assert.ok(calls>0);assert.ok(context.turns.length>0,'the newest tail is retained when it fits');
 assert.equal(context.turns.at(-1)?.question,'Generated 7');
 const after=estimateSerializedTokens({turns:context.turns,workingMemory:context.workingMemory}).tokens;
 assert.ok(after+over.reserves.total<=0.55*window);
 assert.ok(after+over.reserves.total>0.45*window,'compaction keeps as much recent history as fits');
 assert.equal((await conversations.get(id)).turns.length,8);
});

test('zero history allowance and oversized current input return minimal context without a preflight rejection',async t=>{
 const {conversations,working}=await fixture(t),id=(await conversations.main()).id;
 const budget=calculateContextBudget({contextWindow:1000,outputLimit:200,usage:{systemTokens:100,toolSchemaTokens:0,currentInputTokens:1200,toolReserveTokens:0,historyTokens:0}});
 assert.equal(budget.history.target,0);assert.equal(budget.request.currentInputExceedsBudget,true);
 let calls=0;
 const prepare=async ()=>working.prepare(await conversations.get(id),settings,'Continue',async()=>{calls++;return result('Generated summary');},undefined,budget);
 assert.deepEqual((await prepare()).turns,[]);assert.equal(calls,0);
 await conversations.append(await conversations.get(id),{question:'Earlier'},result('Generated history'));
 const minimal=await prepare();
 assert.deepEqual(minimal.turns,[]);assert.equal(minimal.workingMemory?.text,'Generated summary');
 assert.deepEqual(await prepare(),minimal,'a summary with no remaining turns is stable even above the estimate');
 assert.equal(calls,1);
});

test('explicit working-context reset survives restart, does not erase history, and rejects a late summary',async t=>{
 const f=await fixture(t);let {conversations,working}=f;const id=(await conversations.main()).id;
 await conversations.append(await conversations.get(id),{question:'Generated before reset'},result('Earlier answer'));
 let release!:()=>void,entered!:()=>void;const ready=new Promise<void>(resolve=>entered=resolve),wait=new Promise<void>(resolve=>release=resolve);
 const late=working.compact(id,{...settings,recentTurns:0},async()=>{entered();await wait;return result('Late summary');});
 await ready;await working.reset(id);release();await assert.rejects(late,/changed|reset/i);
 await conversations.append(await conversations.get(id),{question:'Generated after reset'},result('Later answer'));
 ({conversations,working}=await f.restart());
 assert.deepEqual((await working.context(await conversations.get(id),settings)).turns.map(turn=>turn.question),['Generated after reset']);
 assert.deepEqual((await conversations.page(id,{limit:10})).turns.map(turn=>turn.question),['Generated before reset','Generated after reset']);
 await working.compact(id,{...settings,recentTurns:0},async input=>{assert.deepEqual(input.taskContext!.turns.map(turn=>turn.question),['Generated after reset']);return result('New summary');});
 assert.equal((await working.get(await conversations.get(id)))?.coveredThroughSeq,1);
});

test('explicit references and unread attachments remain dependencies through compaction, history read, and erasure',async t=>{
 const {createHash}=await import('node:crypto'),{default:sharp}=await import('sharp'),{buildApp}=await import('../src/app.js');
 const {withFixtureOwnerModelWork}=await import('./fixtures/model-authorization.js');
 const dir=mkdtempSync(join(tmpdir(),'mote-working-c4-lineage-')),token='generated-working-owner',headers={authorization:`Bearer ${token}`};
 const config={path:(dir)+'/mote.yaml',privateCredential:{token:token,tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:dir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}}}};
 let node!:Awaited<ReturnType<typeof buildApp>>,oldTurn='',observed=false;
 const agent={configured:true,close:async()=>{},query:async(input:QueryInput)=>{
   if(input.skill==='working-memory')return result('GENERATED_SUMMARY_WITH_REFERENCES',input.contextEvidenceDependencies?.ids);
   assert.match(input.conversation?.workingMemory?.text??'',/GENERATED_SUMMARY_WITH_REFERENCES/);
   const {startBridge}=await import('../../../packages/agent/dist/bridge.js'),bridge=await startBridge(node.featureServices.archiveReader,input);
   try{
     const response=await fetch(bridge.url+'/conversation_history',{method:'POST',headers:{authorization:'Bearer '+bridge.token},body:JSON.stringify({id:oldTurn})});
     const page=await response.json() as any;assert.equal(response.status,200,JSON.stringify(page));assert.equal(page.data.items[0].id,oldTurn);observed=true;
     return {...result('GENERATED_DOWNSTREAM_AFTER_READ'),trace:bridge.trace,evidenceDependencies:bridge.evidenceDependencies,sourceContextDependencies:bridge.sourceContextDependencies};
   }finally{await bridge.close();}
 }};
 node=await buildApp(config,{backgroundWorker:false,agent});t.after(async()=>{await node.app.close();rmSync(dir,{recursive:true,force:true});});
 const sourceId='generated-c4-upload';await node.sources.register({id:sourceId,name:'Generated source',kind:'upload',deviceId:'generated',platform:'import',retention:'archive'});
 const original=randomUUID();await node.store.ingest({id:original,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-10-01T00:00:00Z',durationMs:0,ocrText:'Generated quoted evidence'});
 const bytes=await sharp({create:{width:2,height:2,channels:3,background:'#224466'}}).png().toBuffer(),hash=createHash('sha256').update(bytes).digest('hex');
 const upload=await node.files.begin({sourceId,item:{externalId:'image',revision:'1',observedAt:'2026-10-01T00:00:00Z',title:'GENERATED_ATTACHMENT',kind:'file',layer:'original',text:'',mimeType:'image/png'},sha256:hash,sizeBytes:bytes.length},()=>{});
 await node.files.part(upload.uploadId,0,bytes,()=>{});const attachment=(await node.files.commit(upload.uploadId,()=>{})).captureId;
 const id=(await node.conversations.main()).id;
 oldTurn=(await node.conversations.append(await node.conversations.get(id),{question:'GENERATED_QUOTE from attached and referenced originals',anchorEvidenceIds:[original],attachments:[{id:attachment,name:'GENERATED_ATTACHMENT',mimeType:'image/png'}]},result('GENERATED_UPSTREAM',[]))).turnId;
 const stored=(await node.conversations.get(id)).turns[0];assert.ok(stored.result!.evidenceDependencies!.ids.includes(original));assert.ok(stored.result!.evidenceDependencies!.ids.includes(attachment));
 await withFixtureOwnerModelWork(node,()=>node.working.compact(id,{...settings,recentTurns:0},async input=>{
   assert.ok(input.contextEvidenceDependencies!.ids.includes(original));assert.ok(input.contextEvidenceDependencies!.ids.includes(attachment));
   assert.ok(input.historyContext!.evidenceDependencies.ids.includes(original));assert.ok(input.historyContext!.evidenceDependencies.ids.includes(attachment));
   return node.featureServices.queryAgent(input);
 }));
 const summary=(await node.working.get(await node.conversations.get(id)))!;assert.ok(summary.evidenceDependencies.ids.includes(original));assert.ok(summary.evidenceDependencies.ids.includes(attachment));
 const follow=await node.app.inject({method:'POST',url:'/api/query',headers,payload:{conversationId:id,question:'Read the earlier dialogue'}});assert.equal(follow.statusCode,200,follow.body);assert.equal(observed,true);
 const before=await node.conversations.get(id),downstream=before.turns.at(-1)!;
 assert.ok(downstream.result!.evidenceDependencies!.ids.includes(original));assert.ok(downstream.result!.evidenceDependencies!.ids.includes(attachment));
 await node.store.invalidateConversationAnswers([original],true);
 const after=await node.conversations.get(id);assert.ok(after.turns.every(turn=>turn.evidenceDeleted));assert.equal(await node.working.get(after),undefined);
 assert.doesNotMatch(JSON.stringify(after),/GENERATED_UPSTREAM|GENERATED_DOWNSTREAM_AFTER_READ/);
 const page=await node.app.inject({url:`/api/conversations/${id}?limit=10`,headers});assert.equal(page.statusCode,200);assert.equal(page.json().turns.length,2,'erasing derived answers does not remove original dialogue entries');
});

test('existing saved message references are included even if its answer did not record a read',async t=>{
 const {store,conversations,working}=await fixture(t),original=randomUUID();
 await store.ingest({id:original,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-10-01T00:00:00Z',durationMs:0,ocrText:'Generated old original'});
 const id=(await conversations.main()).id,{turnId}=await conversations.append(await conversations.get(id),{question:'Generated quoted input',anchorEvidenceIds:[original]},result('Generated answer'));
 await store.db.run("UPDATE conversation_turns SET json=jsonb_set(jsonb_set(json,'{result,evidenceDependencies,ids}','[]'::jsonb),'{historyEvidenceDependencies,ids}','[]'::jsonb) WHERE id=$1", [turnId]);
 await working.compact(id,{...settings,recentTurns:0},async input=>{assert.deepEqual(input.contextEvidenceDependencies!.ids,[original]);assert.deepEqual(input.historyContext!.evidenceDependencies.ids,[original]);return result('Generated tracked summary',[original]);});
 assert.deepEqual((await working.get(await conversations.get(id)))!.evidenceDependencies.ids,[original]);
 await store.delete(original);assert.equal(await working.get(await conversations.get(id)),undefined);
});

test('an append during compaction does not reject the unchanged covered prefix or consume the new tail',async t=>{
 const {conversations,working}=await fixture(t),id=(await conversations.main()).id;
 await conversations.append(await conversations.get(id),{question:'Generated covered input'},result('Generated covered answer'));
 let release!:()=>void,entered!:()=>void;const ready=new Promise<void>(resolve=>entered=resolve),wait=new Promise<void>(resolve=>release=resolve);
 const pending=working.compact(id,{...settings,recentTurns:0},async()=>{entered();await wait;return result('Generated summary');});
 await ready;await conversations.append(await conversations.get(id),{question:'Generated later tail'},result('Generated later answer'));release();await pending;
 assert.equal((await working.get(await conversations.get(id)))?.coveredThroughSeq,0);
 assert.deepEqual((await working.context(await conversations.get(id),settings)).turns.map(turn=>turn.question),['Generated later tail']);
});

test('successive batches retain all earlier evidence pins and use the conversation sequence index',async t=>{
 const {store,conversations,working}=await fixture(t),id=(await conversations.main()).id,ids:string[]=[];
 for(let i=0;i<3;i++){
   const original=randomUUID();ids.push(original);
   await store.ingest({id:original,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-10-01T00:00:00Z',durationMs:0,ocrText:'Generated original '+i});
   await conversations.append(await conversations.get(id),{question:'Generated original '+i},result('Generated answer '+i,[original]));
   await working.compact(id,{...settings,recentTurns:0},async input=>{
     assert.equal(input.taskContext!.turns.length,1,'only the newly uncovered turn is sent');
     assert.deepEqual(new Set(input.contextEvidenceDependencies!.ids),new Set(ids));
     return result('Generated cumulative summary',ids);
   },i);
   assert.deepEqual(new Set((await working.get(await conversations.get(id)))!.evidenceDependencies.ids),new Set(ids));
 }
 // Make the bounded suffix selective and use the normal PostgreSQL planner.
 await store.db.run(`INSERT INTO conversation_turns(conversation_id,idx,id,json)
   SELECT $1,n,'generated-turn-'||n,jsonb_build_object('seq',n,'question','Generated turn '||n)
   FROM generate_series(100,2099) n`,[id]);
 await store.db.exec('ANALYZE conversation_turns');
 const plan=(await store.db.all('EXPLAIN SELECT idx,json FROM conversation_turns WHERE conversation_id=$1 AND idx<$2 ORDER BY idx DESC LIMIT $3',
   [id,3,2])).map(row=>String(row['QUERY PLAN'])).join(' ');
 assert.match(plan,/Index Scan Backward using conversation_turns_pkey on conversation_turns/i);
 assert.doesNotMatch(plan,/Seq Scan|Sort/);
});

test('an escaped summary that leaves no room for another span fails before another model call',async t=>{
 const {conversations,working}=await fixture(t),id=(await conversations.main()).id;
 await conversations.append(await conversations.get(id),{question:'Generated long turn'},result('x'.repeat(8000)));
 let calls=0;
 await assert.rejects(working.compact(id,{...settings,recentTurns:0},async input=>{
   calls++;assert.ok(JSON.stringify(input.taskContext).length<=settings.contextCharacters);
   return result('\u0001'.repeat(900));
 }),/budget/i);
 assert.equal(calls,1);assert.equal(await working.get(await conversations.get(id)),undefined);assert.equal((await conversations.page(id,{limit:10})).turns[0].result!.answer.length,8000);
});

test('chat keeps a bounded tail when an escaped summary cannot fit the next compaction span',async t=>{
 const {conversations,working}=await fixture(t),id=(await conversations.main()).id;
 await conversations.append(await conversations.get(id),{question:'Generated long turn'},result('x'.repeat(8000)));
 let calls=0;
 const context=await working.prepare(await conversations.get(id),settings,'Continue',async()=>{
   calls++;return result('\u0001'.repeat(900));
 });
 assert.equal(calls,1);
 assert.equal(context.omittedTurns,1);
 assert.equal(context.workingMemory,undefined);
 assert.equal((await conversations.get(id)).turns[0].result!.answer.length,8000);
});

test('an older caller snapshot cannot delete a newer valid summary',async t=>{
 const {conversations,working}=await fixture(t),id=(await conversations.main()).id;
 await conversations.append(await conversations.get(id),{question:'Generated first turn'},result('Generated first answer'));
 const older=await conversations.get(id);
 await conversations.append(await conversations.get(id),{question:'Generated second turn'},result('Generated second answer'));
 await working.compact(id,{...settings,recentTurns:0},async()=>result('Generated newer summary'));
 const current=await working.get(await conversations.get(id));assert.equal(current!.coveredThroughSeq,1);
 assert.equal(await working.get(older),undefined);
 assert.deepEqual(await working.get(await conversations.get(id)),current);
});

test('a pinned Material reference without a tool read keeps its actual anchors and original dependencies',async t=>{
 const {MaterialStore,materialId}=await import('../src/materials.js');
 const {store,conversations,working}=await fixture(t),materials=new MaterialStore(store),original=randomUUID();
 await store.ingest({id:original,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-10-01T00:00:00Z',durationMs:0,ocrText:'Generated Material original'});
 const material=await materials.publish({id:materialId('generated-c4','doc'),kind:'mote.note',schemaVersion:1,title:'Generated Material',origin:{sourceId:'generated-c4',externalId:'doc',deviceId:'generated'},members:[{id:original,kind:'capture',ref:'capture:'+original}],blocks:[{id:'body',kind:'text',format:'plain',text:'Generated Material original',memberIds:[original]}],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}});
 const anchor=(await materials.evidenceIds(material.ref))[0],id=(await conversations.main()).id;
 await conversations.append(await conversations.get(id),{question:'Generated question about this Material',anchorMaterialRef:material.ref},result('Generated answer'));
 await working.compact(id,{...settings,recentTurns:0},async input=>{
   assert.ok(input.contextEvidenceDependencies!.ids.includes(anchor));assert.ok(input.contextEvidenceDependencies!.ids.includes(original));
   assert.ok(input.historyContext!.evidenceDependencies.ids.includes(anchor));assert.ok(input.historyContext!.evidenceDependencies.ids.includes(original));return result('Generated tracked Material summary',[anchor,original]);
 });
 assert.ok((await working.get(await conversations.get(id)))!.evidenceDependencies.ids.includes(anchor));
 assert.ok((await working.get(await conversations.get(id)))!.evidenceDependencies.ids.includes(original));
 await store.invalidateMemoryEvidence(original);assert.equal((await working.get(await conversations.get(id)))?.text,'Generated tracked Material summary','non-destructive revision preserves committed working summary');
 await store.invalidateMemoryEvidence(original,true,false);assert.equal(await working.get(await conversations.get(id)),undefined,'explicit privacy erasure clears dependent working summary');
});

test('cancellation prevents a late model response from publishing a summary',async t=>{
 const {conversations,working}=await fixture(t),id=(await conversations.main()).id,controller=new AbortController();
 await conversations.append(await conversations.get(id),{question:'Generated cancellable turn'},result('Generated retained answer'));
 let release!:()=>void,entered!:()=>void;const ready=new Promise<void>(resolve=>entered=resolve),wait=new Promise<void>(resolve=>release=resolve);
 const pending=working.compact(id,{...settings,recentTurns:0},async()=>{entered();await wait;return result('Generated late answer');},undefined,{signal:controller.signal,commit:async write=>await write()});
 await ready;controller.abort();release();await assert.rejects(pending);
 assert.equal(await working.get(await conversations.get(id)),undefined);assert.equal((await conversations.page(id,{limit:10})).turns[0].result!.answer,'Generated retained answer');
});

test('a slower competing compactor cannot overwrite a newer committed summary',async t=>{
 const {store,conversations,working}=await fixture(t),id=(await conversations.main()).id,other=new WorkingMemory(store,conversations);
 await conversations.append(await conversations.get(id),{question:'Generated concurrent turn'},result('Generated answer'));
 let release!:()=>void,entered!:()=>void;const ready=new Promise<void>(resolve=>entered=resolve),wait=new Promise<void>(resolve=>release=resolve);
 const slow=working.compact(id,{...settings,recentTurns:0},async()=>{entered();await wait;return result('Generated obsolete summary');});
 await ready;await other.compact(id,{...settings,recentTurns:0},async()=>result('Generated current summary'));release();
 await assert.rejects(slow,/changed/i);assert.equal((await other.get(await conversations.get(id)))?.text,'Generated current summary');
});
