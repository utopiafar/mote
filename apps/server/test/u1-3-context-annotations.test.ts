import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {
  attributionContextMetadata,
  attributionContextSchema,
  captureSchema,
  type QueryInput,
  type QueryResult,
} from '@mote/shared';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {IngressService} from '../src/ingress.js';
import {materialId} from '../src/materials.js';
import {installUnifiedStorageSchema,installV2StorageSchema} from '../src/unified-storage.js';
import {authorizeFixtureModels} from './fixtures/model-authorization.js';

const token='generated-u1-3-token';
const headers={authorization:'Bearer '+token};

async function createNode(
  t:test.TestContext,
  onQuery?:(input:QueryInput)=>Promise<QueryResult>,
){
  const dir=mkdtempSync(join(tmpdir(),'mote-u1-3-'));
  const config:ConfigurationPlatformOptions={
    path:join(dir,'mote.yaml'),
    privateCredential:{token,tokenPath:'fixture'},
    initialDocument:{
      version:1,revision:0,
      storage:{dataDir:dir,maxExportBytes:1_000_000},
      server:{host:'127.0.0.1',port:0,allowedOrigins:[]},
      execution:{insightIntervalHours:0},
      models:{
        deployment:{model:onQuery?'generated-model':'',apiKey:onQuery?'generated-key':'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},
        embedding:{model:'',baseUrl:'',apiKey:''},
      },
      diagnostics:{level:'silent'},
    },
  };
  const node=await buildApp(config,{
    backgroundWorker:false,
    agent:{
      configured:Boolean(onQuery),
      configuredFor:()=>Boolean(onQuery),
      query:onQuery??(async()=>{throw Error('Unexpected model call');}),
      close:async()=>{},
    },
  });
  await node.app.ready();
  if(onQuery)await authorizeFixtureModels(node);
  t.after(async()=>{await node.app.close();rmSync(dir,{recursive:true,force:true});});
  return node;
}

test('context_annotations exists in both unified and v2 schemas and all 5 legacy stores + 3 memory_private triggers are absent',async t=>{
  for(const [label,install] of [['unified',installUnifiedStorageSchema],['v2',installV2StorageSchema]] as const){
    const db=new DatabaseSync(':memory:');
    try{
      install(db);
      const table=db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='context_annotations'").get() as {sql?:string}|undefined;
      assert.ok(table?.sql,`context_annotations missing in ${label}`);
      assert.match(table.sql,/target_type/);
      assert.match(table.sql,/target_id/);
      assert.match(table.sql,/owner_relation/);
      assert.match(table.sql,/note/);
      assert.match(table.sql,/revision/);
      assert.match(table.sql,/updated_at/);
      assert.throws(
        ()=>db.prepare("INSERT INTO context_annotations VALUES('invalid','x','','',1,'2026-01-01T00:00:00Z')").run(),
        /CHECK/,
      );
    }finally{db.close();}
  }

  const node=await createNode(t);
  const legacyTables=[
    'import_owner_declarations',
    'capture_import_declarations',
    'record_context_declarations',
    'source_context_declarations',
    'material_owner_declarations',
  ];
  for(const name of legacyTables){
    const row=node.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
    assert.equal(row,undefined,`legacy table ${name} must be removed`);
  }
  const legacyTriggers=[
    'memory_private_batch_retired',
    'memory_private_original_deleted',
    'memory_private_material_retired',
    'capture_import_declaration_removed',
    'memory_owner_declaration_retired',
  ];
  for(const name of legacyTriggers){
    const row=node.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=?").get(name);
    assert.equal(row,undefined,`legacy trigger ${name} must be removed`);
  }
});

test('AttributionContext rejects legacy dual-form *Declarations/*Statements fields and attributionContextMetadata strips prose',()=>{
  const sha='a'.repeat(64);
  const id=randomUUID();
  const valid=attributionContextSchema.parse({
    version:1,
    ownerRelation:'owner',
    basis:'owner_material',
    sourceContexts:[{sourceId:'src-1',version:1,fingerprint:sha,description:'Source prose'}],
    itemAnnotations:[{targetId:id,revision:2,fingerprint:sha,ownerRelation:'owner',note:'Item prose'}],
  });
  const compact=attributionContextMetadata(valid);
  assert.equal(compact.sourceContexts?.[0]?.description,undefined);
  assert.equal(compact.sourceContexts?.[0]?.fingerprint,sha);
  assert.equal(compact.itemAnnotations?.[0]?.note,undefined);
  assert.equal(compact.itemAnnotations?.[0]?.revision,2);
  assert.equal(valid.itemAnnotations?.[0]?.note,'Item prose');

  for(const legacy of [
    {declarations:[]},
    {ownerStatements:[]},
    {importDeclarations:[]},
    {importStatements:[]},
    {sourceContextDeclarations:[]},
    {sourceContextStatements:[]},
    {recordContextDeclarations:[]},
    {recordContextStatements:[]},
  ]){
    assert.equal(
      attributionContextSchema.safeParse({version:1,ownerRelation:'unknown',basis:'default',...legacy}).success,
      false,
      `must reject legacy field ${Object.keys(legacy)[0]}`,
    );
  }
});

test('source annotation defaults to forward-only (reprocessExisting=false) and requeues existing materials when reprocessExisting=true',async t=>{
  const extractedIds:string[]=[];
  const node=await createNode(t,async input=>{
    extractedIds.push(...input.evidenceIds);
    const members=(input.taskContext?.memoryWork as {members?:Array<{key:string}>}|undefined)?.members??[];
    return {
      runId:randomUUID(),trace:[],citations:[],
      answer:JSON.stringify({memories:[],coverage:members.map(m=>({key:m.key,state:'no_candidates',candidateIndexes:[]}))}),
    };
  });
  node.sources.register({id:'diary',name:'Diary',kind:'custom',deviceId:'dev-1',platform:'import',retention:'archive'});
  await node.sources.upsert('diary',{
    externalId:'entry-1',revision:'1',observedAt:'2026-12-17T08:00:00Z',
    title:'Day 1',kind:'message',layer:'original',text:'First entry text.',
  });
  while(await node.materialOrganizer.tick(50));
  const m1Before=node.materials.get(materialId('diary','entry-1'))!;

  // Default PUT: reprocessExisting omitted (false) -> forward-only.
  const putForward=await node.app.inject({
    method:'PUT',url:'/api/annotations/source/diary',headers,
    payload:{ownerRelation:'owner',note:'这是我的个人日记'},
  });
  assert.equal(putForward.statusCode,200,putForward.body);
  const forwardBody=putForward.json() as {annotation:{revision:number;ownerRelation:string;note:string};reprocessedJobIds:string[]};
  assert.equal(forwardBody.annotation.revision,1);
  assert.equal(forwardBody.annotation.ownerRelation,'owner');
  assert.equal(forwardBody.annotation.note,'这是我的个人日记');
  assert.deepEqual(forwardBody.reprocessedJobIds,[]);
  assert.equal(node.materials.get(m1Before.id)!.revision,m1Before.revision,'forward-only edit does not republish existing material');
  assert.equal(Number((node.store.db.prepare("SELECT count(*) n FROM item_artifacts WHERE kind IN ('source_context_declaration','material_owner_decl')").get() as {n:number}).n),0);

  // New material created after source edit inherits source annotation.
  await node.sources.upsert('diary',{
    externalId:'entry-2',revision:'1',observedAt:'2026-12-17T09:00:00Z',
    title:'Day 2',kind:'message',layer:'original',text:'Second entry text.',
  });
  while(await node.materialOrganizer.tick(50));
  const m2=node.materials.get(materialId('diary','entry-2'))!;
  assert.equal(m2.attributionContext?.ownerRelation,'owner');
  assert.equal(m2.attributionContext?.basis,'owner_source');
  assert.equal(m2.attributionContext?.sourceContexts?.[0]?.description,'这是我的个人日记');

  // PUT with reprocessExisting=true -> bumps revision, republishes existing materials, enqueues reprocessing.
  const putReprocess=await node.app.inject({
    method:'PUT',url:'/api/annotations/source/diary',headers,
    payload:{note:'更新后的日记说明',reprocessExisting:true},
  });
  assert.equal(putReprocess.statusCode,200,putReprocess.body);
  const reprocBody=putReprocess.json() as {annotation:{revision:number;ownerRelation:string;note:string};reprocessedJobIds:string[]};
  assert.equal(reprocBody.annotation.revision,2);
  assert.equal(reprocBody.annotation.ownerRelation,'owner','omitted ownerRelation preserves existing value');
  assert.equal(reprocBody.annotation.note,'更新后的日记说明');
  assert.ok(reprocBody.reprocessedJobIds.length>=1,'reprocessExisting=true enqueues memory job(s)');
  const m1After=node.materials.get(m1Before.id)!;
  assert.notEqual(m1After.revision,m1Before.revision);
  assert.equal(m1After.attributionContext?.sourceContexts?.[0]?.description,'更新后的日记说明');
});

test('item annotations allow editing any ingested item without 409, enforce item > source precedence, support delete, and trigger targeted re-extraction',async t=>{
  const node=await createNode(t,async input=>{
    const members=(input.taskContext?.memoryWork as {members?:Array<{key:string}>}|undefined)?.members??[];
    return {
      runId:randomUUID(),trace:[],citations:[],
      answer:JSON.stringify({memories:[],coverage:members.map(m=>({key:m.key,state:'no_candidates',candidateIndexes:[]}))}),
    };
  });
  node.sources.register({id:'notes',name:'Notes',kind:'custom',deviceId:'dev-1',platform:'import',retention:'archive'});
  await node.app.inject({method:'PUT',url:'/api/annotations/source/notes',headers,payload:{ownerRelation:'owner',note:'来源默认'}});
  await node.sources.upsert('notes',{
    externalId:'n1',revision:'1',observedAt:'2026-12-17T08:00:00Z',
    title:'Note 1',kind:'message',layer:'original',text:'Quoted article body.',
  });
  await node.sources.upsert('notes',{
    externalId:'n2',revision:'1',observedAt:'2026-12-17T08:05:00Z',
    title:'Note 2',kind:'message',layer:'original',text:'Unrelated note body.',
  });
  while(await node.materialOrganizer.tick(50));
  const m1=node.materials.get(materialId('notes','n1'))!;
  const m2=node.materials.get(materialId('notes','n2'))!;

  // Add item annotation overriding source (item > source) on already-ingested material.
  const put1=await node.app.inject({
    method:'PUT',url:`/api/annotations/item/${encodeURIComponent(m1.id)}`,headers,
    payload:{ownerRelation:'third_party',note:'这是摘录的他人文章'},
  });
  assert.equal(put1.statusCode,200,put1.body);
  const b1=put1.json() as {annotation:{revision:number};resolved:{ownerRelation:string;basis:string;note:string};materialRef?:string;reprocessedJobIds:string[]};
  assert.equal(b1.annotation.revision,1);
  assert.equal(b1.resolved.ownerRelation,'third_party');
  assert.equal(b1.resolved.basis,'item');
  assert.equal(b1.resolved.note,'这是摘录的他人文章');
  assert.ok(b1.materialRef&&b1.materialRef!==m1.ref);
  assert.equal(b1.reprocessedJobIds.length,1);
  // Only m1 was republished & targeted; m2 stays untouched.
  assert.equal(node.materials.get(m2.id)!.revision,m2.revision);
  const m1Updated=node.materials.get(m1.id)!;
  assert.equal(m1Updated.attributionContext?.ownerRelation,'third_party');
  assert.equal(m1Updated.attributionContext?.itemAnnotations?.find(a=>a.targetId===m1.id)?.note,'这是摘录的他人文章');

  // Edit again -> revision increments to 2, no 409!
  const put2=await node.app.inject({
    method:'PUT',url:`/api/annotations/item/${encodeURIComponent(m1.id)}`,headers,
    payload:{note:'这是我和朋友共同摘录的文章'},
  });
  assert.equal(put2.statusCode,200,put2.body);
  assert.equal(put2.json().annotation.revision,2);

  // Ingress duplicate capture with a newly added or changed ownerDescription also succeeds without 409!
  const ingress=new IngressService(node.store,node.sources,node.files);
  const capId=randomUUID();
  const baseCap=captureSchema.parse({id:capId,deviceId:'dev-1',deviceName:'Phone',platform:'android',source:'note',durationMs:0,capturedAt:'2026-12-17T10:00:00Z',ocrText:'Plain capture',metadata:{version:1,observedAt:'2026-12-17T10:00:00Z'}});
  const r1=await ingress.capture(baseCap);
  assert.equal(r1.duplicate,false);
  const r2=await ingress.capture({...baseCap,metadata:{version:1,observedAt:'2026-12-17T10:00:00Z',ownerDescription:'后补说明'}});
  assert.equal(r2.duplicate,true);
  assert.equal(node.materials.annotations.get('item',capId)?.note,'后补说明');
  const r3=await ingress.capture({...baseCap,metadata:{version:1,observedAt:'2026-12-17T10:00:00Z',ownerDescription:'修改后的说明'}});
  assert.equal(r3.duplicate,true);
  assert.equal(node.materials.annotations.get('item',capId)?.note,'修改后的说明');

  // DELETE clears item annotation and falls back to source ownerRelation.
  const del=await node.app.inject({method:'DELETE',url:`/api/annotations/item/${encodeURIComponent(m1.id)}`,headers});
  assert.equal(del.statusCode,200,del.body);
  const delBody=del.json() as {deleted:boolean;resolved:{ownerRelation:string;basis:string}};
  assert.equal(delBody.deleted,true);
  assert.equal(delBody.resolved.ownerRelation,'owner');
  assert.equal(delBody.resolved.basis,'source');
  assert.equal(node.materials.get(m1.id)!.attributionContext?.ownerRelation,'owner');
  assert.equal(node.materials.get(m1.id)!.attributionContext?.itemAnnotations,undefined);

  // Answering an owner question via declareContext also writes into context_annotations, never item_artifacts.
  const currentM2=node.materials.get(m2.id)!;
  const declared=node.materials.declareContext(currentM2.id,currentM2.revision,{id:randomUUID(),question:'Who spoke?',answer:'这是我本人说的。'});
  assert.equal(declared.attributionContext?.itemAnnotations?.find(a=>a.targetId===m2.id)?.note,'这是我本人说的。');
  assert.equal(Number((node.store.db.prepare("SELECT count(*) n FROM item_artifacts WHERE kind='material_owner_decl'").get() as {n:number}).n),0);
});
