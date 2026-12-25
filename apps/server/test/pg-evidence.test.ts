import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import test from 'node:test';
import {captureSchema} from '@mote/shared';
import Fastify from 'fastify';
import {CaptureTimeline} from '../src/capture-timeline.js';
import {ContextAnnotationStore,registerContextAnnotationRoutes} from '../src/context-annotations.js';
import {readDailyEvidenceStats} from '../src/daily-evidence-stats.js';
import {evidenceDependents,invalidateRetiredFileEvidence} from '../src/evidence-dependencies.js';
import {EvidenceStore} from '../src/evidence-store.js';
import {FactStreamReader} from '../src/fact-stream.js';
import {IngestPipeline} from '../src/ingest-pipeline.js';
import {retrieveMatches} from '../src/pg-retrieval.js';
import {createMoteContextPort} from '../src/plugins/plugin-context-service.js';
import {PluginStorageEngine} from '../src/plugins/plugin-storage.js';
import {SpendingLedgerStore} from '../src/plugins/spending-ledger/store.js';
import {readProjectionRevision} from '../src/projection-revisions.js';
import {scanVectors,revalidateCandidates} from '../src/vector-work.js';

const note=(ocrText='生成资料')=>captureSchema.parse({id:randomUUID(),deviceId:'generated',deviceName:'Generated',
  platform:'import',source:'note',capturedAt:'2026-09-20T20:00:00Z',durationMs:0,ocrText});
async function fixture(t:import('node:test').TestContext){
  const directory=mkdtempSync('/tmp/mote-pg-core-');
  const stores:EvidenceStore[]=[];
  t.after(async()=>{for(const s of stores)await s.close();rmSync(directory,{recursive:true,force:true});});
  const store=await EvidenceStore.open(directory,{databaseUrl:'',embeddingEnabled:true});
  stores.push(store);
  return {store,stores};
}

test('capture admission locks assistant before follow-up and navigation, including new device registration',async t=>{
  const {store}=await fixture(t),{db}=store;
  for(const batch of [false,true]){
    const input={...note(),deviceId:'generated-'+batch};
    const nav=await readProjectionRevision(db,'nav');
    const locked=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
    const peer=db.transaction(async tx=>{
      await tx.get("SELECT name FROM projection_revisions WHERE name='assistant' FOR UPDATE");
      locked.resolve();
      await release.promise;
    });
    await locked.promise;
    const writing=batch?store.ingestSettled([input]):store.ingest(input);
    try{
      await t.waitFor(async()=>assert.ok(await db.get(`SELECT 1 FROM pg_stat_activity
        WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%projection_revisions%'`)));
      const rows=await db.all("SELECT name FROM projection_revisions WHERE name IN ('assistant-followup','nav') FOR UPDATE NOWAIT");
      assert.equal(rows.length,2);
    }finally{
      release.resolve();
      await peer;
      await writing;
    }
    // Both paths publish registration, library and assistant. Settled batches also refresh lastSeenAt.
    assert.equal(await readProjectionRevision(db,'nav'),nav+(batch?4:3));
    assert.deepEqual((await store.evidence([input.id])).map(record=>record.id),[input.id]);
  }
});

test('capture replay, per-member rollback, durable callbacks and committed cursors survive restart',async t=>{
  const {store,stores}=await fixture(t);
  const inputs=Array.from({length:10},()=>note());
  const acks=await Promise.all(inputs.map(item=>store.ingest(item)));
  assert.ok(acks.every(a=>!a.duplicate));
  assert.deepEqual((await store.updates(0)).items.map(i=>i.seq),inputs.map((_,i)=>i+1));
  assert.equal((await store.ingest(inputs[0])).duplicate,true);
  await assert.rejects(store.ingest({...inputs[0],ocrText:'conflict'}),{statusCode:409});
  const revision=await readProjectionRevision(store.db,'library');
  await assert.rejects(store.ingest(note(),async()=>{await store.db.query('SELECT 1');throw Error('denied');}),/denied/);
  assert.equal(await readProjectionRevision(store.db,'library'),revision);
  const members=[note(),note(),note()];
  const settled=await store.ingestSettled(members,undefined,async(_,i)=>{if(i===1)throw Error('denied');});
  assert.deepEqual(settled.map(r=>!!r.result),[true,false,true]);
  assert.equal(await store.changeCursor(),12);
  assert.equal((await store.list({limit:3})).totalCount,12);
  await store.close();
  const reopened=await EvidenceStore.open(store.directory,{databaseUrl:''});
  stores.push(reopened);
  assert.equal((await reopened.search({query:'资料'})).length,12);
  assert.equal((await reopened.evidence([members[1].id])).length,0);
  const counts=await readDailyEvidenceStats(reopened.db,'2026-09-21','2026-09-21','Asia/Shanghai');
  assert.equal(counts[0].count,12);
});

test('archive, stale vectors, delete rollback, revocation and tombstones',async t=>{
  const {store,stores}=await fixture(t);
  const n=note();
  await store.ingest(n);
  await store.archive.aggregate();
  assert.equal(await store.archive.artifactCount(),1);
  const fingerprint=await store.archive.fingerprint(n.id);
  assert.ok(fingerprint);
  await store.db.run("INSERT INTO memories(id,status) VALUES('memory-a','published')");
  await store.db.run("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id) VALUES('memory','memory-a','item',$1)",[n.id]);
  await assert.rejects(store.db.transaction(async()=>{
    await store.forget(n.id);
    throw Error('abort');
  }),/abort/);
  assert.equal(await store.archive.artifactCount(),1);
  assert.equal((await store.evidence([n.id])).length,1);
  const committed=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();
  const deletion=store.db.transaction(async()=>{
    await store.forget(n.id);
    committed.resolve();
    await resume.promise;
  });
  await committed.promise;
  const stale=store.indexed(n.id,[1,0],'model');
  resume.resolve();
  await deletion;
  assert.equal(await stale,false);
  await assert.rejects(store.archive.save('stale','group','r',{kind:'segment',text:'stale',metadata:{}},
    [{id:n.id,fingerprint}],'parser','1','test'),/evidence_changed/);
  assert.equal(await store.archive.artifactCount(),0);
  assert.equal((await store.search({query:'资料'})).length,0);
  assert.equal(await store.db.get("SELECT id FROM memories WHERE id='memory-a'"),undefined);
  assert.deepEqual(await store.db.all("SELECT operation_id FROM operation_changes WHERE operation_id='memory:memory-a'"),[{operation_id:'memory:memory-a'}]);
  assert.ok(await store.db.get("SELECT id FROM memory_provider_evidence_revocations WHERE id=$1 AND state='submitted'",[n.id]));
  await assert.rejects(store.ingest(n),{statusCode:410});
});

test('pgvector ranks only matching dimensions and models and rechecks a raced delete',async t=>{
  const {store}=await fixture(t);
  const records=[note(),note(),note(),note()];
  await store.ingestBatch(records);
  for(const [i,v] of [[0,1],[1,0],[1,0,0],[1,0]].entries())await store.indexed(records[i].id,v,i===3?'other':'model');
  const scope=store.vectorQuery('model');
  const [scan]=await scanVectors({db:store.db,queries:[scope],vector:[1,0],limit:10},new AbortController().signal);
  assert.deepEqual(scan.candidates.map(c=>c.id),[records[1].id,records[0].id]);
  assert.equal(scan.coverage.invalid,1);
  await store.forget(records[1].id);
  assert.deepEqual((await revalidateCandidates(store.db,scope,scan)).map(c=>c.id),[records[0].id]);
});

test('screen OCR, session projections and byte reads track the authorized original',async t=>{
  const {store}=await fixture(t);
  const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';
  const range={after:'2026-09-20T00:00:00Z',before:'2026-09-21T00:00:00Z',limit:10};
  const screen={...note(),ocrText:'',platform:'android',source:'screen',appId:'generated.app',appName:'Generated',
    durationMs:1000,ocr:{status:'pending'},imageBase64:png,imageMime:'image/png'};
  const ack=await store.ingest(screen);
  assert.equal(await store.hasRetainedBlob(ack.blobHash!),true);
  assert.equal((await store.image(ack.id)).bytes.toString('base64'),png);
  const update={status:'completed' as const,ocrText:'离线识别'};
  const results=await Promise.all([store.completeOcr(ack.id,update),store.completeOcr(ack.id,update)]);
  assert.equal(results.filter(r=>!r.duplicate).length,1);
  assert.equal((await store.ingest(screen)).duplicate,true);
  assert.deepEqual((await store.pending()).map(r=>r.id),[ack.id]);
  assert.equal(await store.indexed(ack.id,[1,0],'model'),true);
  await assert.rejects(store.savePerception(ack.id,'ocr',{id:randomUUID(),inputHash:'old',fingerprint:'stale',text:'错误'}),{statusCode:409});
  assert.equal((await store.search({query:'识别'}))[0].id,ack.id);
  assert.equal((await store.previews(range)).items[0].textPreview,'离线识别');
  assert.equal((await store.gallery(range,true)).items.length,1);
  assert.equal((await store.sessions(range)).items.length,1);
  assert.equal((await store.activity(range)).totalDurationMs,1000);
  assert.deepEqual((await store.sessionCaptureWindow(range,[])).ids,[ack.id]);
  await store.savePerception(ack.id,'ocr',{id:randomUUID(),fingerprint:'synthetic',text:'补充文字'});
  assert.equal((await store.search({query:'补充'})).length,1);
  assert.deepEqual((await store.pending()).map(r=>r.ocrText),['补充文字']);
  await store.releaseOriginal(ack.id);
  await assert.rejects(store.image(ack.id),{statusCode:404});
  await assert.rejects(store.savePerception(ack.id,'ocr',{id:randomUUID(),fingerprint:'stale',text:'过期'}),{statusCode:404});
});

test('hide and reclaim preserve only authorized memory scope until a later explicit forget',async t=>{
  const {store}=await fixture(t);
  for(const hide of [true,false]){
    const n=note('body must stay out of scope receipts'),m={id:randomUUID(),fingerprint:'a'.repeat(64),status:'published',evidence:[{id:n.id,capturedAt:n.capturedAt}]};
    await store.ingest(n);
    await store.db.run("INSERT INTO memories(id,status,json) VALUES($1,'published',$2)",[m.id,m]);
    await store.db.run("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id) VALUES('memory',$1,'item',$2)",[m.id,n.id]);
    if(hide)await store.normalDelete(n.id);
    else await store.delete(n.id);
    assert.equal((await store.evidence([n.id])).length,0);
    assert.ok(await store.db.get('SELECT id FROM memories WHERE id=$1',[m.id]));
    const receipt=await store.db.get<{json:{releasedOriginal:{memoryFingerprints:Record<string,string>}}}>('SELECT json FROM memory_provider_evidence_revocations WHERE id=$1',[n.id]);
    assert.equal(receipt?.json.releasedOriginal.memoryFingerprints[m.id],m.fingerprint);
    assert.ok(!JSON.stringify(receipt).includes(n.ocrText));
    await store.forget(n.id);
    assert.equal(await store.db.get('SELECT id FROM memories WHERE id=$1',[m.id]),undefined);
    assert.equal(await store.db.get("SELECT id FROM memory_provider_evidence_revocations WHERE id=$1 AND json ? 'releasedOriginal'",[n.id]),undefined);
  }
});

test('concurrent annotation appends serialize and failed annotation refresh rolls the mutation back',async t=>{
  const {store}=await fixture(t);
  const {id}=await store.ingest(note());
  const annotations=new ContextAnnotationStore(store);
  await Promise.all(['one','two','three'].map(entry=>annotations.appendItemNote(id,entry)));
  const prior=await annotations.get('item',id);
  assert.deepEqual(prior?.note.split('\n\n').sort(),['one','three','two']);
  const app=Fastify();
  t.after(()=>app.close());
  let fail=true;
  registerContextAnnotationRoutes(app,{store,annotations,owner:()=>{},syncSourceRecord:()=>{},
    refreshMaterial:()=>undefined,refreshSourceMaterials:()=>[],findMaterialsForCapture:()=>{
      if(fail)throw Error('synthetic failure');
      return [];
    },getSourceOwnerRelation:()=>null,reprocess:async()=>[]});
  const url='/api/annotations/item/'+id;
  assert.equal((await app.inject({method:'PUT',url,payload:{note:'new'}})).statusCode,500);
  assert.deepEqual(await annotations.get('item',id),prior);
  fail=false;
  const saved=await app.inject({method:'PUT',url,payload:{note:'new'}});
  assert.equal(saved.statusCode,200);
  assert.equal(saved.json().annotation.note,'new');
  await store.forget(id);
  assert.equal((await app.inject({method:'GET',url})).statusCode,404);
});

test('search and change readers observe committed replacement only and never aborted receipts',async t=>{
  const {store}=await fixture(t);
  const original=note('并发旧'),replacement=note('并发新');
  await store.ingest(original);
  const search=async()=> (await store.search({query:'并'})).map(r=>r.id);
  for(const commit of [false,true]){
    const written=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
    const writer=store.db.transaction(async()=>{
      await store.ingest(replacement);
      await store.forget(original.id);
      assert.deepEqual(await search(),[replacement.id]);
      written.resolve();
      await release.promise;
      if(!commit)throw Error('abort replacement');
    });
    try{
      await Promise.race([written.promise,writer]);
      assert.deepEqual(await Promise.all([search(),store.changeCursor()]),[[original.id],1]);
    }finally{release.resolve();}
    if(commit)await writer;
    else await assert.rejects(writer,/abort replacement/);
    assert.deepEqual(await search(),[commit?replacement.id:original.id]);
    assert.equal(await store.changeCursor(),commit?3:1);
  }
});

test('reclaim keeps scoped dialogue but forget erases inherited answers, working state and reports atomically',async t=>{
  const {store}=await fixture(t),db=store.db;
  const old=note('Generated sensitive text'),other=note('Other');
  await store.ingestBatch([old,other]);
  await db.run("INSERT INTO conversations(id) VALUES('thread')");
  for(const [idx,n] of [old,other].entries()){
    const deps={version:1,complete:true,ids:[n.id]};
    const result={answer:n.ocrText,runId:n.id,trace:[{tool:'read',arguments:{id:n.id,query:n.ocrText},count:1}],citations:[],evidenceDependencies:deps};
    await db.run("INSERT INTO conversation_turns(conversation_id,idx,id,json) VALUES('thread',$1,$2,$3)",
      [idx,n.id,{status:'completed',result,historyEvidenceDependencies:deps}]);
    await db.run('INSERT INTO runtime_state(key,value) VALUES($1,$2)',['wm:'+n.id,JSON.stringify(result)]);
    await db.run('INSERT INTO insights(id,json) VALUES($1,$2)',[n.id,result]);
    await db.run("INSERT INTO query_runs(id,request_hash,json) VALUES($1,'fixture',$2)",[n.id,{...result,events:[{message:n.ocrText,count:1}]}]);
  }
  const turn=async(id:string)=>(await db.get<{json:{result:{answer:string;trace:unknown[]};evidenceDeleted?:boolean;evidenceUnavailable?:boolean}}>(
    'SELECT json FROM conversation_turns WHERE id=$1',[id]))!.json;
  await store.delete(old.id);
  assert.ok((await turn(old.id)).evidenceUnavailable);
  assert.equal((await turn(old.id)).result.answer,old.ocrText);
  assert.ok(!JSON.stringify((await turn(old.id)).result.trace).includes(old.ocrText));
  const root=()=>db.get('SELECT json FROM conversation_retired_roots WHERE id=$1',[old.id]);
  assert.ok(await root());
  assert.ok(!JSON.stringify(await root()).includes(old.ocrText));
  await assert.rejects(db.transaction(async()=>{
    await store.forget(old.id);
    assert.equal((await turn(old.id)).evidenceDeleted,true);
    throw Error('undo forget');
  }),/undo forget/);
  assert.ok(await root());
  assert.equal((await turn(old.id)).result.answer,old.ocrText);
  await store.forget(old.id);
  assert.equal(await root(),undefined);
  assert.equal((await turn(old.id)).evidenceDeleted,true);
  assert.ok(!JSON.stringify(await turn(old.id)).includes(old.ocrText));
  assert.equal((await turn(other.id)).result.answer,other.ocrText);
  assert.deepEqual(await db.all("SELECT key FROM runtime_state WHERE key LIKE 'wm:%'"),[{key:'wm:'+other.id}]);
  assert.deepEqual(await db.all('SELECT id FROM insights'),[{id:other.id}]);
  assert.deepEqual((await db.get("SELECT json->'events' events FROM query_runs WHERE id=$1",[old.id]))?.events,[{count:1}]);
});

test('timeline binds keyset cursors to authorized members, owner, civil day and unfiltered session boundaries',async t=>{
  const {store}=await fixture(t),timeline=new CaptureTimeline(store);
  const range={after:'2026-09-20T00:00:00Z',before:'2026-09-21T00:00:00Z',timeZone:'Asia/Shanghai',limit:1};
  const activity=(at:string)=>({id:randomUUID(),deviceId:'device',deviceName:'Generated',platform:'android',source:'activity',
    capturedAt:at,durationMs:1000,appId:'app',appName:'App',ocrText:'',metadata:{version:1,observedAt:at},privacy:{collection:'activity',mode:'none'}});
  const a=activity('2026-09-20T18:00:00Z'),b=activity('2026-09-20T18:01:00Z');
  await store.ingestBatch([a,b,note()]);
  const first=await timeline.page(range,'owner');
  assert.equal(first.items[0].type,'record');
  const group=(await timeline.page({...range,cursor:first.nextCursor!},'owner')).items[0];
  assert.ok(group.type==='group');
  assert.equal(group.day,'2026-09-21');
  assert.equal(group.recordCount,2);
  assert.equal(group.sampleCount,null);
  const members=await timeline.members(range,'owner',group.id);
  assert.equal(members.items[0].record.id,b.id);
  assert.equal((await timeline.members({...range,cursor:members.nextCursor!},'owner',group.id)).items[0].record.id,a.id);
  await assert.rejects(timeline.members(range,'other',group.id),{statusCode:409});
  await store.forget(a.id);
  await assert.rejects(timeline.members(range,'owner',group.id),{statusCode:409});
  const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';
  await store.ingestBatch(['A','B','A'].map((appId,i)=>({...note(),platform:'android',source:'screen',appId,appName:appId,
    capturedAt:new Date(Date.parse(range.after)+i*1000).toISOString(),imageBase64:png,imageMime:'image/png',ocr:{status:'completed'}})));
  const screens=await timeline.page({...range,source:'screen',appId:'A',limit:10},'owner');
  assert.deepEqual(screens.items.map(i=>i.type==='group'&&i.imageCount),[1,1]);
});

test('hybrid retrieval rechecks the complete page when deletion races lexical hydration',async t=>{
  const {store}=await fixture(t);
  const a=note('词汇'),b=note('向量');
  await store.ingestBatch([a,b]);
  await store.indexed(a.id,[1,0],'model');
  await store.indexed(b.id,[1,0],'model');
  const args={query:'词',limit:5};
  const capture=store.vectorQuery('model',args);
  const [scan]=await scanVectors({db:store.db,queries:[capture],vector:[1,0],limit:5},new AbortController().signal);
  const ranked={capture,scan};
  const read=()=>retrieveMatches(store,undefined,args,ranked);
  assert.deepEqual(new Set((await read()).map(r=>r.id)),new Set([a.id,b.id]));
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const original=store.search.bind(store);
  t.mock.method(store,'search',async(input:Parameters<typeof original>[0])=>{
    const result=await original(input);
    entered.resolve();
    await release.promise;
    return result;
  },{times:1});
  const pending=read();
  try{
    await Promise.race([entered.promise,pending]);
    await store.forget(a.id);
  }finally{release.resolve();}
  assert.deepEqual((await pending).map(r=>r.id),[b.id]);
  await store.indexed(b.id,[0,1],'model');
  assert.deepEqual(await read(),[]);
});

test('retired chunks invalidate dependent anchors, questions and related memories without retiring current siblings',async t=>{
  const {store}=await fixture(t),db=store.db,n=note();
  await store.ingest(n);
  await db.run(`INSERT INTO item_outputs(id,item_id,kind,revision,current)
    VALUES('prev',$1,'file_artifact','transcript',false),('next',$1,'file_artifact','transcript',true)`,[n.id]);
  await db.run(`INSERT INTO item_chunks(id,item_id,seq,content_text,metadata_json)
    VALUES('old',$1,0,'Generated','{"artifact_id":"prev"}'),('live',$1,1,'New','{"artifact_id":"next"}')`,[n.id]);
  await db.run(`INSERT INTO material_state(id,item_id,kind,content_text) VALUES
    ('me:anchor','material','material_evidence','anchor'),('me:child','material','material_evidence','child')`);
  await db.run(`INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id) VALUES
    ('material_anchor','anchor','item','old'),('material_anchor','child','item','anchor'),
    ('memory','direct','item','child'),('memory','unrelated','item','live'),('owner_question','question','item','child')`);
  await db.run(`INSERT INTO memories(id,status,json) VALUES('direct','published','{}'),
    ('indirect','published','{"relatedMemoryIds":["direct"]}'),('unrelated','published','{}')`);
  await db.run(`INSERT INTO owner_questions(id,identity,json) VALUES('question','generated','{"state":"open","private":"content","revision":1}')`);
  const nodes=await evidenceDependents(store,{kind:'file_chunk',id:'old'});
  assert.deepEqual(nodes.map(r=>r.id).sort(),['anchor','child','direct','indirect']);
  const invalidate=()=>invalidateRetiredFileEvidence(store,n.id);
  await assert.rejects(db.transaction(async()=>{await invalidate();throw Error('undo');}),/undo/);
  assert.equal((await db.get("SELECT current FROM material_state WHERE id='me:child'"))?.current,true);
  await invalidate();
  assert.equal((await db.get('SELECT count(*) n FROM material_state WHERE current'))?.n,0);
  assert.deepEqual(await db.all("SELECT id FROM memories WHERE status='stale' ORDER BY id"),[{id:'direct'},{id:'indirect'}]);
  assert.deepEqual((await db.get("SELECT json FROM owner_questions WHERE id='question'"))?.json,{state:'superseded',revision:2});
  await store.forget(n.id);
  assert.deepEqual(await db.all('SELECT id FROM memories'),[]);
});

test('retention prunes expired captures, scoped history and deletion dependencies in one commit',async t=>{
  const {store}=await fixture(t),db=store.db;
  const a=note('expired'),b={...note('live'),capturedAt:'2026-10-05T00:00:00Z'};
  await store.ingestBatch([a,b]);
  const report=(id:string)=>({answer:'Generated report',citations:[],trace:[],evidenceDependencies:{version:1,complete:true,ids:[id]}});
  const revision=await store.deletionRevision();
  await store.saveInsight(report(a.id),'older',revision);
  await store.saveInsight(report(b.id),'newer',revision);
  const first=await store.insights({limit:1});
  assert.ok(first.nextCursor);
  assert.equal((await store.insights({limit:1,cursor:first.nextCursor})).items.length,1);
  await db.run(`INSERT INTO conversation_retired_roots(id,json,expires_at) VALUES('history','{}','2026-09-01T00:00:00Z')`);
  await db.run(`INSERT INTO memory_deletions(id,json) VALUES('intent',$1),('expired',$2)`,
    [{dependencies:[a.id,b.id],originalTexts:['expired']},{dependencies:[a.id]}]);
  await db.run(`INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,metadata_json) VALUES
    ('memory_deletion','intent','item',$1,'{"originKeys":["old"]}'),('memory_deletion','intent','item',$2,'{"originKeys":["retained"]}'),
    ('memory_deletion','expired','item',$1,'{}')`,[a.id,b.id]);
  const prune=()=>store.prune('2026-10-01T00:00:00Z');
  await assert.rejects(db.transaction(async()=>{assert.equal(await prune(),1);throw Error('undo');}),/undo/);
  assert.equal((await store.insights()).items.length,2);
  assert.equal(await prune(),1);
  assert.equal(await prune(),0);
  assert.equal((await store.insight('newer')).id,'newer');
  await assert.rejects(store.insight('older'),{statusCode:404});
  await assert.rejects(store.insights({cursor:first.nextCursor}),{statusCode:409});
  await assert.rejects(store.saveInsight(report(a.id),'late',revision),{statusCode:409});
  await assert.rejects(store.saveInsight(report(a.id),'late'),{statusCode:409});
  assert.deepEqual(await db.all('SELECT id FROM conversation_retired_roots'),[]);
  assert.deepEqual(await db.all('SELECT json FROM memory_deletions'),[{json:{dependencies:[b.id],originKeys:['retained'],lineageKeys:[],originalTexts:[]}}]);
  assert.deepEqual(await store.existingCaptureIds([a.id,b.id]),[b.id]);
});

test('PG fact windows combine canonical and capture evidence, honor device grants and split duration across civil midnight',async t=>{
  const {store}=await fixture(t),n=note();
  await store.ingest(n);
  const canonical=await new IngestPipeline(store.db).ingest({modality:'document',sourceId:'generated-notes',
    sourceKind:'note',externalId:'fixture',revision:'1',deviceId:'fixture',platform:'macos',observedAt:n.capturedAt,text:'另一份资料'});
  const at='2026-09-20T16:00:01.000Z';
  await store.ingest({id:randomUUID(),deviceId:'activity',deviceName:'Generated',platform:'android',source:'activity',
    capturedAt:at,durationMs:2000,appId:'app',appName:'App',ocrText:'',metadata:{version:1,observedAt:at},privacy:{collection:'activity',mode:'none'}});
  const exclude:string[]=[];
  const facts=new FactStreamReader(store,{getExcludedSourceIds:()=>exclude});
  const range={after:'2026-09-20T00:00:00Z',before:'2026-09-21T00:00:00Z'};
  const day=()=>facts.queryDay({date:'2026-09-21',timeZone:'Asia/Shanghai',sources:['note']});
  assert.deepEqual(new Set((await facts.query({...range,sources:['note']})).map(r=>r.id)),new Set([n.id,canonical.id]));
  assert.equal((await day()).totalMatched,2);
  const durations=async()=>{
    const rows=[];
    for await(const row of facts.durationFactsByDay({from:'2026-09-20',to:'2026-09-21',timeZone:'Asia/Shanghai'}))rows.push(row);
    return rows;
  };
  assert.deepEqual((await durations()).map(d=>[d.date,d.durationMs]),[['2026-09-20',1000],['2026-09-21',1000]]);
  exclude.push('device:activity','generated-notes');
  assert.deepEqual(await durations(),[]);
  assert.equal((await day()).totalMatched,1);
  assert.equal((await facts.windows(range)).length,1);
  await store.forget(n.id);
  assert.equal((await day()).totalMatched,0);
});

test('a transient permission change cannot expose a body or its daily count under the original exclusion',async t=>{
  const {store}=await fixture(t),db=store.db;
  await store.ingest(note('Generated private body'));
  // The authority excludes this device before and after a brief grant.
  // A revision and the data it protects must use the same permission set.
  let checks=0;
  const port=createMoteContextPort({db,facts:new FactStreamReader(store),getExcludedSourceIds:async()=>{
    await db.get('SELECT 1');
    return ++checks===2?[]:['device:generated'];
  }});
  const rows=await port.queryVisibleCaptures({after:'2026-09-20T00:00:00Z',before:'2026-09-21T00:00:00Z'});
  assert.deepEqual(rows,[]);
  assert.equal(checks,4,'one changed read and one stable read must both revalidate');
  checks=0;
  assert.deepEqual(await port.queryDailyEvidence({startDate:'2026-09-20',endDate:'2026-09-20',timeZone:'UTC'}),[]);
  assert.equal(checks,4);
});

test('a direct privacy change fences plugin snapshots even without a projection event',async t=>{
  const {store}=await fixture(t),db=store.db,item=note('Private after publication');
  await store.ingest(item);
  const port=createMoteContextPort({db,facts:new FactStreamReader(store)});
  assert.ok(port.readRevision);
  const range={after:'2026-09-20T00:00:00Z',before:'2026-09-21T00:00:00Z'};
  const before=await port.readRevision();
  assert.equal((await port.queryVisibleCaptures(range))[0]?.ocrText,item.ocrText);
  await db.run("UPDATE items SET privacy_excluded=true,payload_json=jsonb_set(payload_json,'{privacy,excluded}','true') WHERE id=$1",[item.id]);
  assert.notEqual(await port.readRevision(),before);
  assert.deepEqual(await port.queryVisibleCaptures(range),[]);
  assert.deepEqual(await port.queryDailyEvidence({startDate:'2026-09-20',endDate:'2026-09-20',timeZone:'UTC'}),[]);
});

test('Cordis context reads enforce source exclusions through versioned card and memory lineage',async t=>{
  const {store}=await fixture(t),db=store.db,n=note(),excluded:string[]=[];
  const range={after:'2026-09-20T00:00:00Z',before:'2026-09-21T00:00:00Z'},getExcludedSourceIds=async()=>{await db.get('SELECT 1');return excluded;};
  const port=createMoteContextPort({db,facts:new FactStreamReader(store),getExcludedSourceIds});
  assert.ok(port.readRevision);
  const before=await port.readRevision();
  await store.ingest(n);
  assert.notEqual(await port.readRevision(),before);
  await db.run(`INSERT INTO memories(id,status,event_start,json) VALUES('parent','published',$1,$2)`,
    [n.capturedAt,{status:'published',title:'Generated memory',statement:'Private',evidenceIds:[n.id]}]);
  await db.run(`INSERT INTO assistant_cards(seq,id,cursor_key,kind,revision,current_version,state,created_at)
    VALUES(1,'card','fixture','note',1,'new','open',$1)`,[n.capturedAt]);
  await db.run(`INSERT INTO assistant_card_versions(seq,card_id,version,request_hash,state,private_json)
    VALUES(1,'card','new','generated','open','{"title":"Generated card"}')`);
  await db.run(`INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role) VALUES
    ('assistant_card','card','memory','parent','evidence:new'),('assistant_card','card','item','unavailable','evidence:prev')`);
  await db.run(`INSERT INTO conversations(id) VALUES ('generated')`);
  await db.run(`INSERT INTO conversation_turns(conversation_id,idx,id,json) VALUES('generated',1,'turn',$1)`,
    [{question:'Generated question',createdAt:n.capturedAt}]);
  assert.equal((await port.queryConversationTurns(range))[0].question,'Generated question');
  assert.equal((await port.queryVisibleCaptures({...range,sampleAcrossRange:true,limit:1}))[0].ocrText,n.ocrText);
  assert.equal((await port.queryDayFacts({date:'2026-09-20',timeZone:'UTC'})).totalMatched,1);
  assert.equal((await port.queryHistoricalMemories(range))[0].title,'Generated memory');
  assert.deepEqual(new Set((await port.queryAssistantCards(range))[0].evidenceIds),new Set(['parent',n.id]));
  excluded.push('device:generated');
  assert.deepEqual(await port.queryVisibleCaptures(range),[]);
  assert.deepEqual(await port.queryHistoricalMemories(range),[]);
  assert.deepEqual(await port.queryDailyEvidence({startDate:'2026-09-20',endDate:'2026-09-20',timeZone:'UTC'}),[]);
  assert.deepEqual(await port.queryAssistantCards(range),[]);
  assert.deepEqual(await port.queryFacts(range),[]);
  assert.equal((await port.queryDayFacts({date:'2026-09-20',timeZone:'UTC'})).totalMatched,0);
  assert.equal('db' in port,false);
  assert.equal('facts' in port,false);
});

test('isolated plugin KV batches roll back and spending facts use the authorized PostgreSQL context port',async t=>{
  const {store}=await fixture(t),db=store.db,engine=new PluginStorageEngine(db);
  const a=engine.scope('generated-a'),b=engine.scope('generated-b');
  await a.batch([{type:'set',key:'a%1',value:['first']},{type:'set',key:'ab',value:'other'},
    {type:'delete',key:'a%1'},{type:'set',key:'a%1',value:{ok:true}}]);
  assert.deepEqual((await a.list({prefix:'a%'})).map(r=>r.value),[{ok:true}]);
  assert.equal(await b.get('a%1'),null);
  await a.set('a%2','keep','other');
  await assert.rejects(db.transaction(async()=>{
    await a.batch([{type:'delete',key:'a%1'},{type:'set',key:'a%3',value:false}]);
    assert.equal(await a.get('a%1'),null);
    throw Error('abort');
  }),/abort/);
  assert.deepEqual(await a.get('a%1'),{ok:true});
  assert.equal(await a.deleteRange({prefix:'a%'}),1);
  assert.equal(await a.clear(),2);
  const excluded:string[]=[],getExcludedSourceIds=()=>excluded;
  const context=createMoteContextPort({db,facts:new FactStreamReader(store,{getExcludedSourceIds}),getExcludedSourceIds});
  const ledger=new SpendingLedgerStore(a,context),event=note('Generated purchase');
  await store.ingest(event);
  assert.deepEqual((await ledger.gatherDayFacts('2026-09-20','UTC')).map(row=>row.id),[event.id]);
  excluded.push('device:generated');
  assert.deepEqual(await ledger.gatherDayFacts('2026-09-20','UTC'),[]);
});

test('a single index tick waits for durable admission, generated embeddings and the final projection',async t=>{
  const {store}=await fixture(t);
  const {Indexer}=await import('../src/indexer.js');
  const item=note('Generated capture for testing a single asynchronous index tick through the durable queue.');
  await store.ingest(item);
  const indexer=new Indexer(store,{model:'generated',baseUrl:'https://generated.invalid',apiKey:''});
  const fetcher=t.mock.method(globalThis,'fetch',async()=>Response.json({data:[{embedding:[1,0]}]}));
  const enqueue=indexer.engine.enqueue.bind(indexer.engine);
  const pending:Promise<unknown>[]=[];
  t.mock.method(indexer.engine,'enqueue',(...args:Parameters<typeof enqueue>)=>{
    const job=store.db.get('SELECT 1').then(()=>enqueue(...args));
    pending.push(job);
    return job;
  });
  try{
    await indexer.tick();
    assert.equal(fetcher.mock.callCount(),1);
    assert.equal((await store.indexCounts()).indexed,1);
    assert.equal((await store.db.get("SELECT state FROM jobs WHERE kind='embedding.capture'"))?.state,'succeeded');
    await indexer.tick();
    assert.equal(fetcher.mock.callCount(),1);
  }finally{
    await Promise.all(pending);
    await indexer.close();
  }
});

test('literal search and CJK fallback keep required terms, escaping and the authorized result count',async t=>{
  const {store}=await fixture(t);
  const wanted=note('Qwen3 退票规则，价格有变。');
  const other=note('退票规则说明，办理日期有变。');
  const explicit=note('QWEN3 价格，处理订单。');
  const pattern=note('报价 50%_off\\literal 的订单。');
  const decoy=note('报价 500xoffliteral 的订单。');
  for(const item of [wanted,other,explicit,pattern,decoy])await store.ingest(item);
  const ids=async(query:string)=>{
    const page=await store.searchPage({query,limit:10});
    assert.equal(page.totalCount,page.items.length);
    return page.items.map(item=>item.id);
  };
  assert.deepEqual(await ids('退票规则 不存在词'),[]);
  assert.deepEqual(await ids('QWEN3 价格 昨天看过的退票规则帖子'),[wanted.id]);
  assert.deepEqual(await ids('50%_off\\literal'),[pattern.id]);
  assert.deepEqual(await ids('不存在词 '+ '退票规则'.repeat(30)),[]);
  assert.deepEqual(await ids('退票规则开车前均可办理退票手续费按票价计算 不存在词'),[]);
  const exact=note('Qwen3 价格 昨天看过的退票规则帖子');
  await store.ingest(exact);
  assert.deepEqual(await ids('qwen3 价格 昨天看过的退票规则帖子'),[exact.id]);
  await store.forget(exact.id);
  assert.deepEqual(await ids('qwen3 价格 昨天看过的退票规则帖子'),[wanted.id]);
  await store.forget(wanted.id);
  assert.deepEqual(await ids('qwen3 价格 昨天看过的退票规则帖子'),[]);
});

test('nested capture deletions collect assets exactly once on the outer commit',async t=>{
  const {store}=await fixture(t);
  const originals=[note('one'),note('two'),note('three')];
  for(const record of originals)await store.ingest(record);
  const sweep=t.mock.method(store.assets,'sweep');
  await store.db.transaction(async()=>{
    for(const record of originals)await store.delete(record.id);
    assert.equal(sweep.mock.callCount(),0);
  });
  assert.equal(sweep.mock.callCount(),1);
});
