import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {brotliDecompressSync,gunzipSync,zstdDecompressSync} from 'node:zlib';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';

async function fixture(t:TestContext){
 const dir=mkdtempSync(join(tmpdir(),'mote-api-compress-')),token='generated-compress-owner-token-123456';
 const config:ConfigurationPlatformOptions={path:join(dir,'mote.yaml'),privateCredential:{token,tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:dir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false,traceEnabled:false,level:'silent'}}};
 const node=await buildApp(config,{backgroundWorker:false,agent:{configured:false,query:async()=>{throw Error('No model in fixtures');},close:async()=>{}}});
 t.after(async()=>{try{await node.app.close();}finally{rmSync(dir,{recursive:true,force:true});}});
 return {app:node.app,headers:{authorization:'Bearer '+token}};
}

test('API responses >= 1 KiB negotiate zstd, br and gzip while keeping small and auth responses uncompressed',async t=>{
 const {app,headers}=await fixture(t);

 // /api/features is a multi-kilobyte JSON inventory.
 const plain=await app.inject({url:'/api/features',headers});
 assert.equal(plain.statusCode,200);
 assert.equal(plain.headers['content-encoding'],undefined);
 assert.match(String(plain.headers.vary),/Accept-Encoding/i);
 assert.ok(plain.rawPayload.byteLength>4096,'expected /api/features to exceed compression threshold');

 const zstd=await app.inject({url:'/api/features',headers:{...headers,'accept-encoding':'zstd, br, gzip'}});
 assert.equal(zstd.statusCode,200);
 assert.equal(zstd.headers['content-encoding'],'zstd');
 assert.match(String(zstd.headers.vary),/Accept-Encoding/i);
 assert.ok(zstd.rawPayload.byteLength<plain.rawPayload.byteLength/3,'zstd should shrink large JSON dramatically');
 assert.deepEqual(JSON.parse(zstdDecompressSync(zstd.rawPayload).toString('utf8')),plain.json());

 const br=await app.inject({url:'/api/features',headers:{...headers,'accept-encoding':'br, gzip'}});
 assert.equal(br.statusCode,200);
 assert.equal(br.headers['content-encoding'],'br');
 assert.ok(br.rawPayload.byteLength<plain.rawPayload.byteLength/3,'brotli should shrink large JSON dramatically');
 assert.deepEqual(JSON.parse(brotliDecompressSync(br.rawPayload).toString('utf8')),plain.json());

 const gz=await app.inject({url:'/api/features',headers:{...headers,'accept-encoding':'gzip'}});
 assert.equal(gz.statusCode,200);
 assert.equal(gz.headers['content-encoding'],'gzip');
 assert.ok(gz.rawPayload.byteLength<plain.rawPayload.byteLength/3,'gzip should shrink large JSON dramatically');
 assert.deepEqual(JSON.parse(gunzipSync(gz.rawPayload).toString('utf8')),plain.json());

 // q=0 disables coding and picks next preferred option.
 const qZero=await app.inject({url:'/api/features',headers:{...headers,'accept-encoding':'zstd;q=0, br;q=0.5, gzip;q=0.9'}});
 assert.equal(qZero.headers['content-encoding'],'gzip');
 assert.deepEqual(JSON.parse(gunzipSync(qZero.rawPayload).toString('utf8')),plain.json());

 const refused=await app.inject({url:'/api/features',headers:{...headers,'accept-encoding':'zstd;q=0, br;q=0, gzip;q=0'}});
 assert.equal(refused.headers['content-encoding'],undefined);
 assert.deepEqual(refused.json(),plain.json());

 // Small API payloads (< 1 KiB) stay uncompressed.
 const small=await app.inject({url:'/api/sources',headers:{...headers,'accept-encoding':'zstd, br, gzip'}});
 assert.equal(small.statusCode,200);
 assert.equal(small.headers['content-encoding'],undefined);

 // Credential endpoints stay uncompressed even if large.
 const conn=await app.inject({url:'/api/connections',headers:{...headers,'accept-encoding':'zstd, br, gzip'}});
 assert.equal(conn.statusCode,200);
 assert.equal(conn.headers['content-encoding'],undefined);
});

test('conditional JSON endpoints return no-store ETag, honor strong/weak If-None-Match with bodyless 304, and change ETag after writes',async t=>{
 const {app,headers}=await fixture(t);
 const scope=encodeURIComponent(JSON.stringify({kind:'all'}));
 const mainConversation=await app.inject({url:'/api/conversations/main',headers});
 assert.equal(mainConversation.statusCode,200);
 const mainId=(mainConversation.json() as {id:string}).id;
 const endpoints=[
  '/api/features',
  '/api/plugins/presentation',
  '/api/plugins',
  '/api/plugin-builds',
  `/api/assistant/goals?scope=${scope}&group=matter`,
  `/api/assistant/matters?scope=${scope}&limit=100`,
  '/api/devices',
  '/api/configuration',
  '/api/sources',
  '/api/library/browse',
  '/api/library/descriptor',
  `/api/assistant-cards?scope=${scope}`,
  `/api/assistant/ideas?scope=${scope}`,
  `/api/assistant/commitments?scope=${scope}`,
  `/api/assistant/routines?scope=${scope}`,
  '/api/memories',
  '/api/model-settings',
  '/api/model-authorization',
  '/api/memory-spaces/default/binding',
  `/api/conversations/${mainId}/assistant-tasks`,
 ];

 for(const url of endpoints){
  const first=await app.inject({url,headers:{...headers,'accept-encoding':'br'}});
  assert.equal(first.statusCode,200,url);
  assert.equal(first.headers['cache-control'],'no-store',url);
  const etag=String(first.headers.etag??'');
  assert.ok(etag.length>4,`expected ETag on ${url}, got ${etag}`);

  const strongEtag=etag.replace(/^W\//i,'');
  const weakEtag=`W/${strongEtag}`;

  const notModified=await app.inject({url,headers:{...headers,'accept-encoding':'br','if-none-match':strongEtag}});
  assert.equal(notModified.statusCode,304,`${url} should return 304 for matching strong ETag ${strongEtag}`);
  assert.equal(notModified.headers['cache-control'],'no-store',url);
  assert.equal(notModified.rawPayload.byteLength,0,`${url} 304 must be bodyless`);

  const weakNotModified=await app.inject({url,headers:{...headers,'if-none-match':weakEtag}});
  assert.equal(weakNotModified.statusCode,304,`${url} should honor weak If-None-Match ${weakEtag}`);
  assert.equal(weakNotModified.rawPayload.byteLength,0,`${url} weak 304 must be bodyless`);
 }

 // Mutating goals must invalidate the previous ETag and return 200 with updated data.
 const goalsUrl=`/api/assistant/goals?scope=${scope}&group=matter`;
 const before=await app.inject({url:goalsUrl,headers});
 assert.equal(before.statusCode,200);
 const beforeEtag=String(before.headers.etag);

 const created=await app.inject({
  method:'POST',
  url:'/api/assistant/goals',
  headers:{...headers,'content-type':'application/json'},
  payload:JSON.stringify({title:'Generated conditional goal'}),
 });
 assert.equal(created.statusCode,201,created.body);

 const after=await app.inject({url:goalsUrl,headers:{...headers,'if-none-match':beforeEtag}});
 assert.equal(after.statusCode,200,'mutated goals must not return 304');
 assert.notEqual(String(after.headers.etag),beforeEtag);
 assert.match(after.body,/Generated conditional goal/);

 // Mutating UI configuration must invalidate the previous /api/configuration ETag.
 const cfgBefore=await app.inject({url:'/api/configuration',headers});
 assert.equal(cfgBefore.statusCode,200);
 const cfgBeforeEtag=String(cfgBefore.headers.etag);
 const cfgRev=(cfgBefore.json() as {revision:number}).revision;
 const cfgPut=await app.inject({
  method:'PUT',
  url:'/api/configuration/ui',
  headers:{...headers,'content-type':'application/json'},
  payload:JSON.stringify({revision:cfgRev,value:{pinnedPages:['generated-pin-page']}}),
 });
 assert.equal(cfgPut.statusCode,200,cfgPut.body);
 const cfgAfter=await app.inject({url:'/api/configuration',headers:{...headers,'if-none-match':cfgBeforeEtag}});
 assert.equal(cfgAfter.statusCode,200,'mutated configuration must not return 304');
 assert.notEqual(String(cfgAfter.headers.etag),cfgBeforeEtag);
 assert.match(cfgAfter.body,/generated-pin-page/);
});
