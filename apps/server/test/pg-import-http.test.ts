import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';

test('HTTP import survives GIN cleanup, records parser failure, retries, confirms and restarts',{timeout:30_000},async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-pg-import-http-'));
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-pg-owner-token',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
 let calls=0;
 const dependencies={backgroundWorker:false,agent:{configured:false,close:async()=>{},query:async()=>{throw Error('Fixture must not call a model');}},prepareImport:async(input:import('../src/imports.js').ImportPreparation)=>{
  if(++calls===1){
   // PostgreSQL maintains GIN postings on the searchable rows. Exercise
   // two real deletions and verify all 2,998 surviving searchable entries.
   const db=node.store.db;
   await db.run(`INSERT INTO material_state(id,item_id,kind,revision,content_text,current)
     SELECT 'generated-index-'||n,'generated-material-'||n,'material_searchable','1',
       'Generated searchable fixture '||n,true FROM generate_series(1,3000) n`);
   for(const n of [1,2])assert.equal((await db.run('DELETE FROM material_state WHERE id=$1',['generated-index-'+n])).changes,1);
   assert.equal((await db.get(`SELECT count(*) n FROM material_state WHERE kind='material_searchable'
     AND current AND content_text ILIKE '%Generated searchable fixture%'`))!.n,2998);
   throw Error('Generated parser failure after GIN cleanup');
  }
  writeFileSync(join(input.workspace,'records.jsonl'),JSON.stringify({item:{externalId:'generated-original',revision:'1',observedAt:'2026-10-10T00:00:00Z',kind:'file',layer:'original',title:'Generated original',text:'Generated original retained after retry'},evidencePaths:input.inputPaths})+'\n');
  return {summary:'Generated retry preview'};
 }};
 let node=await buildApp(config,dependencies);await node.app.ready();
 t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 const headers={authorization:'Bearer '+config.privateCredential!.token};
 const wait=async(id:string,status:string)=>{
  for(const deadline=Date.now()+10_000;Date.now()<deadline;){
   const response=await node.app.inject({url:`/api/imports/${id}`,headers});assert.equal(response.statusCode,200,response.body);
   if(response.json().status===status)return response.json();await delay(250);
  }
  assert.fail('Import did not reach '+status);
 };
 const created=await node.app.inject({method:'POST',url:'/api/imports',headers,payload:{files:[{name:'generated.custom',dataBase64:Buffer.from('Generated original retained after retry').toString('base64')}]}});
 assert.equal(created.statusCode,202,created.body);const id=created.json().id;
 const failed=await wait(id,'failed');assert.equal(calls,1);
 assert.match(failed.error,/Generated parser failure/);
 assert.equal((await node.archivedFiles.read(failed.files[0].id)).toString(),'Generated original retained after retry');
 const retried=await node.app.inject({method:'POST',url:`/api/imports/${id}/retry`,headers});assert.equal(retried.statusCode,202,retried.body);
 await wait(id,'awaiting_confirmation');
 const confirmed=await node.app.inject({method:'POST',url:`/api/imports/${id}/confirm`,headers});assert.equal(confirmed.statusCode,202,confirmed.body);
 const completed=await wait(id,'completed');assert.equal(completed.progress.imported,1);assert.equal(calls,2);
 assert.equal((await node.store.evidence(completed.captureIds))[0]!.ocrText,'Generated original retained after retry');
 await node.app.close();node=await buildApp(config,dependencies);await node.app.ready();
 assert.equal((await wait(id,'completed')).progress.imported,1);assert.equal(calls,2,'restart must retain success without rerunning the parser');
 assert.equal((await node.archivedFiles.read(failed.files[0].id)).toString(),'Generated original retained after retry');
});
