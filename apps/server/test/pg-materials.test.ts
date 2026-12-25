import {memoryImageGrants,memoryImageLocators} from '../src/memory-image-grants.js';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {captureSchema} from '@mote/shared';
import {EvidenceStore} from '../src/evidence-store.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {MaterialStore,materialId,type MaterialDraft} from '../src/materials.js';

async function setup(t:import('node:test').TestContext){
  const dir=await mkdtemp('/tmp/mote-pg-material-');
  const store=await EvidenceStore.open(dir,{databaseUrl:''});
  const engine=new ExecutionEngine(store);
  t.after(async()=>{await engine.close();await store.close();await rm(dir,{recursive:true,force:true});});
  return {store,engine,materials:new MaterialStore(store)};
}

function draft(text:string,externalId='generated'):MaterialDraft{
  const sourceId='fixture-source';
  return {id:materialId(sourceId,externalId),kind:'coding.session',schemaVersion:1,title:'Generated session',
    origin:{sourceId,externalId,firstAt:'2026-09-24T01:00:00.000Z',lastAt:'2026-09-24T01:05:00.000Z'},
    members:[{id:'member',kind:'source-item',ref:'source-item:generated:1',revision:'v1',locator:{message:1}}],
    blocks:[{id:'message',kind:'text',format:'plain',text,memberIds:['member'],locator:{message:1}}],
    coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}};
}

test('large Material reads bind blocks once and reject a withdrawn reference in the same batch',async t=>{
  const {store,materials}=await setup(t);
  const input=draft('Generated');
  input.kind='mote.note';
  const source=randomUUID();
  await store.ingest(captureSchema.parse({id:source,capturedAt:'2026-09-24T01:03:00Z',platform:'import',source:'note',
    deviceId:'generated',deviceName:'Generated',durationMs:0,ocrText:'Generated'}));
  input.members=[{id:'member',kind:'capture',ref:'capture:'+source}];
  const first=await materials.publish(input);
  input.blocks=Array.from({length:2500},(_,i)=>({id:'block-'+i,kind:'text',format:'plain',text:'x',memberIds:['member']}));
  const material=await materials.publish(input,{expectedRevision:first.revision}),ids=await materials.evidenceIds(material.ref);
  assert.equal(ids.length,input.blocks.length);
  const queries=t.mock.method(store.db,'all');
  const page=await materials.evidence(ids);
  assert.deepEqual(page.map(item=>item.id),ids);
  assert.deepEqual(page.map(item=>item.ocrText),input.blocks.map(()=>'x'));
  assert.deepEqual(await materials.currentEvidenceIds(ids),new Set(ids));
  const reads=queries.mock.calls.map(call=>call.arguments).filter(([sql])=>
    sql.includes('material_evidence')&&sql.includes('material_block')&&(sql.includes('AS evidence_context')||sql.includes('evidence_revision')));
  queries.mock.restore();
  assert.ok(reads.length>=2,'check both hydration and current authority');
  type Plan={'Actual Loops':number;'Rows Removed by Filter'?:number;'Rows Removed by Join Filter'?:number;Plans?:Plan[]};
  const check=(plan:Plan)=>{
    const rejected=(plan['Rows Removed by Filter']??0)+(plan['Rows Removed by Join Filter']??0);
    assert.ok(plan['Actual Loops']<ids.length||rejected<ids.length/4,
      'a probe per requested anchor must not walk the rest of the revision');
    for(const child of plan.Plans??[])check(child);
  };
  for(const [sql,parameters] of reads){
    const result=await store.db.get<{'QUERY PLAN':{Plan:Plan}[]}>('EXPLAIN (ANALYZE,FORMAT JSON) '+sql,parameters);
    check(result!['QUERY PLAN'][0].Plan);
  }
  const withdrawn=ids.at(-1)!;
  await store.db.run("UPDATE material_state SET current=false WHERE id=$1 AND kind='material_evidence'",['me:'+withdrawn]);
  assert.deepEqual(await materials.currentEvidenceIds([ids[0],withdrawn,ids[0]]),new Set([ids[0]]));
  assert.equal(await materials.isCurrentEvidence(withdrawn),false);
});

test('immutable revisions serialize competing publishers and retire every original',async t=>{
  const {materials,store}=await setup(t);
  const id=randomUUID();
  await store.ingest(captureSchema.parse({id,capturedAt:'2026-09-24T01:03:00Z',platform:'import',source:'note',deviceId:'generated',deviceName:'Generated',durationMs:0,ocrText:'Generated first message'}));
  const first=draft('Generated first message');
  first.members=[{id:'member',kind:'capture',ref:'capture:'+id}];
  const a=await materials.publish(first);
  assert.equal(a.changed,true);
  assert.equal((await materials.publish(first)).changed,false);
  assert.deepEqual((await materials.members(a.ref)).items,first.members);
  assert.equal((await materials.read(a.ref,{offset:10,length:7})).text,'first m');
  assert.equal((await materials.block(a.ref,0))?.block.text,'Generated first message');
  const ids=await materials.evidenceIds(a.ref);
  assert.equal(ids.length,1);
  assert.equal(await materials.isCurrentEvidence(ids[0]),true);
  const updates=await Promise.allSettled(['second','third'].map(text=>materials.publish({...draft(text),members:first.members},{expectedRevision:a.revision})));
  assert.equal(updates.filter(result=>result.status==='fulfilled').length,1);
  const conflict=updates.find(result=>result.status==='rejected');
  assert.equal(conflict?.reason.statusCode,409);
  assert.equal((await materials.read(a.ref)).text,'Generated first message\n');
  const b=await materials.get(a.id);
  assert.equal(b?.sequence,2);
  assert.equal(await materials.isCurrentEvidence(ids[0]),false);
  assert.ok(b);
  await materials.retire(a.id,{expectedRevision:b.revision});
  assert.equal(await materials.get(a.ref),undefined);
  assert.equal(await materials.get(a.id),undefined);
  assert.equal(await materials.forget(a.id),true);
  assert.equal(await store.db.get("SELECT 1 FROM material_state WHERE kind IN ('material_payload','material_revision','material_evidence','material_head')"),undefined);
});

test('material publication takes the assistant projection before follow-up, in change-feed order',async t=>{
  const {materials,store:{db}}=await setup(t);
  const locked=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const peer=db.transaction(async tx=>{
    await tx.get("SELECT name FROM projection_revisions WHERE name='assistant' FOR UPDATE");
    locked.resolve();
    await release.promise;
  });
  await locked.promise;
  const publication=materials.publish(draft('Generated concurrent change'));
  try{
    await t.waitFor(async()=>assert.ok(await db.get(`SELECT 1 FROM pg_stat_activity
      WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%projection_revisions%'`)));
    // A competing change-feed write can now finish without a cycle.
    assert.ok(await db.get("SELECT name FROM projection_revisions WHERE name='assistant-followup' FOR UPDATE NOWAIT"));
  }finally{
    release.resolve();
    await peer;
    assert.equal((await publication).changed,true);
  }
});

test('replacing a pinned Material reserves its change sequence before locking follow-up projections',async t=>{
  const {materials,store}=await setup(t),{db}=store,id=randomUUID();
  await store.ingest(captureSchema.parse({id,capturedAt:'2026-09-24T01:03:00Z',platform:'import',source:'note',
    deviceId:'generated',deviceName:'Generated',durationMs:0,ocrText:'Original'}));
  const first=draft('First interpretation');
  first.members=[{id:'member',kind:'capture',ref:'capture:'+id}];
  const published=await materials.publish(first),[old]=await materials.evidenceIds(published.ref);
  assert.ok(old);
  const locked=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const peer=db.transaction(async tx=>{
    await tx.get("SELECT value FROM change_sequences WHERE name='assistant_change_log' FOR UPDATE");
    locked.resolve();
    await release.promise;
  });
  await locked.promise;
  const replacement=materials.publish({...draft('Late interpretation'),members:first.members},{expectedRevision:published.revision});
  try{
    await t.waitFor(async()=>assert.ok(await db.get(`SELECT 1 FROM pg_stat_activity
      WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%change_sequences%'`)));
    assert.equal((await db.all("SELECT name FROM projection_revisions WHERE name IN ('assistant','assistant-followup') FOR UPDATE NOWAIT")).length,2);
    assert.equal(await materials.isCurrentEvidence(old),true);
  }finally{
    release.resolve();
    await peer;
    assert.equal((await replacement).changed,true);
  }
  assert.equal(await materials.isCurrentEvidence(old),false);
  assert.equal((await db.get("SELECT count(*) AS n FROM assistant_change_log WHERE kind='material' AND identity=$1",[first.id]))?.n,2);
});

test('Memory resolves the current image locator and its exact capture membership in one snapshot',async t=>{
  const {materials,store}=await setup(t),id=randomUUID(),other=randomUUID();
  for(const capture of [id,other])await store.ingest(captureSchema.parse({id:capture,capturedAt:'2026-09-24T01:03:00Z',
    platform:'import',source:'note',deviceId:'generated',deviceName:'Generated',durationMs:0,ocrText:capture}));
  const data=draft('Generated image fixture'),locator={captureId:id,sha256:'a'.repeat(64)};
  data.members=[id,other].map(capture=>({id:capture,kind:'capture',ref:'capture:'+capture}));
  data.blocks=[{id:'visual',kind:'text',format:'json',text:'Original',memberIds:[id],locator:{memoryImageOriginal:locator}},
    {id:'different',kind:'text',format:'json',text:'Different member',memberIds:[other],locator:{memoryImageOriginal:locator}},
    {id:'text',kind:'text',format:'plain',text:'Text only',memberIds:[id]}];
  const material=await materials.publish(data),ids=await materials.evidenceIds(material.ref);
  assert.equal(ids.length,3);
  const calls=t.mock.method(store.db,'query');
  const found=await memoryImageLocators(store,[...ids,ids[0],randomUUID()]);
  const count=calls.mock.callCount();calls.mock.restore();
  assert.deepEqual([...found],[[ids[0],locator]]);
  assert.equal((await store.db.run(`DELETE FROM evidence_links WHERE owner_type='material_rev'
    AND owner_id=$1 AND role=$2 AND target_type='capture'`,[material.id+'@'+material.revision,'member:'+id])).changes,1);
  assert.equal((await memoryImageLocators(store,ids)).size,0,'a removed member cannot retain image authority');
  assert.equal(count,1,'a separate membership read can see a later revision');
});

// Retain the original query bound and also exercise rollback beyond two 500-row pages.
for(const segments of [257,1001])test(`a transcript publishes under one grant, with stable anchors and exact chunk lineage (${segments} segments)`,async t=>{
  const {materials,store}=await setup(t),id=randomUUID(),at='2026-09-24T01:03:00.000Z';
  await store.ingest(captureSchema.parse({id,capturedAt:at,platform:'import',source:'note',deviceId:'generated',deviceName:'Generated',durationMs:0,ocrText:'Original'}));
  const data=draft('Original');
  data.members=[{id:'member',kind:'capture',ref:'capture:'+id}];
  const chunks=Array.from({length:segments},()=>randomUUID());
  await store.db.run(`INSERT INTO item_chunks(id,item_id,seq,content_text)
    SELECT chunk,$1,n,'Line '||n FROM unnest($2::text[]) WITH ORDINALITY rows(chunk,n)`,[id,chunks]);
  data.blocks=chunks.map((chunkId,i)=>({id:'line-'+i,kind:'text',format:'transcript',text:'Line '+(i+1),
    memberIds:['member'],locator:{chunkId},evidenceIds:[chunkId],
    evidenceContext:{observedAt:at,document:{contentRole:'transcript',timeBasis:'unknown'}}}));
  const first=await materials.publish(data),before=await materials.evidenceIds(first.ref);
  assert.equal(new Set(before).size,chunks.length);
  const last=data.blocks.at(-1)!;
  data.blocks[data.blocks.length-1]={...last,evidenceIds:[randomUUID()]};
  await assert.rejects(materials.publish(data,{expectedRevision:first.revision}),/outside its original members/);
  assert.equal((await materials.get(data.id))?.revision,first.revision);
  assert.equal((await store.db.get("SELECT count(*) n FROM material_state WHERE kind='material_block' AND item_id=$1",[data.id]))?.n,chunks.length);
  assert.equal(last.kind,'text');
  data.blocks[data.blocks.length-1]={...last,text:'Corrected last line'};
  const queries=t.mock.method(store.db,'query');
  const second=await materials.publish(data,{expectedRevision:first.revision});
  const count=queries.mock.callCount();queries.mock.restore();
  const after=await materials.evidenceIds(second.ref);
  assert.deepEqual(after.slice(0,-1),before.slice(0,-1));
  assert.notEqual(after.at(-1),before.at(-1));
  assert.equal((await materials.block(second.ref,chunks.length-1))?.block.text,'Corrected last line');
  const links=await store.db.all(`SELECT l.owner_id AS anchor,l.target_id AS chunk FROM evidence_links l
    JOIN item_chunks c ON c.id=l.target_id WHERE l.owner_type='material_anchor' AND l.role='evidence'
    AND l.owner_id=ANY($1::text[]) ORDER BY c.seq`,[after]);
  assert.deepEqual(links,chunks.map((chunk,i)=>({anchor:after[i],chunk})));
  assert.ok(count<257,`publishing ${segments} segments exceeded the single-page query bound, got ${count}`);
});

test('material search only exposes committed, indexed, current revisions and literal terms',async t=>{
  const {materials,engine}=await setup(t);
  const index=materials.bindIndexEngine(engine);
  try{
    const a=await materials.publish(draft('Generated %_ old'));
    await materials.setSearchable(a.id,true);
    assert.deepEqual((await materials.list({query:'Generated'})).items,[]);
    await index.tick();
    assert.equal((await materials.indexStatus(a.id)).state,'indexed');
    assert.equal((await materials.list({query:'generated %_'})).items[0]?.ref,a.ref);
    assert.equal((await materials.catalog.list({sourceId:a.origin.sourceId},'generated')).items[0]?.ref,a.ref);
    const b=await materials.publish(draft('Generated newer'),{expectedRevision:a.revision});
    assert.deepEqual((await materials.list({query:'old'})).items,[]);
    await index.tick();
    assert.equal((await materials.list({query:'newer'})).items[0]?.ref,b.ref);
    assert.deepEqual((await materials.list({query:'%_'})).items,[]);
    await materials.redactUntilRebuilt(a.id);
    assert.equal(await materials.get(b.ref),undefined);
    assert.deepEqual((await materials.list({query:'newer'})).items,[]);
  }finally{await index.close();}
});

test('publication awaits the journal, rolls back failed receipts and rechecks async derived authority at delivery',async t=>{
  const {store,materials}=await setup(t);
  const first=draft('Generated protected body');
  let changes=0;
  materials.invalidation.subscribe('contentChanged',()=>changes++);
  materials.onPublished=async()=>{await store.db.get('SELECT 1');throw Error('receipt failed');};
  await assert.rejects(materials.publish(first),/receipt failed/);
  assert.equal(changes,0);
  assert.equal(await materials.get(first.id),undefined);
  materials.onPublished=undefined;
  const publish=materials.bindDerivedPublisher(first.origin.sourceId,async()=>{await store.db.get('SELECT 1');});
  const a=await store.db.transaction(async()=>{
    const saved=await publish(first,{version:1,sourceItem:{captureId:randomUUID(),revision:'v1'},groups:[]});
    assert.equal(changes,0);
    return saved;
  });
  assert.equal(changes,1);
  const release=materials.bindDerivedReadPolicy(async()=>{await store.db.get('SELECT 1');return false;});
  await assert.rejects(materials.read(a.ref),{statusCode:409});
  release();
  let reads=0;
  const revoke=materials.bindDerivedReadPolicy(async()=>{await store.db.get('SELECT 1');return ++reads===1;});
  await assert.rejects(materials.read(a.ref),{statusCode:409});
  revoke();
  await assert.rejects(materials.read(a.ref),{statusCode:409});
});

test('Coding append preserves prefix blocks and a repeated checkpoint never duplicates the body',async t=>{
  const {materials}=await setup(t);
  const first=draft('Generated');
  first.kind='mote.coding-session';
  first.members=[{id:'member',kind:'archive',ref:'archive:generated',locator:{ordinal:1,item:'generated'}}];
  first.blocks=[{id:'section-0',memberIds:['member'],kind:'text',format:'markdown-fragment',text:'Generated '}];
  const a=await materials.publish(first,{codingSnapshot:{checkpoint:'a',appendEpoch:1,headCount:1}});
  const append={...first,mode:'append' as const,reuseBlocks:1,baseRevision:a.revision,blocks:[{id:'section-1',memberIds:['member'],kind:'text' as const,format:'markdown-fragment',text:'tail'}]};
  const codingSnapshot={checkpoint:'b',appendEpoch:1,headCount:2};
  const b=await materials.publish(append,{expectedRevision:a.revision,codingSnapshot});
  assert.equal((await materials.read(b.ref)).text,'Generated tail');
  assert.equal((await materials.read(a.ref)).text,'Generated ');
  const same=await materials.publish({...append,reuseBlocks:2,blocks:[],baseRevision:b.revision},{expectedRevision:b.revision,codingSnapshot});
  assert.equal(same.changed,false);
  assert.equal(same.ref,b.ref);
  const both=await materials.evidenceIds(b.ref);
  assert.deepEqual(both.slice(0,1),await materials.evidenceIds(a.ref));
  assert.deepEqual(await materials.currentEvidenceIds(both),new Set(both));
  assert.deepEqual((await materials.evidence(both)).map(item=>item.id),both);
});

import {MaterialMemoryWork,type MaterialMemoryRunner} from '../src/material-memory-work.js';
import {SourceStore} from '../src/sources.js';

test('two planners share a single claimed material package and a withdrawn grant cancels it',async t=>{
  const {store,materials}=await setup(t);
  const sources=new SourceStore(store);
  await sources.register({id:'fixture-source',name:'Generated',deviceId:'device',kind:'upload',platform:'import',retention:'archive',enabled:true});
  const work=new MaterialMemoryWork(store,materials),peer=new MaterialMemoryWork(store,materials);
  t.after(()=>{work.dispose();peer.dispose();});
  const origin=await sources.upsert('fixture-source',{externalId:'generated',revision:'1',observedAt:'2026-09-24T01:03:00Z',kind:'message',layer:'original',text:'Generated source body'});
  const material=await materials.publish({...draft('Generated source body'),members:[{id:'member',kind:'capture',ref:'capture:'+origin.id}],artifacts:[{key:'source-body',state:'ready'}]});
  const input={sourceId:'fixture-source',inputKey:'raw',captureId:origin.id};
  await store.db.transaction(async()=>{await work.inputs.receive(input,true);});
  await work.observe(material.id,['source-body'],{inputKey:input.inputKey,change:'source'});
  const [candidate]=await work.catalog();
  assert.ok(candidate);
  assert.equal((await work.planningInput(candidate)).fingerprint,candidate.fingerprint);
  const launched=Promise.withResolvers<string>(),cancelled:string[]=[];
  const runner:MaterialMemoryRunner={
    create:async payload=>{
      const id=randomUUID();
      await store.db.run('INSERT INTO memory_jobs(id,json) VALUES($1,$2)',[id,{...payload,status:'queued'}]);
      return {id};
    },
    run:async id=>{
      const row=await store.db.get('SELECT id FROM memory_jobs WHERE id=$1',[id]);
      assert.equal(row?.id,id);
      launched.resolve(id);
    },
    state:async()=>({status:'queued'}),
    cancel:async id=>{cancelled.push(id);},
  };
  const wins=await Promise.all([work.drainBounded(runner,true),peer.drainBounded(runner,true)]);
  assert.equal(wins[0]+wins[1],1);
  const id=await launched.promise;
  assert.equal((await store.db.all('SELECT id FROM memory_jobs')).length,1);
  const grant={sourceId:input.sourceId,inputKey:input.inputKey,scope:candidate.scope};
  assert.equal(await work.authorized({id,automaticGrant:grant}),true);
  await work.withdraw(material.id);
  assert.equal(await work.authorized({id,automaticGrant:grant}),false);
  await work.drainBounded(runner,false);
  assert.deepEqual(cancelled,[id]);
  await work.observe(material.id,['source-body'],{inputKey:input.inputKey,change:'rebuild'});
  assert.deepEqual(await work.catalog(),[]);
});

import {createEvidenceDeletion} from '../src/plugins/evidence-deletion.js';
import {MaterialNoteDeletion} from '../src/material-note-deletion.js';
import {FileStore} from '../src/files.js';

test('publication deletion denies a virtual excerpt and revalidates alias identity before a destructive write',async t=>{
  const {store,materials}=await setup(t),files=new FileStore(store,new SourceStore(store));
  const id=randomUUID();
  await store.ingest(captureSchema.parse({id,capturedAt:'2026-09-24T01:03:00Z',platform:'import',source:'note',deviceId:'generated',
    deviceName:'Generated',durationMs:0,ocrText:'Generated complete original'}));
  const partial=draft('Generated');
  partial.members=[{id:'member',kind:'capture',ref:'capture:'+id}];
  const published=await materials.publish(partial);
  const [anchor]=await materials.evidenceIds(published.ref);
  assert.ok(anchor);
  const owner=createEvidenceDeletion({captures:store,files,aliases:new MaterialNoteDeletion(store,materials)});
  assert.deepEqual(await owner.capability(anchor),{available:false,kind:null});
  await assert.rejects(owner.delete(anchor),/cannot directly delete/);
  assert.deepEqual(await owner.capability(id),{available:true,kind:'capture'});
  const stale=createEvidenceDeletion({captures:store,files,aliases:{resolve:async()=>({virtual:true,captureId:store.db.inTransaction?undefined:id})}});
  await assert.rejects(stale.delete(anchor),/changed/);
  assert.equal((await store.evidence([id])).length,1);
  assert.equal((await owner.delete(id)).deleted,1);
  assert.equal((await store.evidence([id])).length,0);
});

import {MaterialOrganizerRuntime} from '../src/material-organizers.js';

test('organizer backfill and a new source change converge and preserve the exact complete authored note alias',async t=>{
  const {store,materials,engine}=await setup(t);
  const sources=new SourceStore(store),files=new FileStore(store,sources);
  const id=randomUUID();
  await store.ingest(captureSchema.parse({id,capturedAt:'2026-09-24T01:03:00Z',platform:'import',source:'note',deviceId:'generated',
    deviceName:'Generated',durationMs:0,ocrText:'Generated complete original'}));
  const runtime=new MaterialOrganizerRuntime(store,materials,[],engine);
  try{
    await runtime.initialize();
    await sources.register({id:'feed',name:'Generated',deviceId:'fixture',kind:'upload',platform:'import',retention:'archive',enabled:true});
    const item={externalId:'record',revision:'1',observedAt:'2026-09-24T15:00:00Z',kind:'message',layer:'original',text:'new source'};
    await sources.upsert('feed',item);
    for(let i=0;i<16;i++)await runtime.tick(5);
    const result=await materials.list();
    const note=result.items.find(m=>m.kind==='mote.note');
    const source=result.items.find(m=>m.origin.sourceId==='feed');
    assert.ok(note);assert.ok(source);
    const {OwnerLibraryBrowse}=await import('../src/owner-library-browse.js');
    const {sourceMaterialView}=await import('../src/source-material-view.js');
    const {EvidenceReader}=await import('../src/evidence-reader.js');
    const reader=new EvidenceReader(store,sources,files);
    const browse=new OwnerLibraryBrowse(materials,reader,files);
    const unpinned=await browse.list({limit:12},'owner');
    assert.ok(unpinned.items.some(entry=>entry.ref==='capture:'+id));
    const {storedCaptureLibraryVersion}=await import('../src/capture-library-version.js');
    const version=await storedCaptureLibraryVersion(store,id);
    assert.ok(version);
    const pinned=await materials.publish({...draft('Generated complete original','pinned'),kind:'mote.note',
      members:[{id,kind:'capture',ref:'capture:'+id,revision:version}],
      blocks:[{id:'body',kind:'text',format:'plain',text:'Generated complete original',memberIds:[id]}]});
    const all=await browse.list({limit:12},'owner');
    assert.ok(all.items.some(entry=>entry.ref===note.ref));
    assert.ok(all.items.some(entry=>entry.ref===pinned.ref));
    assert.ok(!all.items.some(entry=>entry.ref==='capture:'+id));
    const originals=await browse.list({limit:12,origin:'notes'},'owner');
    assert.ok(originals.items.some(entry=>entry.ref==='capture:'+id));
    const first=await browse.list({limit:1},'owner');
    assert.ok(first.nextCursor);
    const second=await browse.list({limit:1,cursor:first.nextCursor},'owner');
    assert.notEqual(first.items[0].ref,second.items[0].ref);
    await assert.rejects(browse.list({limit:1,cursor:first.nextCursor},'other'),{statusCode:409});
    assert.match((await materials.read(note.ref,{length:200})).text,/Generated complete original/);
    await assert.rejects(sourceMaterialView(materials,note.id,{revision:note.revision}),{statusCode:404});
    const view=await sourceMaterialView(materials,source.id,{revision:source.revision});
    assert.match(view.items.map(item=>item.text).join(''),/new source/);
    assert.equal((await runtime.status()).pendingChanges,0);
    const [alias]=await materials.evidenceIds(note.ref);
    assert.ok(alias);
    const owner=createEvidenceDeletion({captures:store,files,aliases:new MaterialNoteDeletion(store,materials)});
    assert.deepEqual(await owner.capability(alias),{available:true,kind:'capture'});
    await sources.upsert('feed',{...item,revision:'2',observedAt:'2026-09-25T15:00:00Z',text:'updated source'});
    await runtime.tick();
    const updated=await materials.get(source.id);
    assert.ok(updated);
    assert.notEqual(updated.ref,source.ref);
    assert.match((await materials.read(updated.ref,{length:1000})).text,/updated source/);
    assert.equal((await owner.delete(alias)).deleted,1);
    assert.deepEqual(await store.evidence([id]),[]);
    await runtime.tick();
    assert.equal(await materials.get(note.id),undefined);
  }finally{await runtime.close();await files.close();}
});

import {installCaptureMemoryIntake,noteCaptureSource} from '../src/capture-memory-intake.js';

test('a failed original receipt rolls back capture and automatic input and a denied replay stays denied',async t=>{
  const {store,materials}=await setup(t);
  let enabled=false,fail=true;
  const work=new MaterialMemoryWork(store,materials,Date.now,()=>enabled);
  const uninstall=installCaptureMemoryIntake(store,work,async input=>{
    await store.db.run("INSERT INTO runtime_state(key,value) VALUES ('capture-receipt',$1)",[input.id]);
    if(fail)throw Error('original rejected');
  });
  const id=randomUUID(),record=captureSchema.parse({id,capturedAt:'2026-09-23T00:00:00Z',platform:'import',source:'note',
    deviceId:'generated',deviceName:'Generated',durationMs:0,ocrText:'Generated note'});
  try{
    await assert.rejects(store.ingest(record),/original rejected/);
    assert.equal((await store.evidence([id])).length,0);
    assert.equal(await store.db.get("SELECT FROM runtime_state WHERE key='capture-receipt'"),undefined);
    fail=false;
    await store.ingest(record);
    enabled=true;
    assert.equal((await store.ingest(record)).duplicate,true);
    const grants=await store.db.all('SELECT authorized FROM memory_input_authorizations WHERE source_id=$1 AND capture_id=$2',[noteCaptureSource('generated'),id]);
    assert.deepEqual(grants,[{authorized:false}]);
  }finally{uninstall();}
});

import {OutboundExportHost} from '../src/plugins/outbound-export-host.js';
import {readFile,writeFile,readdir} from 'node:fs/promises';

test('outbound receipts preserve owner edits and a revoked source cannot publish a hydrated body',async t=>{
  const {store,materials}=await setup(t),directory=await mkdtemp('/tmp/mote-pg-outbound-');
  const targetFolder=directory+'/export',sourceIds='fixture-source',configuration={sourceIds,targetFolder};
  const host=new OutboundExportHost({materials,repoRoot:directory+'/repo',dataDir:directory+'/profile',home:directory+'/owner'});
  t.after(async()=>{await host.close();await rm(directory,{recursive:true,force:true});});
  assert.equal((await host.inspectTarget(directory+'/profile/files')).ok,false);
  await store.db.run("INSERT INTO sources(id,kind) VALUES($1,'upload')",[sourceIds]);
  const note={...draft('Generated only'),kind:'mote.note'};
  await materials.publish(note);
  const status=await host.sync('generated',configuration);
  assert.equal(status.exported,1);
  const folder=targetFolder+'/Mote/'+sourceIds;
  const [name]=await readdir(folder),path=folder+'/'+name;
  assert.match(await readFile(path,'utf8'),/Generated only/);
  await writeFile(path,'Owner edited');
  const conflict=await host.sync('generated',configuration);
  assert.equal(conflict.conflicts[0]?.materialId,note.id);
  assert.equal(await readFile(path,'utf8'),'Owner edited');
  const entered=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();
  const read=materials.read.bind(materials);
  materials.read=async(...args)=>{const page=await read(...args);entered.resolve();await resume.promise;return page;};
  const next={...configuration,targetFolder:directory+'/next'};
  const pending=host.sync('other',next);
  try{
    await Promise.race([entered.promise,pending.then(()=>{throw Error('body was never read');})]);
    await store.db.run('UPDATE sources SET enabled=false WHERE id=$1',[sourceIds]);
  }finally{resume.resolve();}
  await assert.rejects(pending,/authority changed/);
  assert.equal((await host.status('other',next)).exported,0);
  await assert.rejects(readFile(next.targetFolder+'/Mote/'+sourceIds+'/'+name),{code:'ENOENT'});
});

import {computeContentHash} from '@mote/shared/fingerprints';
import {OwnerQuestions} from '../src/owner-questions.js';
import {installMemoryOwnerQuestions} from '../src/memory-owner-questions.js';
import type {MemoryOwnerContinuationPort,MemoryOwnerQuestionHandler} from '../src/memory-owner-continuation.js';

test('memory questions repin the exact authorized range to the annotated material before waking continuation',async t=>{
  const {store,materials}=await setup(t),questions=new OwnerQuestions(store);
  const capture=randomUUID();
  await store.ingest(captureSchema.parse({id:capture,capturedAt:'2026-09-24T01:03:00Z',platform:'import',source:'note',deviceId:'generated',
    deviceName:'Generated',durationMs:0,ocrText:'Generated note'}));
  const original=await materials.publish({...draft('Generated note'),kind:'mote.note',members:[{id:'member',kind:'capture',ref:'capture:'+capture}]});
  const [id]=await materials.evidenceIds(original.ref);
  assert.ok(id);
  const range={id,offset:0,length:9},anchorKey=computeContentHash({text:'Generated'});
  const member={...range,key:'member',anchorKey,fingerprint:'fixture',state:'needs_owner_input' as const,memoryIds:[],materialRef:original.ref};
  const job={id:'parent',contextTime:new Date().toISOString()},source={id:job.id,batches:[{id:'batch',evidenceRanges:[range]}]};
  let handler:MemoryOwnerQuestionHandler|undefined,linked=false,woken=false;
  const port:MemoryOwnerContinuationPort={
    setQuestions:value=>{handler=value;},
    dependencies:ids=>materials.evidenceIds(original.ref).then(current=>current.filter(i=>ids.includes(i))),
    read:async key=>{await store.db.get('SELECT 1');return {...source,id:key,status:'pending'};},
    scope:async()=>{await store.db.get('SELECT 1');return {job,member};},
    create:async input=>{
      const latest=await materials.get(original.id);
      assert.ok(latest&&latest.revision!==original.revision);
      const [current]=await materials.evidenceIds(latest.ref);
      assert.deepEqual(input.evidenceRanges,[{...range,id:current}]);
      return {id:'next',batches:[]};
    },
    assertCurrent:async(_job,ref,ids)=>assert.deepEqual(ids,await materials.evidenceIds(ref)),
    link:async()=>{assert.equal(store.db.inTransaction,true);await store.db.get('SELECT 1');linked=true;},
    wakeResolved:async(_id,next)=>{assert.equal(store.db.inTransaction,false);assert.equal(next,'next');assert.ok(await store.db.get('SELECT 1 FROM owner_question_replies'));woken=true;},
    closeGap:async()=>{throw Error('unexpected gap');},
  };
  const remove=await installMemoryOwnerQuestions({store,questions,materials,continuations:port,query:async()=>{throw Error('unexpected model');}});
  try{
    assert.ok(handler);
    const questionId=await handler.create({job,batchId:'batch',member,question:{prompt:'Who?',evidence:[{id,quote:'Generated'}],choices:[{id:'me',label:'Me',answer:'Owner'}]}});
    assert.equal(await handler.pending(job.id),true);
    const result=await questions.reply(questionId,{requestId:randomUUID(),expectedRevision:1,action:'answer',choiceId:'me'});
    assert.equal(result.continuationId,'memory:next');
    assert.ok(linked&&woken);
    assert.equal(await handler.pending(job.id),false);
  }finally{await remove();}
});

import {AssistantUnderstandingReader} from '../src/assistant-understanding.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {memoryEvidenceFingerprint} from '../src/memory.js';

for(const finish of ['commit','rollback'] as const)test('Memory disclosure waits for a concurrent Material withdrawal to '+finish,async t=>{
  const {store,materials}=await setup(t),{db}=store,sources=new SourceStore(store);
  await sources.register({id:'fixture-source',name:'Generated',deviceId:'generated',kind:'upload',platform:'import',retention:'archive',enabled:true});
  const text='Generated original',origin=await sources.upsert('fixture-source',{externalId:'generated',revision:'1',observedAt:'2026-09-24T01:03:00Z',kind:'message',layer:'original',text});
  const published=await materials.publish({...draft(text),kind:'mote.note',members:[{id:'member',kind:'capture',ref:'capture:'+origin.id}]});
  const reader=new EvidenceReader(store,sources,undefined,undefined,undefined,materials);
  t.after(()=>reader.dispose());
  const pin=await materials.input(published.ref,['material']);
  assert.ok(pin?.ready);
  const [record]=await reader.memories.readCurrentEvidence(pin.evidenceIds);
  const check=()=>reader.processingEvidenceAllowed(pin.evidenceIds,{[record.id]:memoryEvidenceFingerprint(record)},[pin]);
  assert.equal(await check(),true);

  // Pause after retirement accepts the expected revision, before it changes
  // any visible fields. A plain MVCC snapshot still sees the old grant.
  const entered=Promise.withResolvers<number>(),release=Promise.withResolvers<void>();
  const setSearchable=materials.setSearchable.bind(materials);
  t.mock.method(materials,'setSearchable',async(id:string,enabled:boolean)=>{
    entered.resolve((await db.get<{pid:number}>('SELECT pg_backend_pid() AS pid'))!.pid);
    await release.promise;
    await setSearchable(id,enabled);
    if(finish==='rollback')throw Error('generated retirement rollback');
  });
  const retirement=materials.retire(published.id,{expectedRevision:published.revision});
  const pid=await Promise.race([entered.promise,retirement.then(()=>assert.fail('retirement did not withdraw search'))]);
  let early:boolean|undefined;
  const reading=check().then(allowed=>early=allowed);
  try{
    await t.waitFor(async()=>{
      if(early===undefined)assert.ok(await db.get(`SELECT 1 FROM pg_stat_activity
        WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))`,[pid]));
    });
    assert.equal(early,undefined,'no disclosure decision before the withdrawal settles');
  }finally{
    release.resolve();
    if(finish==='rollback')await assert.rejects(retirement,/generated retirement rollback/);
    else assert.equal((await retirement).retired,true);
  }
  assert.equal(await reading,finish==='rollback');
  assert.equal(await check(),finish==='rollback');
});

test('assistant material windows enforce the exact version, membership, original range and disclosure scope',async t=>{
  const {store,materials}=await setup(t);
  const sources=new SourceStore(store);
  await sources.register({id:'fixture-source',name:'Generated',deviceId:'generated',kind:'upload',platform:'import',retention:'archive',enabled:true});
  const body='Generated activity detail';
  const origin=await sources.upsert('fixture-source',{externalId:'generated',revision:'1',observedAt:'2026-09-24T01:03:00Z',kind:'message',layer:'original',text:body});
  const input={...draft(body),kind:'mote.note',members:[{id:'member',kind:'capture' as const,ref:'capture:'+origin.id}]};
  const published=await materials.publish(input);
  const reader=new EvidenceReader(store,sources,undefined,undefined,undefined,materials);
  const understanding=new AssistantUnderstandingReader(store,materials,reader);
  const [id]=await materials.evidenceIds(published.ref);
  const args={ref:published.ref,scope:{kind:'all' as const}};
  const page=await understanding.read(args);
  assert.ok(page.disclosureDependencies.ids.includes(origin.id));
  assert.deepEqual(page.products,[]);
  const range={id,offset:10,length:8};
  assert.equal((await understanding.readOriginal({...args,...range})).quote,'activity');
  const [visible,denied]=await understanding.readOriginals({...args,ranges:[range,{...range,id:randomUUID()}]});
  assert.equal(visible?.quote,'activity');
  assert.equal(denied,undefined);
  await assert.rejects(understanding.readOriginal({...args,...range,scope:{kind:'selection',sourceIds:[]}}),{statusCode:404});
  const contexts=materials.contextsForEvidence.bind(materials);
  let revoked=false;
  materials.contextsForEvidence=async rows=>{
    const values=await contexts(rows);
    if(!revoked){revoked=true;await sources.update('fixture-source',{enabled:false});}
    return values;
  };
  await assert.rejects(understanding.readOriginal({...args,...range}),{statusCode:404});
  assert.equal(revoked,true);
  materials.contextsForEvidence=contexts;
  await sources.update('fixture-source',{enabled:true});
  await materials.publish({...input,title:'Changed title'},{expectedRevision:published.revision});
  await assert.rejects(understanding.readOriginal({...args,...range}),{statusCode:404});
});

test('pausing then resuming a selected source during outbound hydration fences that export until a fresh sync',async t=>{
  const {store,materials}=await setup(t),sources=new SourceStore(store);
  const directory=await mkdtemp('/tmp/mote-outbound-scope-'),targetFolder=directory+'/target';
  const sourceIds='fixture-source',config={sourceIds,targetFolder};
  await sources.register({id:sourceIds,name:'Generated',kind:'custom',deviceId:'generated',platform:'import',retention:'archive'});
  await materials.publish({...draft('Generated paused original'),kind:'mote.note'});
  const host=new OutboundExportHost({materials,repoRoot:directory+'/repo',dataDir:directory+'/profile',home:directory+'/owner'});
  t.after(async()=>{await host.close();await rm(directory,{recursive:true,force:true});});
  const read=materials.read.bind(materials);
  let changed=false;
  materials.read=async(...args)=>{
    const result=await read(...args);
    if(!changed){
      changed=true;
      await sources.update(sourceIds,{enabled:false});
      await sources.update(sourceIds,{enabled:true});
    }
    return result;
  };
  await assert.rejects(host.sync('generated',config),/authority changed/);
  assert.ok(changed);
  assert.equal((await host.status('generated',config)).exported,0);
  await assert.rejects(readdir(targetFolder+'/Mote/'+sourceIds),{code:'ENOENT'});
  assert.equal((await host.sync('generated',config)).exported,1);
});

test('Memory resolves image locators and exact member links in one read of the requested anchors',async t=>{
  const {store,materials}=await setup(t);
  const original=randomUUID(),digest='c'.repeat(64),input=draft('Generated','image-batch');
  await store.ingest(captureSchema.parse({id:original,capturedAt:'2026-09-24T01:03:00Z',platform:'import',source:'note',
    deviceId:'generated',deviceName:'Generated',durationMs:0,ocrText:'Generated'}));
  input.kind='mote.file';
  input.members=[{id:original,kind:'capture',ref:'capture:'+original}];
  const locator={memoryImageOriginal:{captureId:original,sha256:digest}};
  input.blocks=Array.from({length:48},(_,i)=>({id:'block-'+i,kind:'text',format:'plain',text:'generated',memberIds:[original],
    ...(i===0||i===47?{locator}:{})}));
  const material=await materials.publish(input),ids=await materials.evidenceIds(material.ref);
  assert.equal(ids.length,48);
  const queries=t.mock.method(store.db,'query');
  const selected=[ids.at(-1)!,...ids,'missing'];
  const locators=await memoryImageLocators(store,selected);
  assert.deepEqual([...locators], [ids.at(-1),ids[0]].map(id=>[id,{captureId:original,sha256:digest}]));
  assert.equal(queries.mock.callCount(),1);
  queries.mock.restore();
  const pin={materialId:material.id,required:['image-original'],evidenceIds:selected,fingerprint:'generated'};
  const grantReads=t.mock.method(store.db,'query');
  const grants=await memoryImageGrants(store,[pin,{...pin,materialId:'foreign'}]);
  assert.equal(grantReads.mock.callCount(),1,'material identity must come from the same membership snapshot');
  grantReads.mock.restore();
  assert.deepEqual(grants.map(g=>[g.id,g.materialId,g.originalSha256]),[ids.at(-1),ids[0]].map(id=>[id,material.id,digest]));
  await store.db.run("DELETE FROM evidence_links WHERE owner_type='material_rev' AND owner_id=$1 AND target_type='capture'",[material.id+'@'+material.revision]);
  assert.equal((await memoryImageLocators(store,selected)).size,0);
  assert.deepEqual(await memoryImageGrants(store,[pin]),[]);
});
