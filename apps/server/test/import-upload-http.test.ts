import {readAgentCredential} from './login-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout} from 'node:timers/promises';
import sharp from 'sharp';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {sha256} from '../src/evidence-store.js';

test('HTTP binary import archives exact generated image without a model, enforcing owner access and part limits',{timeout:60_000},async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-import-http-'));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-import-owner-token',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
 let modelCalls=0;
 const node=await buildApp(config,{backgroundWorker:false,agent:{configured:false,close:async()=>{},query:async()=>{modelCalls++;throw Error('Generated fixture must not query a model');}}});
 t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 await node.app.ready();
 const headers={authorization:'Bearer '+config.privateCredential!.token};
 const missing=await node.app.inject({method:'POST',url:'/api/imports',headers,payload:{directory:join(directory,'missing-source')}});
 assert.equal(missing.statusCode,422);assert.equal(missing.json().error,'import_directory_missing');
 assert.ok(missing.json().requestId);assert.equal(missing.body.includes(directory),false,'Input guidance must not expose server paths');
 assert.equal((await node.app.inject({method:'GET',url:'/api/imports',headers})).json().items.length,0);
 const bytes=await sharp({create:{width:32,height:24,channels:3,background:'#426789'}}).jpeg().toBuffer();
 const begin=await node.app.inject({method:'POST',url:'/api/import-uploads',headers,payload:{name:'generated.jpg',mimeType:'image/jpeg',sizeBytes:bytes.length}});
 assert.equal(begin.statusCode,200,begin.body);
 const upload=begin.json(),url=`/api/import-uploads/${upload.id}/parts/0`;
 const put=await node.app.inject({method:'PUT',url,headers:{...headers,'content-type':'application/octet-stream'},payload:bytes});
 assert.equal(put.statusCode,200,put.body);
 assert.equal(put.json().hash,sha256(bytes));
 const {invitation}=node.connections.invite({serverUrl:'http://127.0.0.1:3456',label:'Generated collector'});
 const collector=await readAgentCredential(node.connections);
 for(const [authorization,status] of [['',401],['Bearer '+collector.token,403]] as const){
  const denied=await node.app.inject({method:'PUT',url,headers:{authorization,'content-type':'application/octet-stream'},payload:bytes});
  assert.equal(denied.statusCode,status,denied.body);
 }
 const oversized=await node.app.inject({method:'PUT',url,headers:{...headers,'content-type':'application/octet-stream'},payload:Buffer.alloc(upload.partBytes+1)});
 assert.equal(oversized.statusCode,413,oversized.body);
 const replay=await node.app.inject({method:'PUT',url,headers:{...headers,'content-type':'application/octet-stream'},payload:bytes});
 assert.equal(replay.statusCode,200,replay.body);
 const committed=await node.app.inject({method:'POST',url:`/api/import-uploads/${upload.id}/commit`,headers});
 assert.equal(committed.statusCode,200,committed.body);
 const file=committed.json();
 const content=await node.app.inject({method:'GET',url:`/api/archived-files/${file.id}/content`,headers});
 assert.equal(content.statusCode,200);assert.equal(sha256(content.rawPayload),sha256(bytes));
 const created=await node.app.inject({method:'POST',url:'/api/imports',headers,payload:{name:'Generated archive without model',archivedFileIds:[file.id],processing:'automatic'}});
 assert.equal(created.statusCode,202,created.body);
 let job=created.json();
 // Import completion is asynchronous; a busy CI runner can exceed one second.
 for(const deadline=Date.now()+30_000;Date.now()<deadline&&!['needs_configuration','failed','completed'].includes(job.status);){
  await setTimeout(250);const response=await node.app.inject({method:'GET',url:`/api/imports/${job.id}`,headers});assert.equal(response.statusCode,200);job=response.json();
 }
 assert.equal(job.status,'completed');assert.equal(job.processingStatus,'saved');
 assert.equal(job.files[0].id,file.id);assert.equal(job.media.length,1);assert.equal(job.media[0].searchable,false);
 await node.processing.tick();assert.equal((await node.files.detail(job.media[0].captureId)).job.state,'blocked');
 assert.equal((await node.store.list()).items.length,1);assert.equal(modelCalls,0);
 for(const table of ['model_usage'])assert.equal((await node.store.db.get(`SELECT count(*) n FROM ${table}`))!.n,0);
 const retained=await node.app.inject({method:'GET',url:`/api/archived-files/${file.id}/content`,headers});
 assert.equal(retained.statusCode,200);assert.equal(sha256(retained.rawPayload),sha256(bytes));
});
