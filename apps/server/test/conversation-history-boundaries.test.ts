import {rejectPgWrites} from './fixtures/pg-writer.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import type {QueryInput} from '@mote/agent';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {materialId} from '../src/materials.js';
import {defaultLifecycleSettings} from '../src/memory-lifecycle.js';
import {dingtalkTranscript} from '../src/connectors/dingtalk-recordings.js';
import {Conversations} from '../src/conversations.js';

const token='generated-history-boundary-owner',headers={authorization:`Bearer ${token}`};
const config=(dataDir:string):ConfigurationPlatformOptions=>({path:(dataDir)+'/mote.yaml',privateCredential:{token:token,tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}}}});

for(const erase of ['retire','forget'] as const)test(`Material revision preserves historical locators and follow-ups; ${erase} applies its distinct retention boundary`,async t=>{
 const dir=await mkdtemp(join(tmpdir(),'mote-history-material-')),seen:QueryInput[]=[];let ids:string[]=[];
 const agent={configured:true,close:async()=>{},query:async(input:QueryInput)=>{seen.push(input);return {answer:'Generated historical paper-glider proposal.',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1 as const,complete:true,ids}};}};
 let node=await buildApp(config(dir),{backgroundWorker:false,agent});t.after(async()=>{await node.app.close();await rm(dir,{recursive:true,force:true});});
 const sourceId='generated-material-history';await node.sources.register({id:sourceId,name:'Generated material',kind:'custom',deviceId:'generated',platform:'import'});
 const original={id:randomUUID()};await node.store.ingest({id:original.id,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-10-01T00:00:00Z',durationMs:0,ocrText:'Generated original text.'});
 const draft=(text:string)=>({id:materialId(sourceId,'body'),kind:'mote.message',schemaVersion:1,title:'Generated material',origin:{sourceId,externalId:'body',deviceId:'generated'},members:[{id:original.id,kind:'capture',ref:'capture:'+original.id}],blocks:[{id:'body',kind:'text' as const,format:'plain',text,memberIds:[original.id]}],coverage:{state:'complete' as const},fidelity:{state:'derived' as const},retention:{original:'retained' as const,policy:'keep' as const}});
 const old=await node.materials.publish(draft('Generated original text.'));ids=await node.materials.evidenceIds(old.ref);
 const initial=await node.app.inject({method:'POST',url:'/api/query',headers,payload:{question:'Discuss generated alternatives'}});assert.equal(initial.statusCode,200,initial.body);const conversationId=initial.json().conversationId;
 const saved=(await node.app.inject({url:`/api/conversations/${conversationId}`,headers})).json().turns[0].result;
 const current=await node.materials.publish(draft('Generated revised text.'),{expectedRevision:old.revision});
 const history=(await node.app.inject({url:`/api/conversations/${conversationId}`,headers})).json();assert.equal(history.turns[0].evidenceDeleted,undefined);assert.equal(history.turns[0].evidenceStale,true);assert.deepEqual(history.turns[0].result,saved);
 assert.equal(await node.materials.isCurrentEvidence(ids[0]),false);assert.deepEqual(await node.featureServices.evidenceReader.agent({diagnostics:node.diagnostics}).evidence({ids}),[],'history never grants a fresh original read');
 ids=[];await node.app.close();node=await buildApp(config(dir),{backgroundWorker:false,agent});
 for(let i=0;i<2;i++){const follow=await node.app.inject({method:'POST',url:'/api/query',headers,payload:{conversationId,question:'Explain the earlier proposal '+i}});assert.equal(follow.statusCode,200,follow.body);assert.match(seen.at(-1)!.conversation!.turns[0].answer,/paper-glider/);assert.equal(seen.at(-1)!.conversation!.turns[0].evidenceStale,true);}
 if(erase==='retire')await node.materials.retire(current.id,{expectedRevision:current.revision});else await node.materials.forget(current.id);
 const erased=(await node.app.inject({url:`/api/conversations/${conversationId}`,headers})).json();assert.equal(erased.turns.length,3);assert.ok(erased.turns.every((turn:any)=>turn.evidenceDeleted));assert.doesNotMatch(JSON.stringify(erased),/paper-glider/);
});

for(const mutation of ['revise','delete'] as const)test(`late compaction cannot restore history after ${mutation}`,async t=>{
 const dir=await mkdtemp(join(tmpdir(),'mote-history-compaction-'));let ids:string[]=[];
 const reply=(answer:string)=>({answer,citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1 as const,complete:true,ids}});
 const node=await buildApp(config(dir),{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async()=>reply('Generated preserved initial proposal.')}});
 t.after(async()=>{await node.app.close();await rm(dir,{recursive:true,force:true});});
 const id=randomUUID();await node.store.ingest({id,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-10-01T00:00:00Z',durationMs:0,ocrText:'Generated evidence.'});ids=[id];
 const first=await node.app.inject({method:'POST',url:'/api/query',headers,payload:{question:'Generated initial request'}});assert.equal(first.statusCode,200,first.body);const conversationId=first.json().conversationId;
 const pending=node.working.compact(conversationId,{...defaultLifecycleSettings,recentTurns:0},async()=>{
  if(mutation==='delete')await node.store.delete(id);else await node.store.invalidateMemoryEvidence(id);
  return reply('Generated late summary which must never commit.');
 });
 await assert.rejects(pending,/Conversation changed/);
 const current=await node.conversations.get(conversationId);assert.equal(await node.working.get(current),undefined);
 if(mutation==='delete'){assert.equal(current.turns[0].evidenceUnavailable,true);assert.equal(current.turns[0].evidenceDeleted,undefined);assert.match(JSON.stringify(current),/preserved initial proposal/);}
 else{assert.equal(current.turns[0].evidenceStale,true);assert.equal(current.turns[0].result!.answer,'Generated preserved initial proposal.');}
});

test('historical permission receipts never exempt newly disclosed restricted result evidence',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'mote-history-new-dependency-'));let ids:string[]=[];let calls=0;
 const node=await buildApp(config(dir),{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async()=>{calls++;return {answer:'Generated result.',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1 as const,complete:true,ids}};}}});
 t.after(async()=>{await node.app.close();await rm(dir,{recursive:true,force:true});});
 const original=randomUUID(),restricted=randomUUID();
 for(const id of [original,restricted])await node.store.ingest({id,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-10-01T00:00:00Z',durationMs:0,ocrText:'Generated independent evidence.'});
 ids=[original];const first=await node.app.inject({method:'POST',url:'/api/query',headers,payload:{question:'Generated initial request'}});assert.equal(first.statusCode,200,first.body);
 await node.store.invalidateMemoryEvidence(original);await node.store.delete(restricted);ids=[restricted];
 const next=await node.app.inject({method:'POST',url:'/api/query',headers,payload:{conversationId:first.json().conversationId,question:'Generated follow-up'}});assert.equal(next.statusCode,409,next.body);assert.equal(calls,2,'the new result is rejected after model execution');
 const history=await node.conversations.get(first.json().conversationId);assert.ok(history.turns.filter(turn=>turn.result).every(turn=>turn.result!.runId===first.json().runId),'restricted new prose never publishes');
});

test('pagination-only recording reimports preserve old answer and original version dependencies',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'mote-history-pagination-'));let ids:string[]=[];
 const node=await buildApp(config(dir),{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async()=>({answer:'Generated recording proposal.',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1 as const,complete:true,ids}})}});
 t.after(async()=>{await node.app.close();await rm(dir,{recursive:true,force:true});});
 const sourceId='generated-pagination-history';await node.sources.register({id:sourceId,name:'Generated recording',kind:'local-files',deviceId:'generated',platform:'import',retention:'archive'});
 const metadata={externalId:'generated-recording',title:'Generated recording',kind:'file',deleted:false,observedAt:'2026-10-01T00:00:00Z',document:{contentRole:'transcript' as const,timeBasis:'unknown' as const}};
 const transcript=(pages:number)=>dingtalkTranscript({taskUuid:'generated-recording',complete:true,pages,paragraphList:[{paragraph:'Generated complete recording words.'}]},5000);
 const firstExport=transcript(4),nextExport=transcript(2);assert.deepEqual(nextExport.transcript,firstExport.transcript);
 const first=await node.files.transcriptRevision(sourceId,metadata,firstExport.rawText,firstExport.transcript!,()=>{});ids=[first.id,...(await node.files.chunks(first.id)).map(chunk=>chunk.id)];
 const saved=await node.app.inject({method:'POST',url:'/api/query',headers,payload:{question:'Generated recording question'}});assert.equal(saved.statusCode,200,saved.body);const conversationId=saved.json().conversationId;
 const before=(await node.conversations.get(conversationId)).turns[0];
 await node.files.transcriptRevision(sourceId,{...metadata,observedAt:'2026-10-02T00:00:00Z'},nextExport.rawText,nextExport.transcript!,()=>{});
 const after=(await node.conversations.get(conversationId)).turns[0];assert.equal(after.evidenceDeleted,undefined);assert.deepEqual(after.result,before.result);assert.ok(after.result!.evidenceDependencies!.ids.includes(first.id),'old locators are not retargeted by a transport-only import');
});

for(const nested of [false,true])test(`legacy history receipt backfill rolls back both the turn and quota metadata on failure (${nested?'nested':'standalone'})`,async t=>{
 const dir=await mkdtemp(join(tmpdir(),'mote-history-backfill-')),node=await buildApp(config(dir),{backgroundWorker:false});
 t.after(async()=>{await node.app.close();await rm(dir,{recursive:true,force:true});});
 const saved=await node.conversations.append(undefined,{question:'Generated legacy request'},{answer:'Generated legacy answer.',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1,complete:true,ids:[]}}),db=node.store.db;
 await db.run("UPDATE conversation_turns SET json=(json #- '{historyEvidenceDependencies}') WHERE conversation_id=$1", [saved.conversationId]);
 const size=async()=>Buffer.byteLength(JSON.stringify((await db.get('SELECT json FROM conversation_turns WHERE id=$1',[saved.turnId]))!.json));
 const before=await size();
 await db.run("UPDATE conversations SET json=jsonb_set(json,'{bytes}',to_jsonb($1::bigint)) WHERE id=$2",[before,saved.conversationId]);
 const snapshot=async()=>db.get(`SELECT t.json AS turn,c.json AS conversation FROM conversation_turns t
    JOIN conversations c ON c.id=t.conversation_id WHERE t.id=$1`,[saved.turnId]);
 const prior=await snapshot(),restore=await rejectPgWrites(node.store,'conversations','UPDATE');
 const backfill=async()=>{
  await assert.rejects(new Conversations(node.store).backfillHistoryReceipts(),{code:'P0001',message:'Generated PostgreSQL write failure'});
  assert.equal(db.inTransaction,nested,'migration failure preserves the caller transaction boundary');
  assert.deepEqual(await snapshot(),prior,'failed migration cannot commit a receipt without its quota metadata');
  await restore();await new Conversations(node.store).backfillHistoryReceipts();
  assert.ok((await node.conversations.get(saved.conversationId)).turns[0].historyEvidenceDependencies);
  const after=await size();assert.ok(after>before);
  assert.equal((await db.get("SELECT (json->>'bytes')::bigint n FROM conversations WHERE id=$1",[saved.conversationId]))!.n,after);
 };
 if(nested)await db.transaction(backfill);else await backfill();
 assert.equal(db.inTransaction,false);
});
