import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {TestContext} from 'node:test';
import {buildApp} from '../../src/app.js';
import {testDatabaseUrl} from './pg-test-harness.js';

// Only the test runner and the owner Web journey use the generated owner
// credential. The extension receives a single, short-lived invitation.
export async function browserCentral(t:TestContext){
  const dataDir=await mkdtemp(join(tmpdir(),'mote-browser-central-')),token=randomUUID();
  let service:Awaited<ReturnType<typeof buildApp>>|undefined;
  let calls=0;
  t.after(async()=>{
    try{await service?.app.close();}finally{await rm(dataDir,{recursive:true,force:true});}
    assert.equal(calls,0,'No model request was authorized');
  });
  service=await buildApp({
    path:join(dataDir,'mote.yaml'),privateCredential:{token,tokenPath:join(dataDir,'owner-token')},
    initialDocument:{
      version:1,revision:0,storage:{dataDir,maxExportBytes:1_000_000},
      server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},
      models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},
        embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'},
    },
  },{
    databaseUrl:await testDatabaseUrl(dataDir),backgroundWorker:false,
    agent:{configured:false,query:async()=>{calls++;throw Error('Unexpected model request');},close:async()=>{}},
  });
  const serverUrl=await service.app.listen({host:'127.0.0.1',port:0});
  const client=(bearer?:string)=>async(method:string,path:string,body?:unknown,expected=200)=>{
    const response=await fetch(serverUrl+path,{
      method,redirect:'error',signal:t.signal,
      headers:{...(bearer?{authorization:'Bearer '+bearer}:{}),'x-mote-ingress-version':'2',
        ...(body===undefined?{}:{'content-type':'application/json'})},
      body:body===undefined?undefined:JSON.stringify(body),
    });
    const text=await response.text();
    assert.equal(response.status,expected,method+' '+path+' returned '+response.status);
    return text?JSON.parse(text):undefined;
  };
  const owner=client(token);
  const invite=async(options:{deviceId?:string;allowedSourceIds?:string[];serverUrl?:string},scope:'collector'|'owner'='collector')=>{
    const path=scope==='collector'?'/api/connections/collector-invitations':'/api/connections/invitations';
    const result=await owner('POST',path,{serverUrl,label:'Generated Browser',...options});
    assert.equal(result.scope,scope);
    return result;
  };
  return {service,serverUrl,owner,client,invite,token};
}
