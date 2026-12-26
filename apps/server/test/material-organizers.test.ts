import {openTestStore} from './helpers/pg-test-harness.js';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {writeChanges} from '../src/pg-evidence.js';
import type {PgDatabase} from '../src/pg-database.js';
import sharp from 'sharp';
import {defaultCapturePolicy} from '@mote/shared';
import {EvidenceStore as Store,sha256} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {FileStore} from '../src/files.js';
import {ArchivedFileStore} from '../src/archived-files.js';
import {MaterialStore,materialId} from '../src/materials.js';
import {MaterialOrganizerRuntime,type MaterialOrganizer} from '../src/material-organizers.js';
import {Operations} from '../src/operations.js';
import {linkOperationParent} from '../src/operation-projection.js';
import {MaterialMemoryWork} from '../src/material-memory-work.js';

async function fixture(t:TestContext){
  const directory=mkdtempSync(join(tmpdir(),'mote-material-organizers-'));
  const store=await openTestStore(directory),sources=new SourceStore(store),files=new FileStore(store,sources),materials=new MaterialStore(store);
  const organizers=new MaterialOrganizerRuntime(store,materials),archived=new ArchivedFileStore(store);
  const cleanup:Array<()=>Promise<void>>=[];t.after(async()=>{for(const close of cleanup.reverse())await close();await organizers.close();await store.close();rmSync(directory,{recursive:true,force:true});});
  await organizers.initialize();
  return {store,sources,files,materials,organizers,archived,directory,cleanup};
}
const at=(seconds:number)=>new Date(Date.parse('2026-09-20T00:00:00.000Z')+seconds*1000).toISOString();

// The old tests relied on file-job triggers. A native transition publishes
// the change in the same transaction as the queue update.
async function fileState(db:PgDatabase,id:string,state:string,error:string|null=null){
  await db.transaction(async tx=>{
    const result=await tx.run(`UPDATE pipeline_work_queue SET revision=$1,
      metadata_json=metadata_json||jsonb_build_object('error',$2::text)
      WHERE kind='file_job' AND item_id=$3`,[state,error,id]);
    assert.equal(result.changes,1);
    await writeChanges(tx,[id],'upsert');
  });
}

test('an idle Material organizer poll completes in a read-only PostgreSQL transaction',async t=>{
  const {store,sources,materials,organizers}=await fixture(t);
  await store.db.transaction(async tx=>{
    await tx.exec('SET TRANSACTION READ ONLY');
    assert.equal(await organizers.tick(),0);
  });

  await sources.register({id:'generated-after-idle',name:'Generated source',kind:'custom',deviceId:'fixture-device',platform:'import',retention:'archive'});
  await sources.upsert('generated-after-idle',{externalId:'new',revision:'v1',observedAt:at(0),kind:'message',layer:'original',text:'Generated after the idle poll'});
  assert.equal(await organizers.tick(),1);
  assert.ok(await materials.get(materialId('generated-after-idle','new')));
});

test('retained uploaded recording moves from pending through blocked to pending again without losing its original or anchors',async t=>{
  const {store,sources,files,materials,organizers}=await fixture(t);
  await sources.register({id:'fixture-readiness',name:'Generated audio source',kind:'local-files',deviceId:'fixture-device',platform:'import',retention:'archive'});
  await sources.updateContext('fixture-readiness',{expectedVersion:0,description:'Generated owner recording declaration. Preserve other speakers.'});
  const bytes=Buffer.from('Generated retained recording');
  const upload=await files.begin({sourceId:'fixture-readiness',previousRevision:null,item:{externalId:'recording',revision:'v1',observedAt:at(0),title:'Generated recording',text:'',kind:'file',layer:'original',mimeType:'audio/wav'},relativePath:'generated.wav',sizeBytes:bytes.length,sha256:sha256(bytes)},()=>{});
  await files.part(upload.uploadId,0,bytes,()=>{});const receipt=await files.commit(upload.uploadId,()=>{});
  await organizers.tick(20);const id=materialId('fixture-readiness','recording'),pending=(await materials.get(id))!,anchors=await materials.evidenceIds(id);
  assert.equal(pending.coverage.state,'pending');
  assert.equal(pending.attributionContext?.sourceContexts?.[0]?.description,'Generated owner recording declaration. Preserve other speakers.');
  await fileState(store.db,receipt.id,'blocked','processor_still_running');
  await organizers.tick(20);const blocked=(await materials.get(id))!;assert.equal(blocked.coverage.state,'partial');
  await fileState(store.db,receipt.id,'waiting');
  await organizers.tick(20);const resumed=(await materials.get(id))!;
  assert.equal(resumed.coverage.state,'pending');assert.equal(resumed.artifacts?.find(a=>a.key==='extracted-text')?.state,'pending');
  assert.notEqual(resumed.revision,pending.revision);assert.equal(resumed.sequence,blocked.sequence+1);
  assert.equal((await materials.get(blocked.ref))?.coverage.state,'partial');assert.deepEqual(await materials.evidenceIds(id),anchors);
  assert.ok((await materials.read(id)).spans.some(span=>span.asset?.hash===sha256(bytes)));assert.equal((await organizers.status()).pendingSteps,0);
  assert.deepEqual(resumed.attributionContext?.sourceContexts,pending.attributionContext?.sourceContexts);
  const revision=resumed.revision;assert.equal(await organizers.tick(20),0);assert.equal((await materials.get(id))?.revision,revision);
});

test('formal evidence preserves declared source role and three distinct times without interpreting body metadata',async t=>{
  const {sources,materials,organizers}=await fixture(t);
  await sources.register({id:'fixture-provenance',name:'Generated source',kind:'custom',deviceId:'fixture-device',platform:'import',retention:'archive'});
  const document={recordedAt:at(-86_400),occurredAt:at(-172_800),timeBasis:'occurred' as const,contentRole:'authored' as const};
  const text=JSON.stringify({documentTime:{recordedAt:at(999),contentRole:'transcript'},text:'Generated authored diary, with quoted metadata.'});
  await sources.upsert('fixture-provenance',{externalId:'authored',revision:'1',kind:'message',layer:'original',observedAt:at(0),document,text});
  await sources.upsert('fixture-provenance',{externalId:'unknown',revision:'1',kind:'message',layer:'original',observedAt:at(1),text});
  await organizers.tick(20);
  const authored=(await materials.evidence(await materials.evidenceIds(materialId('fixture-provenance','authored'))))[0]!;
  assert.deepEqual(authored.provenance?.document,document);
  assert.equal(authored.capturedAt,at(0));
  assert.equal(authored.ocrText,text,'the captured body remains literal evidence; JSON inside prose is never decoded');
  const unknown=(await materials.evidence(await materials.evidenceIds(materialId('fixture-provenance','unknown'))))[0]!;
  assert.equal(unknown.capturedAt,at(1));
  assert.deepEqual(unknown.provenance?.document,{timeBasis:'unknown',contentRole:'other'});
  assert.equal(unknown.provenance?.document?.recordedAt,undefined,'an import timestamp is not an original recording date');
});

test('source items gain scoped formal revisions, retire on tombstone and return after a new revision',async t=>{
  const {store,sources,materials,organizers}=await fixture(t);
  await sources.register({id:'fixture-source',name:'Generated source',kind:'custom',deviceId:'fixture-device',platform:'import',retention:'archive'});
  const item={externalId:'doc-1',revision:'v1',observedAt:at(0),title:'Generated document',text:'Generated body',kind:'message' as const,layer:'original' as const};
  await sources.upsert('fixture-source',item);
  assert.equal(await organizers.tick(),1);
  const id=materialId('fixture-source',item.externalId),first=(await materials.get(id))!;
  assert.equal(first.origin.deviceId,'fixture-device');
  assert.equal(first.origin.firstAt,at(0));
  assert.equal((await materials.list({deviceId:'fixture-device',after:at(0),before:at(1)})).items[0]?.id,id);
  assert.match((await materials.read(first.ref)).text,/Generated body/);
  assert.equal((await materials.list({query:'Generated body'})).items[0]?.id,id,'published ordinary materials join material search');
  assert.equal(await organizers.tick(),0);
  assert.equal((await materials.get(id))?.revision,first.revision);
  await sources.upsert('fixture-source',{...item,revision:'v2',observedAt:at(1),title:'',text:'',deleted:true});
  await organizers.tick(20);
  assert.equal(await materials.get(id),undefined);
  assert.equal((await store.db.get("SELECT NOT current AS retired FROM material_state WHERE kind='material_head' AND item_id=$1", [id]))?.retired,true);
  await sources.upsert('fixture-source',{...item,revision:'v3',observedAt:at(2),text:'Generated restored body'});
  await organizers.tick(20);
  assert.match((await materials.read(id)).text,/Generated restored body/);
  assert.equal((await materials.get(id))?.origin.firstAt,at(2));
});

test('ordinary source-item work pins a declared recipe and fails closed without its raw reader',async t=>{
  const {sources,materials,organizers,store}=await fixture(t);
  await sources.register({id:'fixture-recipe',name:'Generated source',kind:'custom',deviceId:'fixture-device',platform:'import',retention:'archive'});
  await sources.upsert('fixture-recipe',{externalId:'doc-1',revision:'v1',observedAt:at(0),text:'Generated declared recipe body',kind:'message',layer:'original'});
  organizers.sourceItemRecipes.registry.uninstallComponent('mote.capture-raw-reader');
  await assert.rejects(organizers.tick(),/recipe|component/i);
  assert.equal((await organizers.status()).cursor,0,'failed recipe resolution cannot advance discovery');
  assert.equal((await materials.list()).items.length,0);
  organizers.sourceItemRecipes.registry.installComponent({id:'mote.capture-raw-reader',version:'1',kind:'raw-reader'});
  await organizers.tick();
  const input=JSON.parse(String((await store.db.get("SELECT input::text AS input FROM jobs WHERE kind='material.organizer' AND (input#>>'{organizerId}')='mote.source-item'"))?.input));
  const pin=await organizers.sourceItemRecipes.resolveForSourceId('fixture-recipe');
  assert.equal(input.recipe.recipeId,pin.recipeId);
  assert.equal(input.recipe.configFingerprint,pin.configFingerprint);
  assert.match((await materials.read(materialId('fixture-recipe','doc-1'))).text,/Generated declared recipe body/);
});

test('ordinary material revisions and retirement update the fenced Memory request',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-material-memory-organizer-'));
  const store=await openTestStore(directory),materials=new MaterialStore(store),memoryWork=new MaterialMemoryWork(store,materials);
  const sources=new SourceStore(store,undefined,memoryWork.inputs);
  const organizers=new MaterialOrganizerRuntime(store,materials,[],undefined,memoryWork);
  await organizers.initialize();
  t.after(async()=>{await organizers.close();await store.close();rmSync(directory,{recursive:true,force:true});});
  await sources.register({id:'fixture-memory-source',name:'Generated source',kind:'custom',deviceId:'fixture-device',platform:'import',retention:'archive'});
  const item={externalId:'doc-1',revision:'v1',observedAt:at(0),text:'Generated body',kind:'message' as const,layer:'original' as const};
  await sources.upsert('fixture-memory-source',item);
  await organizers.tick();
  const id=materialId('fixture-memory-source','doc-1'),first=(await materials.get(id))!;
  const request=async ()=>await store.db.get("SELECT metadata_json->>'revision' AS revision,metadata_json->>'required_json' AS required_json,metadata_json->>'job_id' AS job_id FROM pipeline_work_queue WHERE kind='material_memory_request' AND item_id=$1", [id]) as
    {revision:string;required_json:string;job_id:string|null}|undefined;
  assert.equal((await request())?.revision,first.revision);
  assert.deepEqual(JSON.parse((await request())!.required_json),['source-body']);
  await store.db.run("UPDATE pipeline_work_queue SET metadata_json=jsonb_set(metadata_json,'{job_id}',to_jsonb($1::text)) WHERE kind='material_memory_request' AND item_id=$2", ['generated-old-job',id]);
  await sources.upsert('fixture-memory-source',{...item,revision:'v2',observedAt:at(1),text:'Generated revised body'});
  await organizers.tick();
  const second=(await materials.get(id))!;
  assert.notEqual(second.revision,first.revision);
  assert.equal((await request())?.revision,second.revision);
  assert.equal((await request())?.job_id,null);
  assert.equal((await store.db.get("SELECT content_text AS job_id FROM pipeline_work_queue WHERE kind='material_mem_revocation' AND content_text=$1", ['generated-old-job']))?.job_id,'generated-old-job');
  await sources.upsert('fixture-memory-source',{...item,revision:'v3',observedAt:at(2),deleted:true,text:''});
  await organizers.tick();
  assert.equal(await materials.get(id),undefined);
  assert.equal(await request(),undefined);
});

test('installing organizers over an existing source archive backfills readable materials without authorizing model work',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-existing-source-memory-'));
  const store=await openTestStore(directory),materials=new MaterialStore(store),work=new MaterialMemoryWork(store,materials),sources=new SourceStore(store,undefined,work.inputs);
  await sources.register({id:'fixture-existing',name:'Generated archive',kind:'custom',deviceId:'fixture',platform:'import',retention:'archive'});
  await sources.upsert('fixture-existing',{externalId:'old',revision:'1',observedAt:at(0),text:'Generated existing original',kind:'message',layer:'original'});
  const organizers=new MaterialOrganizerRuntime(store,materials,[],undefined,work);
  t.after(async()=>{await organizers.close();await store.close();rmSync(directory,{recursive:true,force:true});});
  for(let i=0;i<8;i++)await organizers.tick();
  const old=(await materials.get(materialId('fixture-existing','old')))!;assert.ok(old);
  assert.equal(await work.readyForMemory(old.ref),true);assert.equal((await materials.list({query:'existing original'})).items[0]?.id,old.id);
  let calls=0;const runner={create:async()=>{calls++;return {id:'fixture'};},state:async()=>({status:'completed'}),run:async()=>{},cancel:async()=>{}};
  assert.equal(await work.drain(runner,true),0);assert.equal(calls,0);
  await sources.upsert('fixture-existing',{externalId:'new',revision:'1',observedAt:at(1),text:'Generated new original',kind:'message',layer:'original'});
  await organizers.tick();await work.drain(runner,true);assert.equal(calls,1);
  assert.deepEqual(await store.db.all("SELECT metadata_json->>'error' AS error FROM pipeline_work_queue WHERE kind='material_memory_request' AND metadata_json->>'job_id'='fixture'"),[{error:null}]);
});

test('real FileStore original stays pinned while processing and late attachment changes rebuild its material',async t=>{
  const {store,sources,files,materials,organizers,archived}=await fixture(t);
  await sources.register({id:'fixture-files',name:'Generated files',kind:'local-files',deviceId:'fixture-phone',platform:'android',retention:'archive'});
  const bytes=Buffer.from('Generated audio bytes'),hash=sha256(bytes);
  const input={sourceId:'fixture-files',previousRevision:null,item:{externalId:'audio-1',revision:'v1',observedAt:at(0),document:{recordedAt:at(-86_400),timeBasis:'recorded' as const,contentRole:'other' as const},title:'Generated recording',text:'',kind:'file' as const,layer:'original' as const,mimeType:'audio/wav'},relativePath:'recordings/generated.wav',sizeBytes:bytes.length,sha256:hash};
  const upload=await files.begin(input,()=>{});await files.part(upload.uploadId,0,bytes,()=>{});
  const receipt=await files.commit(upload.uploadId,()=>{});
  await organizers.tick(20);
  const id=materialId('fixture-files','audio-1'),pending=(await materials.get(id))!;
  assert.equal(pending.coverage.state,'pending');assert.equal(pending.assetCount,1);
  assert.equal(pending.retention.original,'retained');
  assert.equal((await materials.read(id)).spans.at(-1)?.asset?.hash,hash);

  const artifactId=randomUUID(),chunkId=randomUUID();
  await store.db.run("INSERT INTO item_outputs(id,item_id,kind,revision,created_at,content_text,metadata_json,current) VALUES($1,$2,'file_artifact',$3,$4,$5,$6,true)", [artifactId,receipt.id,'transcript',at(1),'fixture',JSON.stringify({complete:true,coverage:'full'})]);
  await store.db.run("INSERT INTO item_chunks(id,item_id,seq,start_offset,end_offset,content_text,metadata_json) VALUES($1,$3,0,$4,$5,$6,jsonb_build_object('artifact_id',$2::text,'metadata',$7::jsonb))", [chunkId,artifactId,receipt.id,0,1000,'Generated transcript segment','{}']);
  await fileState(store.db,receipt.id,'succeeded');
  await organizers.tick(20);
  assert.equal((await materials.get(id))?.coverage.state,'complete');
  assert.match((await materials.read(id)).text,/Generated transcript segment/);
  const transcript=(await materials.evidence(await materials.evidenceIds(id))).find(record=>record.ocrText==='Generated transcript segment')!;
  assert.equal(transcript.capturedAt,at(0));
  assert.deepEqual(transcript.provenance?.document,{recordedAt:at(-86_400),timeBasis:'recorded',contentRole:'transcript'});
  const attachment=await archived.put({name:'generated.txt',bytes:Buffer.from('Generated attached original')});
  await archived.attach(receipt.id,[attachment.id]);
  await organizers.tick(20);
  const attached=(await materials.get(id))!;assert.equal(attached.assetCount,2);
  assert.ok((await materials.read(id)).spans.some(span=>span.asset?.hash===attachment.hash));
  assert.ok((await materials.read(id)).spans.some(span=>span.asset?.hash===hash));
  const correctedId=randomUUID();
  await store.db.run("INSERT INTO item_outputs(id,item_id,kind,revision,created_at,content_text,metadata_json,current) VALUES($1,$2,'file_artifact',$3,$4,$5,$6,true)", [correctedId,receipt.id,'dialogue',at(2),'fixture',JSON.stringify({complete:true,coverage:'full'})]);
  await store.db.run("INSERT INTO item_chunks(id,item_id,seq,start_offset,end_offset,content_text,metadata_json) VALUES($1,$3,0,$4,$5,$6,jsonb_build_object('artifact_id',$2::text,'metadata',$7::jsonb))", [randomUUID(),correctedId,receipt.id,0,1000,'Generated dialogue correction','{}']);
  await store.db.transaction(tx=>writeChanges(tx,[receipt.id],'upsert'));
  await organizers.tick(20);
  const latest=(await materials.read(id)).text;
  assert.match(latest,/Generated dialogue correction/);
  assert.doesNotMatch(latest,/Generated transcript segment/);
  const corrected=(await materials.evidence(await materials.evidenceIds(id))).find(record=>record.ocrText==='Generated dialogue correction')!;
  assert.equal(corrected.provenance?.document?.contentRole,'transcript');
  assert.equal(corrected.provenance?.document?.recordedAt,at(-86_400));
});

test('a transcript committed after the build supersedes the snapshot and the next drain publishes only current text',async t=>{
  const {store,sources,files,materials,organizers}=await fixture(t);
  await sources.register({id:'fixture-replaced-input',name:'Generated long transcript',kind:'local-files',deviceId:'fixture-device',platform:'import',retention:'archive'});
  const bytes=Buffer.from('Generated transcript original'),hash=sha256(bytes);
  const upload=await files.begin({sourceId:'fixture-replaced-input',previousRevision:null,item:{externalId:'long-recording',revision:'v1',observedAt:at(0),title:'Generated long recording',text:'',kind:'file',layer:'original',mimeType:'audio/wav'},relativePath:'generated-long.wav',sizeBytes:bytes.length,sha256:hash},()=>{});
  await files.part(upload.uploadId,0,bytes,()=>{});const receipt=await files.commit(upload.uploadId,()=>{});
  const organizer=organizers.registry.get('mote.source-item')!,build=organizer.build.bind(organizer);
  let built=false;
  t.mock.method(organizer,'build',async(...args:Parameters<typeof build>)=>{
    const draft=await build(...args);built=true;return draft;
  });
  // Stop after the engine has checked the grant, just before the organizer's
  // commit guard repeats it. Both checks run against real PostgreSQL rows.
  const ready=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const boundary=organizers as unknown as {valid(step:unknown):Promise<boolean>},valid=boundary.valid.bind(organizers);
  t.mock.method(boundary,'valid',async (step:unknown)=>{
    const current=await valid(step);
    if(built&&store.db.inTransaction){ready.resolve();await release.promise;}
    return current;
  });
  const running=organizers.tick(20);await ready.promise;
  try{
    const artifact=randomUUID();
    await store.db.transaction(async tx=>{
      await tx.run(`INSERT INTO item_outputs(id,item_id,kind,revision,created_at,content_text,metadata_json,current)
        VALUES($1,$2,'file_artifact','transcript',$3,'fixture','{}',true)`,[artifact,receipt.id,at(1)]);
      await tx.run(`INSERT INTO item_chunks(id,item_id,seq,start_offset,end_offset,content_text,metadata_json)
        VALUES($1,$2,0,0,1000,'Current generated transcript',jsonb_build_object('artifact_id',$3::text,'metadata','{}'::jsonb))`,
        [randomUUID(),receipt.id,artifact]);
      await fileState(store.db,receipt.id,'succeeded');
    });
  }finally{release.resolve();await running;}
  const id=materialId('fixture-replaced-input','long-recording');
  assert.equal(await materials.get(id),undefined);
  assert.deepEqual(await store.db.all("SELECT state,error FROM jobs WHERE kind='material.organizer' AND input->>'materialId'=$1",[id]),
    [{state:'superseded',error:'input_changed'}]);
  assert.equal((await organizers.status()).failedSteps,0);
  await organizers.tick(20);
  assert.match((await materials.read(id)).text,/Current generated transcript/);
  assert.equal((await materials.get(id))?.sequence,1);
});

test('provider transcripts beyond the old segment cap remain complete and losslessly blocked',async t=>{
  const {store,sources,files,materials,organizers}=await fixture(t);
  await sources.register({id:'fixture-long-transcript',name:'Generated long transcript',kind:'local-files',deviceId:'fixture-device',platform:'import',retention:'archive'});
  const bytes=Buffer.from('Generated transcript original'),hash=sha256(bytes);
  const upload=await files.begin({sourceId:'fixture-long-transcript',previousRevision:null,item:{externalId:'long-recording',revision:'v1',observedAt:at(0),title:'Generated long recording',text:'',kind:'file',layer:'original',mimeType:'audio/wav'},relativePath:'generated-long.wav',sizeBytes:bytes.length,sha256:hash},()=>{});
  await files.part(upload.uploadId,0,bytes,()=>{});const receipt=await files.commit(upload.uploadId,()=>{});
  await organizers.tick(20);
  const artifactId=randomUUID();
  await store.db.run("INSERT INTO item_outputs(id,item_id,kind,revision,created_at,content_text,metadata_json,current) VALUES($1,$2,'file_artifact',$3,$4,$5,$6,true)", [artifactId,receipt.id,'transcript',at(1),'fixture',JSON.stringify({complete:true,coverage:'full',providerSupplied:true})]);
  await store.db.run(`INSERT INTO item_chunks(id,item_id,seq,start_offset,end_offset,content_text,metadata_json)
    SELECT gen_random_uuid()::text,$1,n,n*1000,(n+1)*1000,
      CASE WHEN n=19991 THEN 'Generated final transcript segment' ELSE 'Generated transcript segment '||n END,
      jsonb_build_object('artifact_id',$2::text,'metadata','{}'::jsonb)
    FROM generate_series(0,19991) n`,[receipt.id,artifactId]);
  await fileState(store.db,receipt.id,'succeeded');
  await organizers.tick(20);
  const material=(await materials.get(materialId('fixture-long-transcript','long-recording')))!;
  assert.ok(material);assert.equal(material.coverage.state,'complete');
  assert.ok(material.blockCount>19991,'every transcript segment is published rather than dropped at the old limit');
  assert.match((await materials.block(material.ref,material.blockCount-2))!.block.text,/Generated final transcript segment/);
  assert.ok(!material.fidelity.limitations?.includes('recording_segment_limit'));
});

test('notes keep every attachment beyond the old 2000-row attachment projection',async t=>{
  const {store,materials,organizers}=await fixture(t);
  const captureId=randomUUID(),createdAt=at(0);
  await store.ingest({id:captureId,deviceId:'fixture-device',deviceName:'Generated device',platform:'import',source:'note',capturedAt:createdAt,durationMs:0,ocrText:'Generated note with many attachments'});
  const asset=await store.assets.put(Buffer.from('G')),hash=asset.hash,now=new Date().toISOString();
  const attachments=Array.from({length:2001},(_,index)=>({
    id:randomUUID(),hash,name:`generated-${index}.txt`,relativePath:`generated/${index}.txt`,mimeType:'text/plain',sizeBytes:1,createdAt:now,
  }));
  await store.db.transaction(async tx=>{
    await tx.run(`INSERT INTO items(id,kind,modality,title,asset_hash,mime,occurred_at,metadata_json,index_status,created_at,updated_at)
      SELECT f->>'id','archived_file','blob',f->>'name',$1,'text/plain',$2,f,'text_ready',$2,$2
      FROM jsonb_array_elements($3::jsonb) f`,[hash,now,JSON.stringify(attachments)]);
    await tx.run(`INSERT INTO file_control_state(id,item_id,kind,content_text,metadata_json)
      SELECT 'capture-file:'||$1::text||':'||id,$1,'capture_file',id,jsonb_build_object('fileId',id,'hash',$2::text,'mimeType','text/plain')
      FROM unnest($3::text[]) id`,[captureId,hash,attachments.map(item=>item.id)]);
    await writeChanges(tx,[captureId],'upsert');
  });
  await organizers.tick(20);
  const material=(await materials.list({kind:'mote.note'})).items[0]!;
  assert.ok(material);assert.equal(material.assetCount,2001);
  assert.ok(!material.fidelity.limitations?.includes('attachment_limit'));
  assert.equal((await materials.members(material.ref,{limit:1})).items.length,1);
  await asset.release();
});

test('coding session keeps every complete JSON event without an old newest-2000 truncation',async t=>{
  const {sources,materials,organizers}=await fixture(t);
  await sources.register({id:'fixture-coding',name:'Generated coding',kind:'coding-agent',deviceId:'fixture-code-device',platform:'import',retention:'archive'});
  const ids:string[]=[];
  for(let base=0;base<2001;base+=500){
    const batch=Array.from({length:Math.min(500,2001-base)},(_,position)=>{
      const i=base+position;return {externalId:`event-${i}`,revision:'v1',observedAt:at(i),title:`Event ${i}`,text:`Generated event ${i}`,kind:'message' as const,layer:'original' as const,
        document:{coding:{version:1 as const,provider:'codex' as const,sessionId:'fixture-session',projectKey:'fixture-project',eventId:`event-${i}`,role:'assistant' as const,part:0,parts:1}}};
    });
    const receipts=await sources.upsertBatch('fixture-coding',batch);ids.push(...receipts.receipts.map(r=>r.id));
  }
  while((await organizers.status()).pendingChanges>0)await organizers.tick(500);
  const externalId=JSON.stringify(['codex','fixture-project','fixture-session']),record=(await materials.get(materialId('fixture-coding',externalId)))!;
  assert.ok(record,JSON.stringify(await organizers.status()));
  assert.equal(record.coverage.state,'complete');
  assert.equal(record.memberCount,2001);
  assert.equal(record.origin.provider,'codex');assert.equal(record.origin.projectKey,'fixture-project');assert.equal(record.origin.sessionId,'fixture-session');
  assert.equal((await materials.members(record.ref,{limit:1})).items[0]?.id,ids[0]);
  assert.equal((await materials.members(record.ref,{offset:2000,limit:1})).items[0]?.id,ids[2000]);
  assert.equal(record.origin.deviceId,'fixture-code-device');
});

test('screen group and state interval observe capture changes, then clear deleted evidence',async t=>{
  const {store,materials,organizers}=await fixture(t);
  const png=await sharp({create:{width:8,height:8,channels:3,background:'#335577'}}).png().toBuffer();
  const screen={id:randomUUID(),deviceId:'fixture-screen',deviceName:'Generated device',platform:'macos',source:'screen',capturedAt:at(0),durationMs:1000,ocrText:'Generated screen',imageMime:'image/png',imageBase64:png.toString('base64')};
  await store.ingest(screen);
  await organizers.tick(20);
  const segment=(await materials.list({kind:'mote.screen-segment'})).items[0]!;
  assert.equal(segment.origin.deviceId,'fixture-screen');assert.equal(segment.assetCount,0);
  assert.equal(segment.origin.firstAt,at(0));
  const activity={id:randomUUID(),deviceId:'fixture-screen',deviceName:'Generated device',platform:'macos',source:'activity',appId:'fixture.app',appName:'Generated app',capturedAt:at(5),durationMs:1000,
    privacy:{excluded:false,redacted:false,mode:'none',collection:'activity'},stateSeries:{version:1,samples:[{at:at(5),durationMs:1000}]}};
  await store.ingest(activity);await organizers.tick(20);
  const state=(await materials.list({kind:'mote.state-series'})).items[0]!;
  assert.equal(state.origin.firstAt,at(5));assert.equal(state.origin.lastAt,at(5));
  await store.ingest({...activity,stateSeries:{version:1,samples:[{at:at(5),durationMs:1000},{at:at(65),durationMs:1000}]}});
  await organizers.tick(20);
  assert.notEqual((await materials.get(state.id))?.revision,state.revision);
  assert.equal((await materials.get(state.id))?.origin.lastAt,at(65));
  await store.delete(screen.id);await organizers.tick(20);
  assert.equal(await materials.get(segment.id),undefined);
});

test('high-frequency screen material compresses OCR and exposes only three selected frame refs',async t=>{
  const {store,materials,organizers}=await fixture(t);
  const png=await sharp({create:{width:8,height:8,channels:3,background:'#335577'}}).png().toBuffer();
  // Plain archive intake used to create no per-frame processing rows. Pin
  // that policy explicitly now that ingest also provisions image inputs.
  await store.db.run("INSERT INTO runtime_state(key,value) VALUES('capture-policy-effective',$1)",
    [JSON.stringify({...defaultCapturePolicy(),defaultScreenProcessing:'archive'})]);
  const ids:string[]=[];
  for(let index=0;index<40;index++){
    const id=randomUUID();ids.push(id);
    await store.ingest({id,deviceId:'fixture-screen',deviceName:'Generated device',platform:'macos',source:'screen',appId:'fixture.app',appName:'Generated App',
      capturedAt:at(index*5),durationMs:5000,ocrText:index<10?'Generated repeated OCR':'Generated changed OCR',imageMime:'image/png',imageBase64:png.toString('base64')});
  }
  await organizers.tick(100);
  const segment=(await materials.list({kind:'mote.screen-segment'})).items[0]!;
  assert.equal((await materials.list({kind:'mote.screen-segment'})).items.length,1);
  assert.equal(segment.memberCount,40,'all originals remain traceable in the material');
  assert.equal(segment.assetCount,0,'query material pages never embed per-screenshot image assets');
  const page=await materials.read(segment.ref,{length:12000});
  const exposed=[...new Set(page.spans.flatMap(span=>span.memberIds))];
  assert.deepEqual(exposed,[ids[0],ids[19],ids[39]]);
  assert.match(page.text,/"sampleCount":40/);
  assert.match(page.text,/"distinctOcrCount":2/);
  assert.equal((page.text.match(/Generated repeated OCR/g)??[]).length,2,'a repeated OCR state appears once in the distinct list and once as a keyframe');
  assert.ok(!page.text.includes(ids[17]),'unsampled capture IDs are absent from the Agent-facing text');
});

test('a partially discovered change backlog cannot publish an older group checkpoint',async t=>{
  const {sources,materials,organizers}=await fixture(t);
  await sources.register({id:'fixture-backlog',name:'Generated Coding',kind:'coding-agent',deviceId:'fixture-device',platform:'import',retention:'archive'});
  const event=(part:number)=>({externalId:`event-${part}`,revision:'v1',observedAt:at(part),text:`Generated part ${part}`,kind:'message' as const,layer:'original' as const,
    document:{coding:{version:1 as const,provider:'codex' as const,projectKey:'fixture-project',sessionId:'fixture-session',eventId:`event-${part}`,role:'assistant' as const,part:0,parts:1}}});
  await sources.upsert('fixture-backlog',event(0));await sources.upsert('fixture-backlog',event(1));
  const id=materialId('fixture-backlog',JSON.stringify(['codex','fixture-project','fixture-session']));
  assert.equal(await organizers.tick(1),1);
  assert.equal(await materials.get(id),undefined,'the first change cannot publish while a related second change remains undiscovered');
  assert.equal(await organizers.tick(1),1);
  assert.equal((await materials.get(id))?.memberCount,2);
});

test('a source deletion during build revokes the old worker before publication',async t=>{
  const {store,materials,organizers}=await fixture(t),captureId=randomUUID(),materialKey=materialId('fixture-revoked',captureId);
  let deleted=false;
  organizers.registry.register({id:'fixture.revoked',version:'1',exclusive:true,
    select:r=>r.id===captureId?{captureId:r.id}:undefined,identity:()=>materialKey,
    async build(reader){const record=await reader.capture();if(!record)return;
      if(!deleted){deleted=true;await store.delete(captureId);}
      return {id:materialKey,kind:'fixture.revoked',schemaVersion:1,title:'Generated old input',
        origin:{sourceId:'fixture-revoked',externalId:captureId,deviceId:record.deviceId},
        blocks:[{id:'body',kind:'text',format:'plain',text:record.ocrText,memberIds:[captureId]}],
        members:[{id:captureId,kind:'capture',ref:`capture:${captureId}`}],coverage:{state:'complete'},
        fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}};},
  });
  await store.ingest({id:captureId,deviceId:'fixture-device',deviceName:'Generated',platform:'import',source:'note',capturedAt:at(0),durationMs:0,ocrText:'Generated original'});
  await organizers.tick();
  assert.equal(await materials.get(materialKey),undefined);
  assert.equal((await store.db.get("SELECT state FROM jobs WHERE kind='material.organizer' AND (input#>>'{organizerId}')='fixture.revoked'"))?.state,'superseded');
  await organizers.tick();
  assert.equal(await materials.get(materialKey),undefined);
});

test('failed organizer stays terminal across restart until explicitly retried',async t=>{
  const {store,materials,cleanup}=await fixture(t),id=randomUUID();
  const custom:MaterialOrganizer={id:'fixture.probe',version:'1',select:r=>r.id===id?{captureId:r.id}:undefined,
    identity:g=>materialId('fixture-probe',g.captureId),build:()=>{throw Error('generated organizer failure');}};
  const runtime=new MaterialOrganizerRuntime(store,materials,[custom]);cleanup.push(()=>runtime.close());await runtime.initialize();
  await store.ingest({id,deviceId:'fixture-device',deviceName:'Generated',platform:'import',source:'note',capturedAt:at(0),durationMs:0,ocrText:'Generated note'});
  await assert.rejects(runtime.tick(),/generated organizer failure/);
  assert.equal((await runtime.status()).cursor,1,'the cursor records durable discovery even when execution fails');
  assert.equal((await store.db.get("SELECT COUNT(*) n FROM pipeline_work_queue WHERE kind='mo_input' AND revision='fixture.probe'"))!.n,1);
  assert.equal((await runtime.status()).pendingSteps,0);assert.equal((await runtime.status()).failedSteps,1);
  const failed=(await store.db.get("SELECT id,attempts FROM jobs WHERE kind='material.organizer' AND state='failed'"))!;
  await runtime.close();
  const succeeding:MaterialOrganizer={...custom,build:()=>undefined};
  const restarted=new MaterialOrganizerRuntime(store,materials,[succeeding]);
  cleanup.push(()=>restarted.close());
  assert.equal(await restarted.tick(),0,'startup cannot replay a deterministic failure');
  assert.equal((await restarted.status()).failedSteps,1);
  assert.equal((await store.db.get('SELECT attempts FROM jobs WHERE id=$1', [failed.id]))!.attempts,failed.attempts);
  await restarted.executor.retry(String(failed.id),true);
  assert.equal(await restarted.tick(),0,'explicit retry consumes the persisted step without rediscovering the capture');
  assert.equal((await store.db.get("SELECT COUNT(*) n FROM pipeline_work_queue WHERE kind='mo_input' AND revision='fixture.probe'"))!.n,1);
  assert.equal((await restarted.status()).pendingSteps,0);
  assert.equal((await restarted.status()).failedSteps,0);
});

test('failed replacement with a different identity rolls back retirement and cursor',async t=>{
  const {store,materials,organizers}=await fixture(t),captureId=randomUUID();
  await store.ingest({id:captureId,deviceId:'fixture-device',deviceName:'Generated',platform:'import',source:'note',capturedAt:at(0),durationMs:0,ocrText:'Generated retained note'});
  await organizers.tick();
  const previous=(await materials.list({kind:'mote.note'})).items[0]!;
  const cursor=(await organizers.status()).cursor;
  const replacementId=materialId('fixture-replacement',captureId);
  const plugin:MaterialOrganizer={id:'fixture.exclusive-replacement',version:'1',exclusive:true,
    select:r=>r.id===captureId?{captureId:r.id}:undefined,identity:()=>replacementId,
    build:()=>({id:replacementId,kind:'fixture.replacement',schemaVersion:1,title:'Generated replacement',
      origin:{sourceId:'fixture-replacement',externalId:captureId,deviceId:'fixture-device'},
      blocks:[{id:'missing',kind:'asset',hash:'0'.repeat(64),mimeType:'application/octet-stream',memberIds:[captureId]}],
      members:[{id:captureId,kind:'capture',ref:`capture:${captureId}`}],coverage:{state:'complete'},
      fidelity:{state:'derived'},retention:{original:'unavailable',policy:'keep'}}),
  };
  organizers.registry.register(plugin);
  await assert.rejects(organizers.tick(),/unavailable/i);
  assert.equal((await materials.get(previous.ref))?.revision,previous.revision);
  assert.equal((await materials.get(previous.id))?.revision,previous.revision);
  assert.equal((await materials.list({query:'Generated retained note'})).items[0]?.id,previous.id,'failed replacement keeps the old searchable head');
  assert.equal(await materials.get(replacementId),undefined);
  assert.equal((await organizers.status()).cursor,cursor);
});

test('new higher priority organizer backfills old captures and replaces the fallback head',async t=>{
  const {store,sources,materials,organizers}=await fixture(t);
  await sources.register({id:'fixture-extensible',name:'Generated source',kind:'custom',deviceId:'fixture-device',platform:'import',retention:'archive'});
  await sources.upsert('fixture-extensible',{externalId:'doc-1',revision:'v1',observedAt:at(0),title:'Generated document',text:'Generated body',kind:'message',layer:'original'});
  await organizers.tick();
  const id=materialId('fixture-extensible','doc-1'),fallback=(await materials.get(id))!;
  assert.equal(fallback.kind,'mote.message');
  assert.equal((await organizers.status()).pendingChanges,0);
  const plugin:MaterialOrganizer={id:'fixture.document',version:'1',slot:'source-item',priority:10,
    select:r=>r.provenance?.sourceId==='fixture-extensible'?{externalId:r.provenance.externalId,sourceId:r.provenance.sourceId}:undefined,
    identity:g=>materialId(g.sourceId,g.externalId),
    async build(reader,g){
      const head=await reader.sourceHead();if(!head)return;
      return {id:materialId(g.sourceId,g.externalId),kind:'fixture.document',schemaVersion:1,title:'Generated plugin document',
        origin:{sourceId:g.sourceId,externalId:g.externalId,deviceId:'fixture-device',firstAt:at(0),lastAt:at(0)},
        blocks:[{id:'text',kind:'text',format:'plain',text:'Generated plugin body',memberIds:[head.id]}],
        members:[{id:head.id,kind:'capture',ref:`capture:${head.id}`}],coverage:{state:'complete'},
        fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}};
    }};
  const failing:MaterialOrganizer={...plugin,async build(reader,g){
    const draft=(await plugin.build(reader,g))!;
    return {...draft,blocks:[{id:'missing-original',kind:'asset',hash:'0'.repeat(64),mimeType:'application/octet-stream',memberIds:[]}]};
  }};
  const unregister=organizers.registry.register(failing);
  await assert.rejects(organizers.tick(),/unavailable|not found|missing/i);
  assert.equal((await materials.get(id))?.revision,fallback.revision);
  assert.match((await materials.read(fallback.ref)).text,/Generated body/);
  assert.equal((await organizers.status()).backfills.find(row=>row.id===plugin.id)?.complete,true,'the scan completed, while its execution remains failed');
  assert.equal((await organizers.status()).pendingSteps,0);assert.ok((await organizers.status()).failedSteps>0);
  unregister();
  organizers.registry.register(plugin);
  assert.equal((await organizers.status()).failedSteps,1,'registering the same component version cannot replay a terminal failure');
  const failed=(await store.db.get("SELECT id FROM jobs WHERE kind='material.organizer' AND state='failed' AND (input#>>'{organizerId}')=$1", [plugin.id]))!;
  await organizers.executor.retry(String(failed.id),true);
  assert.equal(await organizers.tick(),0,'the corrected pinned component retries its durable step');
  const replacement=(await materials.get(id))!;
  assert.equal(replacement.kind,'fixture.document');
  assert.match((await materials.read(id)).text,/Generated plugin body/);
  assert.equal((await materials.get(fallback.ref))?.kind,'mote.message');
  assert.match((await materials.read(fallback.ref)).text,/Generated body/);
  assert.equal((await materials.list({sourceId:'fixture-extensible'})).items.length,1);
  assert.equal((await organizers.status()).backfills.find(row=>row.id===plugin.id)?.complete,true);
  assert.equal(await organizers.tick(),0);
  assert.equal((await materials.get(id))?.revision,replacement.revision);
  assert.equal((await store.db.get("SELECT revision AS organizer_id FROM pipeline_work_queue WHERE kind='mo_input' LIMIT 1"))?.organizer_id,plugin.id);
});

test('organizer plugins build from a bounded group reader without a Store handle',async t=>{
  const {store,sources,materials,organizers}=await fixture(t);
  await sources.register({id:'fixture-reader',name:'Generated source',kind:'custom',deviceId:'fixture-device',platform:'import',retention:'archive'});
  const first=await sources.upsert('fixture-reader',{externalId:'allowed',revision:'v1',observedAt:at(0),text:'Generated allowed evidence',kind:'message',layer:'original'});
  const other=await sources.upsert('fixture-reader',{externalId:'other',revision:'v1',observedAt:at(1),text:'Generated other evidence',kind:'message',layer:'original'});
  let builds=0;
  organizers.registry.register({id:'fixture.scoped-reader',version:'1',slot:'source-item',priority:10,
    select:r=>r.provenance?.sourceId==='fixture-reader'&&r.provenance.externalId==='allowed'?{sourceId:r.provenance.sourceId,externalId:r.provenance.externalId}:undefined,
    identity:g=>materialId(g.sourceId,g.externalId),
    async build(reader,g){
      builds++;
      assert.deepEqual(Object.keys(reader).sort(),['activityWindow','capture','codingSession','file','mediaIntervals','screenGroup','uiPageGroup','sourceHead'].sort());
      assert.equal(Object.isFrozen(reader),true);
      assert.equal('db' in reader,false);
      assert.equal('store' in reader,false);
      assert.equal('ingest' in reader,false);
      assert.equal(await reader.capture(),undefined);
      assert.deepEqual(await reader.codingSession(),{records:[]});
      assert.deepEqual(await reader.screenGroup(),{records:[]});
      assert.deepEqual(await reader.uiPageGroup(),{records:[]});
      assert.deepEqual(await reader.activityWindow(),{records:[]});
      assert.equal(await reader.file(other.id),undefined);
      const record=await reader.sourceHead();assert.equal(record?.id,first.id);
      assert.equal(await reader.file(other.id),undefined);
      assert.deepEqual((await reader.file(first.id))?.attachments,[]);
      return {id:materialId(g.sourceId,g.externalId),kind:'fixture.scoped-reader',schemaVersion:1,title:'Generated scoped material',
        origin:{sourceId:g.sourceId,externalId:g.externalId,deviceId:record!.deviceId},
        blocks:[{id:'body',kind:'text',format:'plain',text:record!.ocrText??'',memberIds:[record!.id]}],
        members:[{id:record!.id,kind:'capture',ref:`capture:${record!.id}`}],coverage:{state:'complete'},
        fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}};
    },
  });
  await organizers.tick(20);
  assert.ok(builds>0);
  assert.match((await materials.read(materialId('fixture-reader','allowed'))).text,/Generated allowed evidence/);
  assert.equal((await store.evidence([other.id]))[0]?.id,other.id);
});

test('paged backfill replaces a multi-member coding group before all old mappings are rescanned',async t=>{
  const {store,sources,materials,organizers,cleanup}=await fixture(t);
  await sources.register({id:'fixture-session-source',name:'Generated coding',kind:'coding-agent',deviceId:'fixture-device',platform:'import',retention:'archive'});
  for(let i=0;i<2;i++)await sources.upsert('fixture-session-source',{
    externalId:`event-${i}`,revision:'v1',observedAt:at(i),title:`Generated ${i}`,text:`Generated body ${i}`,kind:'message',layer:'original',
    document:{coding:{version:1,provider:'codex',sessionId:'session-1',projectKey:'project-1',eventId:`event-${i}`,role:'assistant',part:0,parts:1}},
  });
  while(await organizers.tick(100)>0){}
  const externalId=JSON.stringify(['codex','project-1','session-1']),id=materialId('fixture-session-source',externalId);
  assert.equal((await materials.get(id))?.kind,'mote.coding-session');
  const plugin:MaterialOrganizer={id:'fixture.coding-session',version:'2',slot:'coding-session',priority:10,
    select:r=>{const coding=r.provenance?.document?.coding;return coding&&r.provenance?.sourceId==='fixture-session-source'?{
      sourceId:r.provenance.sourceId,provider:coding.provider,projectKey:coding.projectKey,sessionId:coding.sessionId}:undefined;},
    identity:g=>materialId(g.sourceId,JSON.stringify([g.provider,g.projectKey,g.sessionId])),
    async build(reader,g){
      const first=(await reader.codingSession()).records[0];
      if(!first)return;
      const sourceExternalId=JSON.stringify([g.provider,g.projectKey,g.sessionId]);
      return {id:materialId(g.sourceId,sourceExternalId),kind:'fixture.coding-session',schemaVersion:1,title:'Generated plugin session',
        origin:{sourceId:g.sourceId,externalId:sourceExternalId,deviceId:'fixture-device',firstAt:at(0),lastAt:at(1),provider:g.provider,projectKey:g.projectKey,sessionId:g.sessionId},
        blocks:[{id:'text',kind:'text',format:'plain',text:'Generated plugin session body',memberIds:[first.id]}],
        members:[{id:first.id,kind:'capture',ref:`capture:${first.id}`}],coverage:{state:'complete'},
        fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}};
    }};
  organizers.registry.register(plugin);
  assert.equal(await organizers.tick(1),1);
  assert.equal((await materials.get(id))?.kind,'fixture.coding-session');
  assert.equal((await organizers.status()).backfills.find(row=>row.id===plugin.id)?.complete,false);
  const restarted=new MaterialOrganizerRuntime(store,materials,[plugin]);cleanup.push(()=>restarted.close());
  assert.equal((await restarted.status()).backfills.find(row=>row.id===plugin.id)?.cursorRowid,1);
  assert.equal(await restarted.tick(1),1);
  await restarted.tick(1);
  assert.equal((await restarted.status()).backfills.find(row=>row.id===plugin.id)?.complete,true);
  assert.equal((await materials.list({sourceId:'fixture-session-source'})).items.length,1);
  assert.equal((await materials.get(id))?.kind,'fixture.coding-session');
});


test('organizer status excludes historical failures and counts current failures separately through source revisions',async t=>{
 const {store,sources,materials,cleanup}=await fixture(t);let fail=true;
 const runtime=new MaterialOrganizerRuntime(store,materials,[{id:'fixture.status-count',version:'1',slot:'source-item',priority:100,exclusive:true,
  select:r=>r.provenance?.sourceId==='fixture-status'?{sourceId:'fixture-status',externalId:r.provenance.externalId}:undefined,
  identity:g=>materialId(g.sourceId,g.externalId),build:()=>{if(fail)throw Error('Generated failure');return undefined;}}]);
 cleanup.push(()=>runtime.close());await runtime.initialize();
 await sources.register({id:'fixture-status',kind:'custom',name:'Generated source',deviceId:'fixture-device',platform:'import'});
 const item={externalId:'generated',revision:'1',kind:'message',layer:'original',observedAt:at(0),text:'Generated v1'};
 await sources.upsert('fixture-status',item);await assert.rejects(runtime.tick(),/Generated failure/);
 assert.equal((await runtime.status()).pendingSteps,0);assert.equal((await runtime.status()).failedSteps,1);
 const old=(await store.db.get("SELECT id,operation_id FROM jobs WHERE kind='material.organizer' AND state='failed'"))!;
 await linkOperationParent(store,'workflow:fixture-parent',String(old.operation_id));
 assert.equal((await runtime.status()).failedSteps,1,'parent membership does not multiply a step');
 await runtime.executor.retry(String(old.id),false);assert.equal((await runtime.status()).pendingSteps,1);assert.equal((await runtime.status()).failedSteps,0);
 await runtime.tick();assert.equal((await runtime.status()).pendingSteps,0);assert.equal((await runtime.status()).failedSteps,1);
 fail=false;await sources.upsert('fixture-status',{...item,revision:'2',text:'Generated v2'});
 assert.equal((await runtime.status()).failedSteps,1,'a saved source update alone must not hide failure before a replacement exists');
 await runtime.tick();assert.equal((await runtime.status()).pendingSteps,0);assert.equal((await runtime.status()).failedSteps,0);
 const detail=await new Operations(store).detail(String(old.operation_id));assert.equal(detail.operation.state,'succeeded');
 assert.equal(detail.steps.find(step=>step.id===old.id)?.current,false);assert.equal(detail.steps.find(step=>step.id===old.id)?.state,'failed');
 fail=true;await sources.upsert('fixture-status',{...item,revision:'3',text:'Generated v3'});await assert.rejects(runtime.tick(),/Generated failure/);
 assert.equal((await runtime.status()).failedSteps,1);assert.equal((await runtime.status()).pendingSteps,0);
 await runtime.close();
 const restarted=new MaterialOrganizerRuntime(store,materials);cleanup.push(()=>restarted.close());
 assert.equal((await restarted.status()).failedSteps,1,'a missing plugin must not silently remove the current failure');
});

test('a changed OCR result during a build discards the pending draft and rebuilds from the settled input',async t=>{
  const {store,materials,organizers}=await fixture(t),id=randomUUID(),key=materialId('fixture-image',id);
  const png=await sharp({create:{width:6,height:6,channels:3,background:'#505050'}}).png().toBuffer();
  const states:string[]=[];
  organizers.registry.register({id:'fixture.ocr',version:'1',exclusive:true,
    select:r=>r.id===id?{captureId:r.id}:undefined,identity:()=>key,
    async build(reader){
      const capture=await reader.capture();assert.ok(capture);
      const image=(await reader.file(id))?.image;assert.ok(image);
      const state=image.jobs.find(job=>job.name==='ocr')?.state;assert.ok(state);
      states.push(state);
      if(states.length===1){
        // The processing queue can settle independently of the original's journal.
        await store.db.run(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
          VALUES($1,$2,'perception_job','ocr','failed','{"error":"model_missing"}',true,now(),now())`,['generated-ocr:'+id,id]);
      }
      return {id:key,kind:'fixture.ocr',schemaVersion:1,title:state,
        origin:{sourceId:'fixture-image',externalId:id,deviceId:capture.deviceId},
        blocks:[{id:'body',kind:'text',format:'plain',text:state,memberIds:[id]}],
        members:[{id,kind:'capture',ref:'capture:'+id}],coverage:{state:'complete'},
        fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}};
    }});
  await store.ingest({id,deviceId:'fixture-screen',deviceName:'Generated',platform:'macos',source:'screen',capturedAt:at(0),
    durationMs:1000,ocrText:'Generated',imageMime:'image/png',imageBase64:png.toString('base64')});
  await organizers.tick();
  assert.deepEqual(states,['pending','failed']);
  assert.equal((await materials.get(key))?.title,'failed');
  const steps=await store.db.all("SELECT state FROM jobs WHERE kind='material.organizer' AND input->>'organizerId'='fixture.ocr' ORDER BY queue_seq");
  assert.deepEqual(steps.map(step=>step.state),['superseded','succeeded']);
});
