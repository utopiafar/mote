import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {request as httpRequest,type ClientRequest} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {FILE_PART_BYTES,FILE_PART_RECEIPTS,filePartReceipts,noteCapture,type FilePartPage,type FileRevision} from '@mote/shared';
import type {FastifyRequest} from 'fastify';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {LocalRateLimit,LocalRateLimitError,UploadHttpProtection} from '../src/local-rate-limits.js';
import {sha256} from '../src/evidence-store.js';
import {SourceSync} from '../../desktop/src/source-sync.js';
import type {ScannedItem,SourceDefinition,SourceRequest} from '../../desktop/src/source-types.js';

const PART=FILE_PART_BYTES,owner='generated-local-rate-owner-credential',sourceId='generated-rate-source';
async function fixture(t:TestContext,options:{maxExportBytes?:number}={}){
  const directory=await mkdtemp(join(tmpdir(),'mote-local-rate-'));
  let now=Date.now(),modelCalls=0;
  t.mock.method(Date,'now',()=>now);
  const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:owner,tokenPath:join(directory,'token')},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:options.maxExportBytes??1024*1024},server:{host:'127.0.0.1',port:0,profile:'test',allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
  const boot=()=>buildApp(config,{backgroundWorker:false,prepareImport:async({workspace})=>{await writeFile(join(workspace,'records.jsonl'),'');return {summary:'Generated empty preparation without a model'};},agent:{configured:false,query:async()=>{modelCalls++;throw Error('No model in local HTTP admission tests');},close:async()=>{}}});
  let node=await boot(),origin='';
  const listen=async()=>{origin=await node.app.listen({host:'127.0.0.1',port:0});};
  const headers=(token=owner)=>({authorization:'Bearer '+token,'x-mote-ingress-version':'2'});
  const call=async(path:string,method='GET',body?:unknown,token:string|null=owner,extra:Record<string,string>={})=>{
    const response=await fetch(origin+path,{method,headers:{...(token===null?{}:headers(token)),...(body===undefined?{}:{'content-type':Buffer.isBuffer(body)?'application/octet-stream':'application/json'}),...extra},...(body===undefined?{}:{body:Buffer.isBuffer(body)?body:JSON.stringify(body)})});
    const text=await response.text();return {status:response.status,headers:response.headers,body:JSON.parse(text),text};
  };
  t.after(async()=>{await node.app.close();assert.equal(modelCalls,0);await rm(directory,{recursive:true,force:true});});
  const revision=(id=String(randomUUID()),size=PART+17):FileRevision=>({sourceId,previousRevision:null,item:{externalId:id,revision:'v1',observedAt:new Date().toISOString(),kind:'file',layer:'original',title:'Generated admission file',text:'',mimeType:'application/octet-stream',deleted:false},sha256:'a'.repeat(64),sizeBytes:size,relativePath:'generated.bin'});
  return {directory,get node(){return node;},get origin(){return origin;},headers,call,revision,listen,advance:(ms:number)=>{now+=ms;},
    async source(){const result=await call('/api/sources','POST',{id:sourceId,deviceId:'generated-rate-device',name:'Generated rate source',kind:'local-files',platform:'macos',retention:'archive',enabled:true});assert.equal(result.status,200,result.text);},
    async restart(){await node.app.close();node=await boot();await listen();},
    async session(deviceId:string){const response=await call('/api/login/session','POST',{serverUrl:origin,deviceId,deviceName:deviceId,platform:'other',durationMs:86400000});assert.equal(response.status,200,response.text);return response.body.token as string;},
  };
}
function limited(response:{status:number;headers:Headers;body:Record<string,unknown>},retry='60'){
  assert.equal(response.status,429);assert.equal(response.headers.get('retry-after'),retry);assert.equal(response.body.error,'rate_limited');
}
function incompleteJson(origin:string,path:string,headers:Record<string,string>,length=2*PART){
  return new Promise<{status:number;headers:Headers;body:Record<string,unknown>}>((resolve,reject)=>{
    const request=httpRequest(origin+path,{method:'POST',headers:{...headers,'content-type':'application/json','content-length':String(length)}},response=>{
      let body='';response.setEncoding('utf8');response.on('data',chunk=>body+=chunk);response.on('end',()=>{resolve({status:response.statusCode!,headers:new Headers(Object.entries(response.headers).filter((entry):entry is [string,string]=>typeof entry[1]==='string')),body:JSON.parse(body)});request.destroy();});
    });
    request.on('error',reject);request.setTimeout(3000,()=>request.destroy(Error('Expected rejection before the incomplete JSON body was read')));request.write('{');
  });
}

test('login failures have a real HTTP 429 window, cannot forge a proxy identity, and never reach the session producer',async t=>{
  const f=await fixture(t);await f.listen();
  let sessions=0;const session=f.node.connections.session.bind(f.node.connections);
  t.mock.method(f.node.connections,'session',(...args:Parameters<typeof session>)=>{sessions++;return session(...args);});
  const body={serverUrl:f.origin,deviceId:'generated-browser',deviceName:'Generated browser',platform:'other',durationMs:86400000};
  for(let i=0;i<10;i++)assert.equal((await f.call('/api/login/session','POST',body,'invalid-'+i)).status,401);
  limited(await f.call('/api/login/session','POST',body,'another-invalid',{'x-forwarded-for':'192.0.2.10',forwarded:'for=192.0.2.11'}));
  assert.equal(sessions,0,'neither ordinary failures nor over-limit failures enter durable session issuance');
  assert.equal((await f.call('/api/login/session','POST',body)).status,200);assert.equal(sessions,1);
  for(let i=0;i<129;i++)assert.equal((await f.call('/api/connections/self')).status,200,'ordinary owner reads have no global request quota');
  for(let i=0;i<10;i++)assert.equal((await f.call('/api/login/exchange','POST',{code:'a'.repeat(43)},null)).status,410);
  limited(await f.call('/api/login/exchange','POST',{code:'a'.repeat(43)},null,{'x-forwarded-for':'192.0.2.99'}));
  const otherIp=await f.node.app.inject({method:'POST',url:'/api/login/exchange',remoteAddress:'192.0.2.20',payload:{code:'a'.repeat(43)}});
  assert.equal(otherIp.statusCode,410,'Fastify remote identity remains separate');
  for(let i=0;i<10;i++)assert.equal((await f.call('/api/connections/redeem','POST',{code:'a'.repeat(43),deviceId:'generated-phone',deviceName:'Generated phone',platform:'android'},null)).status,410,'pairing has its own bucket');
  limited(await f.call('/api/connections/redeem','POST',{},null));
  f.advance(59_999);limited(await f.call('/api/login/exchange','POST',{code:'a'.repeat(43)},null),'1');
  f.advance(1);assert.equal((await f.call('/api/login/exchange','POST',{code:'a'.repeat(43)},null)).status,410);
  assert.equal((await f.call('/api/login/session','POST',body,'invalid-after-recovery')).status,401);assert.equal(sessions,1);
});

test('verified owner credentials and PKCE handoffs have independent budgets; polling does not spend creation or ACK allowance',async t=>{
  const f=await fixture(t);await f.listen();
  const a=await f.session('generated-owner-a'),b=await f.session('generated-owner-b');
  for(let i=0;i<10;i++)assert.equal((await f.call('/api/login/ticket','POST',{},a)).status,200);
  limited(await f.call('/api/login/ticket','POST',{},a));
  assert.equal((await f.call('/api/login/ticket','POST',{},b)).status,200);assert.equal((await f.call('/api/login/ticket','POST',{})).status,200);
  const verifier='v'.repeat(43),challenge=createHash('sha256').update(verifier).digest('hex');
  const create=async(deviceId:string)=>f.call('/api/login/requests','POST',{serverUrl:f.origin,deviceId,deviceName:deviceId,platform:'other',challenge},null);
  const first=await create('generated-handoff-a'),second=await create('generated-handoff-b');assert.equal(first.status,200);assert.equal(second.status,200);
  const poll=(id:string,proof=verifier)=>f.call('/api/login/poll','POST',{id,verifier:proof},null);
  for(let i=0;i<60;i++){const response=await poll(first.body.id);assert.equal(response.status,200);assert.deepEqual(response.body,{ready:false});}
  limited(await poll(first.body.id));assert.equal((await poll(second.body.id)).status,200);
  for(let i=0;i<10;i++)assert.equal((await poll(second.body.id,'x'.repeat(43))).status,401);
  limited(await poll(second.body.id,'y'.repeat(43)));
  assert.equal((await poll(second.body.id)).status,200,'failed proofs cannot poison a valid proof on the same source address');
  const approval=await f.call('/api/login/requests/'+first.body.id+'/approve','POST',{});assert.equal(approval.status,200,approval.text);
  assert.equal((await f.call('/api/login/ack','POST',{id:first.body.id,verifier},null)).status,200);
  for(let i=2;i<10;i++)assert.equal((await create('generated-handoff-'+i)).status,200);
  limited(await create('generated-handoff-excess'));
  f.advance(60_000);assert.equal((await create('generated-handoff-recovered')).status,200);assert.equal((await poll(second.body.id)).status,200);
});

test('owner upload admissions are not throttled across bulk multi-part uploads while resume/deduplication remain intact',async t=>{
  const f=await fixture(t);await f.listen();await f.source();
  const importManifest={id:randomUUID(),name:'generated-retained.bin',sizeBytes:PART+17};
  const fileManifest=f.revision();
  for(let i=0;i<130;i++){
    const imported=await f.call('/api/import-uploads','POST',i===0?importManifest:{name:'generated-'+i+'.bin',sizeBytes:PART+17});assert.equal(imported.status,200,imported.text);
    const synced=await f.call('/api/file-sync/v1/uploads','POST',i===0?fileManifest:f.revision());assert.equal(synced.status,200,synced.text);
  }
  assert.equal((await f.call('/api/import-uploads','POST',importManifest)).status,200,'resume reuses the admitted identity');
  const resumed=await f.call('/api/file-sync/v1/uploads','POST',fileManifest);assert.equal(resumed.status,200);
  const tail=Buffer.alloc(17,23);
  assert.equal((await f.call('/api/import-uploads/'+importManifest.id+'/parts/1','PUT',tail)).status,200);
  assert.equal((await f.call('/api/file-sync/v1/uploads/'+resumed.body.uploadId+'/parts/1','PUT',tail)).status,200);
  await f.restart();assert.equal((await f.call('/api/import-uploads','POST',importManifest)).status,200,'restart preserves admitted data');
});

test('129 durable tail ACK replays and paged receipt consumers stay outside admission counts in both transports',async t=>{
  const f=await fixture(t);await f.listen();await f.source();const size=300*PART+17,tail=Buffer.alloc(17,19);
  for(const domain of ['file','import'] as const){
    const route=domain==='file'?'/api/file-sync/v1/uploads':'/api/import-uploads';
    const begin=await f.call(route,'POST',domain==='file'?f.revision(undefined,size):{name:'generated-paged.bin',sizeBytes:size});assert.equal(begin.status,200);
    const id=domain==='file'?begin.body.uploadId:begin.body.id;
    for(let i=0;i<129;i++){
      const put=await f.call(route+'/'+id+'/parts/300','PUT',tail);assert.equal(put.status,200,put.text);assert.equal(put.body.hash,sha256(tail));
    }
    if(domain==='file'){
      const stored=await f.node.store.db.all('SELECT idx,hash FROM file_parts WHERE upload_id=$1',[id]);
      assert.deepEqual(stored,[{idx:300,hash:sha256(tail)}]);
      await f.node.store.db.run(`INSERT INTO file_parts(upload_id,idx,bytes,hash)
        SELECT $1,part,$2,$3 FROM generate_series(0,299) part`,[id,PART,'a'.repeat(64)]);
    }else{
      const path=join(f.directory,'import-uploads',id+'.session.json');
      const session=JSON.parse(await readFile(path,'utf8'));
      assert.equal(session.parts['300'].hash,sha256(tail));
      for(let part=0;part<300;part++)session.parts[part]={part,hash:'a'.repeat(64),bytes:PART};
      await writeFile(path,JSON.stringify(session));
    }
    const response=await f.call(route+'/'+id);assert.equal(response.status,200);const page=response.body as FilePartPage;
    assert.equal(page.parts.length,FILE_PART_RECEIPTS);assert.equal(page.nextPart,255);
    let count=0,reads=0;
    for await(const receipt of filePartReceipts(page,async after=>{reads++;const next=await f.call(route+'/'+id+'?afterPart='+after);assert.equal(next.status,200);return next.body as FilePartPage;},size))assert.equal(receipt.part,count++);
    assert.equal(count,301);assert.equal(reads,1);
  }
});

test('UploadHttpProtection bounds concurrent bodies and releases slots on abort and close',async()=>{
  const protection=new UploadHttpProtection(Date.now,{perIdentity:2,total:2});
  const req1={} as FastifyRequest,req2={} as FastifyRequest,req3={} as FastifyRequest;
  await protection.receive(req1);await protection.receive(req2);
  await assert.rejects(()=>protection.receive(req3),LocalRateLimitError);
  await protection.produce(req1,async()=>'ok');
  await protection.receive(req3);
  protection.close();
  assert.throws(()=>protection.admit(req1),{statusCode:503});
});

test('bounded limiter state does not evict live identities, recovers on expiry, and becomes unavailable after close',()=>{
  let now=0;const limit=new LocalRateLimit(2,()=>now,2);
  limit.take('a');limit.take('b');limit.take('a');
  assert.throws(()=>limit.take('a'),LocalRateLimitError);assert.throws(()=>limit.take('c'),LocalRateLimitError);
  now=60_000;limit.take('c');limit.take('a');limit.close();
  assert.throws(()=>limit.take('a'),{statusCode:503});
});
