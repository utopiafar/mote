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
