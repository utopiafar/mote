import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import sharp from 'sharp';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {materialId} from '../src/materials.js';
import type {ImportJob} from '@mote/shared';

const token='generated-import-services-owner';
const headers={authorization:'Bearer '+token};

const config=(dataDir:string):ConfigurationPlatformOptions=>({path:(dataDir)+'/mote.yaml',privateCredential:{token:token,tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}});

async function settle(node:Awaited<ReturnType<typeof buildApp>>,id:string){
  for(const deadline=Date.now()+30_000;Date.now()<deadline;){
    const job=await node.imports.get(id);
    if(['completed','failed','unsupported','needs_configuration'].includes(job.status))return job;
    await delay(25);
  }
  throw Error('Generated import did not settle');
}

test('import-services consumes HTTP media into FileProcessing intake across activation changes',
  {timeout:60_000},async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-import-services-'));
  const cfg=config(directory);
  let node=await buildApp(cfg,{backgroundWorker:false,agent:{configured:false,close:async()=>{},query:async()=>{throw Error('Generated fixture must not call a model');}}});
  t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  await node.app.ready();
  const request=(method:'GET'|'POST',url:string,payload?:unknown)=>node.app.inject({method,url,headers,payload:payload as never});

  const capabilities=await request('GET','/api/import-capabilities');assert.equal(capabilities.statusCode,200,capabilities.body);
  const intake=capabilities.json() as {formats:{id:string}[];containers:{id:string}[]};
  assert.ok(intake.formats.some(format=>format.id==='mote.media-format'));
  assert.ok(intake.containers.some(container=>container.id==='mote.zip-container'));

  const image=await sharp({create:{width:16,height:12,channels:3,background:'#3a6ea5'}}).jpeg().toBuffer();
  const imageCreated=await request('POST','/api/imports',{processing:'automatic',instruction:'Generated media owner context',files:[{name:'generated.jpg',dataBase64:image.toString('base64')}]});
  assert.equal(imageCreated.statusCode,202,imageCreated.body);
  const mediaJob=await settle(node,imageCreated.json<ImportJob>().id);
  assert.equal(mediaJob.status,'completed',mediaJob.error);
  assert.equal(mediaJob.media?.length,1);
  assert.equal(mediaJob.media[0].format.mimeType,'image/jpeg');
  const mediaCapture=mediaJob.media[0].captureId!;
  const version=await node.files.version(mediaCapture),manifest=JSON.parse(version.manifest) as {sourceId:string;sha256:string;sizeBytes:number;item:{externalId:string;mimeType:string}};
  assert.equal(version.source_id,mediaJob.sourceId);
  assert.equal(manifest.sourceId,mediaJob.sourceId);
  assert.equal(manifest.item.externalId,'file:generated.jpg');
  assert.equal(manifest.item.mimeType,'image/jpeg');
  assert.equal(manifest.sha256,createHash('sha256').update(image).digest('hex'));
  assert.equal(manifest.sizeBytes,image.length);
  assert.deepEqual(await node.archivedFiles.read(mediaJob.files[0].id),image);
  await node.processing.tick();
  await node.materialOrganizer.tick();
  const mediaMaterial=await node.materials.get(materialId(mediaJob.sourceId,'file:generated.jpg'));
  assert.ok(mediaMaterial);
  assert.ok((await node.materials.evidenceIds(mediaMaterial.ref)).length>0);
  assert.equal((await node.materials.contextForEvidence((await node.store.evidence([mediaCapture]))[0])).itemAnnotations?.[0].targetId,mediaCapture);

  const before=(await node.imports.list()).length;
  const retiredRoute=await request('GET','/api/import-source-packs');
  assert.equal(retiredRoute.statusCode,404,retiredRoute.body);
  const missing=await request('POST','/api/imports',{sourcePackId:'fixture.missing-pack',files:[{name:'generated.txt',dataBase64:Buffer.from('Generated input').toString('base64')}]});
  assert.equal(missing.statusCode,400,missing.body);
  assert.equal((await node.imports.list()).length,before);

  node.importServices.quiesce('disabled');
  const refused=await request('POST','/api/imports',{files:[{name:'generated.txt',dataBase64:Buffer.from('Generated input').toString('base64')}]});
  assert.equal(refused.statusCode,503,refused.body);
  assert.equal((await request('GET','/api/imports/'+mediaJob.id)).statusCode,200,'accepted receipts stay readable while quiescing');
  await node.importServices.stop('disabled');
  assert.equal((await request('GET','/api/imports/'+mediaJob.id)).statusCode,503);
  await node.importServices.start();
  const reopened=await request('GET','/api/imports/'+mediaJob.id);
  assert.equal(reopened.statusCode,200,reopened.body);
  assert.equal(reopened.json<ImportJob>().status,'completed');

  await node.app.close();
  node=await buildApp(cfg,{backgroundWorker:false,agent:{configured:false,close:async()=>{},query:async()=>{throw Error('Generated fixture must not call a model');}}});
  await node.app.ready();
  const restarted=await node.app.inject({url:'/api/imports/'+mediaJob.id,headers});
  assert.equal(restarted.statusCode,200,restarted.body);
  assert.equal(restarted.json<ImportJob>().status,'completed');
  assert.deepEqual(await node.archivedFiles.read(mediaJob.files[0].id),image,'the same profile keeps the original bytes');
});
