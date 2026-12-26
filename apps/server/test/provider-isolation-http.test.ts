import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {ProviderFailure} from '@mote/shared';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';

for(const code of ['provider_timeout','provider_network','provider_unavailable'])test(`HTTP question remains available after another question's unsignalled ${code}`,async t=>{
 const directory=await mkdtemp(join(tmpdir(),'mote-provider-http-'));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-provider-http-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'generated-fixture',provider:'custom',protocol:'openai-completions',baseUrl:'http://127.0.0.1:1234/v1',apiKey:'generated-not-a-live-key',allowUnauthenticatedLocal:false,reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
 let calls=0;
 const node=await buildApp(config,{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async()=>{
  if(++calls===1)throw new ProviderFailure({category:'transient',code});
  return {answer:'Generated independent answer.',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1,complete:true,ids:[]}};
 }}});
 t.after(async()=>{await node.app.close();await rm(directory,{recursive:true,force:true});});
 await node.app.listen({host:'127.0.0.1',port:0});
 const authHeaders={authorization:'Bearer '+config.privateCredential!.token,'content-type':'application/json'};
 const request=async(question:string)=>{
  const id=randomUUID();
  const admitted=await fetch(new URL('/api/query-runs',node.app.listeningOrigin),{method:'POST',headers:authHeaders,body:JSON.stringify({id,input:{question}})});
  assert.equal(admitted.status,202,await admitted.text());
  for(let attempt=0;attempt<500;attempt++){
   const read=await fetch(new URL(`/api/query-runs/${id}`,node.app.listeningOrigin),{headers:authHeaders});
   assert.equal(read.status,200);
   const run=await read.json() as any;
   if(run.status!=='running'){
    if(run.status!=='completed')return {run};
    const page=await fetch(new URL(`/api/conversations/${run.conversationId}?anchor=${run.turnId}`,node.app.listeningOrigin),{headers:authHeaders});
    assert.equal(page.status,200);
    const turn=(await page.json() as any).turns.find((item:any)=>item.id===run.turnId);
    return {run,result:turn.result};
   }
   await new Promise(resolve=>setTimeout(resolve,10));
  }
  throw Error('Generated query run did not settle');
 };
 const failed=await request('Generated failing question');assert.equal(failed.run.status,'failed');assert.equal(failed.run.error.reason,code);assert.equal(calls,1);
 assert.equal(node.featureServices.providerAdmission.snapshot().coolingDown,0);
 const next=await request('Generated independent question');assert.equal(next.run.status,'completed');assert.equal(next.result.answer,'Generated independent answer.');assert.equal(calls,2);
});
