import {openTestStore} from './helpers/pg-test-harness.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';
import {fixtureMemoryResult} from './fixtures/memory-result.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {buildApp,type QueryAgent} from '../src/app.js';
import {Conversations} from '../src/conversations.js';
import {EvidenceStore as Store,StoreError} from '../src/evidence-store.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import type {QueryInput} from '@mote/agent';
import {admitQueryRun,askQuery,runQuery,waitQueryRun} from './helpers/query-run.js';

const token='generated-conversation-owner-token',headers={authorization:`Bearer ${token}`};
const answer=(text='Generated assistant reply')=>({answer:text,citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1 as const,complete:true,ids:[] as string[]}});
const config=(dataDir:string):ConfigurationPlatformOptions=>({path:(dataDir)+'/mote.yaml',privateCredential:{token:token,tokenPath:'fixture-only'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}}}});
const agent=(query:QueryAgent['query']):QueryAgent=>({configured:true,query,close:async()=>{}});

test('server conversations survive restart, preserve follow-up dialogue and allow explicit scope changes',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-conversations-')),seen:QueryInput[]=[];
  let running=await buildApp(config(dir),{agent:agent(async input=>{seen.push(input);return answer('Synthetic first answer');})});
  t.after(async()=>{await running.app.close();rmSync(dir,{recursive:true,force:true});});
  const scope={after:'2026-09-01T00:00:00Z',before:'2026-09-02T00:00:00Z',deviceId:'generated-phone',timeZone:'Asia/Shanghai'};
  const {conversationId,turnId}=await askQuery(running.app,headers,{question:'关于我那份合成观测笔记',...scope});
  assert.ok(conversationId&&turnId);assert.equal(seen[0].conversation,undefined);
  await running.app.close();
  running=await buildApp(config(dir),{agent:agent(async input=>{seen.push(input);return answer('Synthetic continued answer');})});
  const list=await running.app.inject({url:'/api/conversations',headers});assert.equal(list.statusCode,404);
  assert.equal((await running.app.inject({url:'/api/conversations?limit=30',headers})).statusCode,404);
  assert.equal((await running.app.inject({method:'POST',url:'/api/conversations',headers,payload:{}})).statusCode,404);
  assert.equal((await running.app.inject({method:'PUT',url:'/api/conversations/main',headers,payload:{id:conversationId}})).statusCode,404);
  assert.equal((await running.app.inject({method:'DELETE',url:`/api/conversations/${conversationId}`,headers})).statusCode,404);
  const stored=(await new Conversations(running.store).list()).items;assert.equal(stored[0].id,conversationId);assert.equal(stored[0].title,'关于我那份合成观测笔记');
  assert.equal((await running.app.inject({url:'/api/conversations/main',headers})).statusCode,200);
  const next=await askQuery(running.app,headers,{conversationId,question:'继续解释它'});
  assert.equal(next.conversationId,conversationId);assert.notEqual(next.turnId,turnId);
  assert.equal(seen[1].deviceId,undefined);assert.equal(seen[1].after,undefined);assert.equal(seen[1].before,undefined);assert.equal(seen[1].timeZone,scope.timeZone);
  assert.equal(seen[1].conversation!.historyContext?.conversationId,conversationId);
  const {historyContext:_authority,...visibleContext}=seen[1].conversation!;
  assert.deepEqual(visibleContext,{turns:[{question:'关于我那份合成观测笔记',answer:'Synthetic first answer',scope,createdAt:seen[1].conversation!.turns[0].createdAt}],omittedTurns:0,evidenceDependencies:{version:1,complete:true,ids:[]}});
  const detail=(await running.app.inject({url:`/api/conversations/${conversationId}`,headers})).json();
  assert.equal(detail.turnCount,2);assert.deepEqual(detail.turns.map((turn:any)=>turn.question),['关于我那份合成观测笔记','继续解释它']);
  assert.equal(detail.turns[0].result.answer,'Synthetic first answer');
  const reference=await running.app.inject({url:`/api/conversations/${conversationId}/references/${randomUUID()}`,headers});
  assert.equal(reference.statusCode,200);assert.equal(reference.json().available,false);
  await askQuery(running.app,headers,{conversationId,question:'使用全部资料继续',after:null,before:null,deviceId:null,timeZone:'UTC'});
  assert.equal(seen[2].after,undefined);assert.equal(seen[2].deviceId,undefined);assert.equal(seen[2].timeZone,'UTC');
  assert.equal((await admitQueryRun(running.app,headers,{conversationId,question:'invalid',conversation:{turns:[]}})).response.statusCode,400);
  assert.equal((await admitQueryRun(running.app,headers,{conversationId,question:'invalid',before:'2026-09-01T00:00:00Z',after:'2026-09-02T00:00:00Z'})).response.statusCode,400);
});

test('new answers receive bounded visible memory leads and respect explicit archive scope',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-opening-memory-')),seen:QueryInput[]=[];
  const {app,sources,memories,store}=await buildApp(config(dir),{agent:agent(async input=>{seen.push(input);return answer();})});
  t.after(async()=>{await app.close();rmSync(dir,{recursive:true,force:true});});
  await sources.register({id:'generated',name:'Generated',kind:'custom',deviceId:'fixture',platform:'import'});
  async function card(key:string,quote:string,validity:{validFrom?:string;validUntil?:string}={}){
    const original=await sources.upsert('generated',{externalId:key,text:quote,revision:'1',observedAt:'2026-09-18T00:00:00Z',title:'Generated',kind:'file',layer:'original'});
    const result={answer:JSON.stringify({memories:[{title:`Generated ${key}`,statement:`${quote} [${original.id}]`,uncertainty:'Only in this fixture',admission:{layer:'memory',reason:'Generated project choice for future reference',scope:'Generated project',attribution:'user'},...validity,evidenceIds:[original.id],evidence:[{id:original.id,quote}]}]}),citations:[{id:original.id,capturedAt:'2026-09-18T00:00:00Z',appName:'Generated',excerpt:quote}],trace:[],runId:randomUUID()};
    return {original,memory:(await memories.extract(await fixtureMemoryResult(memories,result),'fixture',{})).items[0]};
  }
  const validity={validFrom:'2026-09-18T00:00:00Z',validUntil:'2099-09-19T00:00:00Z'};
  const published=await card('published','Generated published project choice applies from 2026-09-18 until 2099-09-19.',validity);
  const proposed=await card('proposed','Generated proposed project choice');
  assert.equal(proposed.memory.status,'proposed');
  await memories.publish(published.memory.id);
  await askQuery(app,headers,{question:'Tell me about this generated project'});
  assert.deepEqual(seen[0].openingMemories?.map(item=>[item.id,item.status]),[[published.memory.id,'published']],'a proposed draft is not current memory');
  assert.ok(seen[0].openingMemories!.every(item=>!('evidence' in item)));
  assert.deepEqual(seen[0].openingMemories?.map(item=>item.admission),[{scope:'Generated project',attribution:'user'}]);
  assert.equal(seen[0].openingMemories![0].validFrom,validity.validFrom);assert.equal(seen[0].openingMemories![0].validUntil,validity.validUntil);
  assert.ok(seen[0].openingMemories!.every(item=>!('evidenceIds' in item)&&!('attributionContext' in item)&&!('itemAnnotations' in item)));
  await askQuery(app,headers,{question:'Only later records',after:'2026-09-19T00:00:00Z'});
  assert.deepEqual(seen[1].openingMemories,[]);
  await store.delete(published.original.id);
  await askQuery(app,headers,{question:'Again'});
  assert.deepEqual(seen[2].openingMemories,[],'ordinary original release withdraws the claim from new answers and cannot fall back to a proposed draft');
  assert.equal((await memories.get(published.memory.id)).status,'published','the existing publication stays available to private lineage checks');
  assert.deepEqual(await store.evidence([published.original.id]),[],'the retained claim grants no original read');
});

test('full client login can read and continue saved conversations without listing or deleting them',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-conversation-auth-'));
  const {app}=await buildApp(config(dir),{agent:agent(async()=>answer())});
  t.after(async()=>{await app.close();rmSync(dir,{recursive:true,force:true});});
  const first=await askQuery(app,headers,{question:'Generated private dialogue'});
  const invitation=(await app.inject({method:'POST',url:'/api/connections/invitations',headers,payload:{serverUrl:'https://synthetic.invalid',label:'Generated phone'}})).json();
  const redeemed=(await app.inject({method:'POST',url:'/api/connections/redeem',payload:{code:invitation.invitation.code,deviceId:'fixture-phone',deviceName:'Fixture phone',platform:'android'}})).json();
  const route=`/api/conversations/${first.conversationId}`;
  assert.equal((await app.inject(route)).statusCode,401);
  assert.equal((await app.inject({url:route,headers:{authorization:`Bearer ${redeemed.token}`}})).statusCode,200);
  assert.equal((await app.inject({url:'/api/conversations',headers:{authorization:`Bearer ${redeemed.token}`}})).statusCode,404);
  assert.equal((await app.inject({method:'POST',url:'/api/conversations',headers:{authorization:`Bearer ${redeemed.token}`},payload:{}})).statusCode,404);
  assert.equal((await app.inject({method:'DELETE',url:route,headers:{authorization:`Bearer ${redeemed.token}`}})).statusCode,404);
  await askQuery(app,{authorization:`Bearer ${redeemed.token}`},{question:'continue',conversationId:first.conversationId});
  assert.equal((await app.inject({url:route,headers})).json().turns.length,2);
});

test('failed answers remain visible and concurrent or deleted conversations cannot be overwritten',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-conversation-race-'));
  let complete!:(result:ReturnType<typeof answer>)=>void,started!:()=>void;
  let hold=false,fail=false;
  const began=new Promise<void>(resolve=>{started=resolve;});
  const {app,store,queryRuns}=await buildApp(config(dir),{agent:agent(async()=>{
    if(fail)throw new Error('Generated provider failure');
    if(hold){started();return new Promise(resolve=>{complete=resolve;});}
    return answer();
  })});
  t.after(async()=>{await app.close();rmSync(dir,{recursive:true,force:true});});
  fail=true;const failedRun=await runQuery(app,headers,{question:'Generated failing question'});assert.equal(failedRun.admitted.statusCode,202,failedRun.admitted.body);assert.equal(failedRun.run?.status,'failed',JSON.stringify(failedRun.run));assert.equal(failedRun.run?.error?.code,'internal');
  const failedList=await new Conversations(store).list();assert.equal(failedList.items.length,1);assert.equal(failedList.items[0].status,'failed');
  const failed=(await app.inject({url:`/api/conversations/${failedList.items[0].id}`,headers})).json();assert.equal(failed.turns[0].status,'failed');assert.equal(failed.turns[0].question,'Generated failing question');assert.equal(failed.turns[0].error.code,'internal');
  fail=false;const first=await askQuery(app,headers,{question:'Generated success'});
  hold=true;
  const pending=await admitQueryRun(app,headers,{conversationId:first.conversationId,question:'Held followup'});
  assert.equal(pending.response.statusCode,202,pending.response.body);
  await began;
  assert.equal((await admitQueryRun(app,headers,{conversationId:first.conversationId,question:'Concurrent followup'})).response.statusCode,409);
  await new Conversations(store).delete(first.conversationId);
  assert.equal(queryRuns.isActive(pending.id),true,'in-flight run must still be draining before late answer settles');
  const deletedBeforeLate=await app.inject({url:`/api/query-runs/${pending.id}`,headers});
  assert.equal(deletedBeforeLate.statusCode,404,deletedBeforeLate.body);
  assert.equal(deletedBeforeLate.json().error,'not_found');
  complete(answer('Must not resurrect deleted conversation'));
  const deadline=Date.now()+10_000;
  while(queryRuns.isActive(pending.id)){
    assert.ok(Date.now()<deadline,'deleted conversation query run must finish draining after late answer');
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  const deletedRun=await app.inject({url:`/api/query-runs/${pending.id}`,headers});
  assert.equal(deletedRun.statusCode,404,deletedRun.body);
  assert.equal(deletedRun.json().error,'not_found');
  const listedRuns=await app.inject({url:'/api/query-runs',headers});
  assert.equal(listedRuns.statusCode,200,listedRuns.body);
  assert.equal(listedRuns.json().items.some((item:{id?:string})=>item.id===pending.id),false);
  const deletedConversation=await app.inject({url:`/api/conversations/${first.conversationId}`,headers});
  assert.equal(deletedConversation.statusCode,404,deletedConversation.body);
  assert.equal(deletedConversation.json().error,'not_found');
  const listed=await new Conversations(store).list();
  assert.equal(listed.items.length,1);
  assert.equal(listed.items[0].id,failedList.items[0].id);
  assert.doesNotMatch(JSON.stringify(listed),/Must not resurrect deleted conversation|Held followup/);
});

test('ordinary capture deletion preserves submitted history but fences in-flight answers; explicit erasure clears retained generations',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-conversation-privacy-'));
  const seen:QueryInput[]=[];let hold=false,deleted=false,started!:()=>void,complete!:(result:ReturnType<typeof answer>)=>void;
  const began=new Promise<void>(resolve=>{started=resolve;});
  const {app,store}=await buildApp(config(dir),{agent:agent(async input=>{seen.push(input);if(hold){started();return new Promise(resolve=>{complete=resolve;});}return {...answer('Generated derived sensitive sentinel'),evidenceDependencies:{version:1,complete:true,ids:deleted?[]:[record.id]}};})});
  t.after(async()=>{await app.close();rmSync(dir,{recursive:true,force:true});});
  const record={id:randomUUID(),deviceId:'fixture',deviceName:'Fixture',platform:'import',capturedAt:'2026-09-01T00:00:00Z',source:'note',ocrText:'Generated evidence',durationMs:0};
  await store.ingest(record);
  const first=await askQuery(app,headers,{question:'Generated question'});
  hold=true;const pending=await admitQueryRun(app,headers,{conversationId:first.conversationId,question:'Held followup'});assert.equal(pending.response.statusCode,202,pending.response.body);await began;
  await app.inject({method:'DELETE',url:`/api/captures/${record.id}`,headers});deleted=true;complete(answer('Generated late answer must not commit'));
  assert.equal((await waitQueryRun(app,headers,pending.id)).status,'failed');
  const detail=await app.inject({url:`/api/conversations/${first.conversationId}`,headers});
  assert.ok(detail.body.includes('Generated derived sensitive sentinel'));assert.equal(detail.json().turns[0].evidenceUnavailable,true);assert.equal(detail.json().turns[0].evidenceDeleted,undefined);assert.equal(detail.json().turns[0].question,'Generated question');assert.ok(!detail.body.includes('Generated late answer must not commit'));
  hold=false;await askQuery(app,headers,{conversationId:first.conversationId,question:'Continue with remaining evidence'});
  assert.equal(seen.at(-1)!.conversation!.turns[0].evidenceUnavailable,true);assert.ok(JSON.stringify(seen.at(-1)!.conversation).includes('Generated derived sensitive sentinel'));
  await store.invalidateConversationAnswers([record.id],true);
  const erased=(await app.inject({url:`/api/conversations/${first.conversationId}`,headers})).json();assert.ok(erased.turns.filter((turn:any)=>turn.result).every((turn:any)=>turn.evidenceDeleted));assert.ok(!JSON.stringify(erased).includes('Generated derived sensitive sentinel'));
});

test('closing interrupts and drains an interactive query without committing a duplicate reply after restart',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-conversation-shutdown-'));let calls=0,started!:()=>void;
  const began=new Promise<void>(resolve=>{started=resolve;});
  let running=await buildApp(config(dir),{agent:agent(async input=>{calls++;started();await new Promise<void>(resolve=>input.signal!.addEventListener('abort',resolve,{once:true}));return answer('Generated interrupted reply must not persist');})});
  t.after(async()=>{await running.app.close();rmSync(dir,{recursive:true,force:true});});
  const pending=await admitQueryRun(running.app,headers,{question:'Generated in-flight interactive question'});
  assert.equal(pending.response.statusCode,202,pending.response.body);
  await began;await running.app.close();
  assert.equal(calls,1);
  running=await buildApp(config(dir),{agent:agent(async()=>answer())});
  assert.notEqual((await running.queryRuns.get(pending.id)).status,'completed');
  const history=await new Conversations(running.store).list();
  assert.deepEqual(history.items,[]);assert.equal(calls,1);
});

test('accepted messages persist before execution and retries stay idempotent across restart',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-conversation-admission-'));
  let store=await openTestStore(dir),conversations=new Conversations(store);
  t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
  const scope={after:'2026-09-01T00:00:00Z',before:'2026-09-02T00:00:00Z',deviceId:'generated-phone',timeZone:'Asia/Shanghai',evidenceIds:[randomUUID(),randomUUID()]};
  const first=await conversations.receive({question:'Generated accepted question',clientRequestId:'generated-request-1',...scope});
  assert.equal(first.status,'accepted');assert.equal(first.seq,0);assert.equal(first.version,1);assert.deepEqual(first.scope,scope);
  const retried=await conversations.receive({question:'Generated accepted question',clientRequestId:'generated-request-1',...scope});
  assert.equal(retried.id,first.id);assert.equal(retried.conversationId,first.conversationId);assert.equal((await conversations.pending()).length,1);
  await assert.rejects(async ()=>await conversations.receive({question:'Generated different question',clientRequestId:'generated-request-1',...scope}),/different message/);
  const queued=await conversations.queue(first.id,{expectedVersion:1});assert.equal(queued.status,'queued');assert.equal(queued.version,2);
  const runId=randomUUID(),attached=await conversations.attachRun(first.id,runId,{expectedVersion:2});assert.equal(attached.runId,runId);assert.equal(attached.version,3);
  await assert.rejects(async ()=>await conversations.complete(first.id,answer('Generated stale version'),{expectedVersion:2}),/changed/);
  await store.close();store=await openTestStore(dir);conversations=new Conversations(store);
  const [pending]=await conversations.pending();assert.equal(pending.id,first.id);assert.equal(pending.conversationId,first.conversationId);assert.equal(pending.seq,0);assert.equal(pending.clientRequestId,'generated-request-1');assert.equal(pending.runId,runId);assert.deepEqual(pending.scope,scope);
  assert.equal((await conversations.get(first.conversationId)).turns.length,0,'accepted input is not presented as a failed history answer');
  const completed=await conversations.complete(first.id,answer('Generated accepted answer'),{expectedVersion:3});assert.equal(completed.status,'completed');assert.equal(completed.result!.answer,'Generated accepted answer');
  assert.equal((await conversations.pending()).length,0);
  const later=await conversations.receive({conversationId:first.conversationId,question:'Generated failed accepted question',clientRequestId:'generated-request-2',...scope});
  assert.equal((await conversations.fail(later.id,{code:'timeout',message:'Generated failure'},{expectedVersion:1})).status,'failed');
  assert.equal((await conversations.pending()).length,0);
  const afterRetry=await conversations.receive({question:'Generated accepted question',clientRequestId:'generated-request-1',...scope});
  assert.equal(afterRetry.id,first.id);assert.equal(afterRetry.status,'completed');assert.equal(afterRetry.result!.answer,'Generated accepted answer');
  const saved=await conversations.get(first.conversationId);assert.equal(saved.turnCount,2);assert.equal(saved.turns.length,2);assert.equal(saved.turns[0].question,'Generated accepted question');assert.equal(saved.turns[0].seq,0);assert.equal(saved.turns[1].error!.code,'timeout');assert.deepEqual(saved.scope,scope);
  assert.equal((await conversations.list()).items[0].id,first.conversationId);
});

test('conversation sequence stays unique across two writers and a PostgreSQL failure rolls back admission',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-conversation-seq-'));
  const firstStore=await openTestStore(dir),secondStore=await openTestStore(dir),first=new Conversations(firstStore),second=new Conversations(secondStore);
  t.after(async ()=>{await firstStore.close();await secondStore.close();rmSync(dir,{recursive:true,force:true});});
  const conversationId=(await first.receive({question:'Generated first message',clientRequestId:'generated-seq-0'})).conversationId;
  const [left,right]=await Promise.all([
    Promise.resolve().then(async ()=>await first.receive({conversationId,question:'Generated left',clientRequestId:'generated-seq-left'})),
    Promise.resolve().then(async ()=>await second.receive({conversationId,question:'Generated right',clientRequestId:'generated-seq-right'})),
  ]);
  assert.deepEqual([left.seq,right.seq].sort((a,b)=>a-b),[1,2]);
  const pending=await first.pending({conversationId});assert.deepEqual(pending.map(item=>item.seq),[0,1,2]);assert.equal(new Set(pending.map(item=>item.id)).size,3);
  const before=String((await firstStore.db.get('SELECT json::text AS json FROM conversations WHERE id=$1', [conversationId]))!.json);
  const recover=await rejectPgWrites(firstStore,'conversation_turns');
  await assert.rejects(async ()=>await first.receive({conversationId,question:'Generated quota failure',clientRequestId:'generated-quota'}),/Generated PostgreSQL write failure/);
  assert.equal(String((await firstStore.db.get('SELECT json::text AS json FROM conversations WHERE id=$1', [conversationId]))!.json),before,'failed admission leaves conversation metadata untouched');
  assert.deepEqual((await first.pending({conversationId})).map(item=>item.seq),[0,1,2]);
  assert.equal(Number((await firstStore.db.get('SELECT count(*) n FROM conversation_turns WHERE conversation_id=$1', [conversationId]))!.n),3);
  await assert.rejects(async ()=>await first.receive({question:'Generated quota conversation',clientRequestId:'generated-quota-new'}),/Generated PostgreSQL write failure/);
  assert.equal((await firstStore.db.get('SELECT count(*) n FROM conversations'))!.n,1,'a failed first admission does not leave an empty conversation');await recover();
});

test('conversation history appends past the retired 200-turn cap and pages every short record',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-conversation-long-')),store=await openTestStore(dir),conversations=new Conversations(store);
  t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
  let id:string|undefined;
  for(let index=0;index<205;index++)id=(await conversations.append(id?await conversations.get(id):undefined,{question:`Generated short ${index}`},answer('Generated short answer'))).conversationId;
  const saved=await conversations.get(id!);assert.equal(saved.turnCount,205);assert.equal(saved.turns.length,205);
  const seen:string[]=[];let cursor:string|undefined;
  do{const page=await conversations.page(id!,{limit:50,cursor});seen.push(...page.turns.map(turn=>turn.question));cursor=page.nextCursor??undefined;}while(cursor);
  assert.equal(seen.length,205);assert.equal(new Set(seen).size,205);assert.equal(seen[0],'Generated short 155');assert.equal(seen.includes('Generated short 0'),true);assert.equal(seen.at(-1),'Generated short 4');
  const latest=await conversations.page(id!,{limit:50});assert.equal(latest.turns.length,50);assert.equal(latest.turns[0].question,'Generated short 155');assert.equal(latest.turns.at(-1)!.question,'Generated short 204');
});

test('conversation listing paginates deterministically and model context is bounded while full turns remain stored',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-conversation-store-')),store=await openTestStore(dir),conversations=new Conversations(store);
  t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
  const first=await conversations.append(undefined,{question:'Generated first conversation'},answer());
  const second=await conversations.append(undefined,{question:'Generated second conversation'},answer());
  const page=await conversations.list({limit:1});assert.equal(page.items.length,1);assert.ok(page.nextCursor);
  const next=await conversations.list({limit:1,cursor:page.nextCursor!});assert.equal(next.items.length,1);assert.notEqual(page.items[0].id,next.items[0].id);assert.equal(next.nextCursor,null);
  assert.deepEqual(new Set([page.items[0].id,next.items[0].id]),new Set([first.conversationId,second.conversationId]));
  await assert.rejects(async ()=>await conversations.list({cursor:'bad'}));
  for(let index=0;index<25;index++)await conversations.append(await conversations.get(first.conversationId),{question:`Generated followup ${index}`},answer('Generated response '.repeat(1800)));
  const saved=await conversations.get(first.conversationId),context=await conversations.context(saved);
  assert.equal(saved.turnCount,26);assert.ok(context.omittedTurns>0);assert.ok(context.turns.every(turn=>turn.answerTruncated));
  assert.equal(context.turns.at(-1)!.question,'Generated followup 24');assert.ok(JSON.stringify(context.turns).length<60100);
  // JSONB can be TOAST-compressed. Check the full uncompressed payload
  // independently from the ledger's exact physical PostgreSQL row measure.
  const sizes=await store.db.get<{body:number;rows:number}>(`SELECT
    sum(octet_length(json::text))::bigint body,sum(pg_column_size(t))::bigint rows FROM conversation_turns t`);
  assert.ok(sizes!.body>800000);assert.ok(sizes!.rows>0);
  assert.equal(await store.tableBytes('conversation_turns'),sizes!.rows);
  assert.ok(await store.logicalBytes()>=sizes!.rows);
  assert.equal(saved.turns.at(-1)!.result.answer.length,'Generated response '.repeat(1800).length);
});
