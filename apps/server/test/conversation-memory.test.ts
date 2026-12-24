import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import test,{type TestContext} from 'node:test';
import type {QueryInput} from '@mote/agent';
import {moteConversationSourceId,type QueryResult} from '@mote/shared';
import {buildApp} from '../src/app.js';
import {Conversations} from '../src/conversations.js';
import {SINGLE_PASS_PERSONAL_RECIPE} from '../src/memory-range-selection-policy.js';
import {generatedMemoryOutput} from './fixtures/memory-planning.js';

const statement='My nickname is Generated Ember.';
const recall='What is my nickname?';
const unrelated='What is one plus one?';
const token='generated-conversation-memory-owner';

async function setup(t:TestContext,query:(input:QueryInput)=>Promise<QueryResult>){
  const directory=mkdtempSync(join(tmpdir(),'mote-conversation-memory-'));
  const node=await buildApp({
    path:join(directory,'mote.yaml'),privateCredential:{token,tokenPath:'fixture'},
    initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:2_000_000},
      server:{host:'127.0.0.1',port:0,allowedOrigins:[]},
      execution:{insightIntervalHours:0},models:{deployment:{model:'generated',baseUrl:'https://generated.invalid',apiKey:'generated-only'}},
      diagnostics:{level:'silent'}},
  },{backgroundWorker:false,memoryExecutionScope:'extraction-review',agent:{configured:true,close:async()=>{},query}});
  t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  const api=async(method:'GET'|'POST',url:string,payload?:Record<string,unknown>)=>{
    const response=await node.app.inject({method,url,headers:{authorization:'Bearer '+token},...(payload?{payload}:{})});
    assert.ok(response.statusCode<300,response.body);
    return response.json();
  };
  const authorize=async (action:'on'|'off'|'exclude',excludedSourceIds?:string[])=>api('POST','/api/model-authorization/commands',{
    action,operationId:randomUUID(),revision:(await node.modelAuthorization.view()).revision,...(excludedSourceIds?{excludedSourceIds}:{}),
  });
  const send=(conversationId:string,question:string,scope:Record<string,unknown>={kind:'all'},clientRequestId=randomUUID())=>
    api('POST','/api/conversations/messages',{conversationId,clientRequestId,question,scope});
  const finish=async(conversationId:string,messageId:string)=>{
    const deadline=Date.now()+15_000;
    while(Date.now()<deadline){
      const page=await api('GET','/api/conversations/'+conversationId);
      const turn=page.turns.find((turn:{id:string})=>turn.id===messageId);
      if(turn&&['completed','failed','cancelled'].includes(turn.status)){
        assert.equal(turn.status,'completed',JSON.stringify(turn));
        return turn;
      }
      await delay(15);
    }
    assert.fail('Generated chat did not settle');
  };
  return {node,api,authorize,send,finish};
}

test('the main chat selects a single-pass Memory, keeps answering during extraction, and cites its original after a context reset',async t=>{
  let firstId:string|undefined;
  let memoryExtractCalls=0,memoryReviewCalls=0;
  let beginExtract!:()=>void,releaseExtract!:()=>void;
  const extracting=new Promise<void>(resolve=>{beginExtract=resolve;});
  const release=new Promise<void>(resolve=>{releaseExtract=resolve;});
  t.after(()=>releaseExtract());
  let fixture!:Awaited<ReturnType<typeof setup>>;
  fixture=await setup(t,async input=>{
    const response={citations:[],trace:[],runId:randomUUID(),evidenceDependencies:input.contextEvidenceDependencies};
    if(input.responseMode==='memory-extraction'){
      if(input.traceContext?.phase==='review')memoryReviewCalls++;else memoryExtractCalls++;
      const id=input.evidenceIds![0],original=(await fixture.node.store.evidence([id]))[0];
      assert.equal(input.selectChatMemory,undefined);
      assert.equal(original.provenance?.sourceId,moteConversationSourceId);
      assert.equal(original.ocrText,statement);
      assert.equal(fixture.node.modelAuthorization.currentKind,'automatic');
      assert.equal(fixture.node.modelAuthorization.currentId,'automatic-memory:'+input.traceContext?.jobId);
      if(input.traceContext?.phase==='extract'){beginExtract();await release;}
      const proof={id,offset:0,length:statement.length,quote:statement};
      return {...response,citations:[{id,capturedAt:original.capturedAt,appName:original.appName,excerpt:statement}],
        answer:generatedMemoryOutput(input,[{
          title:'Generated nickname',statement:'The owner uses Generated Ember as a nickname ['+id+']',uncertainty:'',
          domain:'personal',contextPriority:'standing',admission:{layer:'memory',reason:'An owner-stated standing detail',scope:'Nickname',attribution:'user'},
          evidenceIds:[id],evidence:[proof],
        }])};
    }
    assert.equal(input.selectChatMemory,true);
    if(input.question===statement){
      assert.equal((await fixture.node.memoryPipeline.list()).length,0);
      assert.deepEqual(await fixture.node.store.evidence([firstId!]),[]);
      return {...response,answer:'Generated acknowledgement.',rememberCurrentMessage:true};
    }
    if(input.question===unrelated)return {...response,answer:'Two.'};
    assert.equal(input.question,recall);
    assert.deepEqual(input.conversation?.turns??[],[]);
    assert.deepEqual(input.conversation?.historyContext?.turns??[],[]);
    assert.equal(input.conversation?.workingMemory,undefined);
    assert.ok(input.openingMemories?.some(memory=>memory.contextPriority==='standing'&&memory.statement.includes('Generated Ember')));
    const original=(await fixture.node.store.evidence([firstId!]))[0];
    return {...response,answer:'Generated Ember ['+firstId+']',citations:[
      {id:original.id,capturedAt:original.capturedAt,appName:original.appName,excerpt:original.ocrText},
    ]};
  });
  await fixture.authorize('on');
  const main=(await fixture.api('GET','/api/conversations/main')).id;
  const clientRequestId=randomUUID();
  const original=await fixture.send(main,statement,{kind:'all'},clientRequestId);
  firstId=original.id;
  try{
    const acknowledgement=await fixture.finish(main,original.id);
    assert.equal(acknowledgement.result.rememberCurrentMessage,undefined);
    await extracting;
    const ordinary=await fixture.send(main,unrelated);
    assert.equal((await fixture.finish(main,ordinary.id)).result.answer,'Two.');
    assert.equal((await fixture.api('GET','/api/memories?status=published')).items.length,0);
    assert.deepEqual(await fixture.node.store.evidence([ordinary.id]),[]);
    assert.equal((await fixture.node.memoryPipeline.list()).length,1);
  }finally{releaseExtract();}
  let memory;
  const deadline=Date.now()+15_000;
  while(!memory&&Date.now()<deadline){
    memory=(await fixture.api('GET','/api/memories?level=detail&status=published')).items[0];
    if(!memory)await delay(20);
  }
  assert.ok(memory,'background Memory was published');
  await fixture.node.working.reset(main);
  const question=await fixture.send(main,recall);
  const answer=await fixture.finish(main,question.id);
  assert.equal(answer.result.citations[0].id,firstId);
  const capture=await fixture.api('GET','/api/captures/'+firstId);
  assert.equal(capture.ocrText,statement);
  assert.match(capture.provenance.uri,new RegExp('conversation='+main+'.*turn='+firstId));
  assert.equal((await fixture.api('GET','/api/capture-browser/'+firstId)).revisionState,'current');
  assert.equal(memory.evidence[0].quote,statement);
  assert.equal(memory.evidence[0].id,firstId);
  assert.equal(memory.strategy.recipe.id,SINGLE_PASS_PERSONAL_RECIPE.id);
  assert.equal(memory.reviewReceipt.decision,'not_required');
  assert.equal(memory.reviewReceipt.policy,'recipe-selected-review@1');
  assert.equal(memoryExtractCalls,1);assert.equal(memoryReviewCalls,0);
  assert.equal((await fixture.api('GET','/api/conversations/'+main+'/references/'+firstId)).available,true);
  const duplicate=await fixture.send(main,statement,{kind:'all'},clientRequestId);
  assert.equal(duplicate.id,firstId);
  assert.equal((await fixture.node.memoryPipeline.list()).filter(job=>job.originKey?.endsWith(firstId!)).length,1);
  assert.equal((await new Conversations(fixture.node.store).delete(main)).deleted,1);
  assert.deepEqual(await fixture.node.store.evidence([firstId]),[]);
  assert.equal((await fixture.api('GET','/api/memories?level=detail&status=published')).items.length,0);
});

test('ordinary chats respect the background switch, source exclusion and selected chat scope',async t=>{
  let memoryCalls=0;
  const fixture=await setup(t,async input=>{
    if(input.responseMode==='memory-extraction')memoryCalls++;
    assert.equal(input.selectChatMemory,undefined);
    return {answer:'Generated acknowledgement.',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:input.contextEvidenceDependencies,rememberCurrentMessage:true};
  });
  const main=(await fixture.api('GET','/api/conversations/main')).id;
  await fixture.authorize('off');
  const disabled=await fixture.send(main,statement);
  await fixture.finish(main,disabled.id);
  await fixture.authorize('on');
  await fixture.authorize('exclude',[moteConversationSourceId]);
  const excluded=await fixture.send(main,statement);
  await fixture.finish(main,excluded.id);
  await fixture.authorize('exclude',[]);
  const scoped=await fixture.send(main,statement,{kind:'selection',sourceIds:[]});
  await fixture.finish(main,scoped.id);
  assert.equal(memoryCalls,0);
  assert.equal((await fixture.node.memoryPipeline.list()).length,0);
  assert.deepEqual(await fixture.node.store.evidence([disabled.id,excluded.id,scoped.id]),[]);
});

test('a capture claiming chat provenance without its owner turn cannot enter the owner archive',async t=>{
  const {node}=await setup(t,async()=>assert.fail('No model request expected'));
  const id=randomUUID();
  await node.store.ingest({
    id,source:'message',deviceId:moteConversationSourceId,deviceName:'Mote',platform:'import',
    capturedAt:new Date().toISOString(),durationMs:0,appId:moteConversationSourceId,appName:'Mote',ocrText:statement,
    provenance:{sourceId:moteConversationSourceId,externalId:id,revision:'1',layer:'original',deleted:false},
  });
  assert.equal((await node.store.evidence([id]))[0].ocrText,statement);
  const response=await node.app.inject({url:'/api/captures/'+id,headers:{authorization:'Bearer '+token}});
  assert.equal(response.statusCode,404);
  assert.ok(!response.body.includes(statement));
});
