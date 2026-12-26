import {fixtureMemoryWorkResult} from './fixtures/memory-planning.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {buildApp} from '../src/app.js';
import {materialId,type MaterialDraft} from '../src/materials.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import type {QueryInput} from '@mote/agent';

test('owner-selected OCR and composed originals reach manual Memory without adopting automatic source defaults',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-selected-output-')),token='generated-selection-token';
 const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:token,tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'fixture',baseUrl:'https://generated.invalid',apiKey:'generated',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}}}};
 const calls:QueryInput[]=[];
 const node=await buildApp(config,{createModelAgent:async()=>({configured:true,close:async()=>{},query:async input=>{calls.push(input);return fixtureMemoryWorkResult(input,{answer:'{"memories":[]}',citations:[],trace:[],runId:randomUUID()});}})});
 t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 await node.sources.register({id:'generated-selection',name:'Generated source',kind:'custom',deviceId:'generated-device',platform:'import'});
 const raw=(await node.sources.upsert('generated-selection',{externalId:'parent',revision:'1',observedAt:'2026-01-01T00:00:00Z',kind:'message',layer:'original',text:'Generated parent.'})).id;
 const draft:MaterialDraft={id:materialId('generated-selection','composed'),kind:'mote.message',schemaVersion:1,title:'Generated composite',origin:{sourceId:'generated-selection',externalId:'composed',deviceId:'generated-device'},members:[{id:'parent',kind:'capture',ref:'capture:'+raw}],
  blocks:[{id:'body',kind:'text',format:'plain',text:'Generated page structure.',memberIds:['parent']},{id:'ocr',kind:'text',format:'plain',text:'Generated exact OCR original.',memberIds:['parent']},{id:'vision',kind:'text',format:'plain',text:'Generated model interpretation, not owner testimony.',memberIds:['parent']}],
  artifacts:[{key:'source-body',state:'ready',blockIds:['body']},{key:'attachment/generated/text',state:'ready',blockIds:['ocr']},{key:'attachment/generated/understanding',state:'ready',blockIds:['vision']},{key:'transcript',state:'pending',blockIds:[]}],coverage:{state:'partial',reason:'processing_pending'},fidelity:{state:'derived'},retention:{original:'retained',policy:'keep'}};
 const material=await node.materials.publish(draft);
 await node.sourcePipelines.memoryWork.observe(material.id,['source-body','attachment/generated/understanding'],{inputKey:raw,change:'rebuild',automatic:false});
 const body=(await node.materials.input(material.ref,['source-body']))!.evidenceIds[0],ocr=(await node.materials.input(material.ref,['attachment/generated/text']))!.evidenceIds[0],vision=(await node.materials.input(material.ref,['attachment/generated/understanding']))!.evidenceIds[0];
 const recipe={id:'mote.personal-memory',version:'5'},headers={authorization:'Bearer '+token};
 const grants=await node.store.db.all('SELECT source_id,input_key,scope,job_id FROM memory_input_authorizations ORDER BY source_id,input_key,scope');
 for(const ids of [[ocr],[body],[body,ocr,vision]]){
  const before=calls.length,response=await node.app.inject({method:'POST',url:'/api/memory-jobs',headers,payload:{recipes:[recipe],evidenceIds:ids}});
  assert.equal(response.statusCode,202,response.body);
  const job=response.json(),done=await node.memoryPipeline.run(job.id);
  assert.equal(done.status,'completed');assert.deepEqual(new Set(done.evidenceIds),new Set(ids));
  assert.ok(calls.slice(before).some(input=>JSON.stringify([...input.evidenceIds??[]].sort())===JSON.stringify([...ids].sort())),'all and only explicitly selected originals are delivered');
  assert.ok(done.materialInputs?.every(pin=>!pin.required.includes('transcript')),'unselected pending output cannot block the selected ready originals');
 }
 assert.deepEqual(await node.store.db.all('SELECT source_id,input_key,scope,job_id FROM memory_input_authorizations ORDER BY source_id,input_key,scope'),grants,'manual selection neither renews nor consumes automatic receipts');
 const explicit={id:'generated.body-policy',version:'1'};
 node.memoryPipeline.strategies.registerRecipe({...explicit,workContract:'range-evaluation@1',requires:['source-body'],extract:{id:'mote.selected-context-extraction',version:'1'},review:{id:'mote.personal-review',version:'5'}});
 const restricted=await node.app.inject({method:'POST',url:'/api/memory-jobs',headers,payload:{recipes:[explicit],evidenceIds:[body,ocr]}});
 assert.equal(restricted.statusCode,202,restricted.body);
 assert.deepEqual((await node.memoryPipeline.run(restricted.json().id)).evidenceIds,[body],'explicit recipe requirements retain their own policy');
 assert.deepEqual(await node.sourcePipelines.memoryWork.sourceRequirements(material.ref),['source-body','attachment/generated/understanding'],'automatic source scope is unchanged');
 const unauthorized=await node.app.inject({method:'POST',url:'/api/memory-jobs',payload:{recipes:[recipe],evidenceIds:[ocr]}});
 assert.equal(unauthorized.statusCode,401);
 const stale=await node.materials.publish({...draft,title:'Replaced custom revision'},{expectedRevision:material.revision});
 assert.notEqual(stale.ref,material.ref);
 const old=await node.app.inject({method:'POST',url:'/api/memory-jobs',headers,payload:{recipes:[recipe],evidenceIds:[ocr]}});
 assert.equal(old.statusCode,409,old.body);
});
