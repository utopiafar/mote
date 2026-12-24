import {setAgentView} from './fixtures/agent-view.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';

test('owner Agent inspector reads long segments page by page through the scoped Agent guard',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-agent-pagination-'));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-fixture-token',tokenPath:'fixture-only'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'}}};
 const node=await buildApp(config,{backgroundWorker:false,deferBackgroundStart:true});t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 const captureId=randomUUID(),deviceId='generated-device',at='2026-10-12T00:00:00.000Z';
 await node.store.ingest({id:captureId,deviceId,deviceName:'Generated device',platform:'import',source:'note',capturedAt:at,durationMs:0,appId:'generated.note',appName:'Generated note',ocrText:'Generated original evidence'});
 const text='A'.repeat(4000)+'B'.repeat(4000)+'C'.repeat(4000),id='a'.repeat(64),revision='b'.repeat(64);
 await node.store.archive.save(id,id,revision,{kind:'segment',text,metadata:{complete:true}},[{id:captureId,fingerprint:(await node.store.archive.fingerprint(captureId))!}],'generated','1','generated');
 const ref=`artifact:${id}:${revision}`,url='/api/agent-view/segments?id='+encodeURIComponent(ref),headers={authorization:'Bearer '+config.privateCredential!.token};
 await setAgentView(node.app,headers);
 assert.equal((await node.app.inject(url)).statusCode,401);
 for(const offset of [0,4000,8000,12000]){
  const response=await node.app.inject({url:url+'&deviceId='+deviceId+'&offset='+offset,headers});assert.equal(response.statusCode,200,response.body);
  const item=response.json().items[0];assert.equal(item.text,text.slice(offset,offset+4000));
  assert.deepEqual(item.textRange,{offset,total:12000,nextOffset:offset<8000?offset+4000:null});
  assert.deepEqual(item.members,[captureId]);
 }
 for(const suffix of ['&deviceId=unrelated','&after=2026-10-13T00%3A00%3A00.000Z'])assert.deepEqual((await node.app.inject({url:url+suffix,headers})).json().items,[]);
 assert.equal((await node.app.inject({url:url+'&offset=-1',headers})).statusCode,400);
 assert.equal((await node.app.inject({url:url+'&length=4001',headers})).statusCode,400);
 const old=url.replace(encodeURIComponent(revision),encodeURIComponent('c'.repeat(64)));
 assert.deepEqual((await node.app.inject({url:old,headers})).json().items,[]);
 await node.store.delete(captureId);assert.deepEqual((await node.app.inject({url,headers})).json().items,[]);
 await node.diagnostics.configure({enabled:true,debug:false,traceEnabled:true,level:'info'});
 node.diagnostics.agentTrace({type:'context.assembled',runId:'generated-retained-run',payload:{generatedOnly:true,modelCalled:false}});
 const traceSeq=node.diagnostics.snapshot().lastSeq;
 for(let i=0;i<600;i++)node.diagnostics.record('queue.snapshot');
 assert.ok(node.diagnostics.snapshot().lastSeq-traceSeq>=600,'use actual accepted diagnostics events');
 assert.ok(node.diagnostics.snapshot().retainedEvents>=601,'trace and background diagnostics are really retained');
 const runs=await node.app.inject({url:'/api/agent-view/runs',headers});assert.equal(runs.statusCode,200,runs.body);
 assert.ok(runs.json().items.some((run:{runId:string})=>run.runId==='generated-retained-run'),'an older retained run is still selectable after600ordinary diagnostics');
});

for(const endpoint of ['context/read','agent-view/evidence'] as const)test(endpoint+' returns resumable UTF-16 ranges without widening the request',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-utf16-')),token='generated-unicode-owner',id=randomUUID(),deviceId='generated-utf16';
 const node=await buildApp({path:join(directory,'mote.yaml'),privateCredential:{token,tokenPath:'fixture-only'},initialDocument:{version:1,revision:0,storage:{dataDir:directory},server:{host:'127.0.0.1',port:0},models:{embedding:{model:'',baseUrl:'',apiKey:''}}}},{backgroundWorker:false,deferBackgroundStart:true});
 t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 const value='😀a🌱';
 await node.store.ingest({id,deviceId,deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-10-12T00:00:00.000Z',durationMs:0,ocrText:value});
 const headers={authorization:'Bearer '+token};
 if(endpoint==='agent-view/evidence')await setAgentView(node.app,headers);
 const read=(offset:number,length:number,device=deviceId)=>endpoint==='context/read'
  ?node.app.inject({method:'POST',url:'/api/context/read',headers,payload:{refs:['capture:'+id],deviceId:device,offset,length}})
  :node.app.inject({url:'/api/agent-view/evidence?'+new URLSearchParams({id,deviceId:device,offset:String(offset),length:String(length)}),headers});
 for(const [start,length] of [[0,1],[1,1],[3,1],[4,1],[6,1]]){
  const invalid=await read(start,length);assert.equal(invalid.statusCode,416,invalid.body);
 }
 const hidden=await read(1,1,'other');assert.equal(hidden.statusCode,200,hidden.body);assert.deepEqual(hidden.json().items,[]);
 if(endpoint==='context/read')assert.deepEqual(hidden.json().missingRefs,['capture:'+id]);
 let combined='';
 for(const [offset,length,next] of [[0,2,2],[2,2,3],[3,2,null],[5,1,null]] as const){
  const page=await read(offset,length);assert.equal(page.statusCode,200,page.body);
  const item=page.json().items[0],text=item.text??item.ocrText;
  assert.deepEqual(item.textRange,{offset,total:value.length,nextOffset:next});
  assert.ok(text.isWellFormed()&&text.length<=length);
  combined+=text;
 }
 assert.equal(combined,value);
});

test('run filter scans unrelated windows and resumes exactly at the byte budget',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-run-pages-')),token=randomUUID(),headers={authorization:'Bearer '+token};
 const node=await buildApp({path:join(directory,'mote.yaml'),privateCredential:{token,tokenPath:'fixture'},initialDocument:{
  version:1,revision:0,storage:{dataDir:directory},server:{host:'127.0.0.1',port:0},
 }},{backgroundWorker:false,deferBackgroundStart:true});
 t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 await setAgentView(node.app,headers);
 await node.diagnostics.configure({enabled:true,debug:false,traceEnabled:true,level:'info'});
 const runId=randomUUID(),seqs:number[]=[];
 for(let i=0;i<7;i++){
  if(i===0||i===4)for(let j=0;j<220;j++)node.diagnostics.record('queue.snapshot');
  node.diagnostics.agentTrace({type:'tool.completed',runId,payload:{text:i===0?'🌱'.repeat(4000):'X'.repeat(15000)}});
  seqs.push(node.diagnostics.snapshot().lastSeq);
 }
 let afterSeq=0;
 const seen:number[]=[];
 for(let i=0;i<7;i++){
  const page=await node.app.inject({url:'/api/agent-view/events?runId='+runId+'&afterSeq='+afterSeq,headers});
  assert.equal(page.statusCode,200,page.body);
  const body=page.json();
  assert.ok(body.recording.enabled&&body.oldestSeq>0);
  assert.ok(body.items.length>0&&page.rawPayload.byteLength<=60000);
  for(const event of body.items){
   assert.ok(event.trace.truncated);
   const preview=event.trace.payload.preview;
   assert.equal(Buffer.byteLength(preview),event.seq===seqs[0]?11997:12000);
   assert.ok(!preview.includes('�'));
   seen.push(event.seq);
  }
  assert.ok(body.nextSeq>afterSeq);
  afterSeq=body.nextSeq;
  if(!body.hasMore)break;
 }
 assert.deepEqual(seen,seqs);
});
