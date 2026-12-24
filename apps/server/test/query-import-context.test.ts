import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout} from 'node:timers/promises';
import {parseAnswer} from '@mote/agent';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';

test('HTTP-imported maximum notes remain readable through native Ask and current correction fences',async t=>{
  const dataDir=mkdtempSync(join(tmpdir(),'mote-query-import-context-')),token='generated-context-owner';
  const prefix='These generated diary narrators are mine; quoted visitors remain separate. ',instruction=prefix+'甲'.repeat(12000-prefix.length);
  assert.equal(instruction.length,12000);
  const config:ConfigurationPlatformOptions={path:(dataDir)+'/mote.yaml',privateCredential:{token:token,tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:2_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'fixture-model',baseUrl:'https://fixture.invalid',apiKey:'fixture-key',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
  let node:Awaited<ReturnType<typeof buildApp>>,verified=0,phase:'original'|'during'|'current'='original',correctedId:string|undefined;
  node=await buildApp(config,{backgroundWorker:false,
    prepareImport:async({workspace,inputPaths})=>{
      // Preparation may outlive the former one-second status polling window.
      await setTimeout(1500);
      writeFileSync(join(workspace,'records.jsonl'),[1,2].map(index=>JSON.stringify({item:{externalId:'entry-'+index,revision:'1',observedAt:'2026-10-01T00:00:00Z',kind:'message',layer:'original',title:'Generated diary '+index,text:'I planned a walk. A visitor preferred staying home.'},evidencePaths:inputPaths})).join('\n')+'\n');
      return {summary:'Generated independent diary entries'};
    },
    createModelAgent:async(_settings,reader)=>({configured:true,close:async()=>{},query:async input=>{
      const {startBridge}=await import('../../../packages/agent/dist/bridge.js');
      const bridge=await startBridge(reader,input,40);
      try{
        const call=async(tool:string,args:Record<string,unknown>={})=>{
          const response=await fetch(bridge.url+'/'+tool,{method:'POST',headers:{authorization:'Bearer '+bridge.token},body:JSON.stringify(args)});
          return {status:response.status,body:await response.json()};
        };
        const catalog=await call('material_catalog',{limit:2});assert.equal(catalog.status,200,JSON.stringify(catalog.body));
        assert.equal(catalog.body.data.items.length,2);assert.ok(JSON.stringify(catalog.body).length<16000);
        assert.equal(JSON.stringify(catalog.body).includes(instruction),false);
        const ref=(phase==='current'?catalog.body.data.items.find((item:{id:string})=>item.id===correctedId):catalog.body.data.items[0]).ref as string;
        let text='',offset:number|null=0,expectedFingerprint:string|undefined;
        while(offset!==null){
          const result=await call('attribution_context',{ref,offset,length:12000,...(expectedFingerprint?{expectedFingerprint}:{})});
          assert.equal(result.status,200,JSON.stringify(result.body));assert.ok(JSON.stringify(result.body).length<=16000);
          const page=result.body.data;assert.equal(page.citationAuthority,false);assert.equal(page.offset,offset);
          expectedFingerprint??=page.contextFingerprint;text+=page.text;offset=page.nextOffset;
        }
        const context=JSON.parse(text);assert.equal(context.ownerRelation,phase==='current'?'third_party':'unknown');assert.equal(context.itemAnnotations[0].note,instruction);
        assert.equal(bridge.records.size,0,'declarations grant no original citation');
        const captureId=context.itemAnnotations[0].targetId;
        assert.throws(()=>parseAnswer(JSON.stringify({answer:`Unread [${captureId}]`,citationIds:[captureId]}),bridge.records),/not retrieved/);
        for(const length of [1,128]){
          const result=await call('material_read',{ref,length});assert.equal(result.status,200,JSON.stringify(result.body));
          assert.ok(JSON.stringify(result.body).length<=16000);assert.equal(JSON.stringify(result.body).includes(instruction),false);
        }
        verified++;
        if(phase==='during'){
          const material=(await node.materials.get(ref))!;
          const corrected=await node.materials.correctContext(material.id,material.revision,'third_party');
          correctedId=corrected.id;
          assert.equal(await node.materials.get(ref),undefined,'the corrected Material invalidates its old pin');
          assert.equal((await node.materials.get(corrected.ref))?.attributionContext?.itemAnnotations?.[0].note,instruction);
        }
        return {answer:'Generated context transport verified',citations:[],trace:bridge.trace,runId:randomUUID(),evidenceDependencies:bridge.evidenceDependencies};
      }finally{await bridge.close();}
    }}),
  });
  t.after(async()=>{await node.app.close();rmSync(dataDir,{recursive:true,force:true});});
  const headers={authorization:'Bearer '+token};
  const created=await node.app.inject({method:'POST',url:'/api/imports',headers,payload:{instruction,files:[{name:'generated.custom',dataBase64:Buffer.from('Generated independent diary fixture').toString('base64')}]}});
  assert.equal(created.statusCode,202,created.body);
  const importId=created.json().id;
  // Await the task admitted by HTTP, including orchestration cleanup before confirm.
  // A missing task means it already settled; the status assertions below still apply.
  const waitForImportTask=async()=>{
    const task=node.importServices.importTasks.get(importId);if(!task)return;
    let timer:ReturnType<typeof globalThis.setTimeout>|undefined;
    try{
      await Promise.race([task,new Promise<never>((_,reject)=>{
        timer=globalThis.setTimeout(async ()=>{
          const job=await node.imports.get(importId);
          reject(new Error(`Import task did not settle: ${job.status}; ${job.error??'no reported error'}`));
        },30000);
      })]);
    }finally{if(timer)globalThis.clearTimeout(timer);}
  };
  await waitForImportTask();
  assert.equal((await node.imports.get(importId)).status,'awaiting_confirmation');
  const confirmed=await node.app.inject({method:'POST',url:'/api/imports/'+importId+'/confirm',headers});assert.equal(confirmed.statusCode,202,confirmed.body);
  await waitForImportTask();
  assert.equal((await node.imports.get(importId)).status,'completed');
  await node.materialOrganizer.tick(100);await node.sourcePipelines.tick(100);
  const answer=await node.app.inject({method:'POST',url:'/api/query',headers,payload:{question:'Inspect generated diary context'}});
  assert.equal(answer.statusCode,200,answer.body);assert.equal(verified,1);
  phase='during';
  const late=await node.app.inject({method:'POST',url:'/api/query',headers,payload:{question:'Inspect generated diary context during correction'}});
  assert.equal(late.statusCode,409,late.body);assert.equal(verified,2,'correction revokes an already-reading query');
  phase='current';
  const current=await node.app.inject({method:'POST',url:'/api/query',headers,payload:{question:'Inspect the corrected diary context'}});
  assert.equal(current.statusCode,200,current.body);assert.equal(verified,3,'a new query reads the current correction and the original import note');
});

test('metadata-only disclosure cannot publish after a Material owner correction and cannot grant original citations',async t=>{
 const dataDir=mkdtempSync(join(tmpdir(),'mote-generated-metadata-fence-')),token='generated-metadata-fence-token';let node:Awaited<ReturnType<typeof buildApp>>;
 const config:ConfigurationPlatformOptions={path:(dataDir)+'/mote.yaml',privateCredential:{token:token,tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:1000000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'fixture-model',baseUrl:'https://fixture.invalid',apiKey:'fixture-key',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}}}};
 node=await buildApp(config,{backgroundWorker:false,createModelAgent:async(_settings,reader)=>({configured:true,close:async()=>{},query:async input=>{
  const {startBridge}=await import('../../../packages/agent/dist/bridge.js');
  const bridge=await startBridge(reader,input,24);try{
   const call=async(tool:string,args:unknown)=>{const r=await fetch(bridge.url+'/'+tool,{method:'POST',headers:{Authorization:'Bearer '+bridge.token,'content-type':'application/json'},body:JSON.stringify(args)});assert.equal(r.status,200);return r.json() as Promise<any>;};
   const catalog=await call('material_catalog',{limit:1}),ref=catalog.data.items[0].ref,material=(await node.materials.get(ref))!,span=(await node.materials.read(ref)).spans.find(s=>s.blockId==='source-metadata')!;
   await call('material_read',{ref,offset:span.materialRange.start,length:32});assert.equal(bridge.records.size,0,'transport metadata is context, not original citation authority');
   await node.materials.correctContext(material.id,material.revision,'third_party');
   return {answer:'Generated stale metadata answer',citations:[],trace:bridge.trace,runId:randomUUID(),evidenceDependencies:bridge.evidenceDependencies};
  }finally{await bridge.close();}
 }})});t.after(async()=>{await node.app.close();rmSync(dataDir,{recursive:true,force:true});});
 await node.sources.register({id:'generated-metadata',name:'Generated',kind:'custom',deviceId:'generated',platform:'import'});await node.sources.upsert('generated-metadata',{externalId:'one',revision:'1',observedAt:'2026-10-01T00:00:00Z',kind:'message',layer:'original',text:'Generated original diary.'});await node.materialOrganizer.tick();
 const result=await node.app.inject({method:'POST',url:'/api/query',headers:{authorization:'Bearer '+token},payload:{question:'Generated metadata inspection'}});assert.equal(result.statusCode,409,result.body);
});
