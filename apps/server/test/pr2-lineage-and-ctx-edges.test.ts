import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import type {QueryInput} from '@mote/agent';
import type {QueryResult,QueryScope} from '@mote/shared';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {MaterialStore,materialId} from '../src/materials.js';
import {SourceStore} from '../src/sources.js';
import {resolveDependencies} from '../src/conversation-lineage.js';
import {removeArtifacts} from '../src/pg-evidence.js';
import {BackgroundModelAuthorization} from '../src/background-model-authorization.js';
import {ModelAuthorizationHost,agentModelConnection} from '../src/model-authorization-host.js';

async function fixture(t:import('node:test').TestContext){
  const dir=mkdtempSync(join(tmpdir(),'mote-pr2-ctx-edges-'));
  const store=await openTestStore(dir);
  const sources=new SourceStore(store);
  const materials=new MaterialStore(store);
  t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
  return {dir,store,sources,materials};
}

test('ctx_artifact edges live in evidence_links, power indexed plans, and cascade invalidation explicitly',async t=>{
  const {dir,store,sources,materials}=await fixture(t);
  await sources.register({id:'src-1',name:'Generated Source',kind:'upload',deviceId:'dev-1',platform:'import',retention:'archive'});
  const cap=await sources.upsert('src-1',{externalId:'ext-1',revision:'r1',observedAt:'2026-10-01T10:00:00Z',kind:'message',layer:'original',text:'Generated capture body'});
  const mat=await materials.publish({
    id:materialId('src-1','ext-1'),kind:'mote.note',schemaVersion:1,title:'Generated Material',
    origin:{sourceId:'src-1',externalId:'ext-1',firstAt:'2026-10-01T10:00:00Z',lastAt:'2026-10-01T10:00:00Z'},
    blocks:[{id:'b0',kind:'text',format:'plain',text:'Generated capture body',memberIds:['m0']}],
    members:[{id:'m0',kind:'capture',ref:'capture:'+cap.id}],
    coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'},
  });

  // Save a segment artifact (with _inputs + _materialDeps) and a child semantic artifact (with parents).
  const capFp=(await store.archive.fingerprint(cap.id))!;
  const seg=await store.archive.save('art-seg-1','grp-1','rev-1',{kind:'segment',text:'Generated seg',metadata:{}},[{id:cap.id,fingerprint:capFp}],'proc','1','cfg',[cap.id],[],[{ref:mat.ref,offset:0,length:10}]);
  const sem=await store.archive.save('art-sem-1','grp-1','rev-1',{kind:'semantic',text:'Generated sem',metadata:{summary:'ok'}},[{id:cap.id,fingerprint:capFp}],'proc','1','cfg',[cap.id],[{id:seg.id,revision:seg.revision}],[{ref:mat.ref,offset:0,length:10}]);
  assert.equal(seg.id,'art-seg-1');
  assert.equal(sem.id,'art-sem-1');

  const edges=await store.db.all("SELECT owner_id AS artifact_id,role,target_type,target_id FROM evidence_links WHERE owner_type='ctx_artifact' ORDER BY owner_id,role,target_id") as {artifact_id:string;role:string;target_type:string;target_id:string}[];
  assert.ok(edges.some(e=>e.artifact_id==='art-seg-1'&&e.role==='input'&&e.target_id===cap.id));
  assert.ok(edges.some(e=>e.artifact_id==='art-seg-1'&&e.role==='material:'+mat.revision&&e.target_type==='material'&&e.target_id===mat.id));
  assert.ok(edges.some(e=>e.artifact_id==='art-sem-1'&&e.role==='parent'&&e.target_type==='ctx_artifact'&&e.target_id==='art-seg-1'));

  // A two-row fixture justifies a sequential scan. Give the planner a real
  // population of unrelated edges and check both indexed joins.
  await store.db.exec(`INSERT INTO item_outputs(id,item_id,kind,revision,metadata_json)
    SELECT 'unrelated:'||n,'group:'||n,'ctx_artifact','v1','{"kind":"semantic"}' FROM generate_series(1,8000) n;
    INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role)
    SELECT 'ctx_artifact','unrelated:'||n,'item','capture:'||n,'input' FROM generate_series(1,8000) n;
    ANALYZE item_outputs; ANALYZE evidence_links`);
  const candidatesPlan=(await store.db.all(`EXPLAIN (COSTS OFF) WITH RECURSIVE related(id) AS (
    SELECT e.owner_id FROM evidence_links e WHERE e.owner_type='ctx_artifact' AND e.target_type IN ('item','capture') AND e.role='input' AND e.target_id =ANY($1::text[])
    UNION SELECT e.owner_id FROM evidence_links e WHERE e.owner_type='ctx_artifact' AND e.target_type='material' AND e.target_id=$2 AND e.role='material:'||$3
    UNION SELECT e.owner_id FROM related r JOIN evidence_links e ON e.owner_type='ctx_artifact' AND e.target_type='ctx_artifact' AND e.role='parent' AND e.target_id=r.id
  ) SELECT a.id,a.revision FROM related r JOIN item_outputs a ON a.id=r.id
    WHERE a.kind='ctx_artifact' AND (a.metadata_json#>>'{kind}')='semantic' ORDER BY a.id`, [[cap.id],mat.id,mat.revision])).map(r=>String(r['QUERY PLAN'])).join(' | ');
  assert.match(candidatesPlan,/evidence_links_target/);
  assert.match(candidatesPlan,/item_outputs_pkey/);
  assert.doesNotMatch(candidatesPlan,/Seq Scan on (?:item_outputs|evidence_links)/);

  // Verify resolveDependencies finds parents & capture via evidence_links without scanning unrelated branches.
  const otherCap=await sources.upsert('src-1',{externalId:'ext-2',revision:'r1',observedAt:'2026-10-01T11:00:00Z',kind:'message',layer:'original',text:'Unrelated capture body'});
  await store.archive.save('art-other','grp-2','rev-1',{kind:'segment',text:'Unrelated seg',metadata:{}},[{id:otherCap.id,fingerprint:(await store.archive.fingerprint(otherCap.id))!}],'proc','1','cfg',[otherCap.id],[],[]);
  const resolved=(await resolveDependencies(store,{version:1,complete:true,ids:['art-sem-1']}))!;
  assert.ok(resolved.ids.includes('art-seg-1'));
  assert.ok(resolved.ids.includes(cap.id));
  assert.ok(!resolved.ids.includes('art-other'));
  assert.ok(!resolved.ids.includes(otherCap.id));

  // Verify retired tables remain absent across reopen and evidence_links edges persist.
  const reopened=await openTestStore(dir);
  try{
    assert.equal(await reopened.db.get("SELECT 1 FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname='ctx_artifact_edges'"),undefined);
    assert.equal(await reopened.db.get("SELECT 1 FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname='item_artifacts'"),undefined);
    assert.ok(Number((await reopened.db.get("SELECT COUNT(*) n FROM evidence_links WHERE owner_type='ctx_artifact'"))!.n)>=6,'ctx_artifact edges persist in evidence_links across reopen');
  }finally{await reopened.close();}

  // Deleting parent segment cascades to child semantic artifact and removes all deleted artifact edges.
  await store.db.transaction(tx=>removeArtifacts(tx,['art-seg-1']));
  assert.equal(await store.archive.get('art-sem-1'),undefined,'descendant semantic artifact must cascade delete');
  assert.equal(Number((await store.db.get("SELECT COUNT(*) n FROM evidence_links WHERE owner_type='ctx_artifact' AND owner_id IN ('art-seg-1','art-sem-1')"))!.n),0,'all deleted artifact edges must be cleaned up');
});

test('ModelAuthorizationHost.disclosure uses metadata-only reads and batched SQL without loading full capture bodies',async t=>{
  const {store,sources,materials}=await fixture(t);
  await sources.register({id:'src-auth',name:'Auth Source',kind:'upload',deviceId:'dev-auth',platform:'import',retention:'archive'});
  const cap=await sources.upsert('src-auth',{externalId:'ext-a',revision:'r1',observedAt:'2026-10-01T10:00:00Z',kind:'message',layer:'original',text:'Generated large body '.repeat(50)});
  const mat=await materials.publish({
    id:materialId('src-auth','ext-a'),kind:'mote.note',schemaVersion:1,title:'Auth Material',
    origin:{sourceId:'src-auth',externalId:'ext-a',firstAt:'2026-10-01T10:00:00Z',lastAt:'2026-10-01T10:00:00Z'},
    blocks:[{id:'b0',kind:'text',format:'plain',text:'Generated block',memberIds:['m0']}],
    members:[{id:'m0',kind:'capture',ref:'capture:'+cap.id}],
    coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'},
  });
  const anchorId=(await materials.evidenceIds(mat.ref))[0]!;
  const control=new BackgroundModelAuthorization(store,()=>[]);
  const host=new ModelAuthorizationHost(control,store,materials);

  // Spy on store.evidence (full body loader) — disclosure() must NOT invoke it.
  const fullReads=t.mock.method(store,'evidence');
  const reads=t.mock.method(store.db,'query');
  // A PostgreSQL UNION deduplicates by source. Prove each independent path
  // resolves and that both together use just one metadata query.
  const expected=[{sourceId:'src-auth'}];
  for(const ids of [[cap.id],[anchorId],[cap.id,anchorId,randomUUID()]]){
    reads.mock.resetCalls();
    assert.deepEqual(await host.disclosure(ids),expected);
    assert.equal(reads.mock.callCount(),1);
    assert.doesNotMatch(reads.mock.calls[0].arguments[0],/payload_json|body_text|ocrText/i);
  }
  assert.equal(fullReads.mock.callCount(),0);
});

test('assistant followup cards on a multi-anchor Material bind cited anchor and capture without absorbing uncited anchors',async t=>{
  const dataDir=mkdtempSync(join(tmpdir(),'mote-pr2-followup-anchors-'));
  const config:ConfigurationPlatformOptions={path:join(dataDir,'mote.yaml'),privateCredential:{token:'generated-pr2-owner',tokenPath:'fixture'},
    initialDocument:{version:1,revision:0,storage:{dataDir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},
      execution:{insightIntervalHours:0},models:{deployment:{model:'generated-model',baseUrl:'https://generated.invalid',apiKey:'generated-key',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'}}};
  const node=await buildApp(config,{backgroundWorker:false,agent:{configured:true,query:async(input:QueryInput):Promise<QueryResult>=>{
    const ctx=input.taskContext as {originals:{id:string;offset:number;quote:string}[]};
    const proof=ctx.originals.find(o=>o.quote.includes('Block 00 target'))!;
    assert.ok(proof,'first block quote must be present in context');
    return {
      answer:JSON.stringify({
        reason:'Generated single-anchor card',
        cards:[{action:'new',cardId:null,relatedCardIds:[],title:'Generated block-0 action',body:'Follow up on block 0.',reason:'Block 0 asks for follow-up.',evidence:[{id:proof.id,offset:proof.offset,quote:'Block 00 target'}],matterId:null}],
        commitments:[],
      }),
      citations:[],trace:[],runId:randomUUID(),
      evidenceDependencies:{version:1,complete:true,ids:[...(input.contextEvidenceDependencies?.ids??[])]},
    };
  },close:async()=>{}}});
  await node.app.ready();
  t.after(async()=>{await node.app.close();rmSync(dataDir,{recursive:true,force:true});});

  const sourceId='src-multi-anchor',at='2026-10-01T10:00:00.000Z',all:QueryScope={kind:'all'};
  await node.sources.register({id:sourceId,name:'Multi-Anchor Source',kind:'custom',deviceId:'dev-ma',platform:'import'});
  const cap=await node.sources.upsert(sourceId,{externalId:'doc-1',revision:'r1',observedAt:at,kind:'message',layer:'original',text:'Block 00 target needs follow-up.'});
  const blocks=Array.from({length:60},(_,i)=>({
    id:`b${String(i).padStart(2,'0')}`,kind:'text' as const,format:'plain' as const,
    text:i===0?'Block 00 target needs follow-up.':`Uncited filler segment ${i}`,
    memberIds:['m0'],
  }));
  const mat=await node.materials.publish({
    id:materialId(sourceId,'doc-1'),kind:'mote.note',schemaVersion:1,title:'Large Multi-Block Material',
    origin:{sourceId,externalId:'doc-1',deviceId:'dev-ma',firstAt:at,lastAt:at},
    members:[{id:'m0',kind:'capture',ref:'capture:'+cap.id}],
    blocks,coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'},
  });
  const allAnchors=await node.materials.evidenceIds(mat.ref);
  assert.equal(allAnchors.length,60);

  const profile=node.modelSettings.select('chat');
  const admission={identities:[],connections:[agentModelConnection({kind:'profile',id:profile.id},profile.settings)]};
  const started=await node.featureServices.assistantFollowup.start(
    {operationId:'generated:'+randomUUID(),requestId:randomUUID(),scope:all,materialRefs:[mat.ref],mode:{kind:'change'}},
    admission,
  );
  const batchId=(await node.featureServices.assistantFollowup.progress(started.id)).batch!.task.id;
  const deadline=Date.now()+10_000;
  while(Date.now()<deadline){
    const state=(await node.batchProcessing.progress(batchId)).task.state;
    if(['succeeded','failed','stale','cancelled'].includes(state))break;
    await new Promise(r=>setTimeout(r,15));
  }
  assert.equal((await node.batchProcessing.progress(batchId)).task.state,'succeeded');
  const result=await node.featureServices.assistantFollowup.finish(started.id);
  const cardId=result.cardIds[0]!;
  assert.ok(cardId,'expected one published card');

  const storedEvidence=(await node.store.db.all("SELECT target_id AS evidence_id FROM evidence_links WHERE owner_type='assistant_card' AND owner_id=$1 AND role LIKE 'evidence:%'", [cardId])).map(r=>String(r.evidence_id));
  assert.ok(storedEvidence.includes(cap.id),'card must remain bound to underlying capture member');
  assert.ok(storedEvidence.includes(allAnchors[0]!),'card must remain bound to cited anchor');
  assert.ok(storedEvidence.length<=10,`expected bounded card evidence (<=10), got ${storedEvidence.length} out of ${allAnchors.length} anchors`);

  // Verify card is visible, hides when source is disabled, and permanently retires when the underlying capture is deleted.
  assert.equal((await node.featureServices.assistantCards.get(cardId,all)).id,cardId);
  await node.sources.update(sourceId,{enabled:false});
  await assert.rejects(async ()=>await node.featureServices.assistantCards.get(cardId,all),/not found/i,'disabling the source must hide the published card');
  await node.sources.update(sourceId,{enabled:true});
  assert.equal((await node.featureServices.assistantCards.get(cardId,all)).id,cardId);
  await node.store.delete(cap.id);
  await assert.rejects(async ()=>await node.featureServices.assistantCards.get(cardId,all),/not found/i,'deleting the underlying capture must permanently retire the published card');
  assert.equal(Number((await node.store.db.get("SELECT COUNT(*) n FROM evidence_links WHERE owner_type='assistant_card' AND owner_id=$1 AND role LIKE 'evidence:%'", [cardId]))!.n),0,'deletion must purge assistant_card_evidence rows');
});
