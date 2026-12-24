import {asyncFind} from '../src/async-collections.js';
import {structuredObject} from './fixtures/structured-page.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {uiPageText,type UiPageV3} from '@mote/shared';
import {buildApp} from '../src/app.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import type {MaterialMemoryObservation} from '../src/material-memory-work.js';

const at=(second:number)=>new Date(Date.parse('2026-10-10T00:00:00Z')+second*1000).toISOString();
const token='generated-backfill-owner-token-000000';
const headers={authorization:`Bearer ${token}`};
const agent={configured:false,query:async()=>{throw Error('No live model in generated fixtures');},close:async()=>{}};
function config(dataDir:string):ConfigurationPlatformOptions{return {path:(dataDir)+'/mote.yaml',privateCredential:{token:token,tokenPath:join(dataDir,'token')},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:10_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}}}};}
function record(source:'screen'|'ui_page',second:number){
  const page:UiPageV3={version:3,scope:'visible_window',adapterId:'generated.fields',adapterVersion:'1',appVersion:'1',activity:'fixture.ArticleActivity',status:'ok',truncated:false,
    observations:{firstAt:at(second),lastAt:at(second),count:1},objects:[structuredObject({kind:'article',title:'Generated article',body:[{text:'Generated retained paragraph'}],
      url:'https://fixture.invalid/article/1',identity:{type:'url',value:'https://fixture.invalid/article/1'}})]};
  return {id:randomUUID(),deviceId:'fixture-backfill-phone',deviceName:'Generated phone',platform:'android',source,appId:'fixture.app',appName:'Generated App',capturedAt:at(second),durationMs:0,
    ocrText:source==='ui_page'?uiPageText(page):'Generated screenshot transcription',privacy:{excluded:false,redacted:true,mode:'local',collection:'content'},
    ...(source==='ui_page'?{metadata:{version:1,observedAt:at(second),collector:{method:'accessibility'},uiPage:page}}:{})};
}

test('durable screen version upgrade and field-page backfill preserve rebuild status; new intake remains a source change',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-field-backfill-')),settings=config(directory);
  let application:Awaited<ReturnType<typeof buildApp>>|undefined;
  t.after(async()=>{await application?.app.close();rmSync(directory,{recursive:true,force:true});});
  application=await buildApp(settings,{agent,backgroundWorker:false});
  const observe=(runtime:Awaited<ReturnType<typeof buildApp>>)=>{
    const changes:{kind:string;change:MaterialMemoryObservation['change']}[]=[];
    const original=runtime.materialMemoryWork.observe.bind(runtime.materialMemoryWork);
    runtime.materialMemoryWork.observe=async (id,required,observation,settle)=>{
      changes.push({kind:(await runtime.materials.get(id))!.kind,change:observation.change});
      await original(id,required,observation,settle);
    };
    return changes;
  };
  const initial=observe(application);
  for(const source of ['screen','ui_page'] as const){
    const response=await application.app.inject({method:'POST',url:'/api/captures',headers,payload:record(source,0)});
    assert.equal(response.statusCode,201,response.body);
  }
  await application.materialOrganizer.tick(100);
  assert.deepEqual(initial.map(item=>item.change).sort(),['source','source','source']);
  const receipts=await application.store.db.all('SELECT * FROM memory_input_authorizations ORDER BY source_id,input_key,scope');
  const authorized=await application.store.db.all("SELECT item_id AS material_id,revision AS scope,content_text AS input_key,(metadata_json->>'auto_authorized')::int AS auto_authorized FROM pipeline_work_queue WHERE kind='material_memory_request' ORDER BY material_id,scope");
  await application.app.close();application=undefined;

  // Persist prior organizer versions, then reopen through the product startup path.
  // No new captures or raw receipts are issued by this deterministic migration.
  const previous=await Store.open(directory,{databaseUrl:''});
  for(const [organizer,version] of [['mote.screen-segment','3'],['mote.ui-page-object','0']]){
    assert.equal((await previous.db.run("UPDATE pipeline_work_queue SET revision=$2 WHERE kind='mo_backfill' AND item_id=$1",[organizer,version])).changes,1);
    assert.ok((await previous.db.run("UPDATE pipeline_work_queue SET metadata_json=jsonb_set(metadata_json,'{version}',to_jsonb($2::text)) WHERE kind='mo_group' AND revision=$1",[organizer,version])).changes);
  }
  await previous.close();

  application=await buildApp(settings,{agent,backgroundWorker:false});
  const rebuilt=observe(application);
  for(let pass=0;pass<10&&(await application.materialOrganizer.status()).backfills.some(item=>!item.complete);pass++)await application.materialOrganizer.tick(100);
  assert.ok((await application.materialOrganizer.status()).backfills.every(item=>item.complete));
  assert.deepEqual([...new Set(rebuilt.map(item=>item.kind))].sort(),['mote.capture-event','mote.screen-segment','mote.ui-page-object']);
  assert.ok(rebuilt.every(item=>item.change==='rebuild'),'every repeated backfill publication remains deterministic rebuilding');
  assert.deepEqual(await application.store.db.all('SELECT * FROM memory_input_authorizations ORDER BY source_id,input_key,scope'),receipts,'backfill cannot mint or renew automatic raw receipts');
  assert.deepEqual(await application.store.db.all("SELECT item_id AS material_id,revision AS scope,content_text AS input_key,(metadata_json->>'auto_authorized')::int AS auto_authorized FROM pipeline_work_queue WHERE kind='material_memory_request' ORDER BY material_id,scope"),authorized,'backfill only retains existing unused authority');

  rebuilt.length=0;
  for(const source of ['screen','ui_page'] as const){
    const response=await application.app.inject({method:'POST',url:'/api/captures',headers,payload:record(source,30)});
    assert.equal(response.statusCode,201,response.body);
  }
  await application.materialOrganizer.tick(100);
  assert.deepEqual(rebuilt.map(item=>item.change).sort(),['source','source','source']);
});

test('retired selected-node pages are rejected while current Desktop and Android named fields retain separate materials',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-field-legacy-group-'));
  const runtime=await buildApp(config(directory),{agent,backgroundWorker:false});
  t.after(async()=>{await runtime.app.close();rmSync(directory,{recursive:true,force:true});});
  const current=record('ui_page',30),desktop={...record('ui_page',1),platform:'macos',deviceId:'generated-desktop',deviceName:'Generated desktop',appName:'Generated desktop app'};
  const legacyPage={version:1,scope:'visible_window',adapterId:'generated.legacy',adapterVersion:'1',appVersion:'1',activity:'fixture.ArticleActivity',status:'partial',truncated:false,
    nodes:[{id:'fixture-title',resourceId:'fixture:id/title',role:'android.widget.TextView',text:'Generated legacy selected-node original',bounds:{x:0,y:0,width:100,height:40}}]};
  for(const platform of ['android','macos']){
    const rejected=await runtime.app.inject({method:'POST',url:'/api/captures',headers,payload:{...record('ui_page',0),id:randomUUID(),platform,deviceId:'generated-'+platform,ocrText:'Generated legacy selected-node original',metadata:{version:1,observedAt:at(0),collector:{method:'accessibility'},uiPage:legacyPage}}});
    assert.equal(rejected.statusCode,400,rejected.body);
  }
  for(const payload of [desktop,current]){
    const response=await runtime.app.inject({method:'POST',url:'/api/captures',headers,payload});
    assert.equal(response.statusCode,201,response.body);
  }
  const groups=await runtime.store.db.all('SELECT observation_key AS group_key FROM items WHERE id IN ($1,$2)', [desktop.id,current.id]);
  assert.equal(groups.length,2);assert.notEqual(groups[0]?.group_key,groups[1]?.group_key,'independent active devices keep their mechanical observation groups');
  await runtime.materialOrganizer.tick(100);
  assert.equal((await runtime.materials.list({kind:'mote.screen-segment'})).items.length,0,'retired selected-node pages no longer create screen materials');
  const fields=(await runtime.materials.list({kind:'mote.ui-page-object'})).items;
  assert.equal(fields.length,2);
  const desktopMaterial=(await asyncFind(fields,async material=>(await runtime.materials.members(material.id)).items.some(item=>item.id===desktop.id)))!,androidMaterial=(await asyncFind(fields,async material=>(await runtime.materials.members(material.id)).items.some(item=>item.id===current.id)))!;
  assert.ok(desktopMaterial&&androidMaterial);
  assert.deepEqual((await runtime.materials.members(desktopMaterial.id)).items.map(item=>item.id),[desktop.id]);
  assert.deepEqual((await runtime.materials.members(androidMaterial.id)).items.map(item=>item.id),[current.id]);
  assert.match((await runtime.materials.read(desktopMaterial.id)).text,/Generated retained paragraph/);
  assert.match((await runtime.materials.read(androidMaterial.id)).text,/Generated retained paragraph/);
});

test('a long repeated article group keeps every original and chunks the full text without a total-text cap',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-field-text-budget-'));
  const runtime=await buildApp({...config(directory),},{agent,backgroundWorker:false});
  t.after(async()=>{await runtime.app.close();rmSync(directory,{recursive:true,force:true});});
  const originals:ReturnType<typeof record>[]=[];
  for(let index=0;index<80;index++){
    const value=record('ui_page',index),page=value.metadata!.uiPage;
    page.objects[0]!.fields.find(field=>field.name==='body')!.values=Array.from({length:3},(_,paragraph)=>({text:`Generated observation ${index}, paragraph ${paragraph}. `.padEnd(21000,'x'),source:'text'}));
    value.ocrText=uiPageText(page);
    originals.push(value);
    const response=await runtime.app.inject({method:'POST',url:'/api/captures',headers,payload:value});
    assert.equal(response.statusCode,201,response.body);
  }
  const targetCursor=Number((await runtime.store.db.get('SELECT MAX(seq) seq FROM changes'))?.seq??0);
  const deadline=Date.now()+30_000;
  // Startup and periodic organizer ticks still run with backgroundWorker:false.
  // A tick while one is running returns immediately; awaiting it does not join
  // that work. Wait for discovery and the latest publication to both converge.
  for(;;){
    await runtime.materialOrganizer.tick(100);
    const current=(await runtime.materials.list({kind:'mote.ui-page-object'})).items[0];
    const status=await runtime.materialOrganizer.status();
    if(status.cursor>=targetCursor&&current&&(await runtime.materials.members(current.id,{limit:200})).items.some(item=>item.id===originals.at(-1)!.id))break;
    assert.ok(Date.now()<deadline,`latest article publication did not converge: ${JSON.stringify(status)}`);
    await new Promise<void>(resolve=>setImmediate(resolve));
  }
  const material=(await runtime.materials.list({kind:'mote.ui-page-object'})).items[0]!;
  assert.ok(material);assert.equal(material.coverage.state,'partial');assert.equal(material.coverage.reason,'visible_window');
  assert.equal(material.memberCount,originals.length);
  const members=(await runtime.materials.members(material.id,{limit:200})).items.map(item=>item.id);
  assert.ok(members.includes(originals.at(-1)!.id),'newest full original participates');
  assert.ok(members.includes(originals[0]!.id),'older originals are no longer dropped by a total text budget');
  let text='',offset=0;
  do{const page=await runtime.materials.read(material.id,{offset,length:12000});text+=page.text;offset=page.textRange.nextOffset??-1;}while(offset>=0);
  assert.ok(text.length>4_000_000,'the former total-text cap no longer drops the tail');
  assert.ok(material.blockCount>1,'long field text remains losslessly chunked');
  assert.match(text,/Generated observation 79, paragraph 2\./);
  assert.equal((await runtime.store.db.get("SELECT count(*) AS n FROM items WHERE capture_source='ui_page' AND fingerprint IS NOT NULL"))?.n,80);
  for(const value of [originals[0]!,originals.at(-1)!]){
    const response=await runtime.app.inject({url:`/api/capture-browser/${value.id}`,headers});
    assert.equal(response.statusCode,200,response.body);assert.equal(response.json().ocrText,value.ocrText);
  }
});
