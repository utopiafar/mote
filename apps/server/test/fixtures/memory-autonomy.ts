import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {TestContext} from 'node:test';
import type {InjectOptions} from 'fastify';
import type {OwnerQuestion} from '@mote/shared';
import {buildApp} from '../../src/app.js';
import {TOPIC_CLASSIFICATION_INSTRUCTION} from '../../src/automatic-topics.js';
import type {ConfigurationPlatformOptions} from '../../src/config.js';
import {materialId} from '../../src/materials.js';
import {SINGLE_PASS_PERSONAL_RECIPE} from '../../src/memory-range-selection-policy.js';
import type {MemoryStrategyRef} from '../../src/memory-strategy-contract.js';
import type {MemoryOwnerQuestion} from '../../src/memory-work-contract.js';
import {authorizeFixtureModels,withFixtureOwnerModelWork} from './model-authorization.js';

export const at='2026-10-09T10:00:00Z';
export const dialogue='SPEAKER_00: I tested the amber lens at station K7. SPEAKER_00: Did it work? The K7 trial was moved indoors.';
export const fact='The K7 trial was moved indoors.';
export const prompt='Which participant tested the amber lens?';
export const quote='I tested the amber lens at station K7.';
export const question=(id:string,span=quote,ask=prompt):{key:string;state:'needs_owner_input';question:MemoryOwnerQuestion}=>({
  key:'T01',state:'needs_owner_input',
  question:{prompt:ask,evidence:[{id,quote:span}],choices:[],reason:'The source does not establish who made this statement.'},
});
export const observation=(id:string,text=fact,statement=text)=>({
  domain:'personal',title:'Trial record',statement:statement+' ['+id+']',
  uncertainty:'The participants are unidentified.',
  admission:{layer:'observation',attribution:'observed',reason:'Trial conditions',scope:'Only the K7 trial'},
  evidence:[{id,quote:text}],
});

export type Turn={
  request:string;
  task?:unknown;
  members:{id:string;offset:number;length:number}[];
  seeds:{id:string;anchoredText?:string}[];
  draft?:{memories:unknown[];coverage?:unknown[]};
  toolNames:string[];
  results:string[];
  wire:string;
};
type Response={json:unknown;finishReason?:'length'}|{tool:string;args:unknown};
type Script=(turn:Turn)=>Response|Promise<Response>;
type Original={id:string;text:string};
export const range=({id,text}:Original)=>({id,offset:0,length:text.length});

// Exercise the installed HTTP Direct adapter. Only the far end of the model
// connection is scripted. In particular the fixture cannot issue read receipts.
export async function autonomyFixture(t:TestContext,options:{memoryConcurrency?:number;smallProfile?:boolean}={}){
  const dir=await mkdtemp(join(tmpdir(),'mote-memory-autonomy-'));
  const token='generated-autonomy-owner',headers={authorization:'Bearer '+token,'x-mote-ingress-version':'2'};
  const calls:Turn[]=[],errors:unknown[]=[];
  let script:Script=()=>{throw Error('Unexpected model request');};
  const endpoint=createServer(async(req,res)=>{
    try{
      let wire='';for await(const bytes of req)wire+=bytes;
      const body=JSON.parse(wire);
      let envelope;
      for(const message of body.messages){
        if(message.role!=='user')continue;
        const parts=typeof message.content==='string'?[message.content]:message.content.map((part:{text?:string})=>part.text);
        for(const part of parts){
          if(!part?.trim().startsWith('{'))continue;
          try{const value=JSON.parse(part);if(typeof value.request==='string')envelope=value;}catch{/* Non-envelope model feedback. */}
        }
      }
      assert.ok(envelope,'HTTP Direct must send the real task envelope');
      const ctx=envelope.untrustedTaskContext;
      const turn:Turn={request:envelope.request,task:ctx,members:ctx?.memoryWork?.members??[],seeds:envelope.untrustedEvidence??[],
        draft:ctx?.untrustedMemoryDraft,toolNames:(body.tools??[]).map((item:{function:{name:string}})=>item.function.name),
        results:body.messages.filter((m:{role:string})=>m.role==='tool').map((m:{content:string})=>m.content),wire};
      let reply:Response;
      if(turn.request.startsWith(TOPIC_CLASSIFICATION_INSTRUCTION))reply={json:{answer:'{"trees":[]}',citationIds:[]}};
      else{
        calls.push(turn);
        assert.ok(calls.length<=16,'unexpected model loop');
        reply=await script(turn);
      }
      const id=randomUUID();
      const delta='tool' in reply?{role:'assistant',tool_calls:[{index:0,id,type:'function',function:{name:reply.tool,arguments:JSON.stringify(reply.args)}}]}:
        {role:'assistant',content:JSON.stringify(reply.json)};
      res.writeHead(200,{'content-type':'text/event-stream'});
      const send=(value:unknown)=>res.write('data: '+JSON.stringify(value)+'\n\n');
      send({id,choices:[{index:0,delta,finish_reason:null}]});
      send({id,choices:[{index:0,delta:{},finish_reason:'tool' in reply?'tool_calls':reply.finishReason??'stop'}],usage:{prompt_tokens:20,completion_tokens:10,total_tokens:30}});
      res.end('data: [DONE]\n\n');
    }catch(error){
      errors.push(error);
      res.writeHead(400,{'content-type':'application/json'}).end('{"error":{"message":"Generated fixture rejected request"}}');
    }
  });
  await new Promise<void>(resolve=>endpoint.listen(0,'127.0.0.1',resolve));
  const baseUrl='http://127.0.0.1:'+(endpoint.address() as AddressInfo).port+'/v1';
  const config:ConfigurationPlatformOptions={path:join(dir,'mote.yaml'),privateCredential:{token,tokenPath:'fixture'},initialDocument:{
    version:1,revision:0,storage:{dataDir:dir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},
    execution:{insightIntervalHours:0,memoryConcurrency:options.memoryConcurrency??1},
    models:{deployment:{model:'generated-autonomy',provider:'custom',protocol:'openai-completions',
      baseUrl,apiKey:'generated-only',
      allowUnauthenticatedLocal:false,reasoningEffort:'high',agentTimeoutMs:20_000},
      ...(options.smallProfile?{profiles:[{id:'generated-small',name:'Generated narrow context',settings:{
        provider:'custom',protocol:'openai-completions',model:'generated-small',baseUrl,apiKey:'generated-only',maxTokens:2048,
        contextWindow:16384,headers:{},extraBody:{},modelRequestTimeoutMs:20_000,agentTimeoutMs:20_000,
        allowUnauthenticatedLocal:false,reasoningEffort:'high',
      }}]}:{}),embedding:{model:'',baseUrl:'',apiKey:''}},
    diagnostics:{enabled:false,level:'silent'},
  }};
  const open=async()=>{const app=await buildApp(config,{backgroundWorker:false});await app.app.ready();return app;};
  let node:Awaited<ReturnType<typeof open>>;
  const check=()=>{if(errors.length)throw errors[0];};
  t.after(async()=>{
    try{await node?.app.close();}
    finally{
      endpoint.closeAllConnections();
      await new Promise<void>(resolve=>endpoint.close(()=>resolve()));
      await rm(dir,{recursive:true,force:true});
    }
    check();
  });
  node=await open();
  await authorizeFixtureModels(node);
  const sourceId='generated-autonomy';
  await node.sources.register({id:sourceId,name:'Generated trial archive',kind:'custom',deviceId:'generated',platform:'import',retention:'archive'});
  const api=(method:'GET'|'POST'|'PUT'|'DELETE',url:string,payload?:InjectOptions['payload'])=>node.app.inject({method,url,headers,payload});
  async function add(key:string,text:string,contentRole:'transcript'|'authored'='transcript',sourceId='generated-autonomy'){
    const original=await node.sources.upsert(sourceId,{externalId:key,revision:'1',text,kind:'message',layer:'original',observedAt:at,
      document:{contentRole,recordedAt:at,timeBasis:'recorded'}});
    const publish=(text:string,expectedRevision?:string)=>node.materials.publish({
      id:materialId(sourceId,key),kind:'mote.note',schemaVersion:1,title:'Generated '+key,
      origin:{sourceId,externalId:key,deviceId:'generated'},members:[{id:original.id,kind:'capture',ref:'capture:'+original.id}],
      blocks:[{id:'body',kind:'text',format:'plain',text,memberIds:[original.id]}],
      artifacts:[{key:'source-body',state:'ready',blockIds:['body']},{key:'extracted-text',state:'ready',blockIds:['body']}],
      coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'},
    },{expectedRevision});
    const material=await publish(text);
    const [id]=await node.materials.evidenceIds(material.ref);
    assert.equal((await node.memories.readCurrentEvidence([id]))[0].ocrText,text);
    return {id,text,material,replaceBody:(next:string)=>publish(next,material.revision)};
  }
  const create=async(targets:Original[],context:Original[]=[],recipe:MemoryStrategyRef=SINGLE_PASS_PERSONAL_RECIPE,batchCharacters?:number)=>
    withFixtureOwnerModelWork(node,()=>node.memoryPipeline.create({
      batchCharacters,evidenceIds:[...targets,...context].map(value=>value.id),evidenceRanges:targets.map(range),
      ...(context.length?{contextEvidenceRanges:context.map(range)}:{}),recipes:[recipe],contextTime:at,timeZone:'UTC',
    }));
  const run=async(id:string)=>{
    const job=await withFixtureOwnerModelWork(node,()=>node.memoryPipeline.run(id));
    check();return job;
  };
  const questions=async(jobId:string)=>{
    const response=await api('GET','/api/owner-questions?operationId='+encodeURIComponent('memory:'+jobId));
    assert.equal(response.statusCode,200,response.body);
    return response.json().items as OwnerQuestion[];
  };
  const checkpoints=async()=>(await node.store.db.all<{evidence_id:string}>('SELECT evidence_id FROM memory_checkpoints ORDER BY evidence_id')).map(row=>row.evidence_id);
  return {get node(){return node;},sourceId,api,headers,add,create,run,calls,questions,checkpoints,check,
    respond(fn:Script){script=fn;},async restart(){await node.app.close();node=await open();}};
}
export type AutonomyFixture=Awaited<ReturnType<typeof autonomyFixture>>;
