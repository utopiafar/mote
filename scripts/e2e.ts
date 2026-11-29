import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import sharp from 'sharp';
import { buildApp } from '../apps/server/src/app.js';
import {formatEvidenceRef} from '@mote/shared';
import type { ConfigurationPlatformOptions } from '../apps/server/src/config.js';
import {writeMessagesResponse} from './fixtures/messages-provider.js';

const dir=await mkdtemp(join(tmpdir(),'mote-e2e-'));const id=randomUUID();const noteId=randomUUID();let rounds=0;
const fixtureModel=createServer(async(req,res)=>{
  let raw='';for await(const c of req)raw+=c;
  const body=JSON.parse(raw);assert.deepEqual(body.tools.map((t:any)=>t.name).sort(),['attribution_context','capability_discover','capability_execute','delegation_cancel','delegation_capabilities','delegation_read','delegation_results','delegation_retry','delegation_submit','delegation_workspace','delegation_yield','evidence','material_catalog','material_read','memories','progress_update','search_context','skill','timeline']);
  assert.equal(req.url,'/v1/messages');assert.equal(req.headers['x-api-key'],'synthetic-fixture');
  assert.equal(body.dsh_session_log,undefined);
  assert.ok(JSON.stringify(body.messages).includes('\\"language\\":\\"en\\"'), 'The selected language must be explicit in every model request');
  const replies=(body.messages??[]).flatMap((message:any)=>Array.isArray(message.content)?message.content.filter((block:any)=>block.type==='tool_result').map((block:any)=>{
    const text=block.content.find((value:any)=>value.type==='text')?.text;
    assert.equal(typeof text,'string','Fixture provider expected a text tool result');
    assert.ok(!block.is_error&&!text.startsWith('Error:'),`Fixture tool ${block.tool_use_id} failed: ${text.slice(0,500)}`);
    return JSON.parse(text);
  }):[]);
  const stage=replies.length;rounds++;
  const catalog=replies[0]?.data?.items??[];
  const screenRef=catalog.find((item:any)=>item.kind==='mote.screen-segment'&&item.origin.deviceId==='synthetic-mac')?.ref;
  const noteRef=catalog.find((item:any)=>item.kind==='mote.note')?.ref;
  if(stage>=1){assert.ok(screenRef,'The generated screen must be discoverable as a Material');assert.ok(noteRef,'The authored note must be discoverable as a Material');}
  if(stage>=2)assert.ok(replies[1].data.originalRefs.includes(formatEvidenceRef('capture',id)),`Reading the screen Material grants its selected original ${formatEvidenceRef('capture',id)}; current generated result: ${JSON.stringify(replies[1])}`);
  if(stage>=3)assert.ok(replies[2].data.originalRefs.includes(formatEvidenceRef('capture',noteId)),`Reading the note Material grants its original ${formatEvidenceRef('capture',noteId)}; current generated result: ${JSON.stringify(replies[2])}`);
  if(stage>=4)assert.deepEqual(replies[3].data.map((record:any)=>record.id).sort(),[id,noteId].sort());
  const tool=stage===0?{name:'material_catalog',arguments:JSON.stringify({query:'orbital observatory'})}:
    stage===1?{name:'material_read',arguments:JSON.stringify({ref:screenRef})}:
    stage===2?{name:'material_read',arguments:JSON.stringify({ref:noteRef})}:
    stage===3?{name:'evidence',arguments:JSON.stringify({ids:[id,noteId]})}:null;
  writeMessagesResponse(res,{stage,model:'synthetic-fixture',tool:tool?{name:tool.name,args:JSON.parse(tool.arguments)}:undefined,reasoning:true,
    text:JSON.stringify({answer:`这是合成测试：阅读了 orbital observatory 的资料。[${id}] 也主动记录了复盘笔记。[${noteId}]`,citationIds:[id,noteId]})});
});
await new Promise<void>(r=>fixtureModel.listen(0,'127.0.0.1',r));
const config:ConfigurationPlatformOptions={path:(dir)+'/mote.yaml',privateCredential:{token:'synthetic-e2e-not-a-real-secret',tokenPath:'unused'},initialDocument:{version:1,revision:0,storage:{dataDir:dir,contentEncryptionEnabled:true,dataKey:'3c'.repeat(32),maxExportBytes:10000000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'synthetic-fixture',baseUrl:`http://127.0.0.1:${(fixtureModel.address() as AddressInfo).port}/v1`,apiKey:'synthetic-fixture',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}}}};
// This provider implements only the foreground query; continuous Memory timers
// have their own real startup/automatic-processing journey.
const {app,materialOrganizer}=await buildApp(config,{backgroundWorker:false});await app.listen({port:process.argv.includes('--serve')?47835:0,host:'127.0.0.1'});const base=`http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
const headers={Authorization:`Bearer ${config.privateCredential!.token}`,'Content-Type':'application/json','Accept-Language':'en','X-Mote-Ingress-Version':'2'};
async function call(path:string,body?:unknown,method=body?'POST':'GET') {const res=await fetch(base+path,{method,headers,...(body?{body:JSON.stringify(body)}:{})});assert.ok(res.ok,`${path} returned ${res.status}: ${res.ok?'':await res.text()}`);return res.json();}
try {
  const image=await sharp({create:{width:128,height:80,channels:3,background:'#365c4e'}}).webp().toBuffer();
  const capture={id,deviceId:'synthetic-mac',deviceName:'Synthetic Mac',platform:'macos',capturedAt:new Date(Date.now()-30000).toISOString(),durationMs:15000,appId:'synthetic.reader',appName:'Synthetic Reader',ocrText:'orbital observatory: synthetic context collection evidence',source:'screen',imageBase64:image.toString('base64'),imageMime:'image/webp',privacy:{excluded:false,redacted:false,mode:'local'}};
  assert.equal((await fetch(base+'/api/captures')).status,401);
  assert.equal((await call('/api/captures',capture)).duplicate,false);assert.equal((await call('/api/captures',capture)).duplicate,true);
  await call('/api/captures',{...capture,id:randomUUID(),deviceId:'synthetic-android',deviceName:'Synthetic Android',platform:'android',capturedAt:new Date().toISOString()});
  const note={id:noteId,deviceId:'synthetic-android',deviceName:'Synthetic Android',platform:'android',capturedAt:new Date().toISOString(),text:'orbital observatory: 我主动记录的合成复盘，原文保留。',mood:'用户显式标注：期待'};
  assert.equal((await call('/api/notes',note)).id,noteId);
  await materialOrganizer.tick(20);
  const savedNote=await call(`/api/notes/${noteId}`);assert.equal(savedNote.ocrText,note.text);assert.equal(savedNote.mood,note.mood);assert.equal(savedNote.source,'note');assert.equal(savedNote.blobHash,null);
  const status=await call('/api/status');assert.equal(status.storage.captures,3);assert.equal(status.storage.blobs,1);
  const queryId=randomUUID(),admitted=await call('/api/query-runs',{id:queryId,input:{question:'What were the synthetic devices reading?'}});
  assert.equal(admitted.id,queryId);
  const queryPath='/api/query-runs/'+queryId,deadline=Date.now()+30_000;
  let run=await call(queryPath);
  while(run.status==='running'){
    assert.ok(Date.now()<deadline,'The generated durable Ask request did not settle');
    await new Promise(resolve=>setTimeout(resolve,25));run=await call(queryPath);
  }
  assert.equal(run.status,'completed',JSON.stringify(run.error));
  const history=await call(`/api/conversations/${run.conversationId}?anchor=${run.turnId}`);
  const result=history.turns.find((turn:{id:string})=>turn.id===run.turnId)?.result;
  assert.ok(result);assert.equal(result.citations[0].id,id);assert.ok(result.citations.some((c:any)=>c.id===noteId));assert.equal(rounds,5);assert.deepEqual(result.trace.map((t:any)=>t.tool),['material_catalog','material_read','material_read','evidence']);
  const recovered=await fetch(base+`/api/captures/${id}/image`,{headers});assert.deepEqual(Buffer.from(await recovered.arrayBuffer()),image);
  const archive=await call('/api/export');assert.equal((await call('/api/import',archive)).duplicates,3);
  assert.equal((await call('/api/activity')).totalDurationMs,30000);
  console.info('PASS: synthetic Mac + Android screenshots + explicit mood note → encrypted deduplicated vault → real DeepSeek Harness tool loop + fixture model → evidence → image → portable archive round trip. No real device screenshot or live-model quality was tested.');
  if(process.argv.includes('--serve')) {console.info(`Synthetic-only UI test node: ${base}; fixture token: ${config.privateCredential!.token}; Ctrl+C stops and removes this disposable test vault.`);await new Promise<void>(r=>process.once('SIGINT',()=>r()));}
}finally{await app.close();fixtureModel.closeAllConnections();await new Promise<void>(r=>fixtureModel.close(()=>r()));await rm(dir,{recursive:true,force:true});}
