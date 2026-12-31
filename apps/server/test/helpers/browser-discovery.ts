import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {TestContext} from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';
import type {ContextReader,QueryInput} from '@mote/agent';
import type {QueryResult} from '@mote/shared';
import {buildApp} from '../../src/app.js';
import {testDatabaseUrl} from './pg-test-harness.js';
import {fixtureMemoryPlan,generatedMemoryOutput} from '../fixtures/memory-planning.js';
import {fixtureTopicResult} from '../fixtures/model-authorization.js';
import {connectBrowser,type BrowserHost} from './browser-collector.js';

// Real Central, admission, material/evidence readers and storage. Only the
// model response is generated. A citation must come from the scoped reader
// supplied to the agent, never from the expected ID in the test.
export async function discovery(t:TestContext,extract?:(input:QueryInput,reader:ContextReader)=>Promise<QueryResult>){
  const dataDir=await mkdtemp(join(tmpdir(),'mote-browser-discovery-')),token=randomUUID();
  const calls:QueryInput[]=[],reads:{ref:string;ids:string[];text:string}[]=[],extracted:string[]=[];
  let service:Awaited<ReturnType<typeof buildApp>>|undefined;
  t.after(async()=>{
    try{await service?.app.close();}finally{await rm(dataDir,{recursive:true,force:true});}
  });
  const node=service=await buildApp({
    path:join(dataDir,'mote.yaml'),privateCredential:{token,tokenPath:join(dataDir,'fixture-owner')},
    initialDocument:{version:1,revision:0,storage:{dataDir,maxExportBytes:2_000_000},
      server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},
      models:{deployment:{model:'generated-model',baseUrl:'https://generated.invalid',apiKey:'generated-only',
        allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},
        embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'}},
  },{
    databaseUrl:await testDatabaseUrl(dataDir),backgroundWorker:false,memoryExecutionScope:'extraction-review',
    createModelAgent:async(_settings,reader)=>({configured:true,close:async()=>{},query:async input=>{
      calls.push(input);
      const topic=fixtureTopicResult(input);
      if(topic)return topic;
      const plan=await fixtureMemoryPlan(input);
      if(plan)return plan;
      const response={trace:[],runId:randomUUID()};
      if(input.anchorMaterialRef){
        assert.ok(reader.materialRead);
        const page=await reader.materialRead({ref:input.anchorMaterialRef,length:12000});
        const ids=page.originalRefs.map(ref=>ref.slice('capture:'.length));
        reads.push({ref:page.material.ref,ids,text:page.text});
        const records=await reader.evidence({ids});
        const mapped=new Set(page.spans.map(span=>span.evidenceId));
        const record=records.find(value=>!mapped.has(value.id));
        assert.ok(record,'The Agent must be able to read the original it cites');
        const {id,capturedAt,appName,ocrText}=record;
        return {...response,answer:'Generated source excerpt ['+id+']',
          citations:[{id,capturedAt,appName:appName||'Generated browser',excerpt:ocrText}],
          evidenceDependencies:{version:1 as const,complete:page.disclosureDependencies?.complete===true,
            ids:[...new Set([...ids,...(page.disclosureDependencies?.ids??[])])]}};
      }
      assert.equal(input.responseMode,'memory-extraction','Unexpected model request');
      assert.ok(input.evidenceIds?.length);
      if(extract)return extract(input,reader);
      const [record]=await reader.evidence({ids:input.evidenceIds!});
      assert.ok(record);
      const {id,capturedAt,appName,ocrText}=record;
      extracted.push(id);
      const range=input.evidenceRanges?.find(entry=>entry.id===id);
      const offset=range?.offset??0,quote=ocrText.slice(offset,offset+(range?.length??ocrText.length));
      return {...response,citations:[{id,capturedAt,appName:appName||'Generated browser',excerpt:quote}],
        answer:generatedMemoryOutput(input,[{
          title:'Generated page observation',domain:'personal',
          statement:'The page displayed this observation: '+quote+' ['+id+']',
          uncertainty:'A page label does not establish the identity of the author.',
          admission:{layer:'memory',scope:'Synthetic optics',reason:'Visible page excerpt',attribution:'observed'},
          evidenceIds:[id],evidence:[{id,quote,offset}],
        }])};
    }}),
  });
  const serverUrl=await node.app.listen({host:'127.0.0.1',port:0});
  const client:BrowserHost['client']=bearer=>async(method,path,body,expected=200)=>{
    const result=await fetch(serverUrl+path,{method,redirect:'error',signal:t.signal,
      headers:{...(bearer?{authorization:'Bearer '+bearer}:{}),'x-mote-ingress-version':'2',
        ...(body===undefined?{}:{'content-type':'application/json'})},
      body:body===undefined?undefined:JSON.stringify(body)});
    const text=await result.text();
    assert.equal(result.status,expected,method+' '+path+' returned '+result.status);
    return text?JSON.parse(text):undefined;
  };
  const owner=client(token),host={serverUrl,client,owner};
  const browser=await connectBrowser(host);
  async function publish(){
    for(let pass=0;pass<10;pass++)if(await node.materialOrganizer.tick(100)===0)break;
    await node.sourcePipelines.tick(100);
    await node.materials.index!.tick();
  }
  const library=async(query:string,sourceId=browser.sourceId)=>
    (await owner('GET','/api/library/browse?'+new URLSearchParams({sourceId,query}))).items;
  const search=async(query:string)=>(await owner('GET','/api/context/search?'+new URLSearchParams({query}))).items;
  const read=async(id:string)=>(await owner('POST','/api/context/read',{refs:['capture:'+id]})).items;
  async function ask(ref:string,expected=202){
    const request={id:randomUUID(),input:{question:'Which generated passage is visible?',anchorMaterialRef:ref}};
    const admission=await owner('POST','/api/query-runs',request,expected);
    if(expected!==202)return;
    const deadline=Date.now()+15000;
    while(Date.now()<deadline){
      const run=await owner('GET','/api/query-runs/'+admission.id);
      if(run.status==='completed')return node.conversations.get(run.conversationId);
      assert.ok(['queued','running','accepted'].includes(run.status),run.status);
      await sleep(15);
    }
    assert.fail('Generated Ask did not finish');
  }
  return {...host,...browser,node,publish,ask,library,search,read,calls,reads,extracted};
}

// The material page exposes two different identities. A mapped span is
// addressed by its immutable block anchor. Its member is the raw receipt.
export async function linkedBody(f:Awaited<ReturnType<typeof discovery>>,ref:string,id:string,text:string){
  const page=await f.node.evidenceReader.materialRead({ref});
  assert.deepEqual(page.originalRefs,['capture:'+id]);
  assert.equal(page.originalRefsTotal,1);
  const body=page.spans.find(span=>span.blockId==='source-record');
  assert.ok(body?.evidenceId);
  assert.deepEqual(body.memberIds,[id]);
  // The rendered plain block includes its separator. Anchor offsets address
  // the literal source payload, without the presentation newline.
  assert.equal(body.evidenceOffset,0);
  assert.equal(page.text.slice(body.pageRange.start,body.pageRange.end),text+'\n');
  const anchor=body.evidenceId;
  assert.notEqual(anchor,id);
  assert.deepEqual(await f.node.materials.evidenceIds(ref,['source-record']),[anchor]);
  const pin=await f.node.materials.input(ref,['source-body']);
  assert.equal(pin?.ready,true);
  assert.deepEqual(pin?.evidenceIds,[anchor]);
  const [mapped]=await f.node.evidenceReader.evidence(['capture:'+anchor]);
  assert.equal(mapped.provenance?.uri,ref+'#source-record');
  assert.equal(mapped.ocrText,text);
  const [original]=await f.read(id);
  assert.equal(original.id,id);
  assert.equal(original.text,text);
  return {anchor,body};
}

export function turn(role:'user'|'assistant',text:string,order:number,sessionId='optics'){
  return {externalId:sessionId+'-'+order,revision:'1',observedAt:new Date().toISOString(),kind:'message',
    layer:'snapshot',uri:'https://assistant.example.invalid/t/'+sessionId,title:'Generated optics discussion',text,
    document:{contentRole:'transcript'},providerMeta:{browser:{
      version:1,kind:'message',role,sessionId,order,turnId:'focus-1',final:true,
    }}};
}
