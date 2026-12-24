import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import test from 'node:test';
import {buildApp} from '../src/app.js';
import {EvidenceStore} from '../src/evidence-store.js';

test('Central activates Cordis and serves owner reads from a generated PostgreSQL profile',async t=>{
  const dataDir=await mkdtemp('/tmp/mote-pg-central-');
  const store=await EvidenceStore.open(dataDir,{databaseUrl:''});
  let close:(()=>Promise<void>)|undefined;
  t.after(async()=>{try{await close?.();}finally{await store.close();await rm(dataDir,{recursive:true,force:true});}});
  const token=randomUUID(),headers={authorization:'Bearer '+token};
  const {app}=await buildApp({path:dataDir+'/mote.yaml',privateCredential:{token,tokenPath:dataDir+'/generated'},
    initialDocument:{version:1,revision:0,storage:{dataDir,maxExportBytes:1000000},
      server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0}}},
    {store,webRoot:dataDir+'/web',backgroundWorker:false,deferBackgroundStart:true,
      agent:{configured:false,close:async()=>{},query:async()=>{throw Error('Unexpected model request');}}});
  close=()=>app.close();
  await app.ready();
  assert.equal((await app.inject({url:'/api/export'})).statusCode,401);
  for(const url of ['/api/operations','/api/todos','/api/imports','/api/model-authorization','/api/export','/api/owner-identity','/api/owner-identity/reprocess-candidates','/api/assistant/ideas?'+new URLSearchParams({scope:JSON.stringify({kind:'all'})}),'/api/nav-state']){
    const response=await app.inject({url,headers});
    assert.equal(response.statusCode,200,url+' '+response.body);
    assert.ok(response.json());
  }
});
