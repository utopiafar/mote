import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import type {QueryResult} from '@mote/shared';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import type {ModelAgentFactory} from '../src/model-agent.js';
import {TaskRecords} from '../src/task-records.js';
import {openTestPeer} from './helpers/pg-test-harness.js';

const owner='generated-assistant-draft-owner',headers={authorization:'Bearer '+owner};
const config=(dataDir:string):ConfigurationPlatformOptions=>({path:(dataDir)+'/mote.yaml',privateCredential:{token:owner,tokenPath:'fixture-only'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'generated-model',baseUrl:'https://model.example.invalid/v1',apiKey:'generated-key',provider:'custom',protocol:'openai-completions',reasoningEffort:'auto',allowUnauthenticatedLocal:false},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}});

async function fixture(t:TestContext,options:{draft?:boolean;readIds?:string[]}={}){
  const directory=await mkdtemp(join(tmpdir(),'mote-assistant-drafts-')),seen:{assistantDraft?:true;evidenceIds?:string[]}[]=[];
  const factory:ModelAgentFactory=async()=>({configured:true,query:async args=>{
    seen.push({...(args.assistantDraft?{assistantDraft:true}:{}),...(args.evidenceIds?{evidenceIds:[...args.evidenceIds]}:{})});
    const id=args.evidenceIds?.[0];
    if(options.readIds)args.onEvidence?.(options.readIds.map(id=>({
      id,capturedAt:'2026-11-01T00:00:00Z',appName:'Generated source',ocrText:'Generated retired note',
    })));
    return {answer:'Generated answer',citations:id?[{id,capturedAt:'2026-11-01T00:00:00Z',appName:'Generated source',excerpt:'Generated excerpt'}]:[],
      ...(options.readIds?{evidenceDependencies:{version:1,complete:true,ids:[...options.readIds]}}:{}),
      trace:[],runId:'generated-'+randomUUID(),...(options.draft===false?{}:{draftProposal:{goal:'Generated follow-up'}})} as QueryResult;
  },close:async()=>{}});
  const node=await buildApp(config(directory),{createModelAgent:factory,backgroundWorker:false});
  t.after(async()=>{await node.app.close();await rm(directory,{recursive:true,force:true});});
  const post=(payload:unknown)=>node.app.inject({method:'POST',url:'/api/assistant/commands',headers,payload:payload as object});
  const query=(payload:unknown)=>node.app.inject({method:'POST',url:'/api/query',headers,payload:payload as object});
  return {...node,seen,post,query};
}

test('a model draft can be previewed without creating a task and unoffered commands remain forbidden',async t=>{
  const f=await fixture(t),response=await f.query({question:'Generated question'});
  assert.equal(response.statusCode,200,response.body);assert.equal(f.seen[0]?.assistantDraft,true);
  const body=response.json(),draft=body.draft;
  assert.equal(draft.revision,1);assert.equal(draft.goal,'Generated follow-up');
  assert.deepEqual(draft.scope,{kind:'all'});
  assert.deepEqual(draft.capabilities,['assistant.task.start','assistant.task.preview']);
  assert.match(draft.requestId,/^[0-9a-f-]{36}$/);
  assert.equal((await f.store.db.get('SELECT count(*) AS count FROM task_records'))?.count,0);

  const command={conversationId:body.conversationId,turnId:body.turnId,requestId:draft.requestId,expectedRevision:1,
    capability:'assistant.task.preview',goal:draft.goal,scope:draft.scope};
  const first=await f.post(command);assert.equal(first.statusCode,200,first.body);
  assert.equal(first.json().requestId,draft.requestId);assert.equal(first.json().state,'previewed');
  assert.deepEqual((await f.post(command)).json(),first.json(),'a retried command keeps the same request identity');
  // A saved preview-only draft is still a valid capability subset. An owner
  // cannot add start to that stored command merely by changing the request.
  await f.store.db.run("UPDATE conversation_turns SET json=jsonb_set(json,'{result,draft,capabilities}','[\"assistant.task.preview\"]'::jsonb) WHERE id=$1", [body.turnId]);
  assert.equal((await f.post({...command,capability:'assistant.task.start'})).statusCode,403,'an unoffered capability is rejected');
  assert.equal((await f.post({...command,capability:'assistant.task.send'})).statusCode,400,'unknown capabilities are not wire commands');
  assert.equal((await f.post({...command,scope:{kind:'all',after:'2026-01-01T00:00:00Z'}})).statusCode,409,'scope cannot be widened');
  assert.equal((await f.post({...command,expectedRevision:3})).statusCode,409,'a stale draft version is rejected');
  assert.equal((await f.post({...command,goal:'Generated changed goal'})).statusCode,409,'an unchanged version cannot silently change its goal');
  assert.equal((await f.post({...command,requestId:randomUUID()})).statusCode,409,'an unchanged draft keeps its request identity');
  assert.equal((await f.store.db.get('SELECT count(*) AS count FROM task_records'))?.count,0,'K5 preview has no task side effect');
});

test('a source-only conversation keeps its source reader grant on the offered draft without creating a task',async t=>{
  const f=await fixture(t);
  await f.sources.register({id:'generated-selected-source',name:'Generated selected source',kind:'custom',deviceId:'generated-device',platform:'import'});
  const id=(await f.conversations.main()).id;
  const admitted=await f.app.inject({method:'POST',url:'/api/conversations/messages',headers,payload:{conversationId:id,clientRequestId:randomUUID(),question:'Generated source-only draft',scope:{kind:'selection',sourceIds:['generated-selected-source']}}});assert.equal(admitted.statusCode,202,admitted.body);
  let message:any;const deadline=Date.now()+10000;
  do{message=await f.conversations.message(admitted.json().id);if(['completed','failed'].includes(message.status))break;await new Promise(resolve=>setTimeout(resolve,10));}while(Date.now()<deadline);
  assert.equal(message.status,'completed',JSON.stringify(message));
  assert.deepEqual(message.result.draft.scope,{kind:'selection',sourceIds:['generated-selected-source']});
  assert.equal((await f.store.db.get('SELECT count(*) AS count FROM task_records'))?.count,0);
});

test('an explicit edit starts a distinct immutable task and retries keep their identity',async t=>{
  const f=await fixture(t);
  const response=await f.query({question:'Generated question'}),body=response.json(),draft=body.draft;
  assert.deepEqual(draft.capabilities,['assistant.task.start','assistant.task.preview']);
  const command={conversationId:body.conversationId,turnId:body.turnId,requestId:draft.requestId,expectedRevision:draft.revision,
    capability:'assistant.task.start',goal:draft.goal,scope:draft.scope};
  const started=await f.post(command);assert.equal(started.statusCode,200,started.body);
  assert.equal(started.json().requestId,draft.requestId);assert.equal(started.json().revision,1);
  assert.equal((await f.post(command)).json().taskId,started.json().taskId,'retries return the same task');

  const editedId=randomUUID();
  const edited=await f.post({...command,requestId:editedId,expectedRevision:draft.revision+1,goal:'Generated edited goal'});
  assert.equal(edited.statusCode,200,edited.body);assert.equal(edited.json().requestId,editedId);
  assert.equal(edited.json().revision,2);assert.notEqual(edited.json().taskId,started.json().taskId);
  const editedRetry=await f.post({...command,requestId:editedId,expectedRevision:draft.revision+1,goal:'Generated edited goal'});
  assert.equal(editedRetry.statusCode,200,'an exact edited retry stays idempotent');assert.equal(editedRetry.json().requestId,editedId);assert.equal(editedRetry.json().taskId,edited.json().taskId);
  assert.equal((await f.post({...command,expectedRevision:draft.revision+1,goal:'Generated edited goal'})).statusCode,409,'an edited version cannot reuse the original requestId');
  assert.equal((await f.post({...command,requestId:randomUUID(),expectedRevision:draft.revision+1,goal:draft.goal})).statusCode,409,'a revision bump must contain an edit');
  assert.equal((await f.post({...command,requestId:editedId,expectedRevision:2,goal:'Generated different edit'})).statusCode,409,'a saved command identity cannot overwrite its goal');
  assert.equal((await f.post({...command,requestId:randomUUID(),expectedRevision:3,goal:'Generated edited goal'})).statusCode,409,'a new version must change the last accepted goal');
  const thirdCommand={...command,requestId:randomUUID(),expectedRevision:3,goal:'Generated second edit'};
  const third=await f.post(thirdCommand);assert.equal(third.statusCode,200,third.body);assert.equal(third.json().revision,3);
  assert.equal((await f.post(thirdCommand)).json().taskId,third.json().taskId,'a later version remains idempotent');
  assert.equal((await f.post({...thirdCommand,requestId:randomUUID(),goal:'Generated conflicting edit'})).statusCode,409,'two commands cannot occupy the same revision');
  const reverted=await f.post({...command,requestId:randomUUID(),expectedRevision:4,goal:draft.goal});assert.equal(reverted.statusCode,200,reverted.body);
  const path=`/api/conversations/${body.conversationId}/messages/${body.turnId}/assistant-tasks?`+new URLSearchParams({scope:JSON.stringify(draft.scope)});
  const saved=await f.app.inject({url:path,headers});assert.equal(saved.statusCode,200,saved.body);
  assert.deepEqual(saved.json().items.map((item:any)=>[item.expectedRevision,item.task.goal]),[[1,'Generated follow-up'],[2,'Generated edited goal'],[3,'Generated second edit'],[4,'Generated follow-up']]);
  assert.equal((await f.store.db.get("SELECT count(*) AS count FROM task_records WHERE kind='assistant.task'"))?.count,4);
});

test('an exact draft replay follows task progress during validation and acceptance but rejects cancellation',async t=>{
  const f=await fixture(t);
  const {conversationId,turnId,draft}=(await f.query({question:'Generated draft replay'})).json();
  const command={conversationId,turnId,requestId:draft.requestId,expectedRevision:draft.revision,
    capability:'assistant.task.start',goal:draft.goal,scope:draft.scope};
  const accepted=await f.post(command);assert.equal(accepted.statusCode,200,accepted.body);
  const receipt=accepted.json(),peer=await openTestPeer(f.store.directory);
  try{
    const writer=new TaskRecords(peer);
    // Advance the committed revision between reading metadata and validating
    // the private input, first before and then inside the acceptance transaction.
    for(const [reader,state] of [
      [f.assistantTasks['tasks'],'waiting'],
      [f.assistantTasks['acceptance']['tasks'],'running'],
      [f.assistantTasks['tasks'],'cancelled'],
    ] as const){
      const get=reader.get.bind(reader);
      const advance=t.mock.method(reader,'get',async (id:string)=>{
        const task=await get(id);
        assert.equal(task.id,receipt.taskId);
        await writer.setState(id,task.revision,state);
        return task;
      },{times:1});
      const replay=await f.post(command);
      assert.equal(advance.mock.callCount(),1);
      assert.equal((await writer.get(receipt.taskId)).state,state);
      assert.equal(replay.statusCode,state==='cancelled'?409:200,replay.body);
      if(state!=='cancelled')assert.deepEqual(replay.json(),receipt);
    }
    assert.equal((await peer.db.get("SELECT count(*) AS n FROM task_records WHERE kind='assistant.task'"))?.n,1);
  }finally{await peer.close();}
});

test('selected-evidence drafts keep their exact source scope and fail after evidence deletion',async t=>{
  const f=await fixture(t),id=randomUUID();
  await f.store.ingest({id,deviceId:'generated-device',deviceName:'Generated device',platform:'import',source:'note',
    capturedAt:'2026-11-01T00:00:00Z',durationMs:0,ocrText:'Generated evidence'});
  const response=await f.query({question:'Generated selected question',evidenceIds:[id]});
  assert.equal(response.statusCode,200,response.body);
  const body=response.json(),draft=body.draft;
  assert.deepEqual(draft.scope,{kind:'selection',evidenceIds:[id]});
  const command={conversationId:body.conversationId,turnId:body.turnId,requestId:draft.requestId,expectedRevision:1,
    capability:'assistant.task.preview',goal:draft.goal,scope:draft.scope};
  assert.equal((await f.post(command)).statusCode,200);
  assert.equal((await f.post({...command,scope:{kind:'selection',evidenceIds:[]}})).statusCode,409,'an empty selection is not the stored scope');
  const anchored=await f.query({question:'Generated anchored question',anchorEvidenceIds:[id]});
  assert.equal(anchored.statusCode,200,anchored.body);
  assert.equal(anchored.json().draft,undefined,'an anchored query has no representable free-standing task scope');
  assert.equal(f.seen.at(-1)?.assistantDraft,undefined);
  const deleted=await f.app.inject({method:'DELETE',url:'/api/captures/'+id,headers});assert.equal(deleted.statusCode,200,deleted.body);
  const after=(await f.post(command)).statusCode;assert.ok([404,409].includes(after),'deleted evidence invalidates the draft');
  assert.equal((await f.post({...command,capability:'assistant.task.start'})).statusCode,409);
});

test('a retired note stays in dialogue lineage but never becomes a read grant for a later task',async t=>{
  const id=randomUUID(),readIds=[id],f=await fixture(t,{readIds}),conversationId=(await f.conversations.main()).id;
  await f.store.ingest({id,deviceId:'generated-device',deviceName:'Generated device',platform:'import',source:'note',
    capturedAt:'2026-11-01T00:00:00Z',durationMs:0,ocrText:'Generated retired note'});
  const ask=async(question:string)=>{
    const accepted=await f.app.inject({method:'POST',url:'/api/conversations/messages',headers,
      payload:{conversationId,clientRequestId:randomUUID(),question,scope:{kind:'all'}}});
    assert.equal(accepted.statusCode,202,accepted.body);
    const turnId=accepted.json().id,deadline=Date.now()+10000;
    let turn=await f.conversations.message(turnId);
    while(!['completed','failed'].includes(turn.status)&&Date.now()<deadline){
      await new Promise(resolve=>setTimeout(resolve,10));
      turn=await f.conversations.message(turnId);
    }
    assert.equal(turn.status,'completed',JSON.stringify(turn.error));
    assert.ok(turn.result?.evidenceDependencies?.ids.includes(id));
    assert.ok(turn.result?.originalEvidenceDependencies?.ids.includes(id));
    assert.ok(turn.historyEvidenceDependencies?.ids.includes(id));
    const draft=turn.result!.draft!;
    return {conversationId,turnId,requestId:draft.requestId,expectedRevision:draft.revision,
      capability:'assistant.task.start',goal:draft.goal,scope:draft.scope};
  };
  const original=await ask('Read the note without citing it');
  const removed=await f.app.inject({method:'DELETE',url:'/api/notes/'+id,headers});
  assert.equal(removed.statusCode,200,removed.body);
  assert.equal((await f.post(original)).statusCode,409,'the current result depended on the deleted note');
  readIds.length=0;
  const liveId=randomUUID();
  await f.store.ingest({id:liveId,deviceId:'generated-device',deviceName:'Generated device',platform:'import',source:'note',
    capturedAt:'2026-11-02T00:00:00Z',durationMs:0,ocrText:'Generated current note'});
  const ambiguous=await ask('No proof that the deletion preceded this run');
  const unproven=await ask('Prepare another independent checklist');
  const fresh=await ask('Prepare an unrelated checklist');
  await f.store.db.run("UPDATE query_runs SET json=jsonb_set(json,'{evidenceRevision}',to_jsonb(0)) WHERE id=$1", [ambiguous.turnId]);
  assert.equal((await f.post(ambiguous)).statusCode,409,'overlap alone cannot prove a history-only read');
  await f.store.db.run('DELETE FROM conversation_retired_turn_roots WHERE turn_id=$1 AND evidence_id=$2', [unproven.turnId,id]);
  assert.equal((await f.post(unproven)).statusCode,409,'a global retired root alone is insufficient');
  const started=await f.post(fresh);
  assert.equal(started.statusCode,200,started.body);
  const taskId=started.json().taskId;
  const replay=await f.post(fresh);assert.equal(replay.statusCode,200,replay.body);assert.equal(replay.json().taskId,taskId);
  const link=(target:string)=>f.store.db.get("SELECT 1 FROM evidence_links WHERE owner_type='task' AND owner_id=$1 AND target_id=$2",[taskId,target]);
  assert.equal(await link(id),undefined);
  assert.ok(await link(liveId),'the live evidence is still pinned to the task');
  assert.equal((await f.conversations.referenceAvailability(conversationId,id)).available,false);
  await f.store.invalidateConversationAnswers([id],true);
  assert.ok((await f.conversations.message(fresh.turnId)).evidenceDeleted);
  assert.ok([404,409].includes((await f.post(fresh)).statusCode));
});
