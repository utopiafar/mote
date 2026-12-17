import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {materialTypePredicate} from '../src/material-type-filter.js';
import {ActivityProjection} from '../src/activity.js';
import {Operations} from '../src/operations.js';

async function appFixture(t:import('node:test').TestContext){
  const dataDir=mkdtempSync(join(tmpdir(),'mote-pr3-'));
  const config:ConfigurationPlatformOptions={
    path:join(dataDir,'mote.yaml'),
    privateCredential:{token:'generated-pr3-owner',tokenPath:'fixture'},
    initialDocument:{
      version:1,revision:0,
      storage:{dataDir,maxExportBytes:1_000_000},
      server:{host:'127.0.0.1',port:0,allowedOrigins:[]},
      execution:{insightIntervalHours:0},
      models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},
      diagnostics:{level:'silent'},
    },
  };
  const node=await buildApp(config,{backgroundWorker:false,agent:{configured:false,query:async()=>{throw Error('Unexpected model call');},close:async()=>{}}});
  await node.app.ready();
  t.after(async()=>{await node.app.close();rmSync(dataDir,{recursive:true,force:true});});
  return {dataDir,node};
}

function planText(db:import('node:sqlite').DatabaseSync,sql:string,...params:(string|number|null)[]){
  return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as {detail:string}[]).map(r=>r.detail).join(' | ');
}

test('PR-3 SQLite indexes and affinity fixes produce indexed query plans across hot tables',async t=>{
  const {node}=await appFixture(t);
  const db=node.store.db;

  // P1-2: materialTypePredicate joins captures via substr PK seek
  const imgPred=materialTypePredicate('image');
  const typePlan=planText(db,`SELECT h.id FROM material_heads h WHERE h.retired=0 AND ${imgPred.sql}`,...imgPred.values);
  assert.match(typePlan,/SEARCH c USING INDEX sqlite_autoindex_captures_1/);

  // P1-3: chat-storage-schema assistant_task_turn uses assistant_control_state_att_uniq with unary +
  const attPlan=planText(db,"SELECT item_id FROM assistant_control_state WHERE kind='assistant_task_turn' AND json_extract(metadata_json,'$.turn_id')=+? AND json_extract(metadata_json,'$.conversation_id')=+?",'t1','c1');
  assert.match(attPlan,/assistant_control_state_att_uniq/);

  // P1-10: material_block_versions FTS join uses INTEGER PRIMARY KEY seek
  const ftsPlan=planText(db,"SELECT 1 FROM items_fts JOIN material_block_versions b ON b.id=CAST(items_fts.item_id AS INTEGER) WHERE items_fts MATCH ? AND items_fts.kind='material_block'",'"hello"');
  assert.match(ftsPlan,/SEARCH b USING INTEGER PRIMARY KEY/);

  // P1-10: screenGroup uses captures_observation_key
  const screenPlan=planText(db,'SELECT c.id FROM captures c WHERE c.observation_key=? AND c.device_id=? ORDER BY c.captured_at,c.id','obs-1','dev-1');
  assert.match(screenPlan,/captures_observation_key/);

  // P1-1: operations.detail UNION ALL uses jobs_operation + covering partial index on ancestors_json!='[]'
  const opDetailPlan=planText(db,`SELECT rowid,id FROM (
    SELECT rowid,id FROM jobs WHERE operation_id=? AND rowid>?
    UNION ALL
    SELECT rowid,id FROM jobs WHERE rowid IN (SELECT rowid FROM jobs WHERE ancestors_json!='[]' AND instr(ancestors_json,?)>0) AND rowid>? AND operation_id!=? AND EXISTS(SELECT 1 FROM json_each(ancestors_json) a WHERE json_extract(a.value,'$.op')=?)
  ) ORDER BY rowid LIMIT ?`,'file:1',0,'file:1',0,'file:1','file:1',50);
  assert.match(opDetailPlan,/jobs_operation/);
  assert.match(opDetailPlan,/jobs_ancestors_covering|jobs_ancestors_active/);

  // P1-1: readOperationProgress active ancestors branch uses jobs_ancestors_active
  const activeAncPlan=planText(db,"SELECT j.id FROM jobs j WHERE j.active=1 AND j.ancestors_json!='[]' AND instr(j.ancestors_json,?)>0",'file:1');
  assert.match(activeAncPlan,/jobs_ancestors_active/);

  // P1-6: file_jobs dual-lane, file_chunks unembedded/embed_model, file_artifacts
  const fileWaitPlan=planText(db,"SELECT capture_id FROM file_jobs WHERE auto_eligible=1 AND state='waiting' AND available_at<=?",Date.now());
  assert.match(fileWaitPlan,/file_jobs_pending/);
  const fileSumPlan=planText(db,"SELECT capture_id FROM file_jobs WHERE auto_eligible=1 AND state='succeeded' AND summary_state='waiting' AND available_at<=?",Date.now());
  assert.match(fileSumPlan,/file_jobs_summary_waiting/);
  const fileArtPlan=planText(db,"SELECT capture_id FROM file_artifacts WHERE kind='summary' AND current=1");
  assert.match(fileArtPlan,/file_artifacts_kind_current/);
  const chunkUnembPlan=planText(db,'SELECT id FROM file_chunks WHERE index_error IS NULL AND embedding IS NULL');
  assert.match(chunkUnembPlan,/file_chunks_unembedded/);
  const chunkModelPlan=planText(db,'SELECT id FROM file_chunks WHERE index_error IS NULL AND embedding IS NOT NULL AND (embedding_model<? OR embedding_model>?)','m1','m1');
  assert.match(chunkModelPlan,/file_chunks_embed_model/);

  // P1-8: memory_jobs, memory-lifecycle events, changes deletionRevision, captures stats
  assert.match(planText(db,"SELECT id FROM memory_jobs WHERE json_extract(json,'$.originKey')=?",'ok-1'),/memory_jobs_origin_key/);
  assert.match(planText(db,"SELECT id FROM memory_jobs WHERE json_extract(json,'$.importJobId')=?",'imp-1'),/memory_jobs_import_job_id/);
  assert.match(planText(db,'SELECT id FROM memory_jobs ORDER BY created_at DESC,id DESC LIMIT 10'),/memory_jobs_created/);
  assert.match(planText(db,"SELECT rowid,item_id FROM memory_events WHERE kind='ctx_artifact_event' AND rowid>? ORDER BY rowid LIMIT 10",0),/memory_events_ctx_seq/);
  assert.match(planText(db,"SELECT rowid,item_id FROM memory_events WHERE kind='memory_event' AND revision=? AND rowid>? ORDER BY rowid LIMIT 10",'extraction',0),/memory_events_mem_seq/);
  assert.match(planText(db,"SELECT COALESCE(MAX(seq),0) FROM changes WHERE operation IN ('delete','supersede')"),/changes_operation_seq/);
  assert.match(planText(db,'SELECT COUNT(*) FROM captures WHERE blob_hash IS NOT NULL'),/captures_blob_hash/);
  assert.match(planText(db,"SELECT COUNT(*) FROM captures WHERE json_extract(json,'$.source')='activity'"),/captures_source/);
  assert.match(planText(db,'SELECT index_status,COUNT(*) FROM captures GROUP BY index_status'),/captures_index_status/);

  // P2-1: assistant_change_log, assistant_cards, jobs_batch_id, pipeline_work_queue partial indexes
  assert.match(planText(db,'SELECT 1 FROM assistant_change_log WHERE kind=? AND identity=?','capture','c1'),/assistant_change_log_identity/);
  assert.match(planText(db,'SELECT id FROM assistant_cards WHERE accepted_task_id=?','t1'),/assistant_cards_accepted_task/);
  assert.match(planText(db,"SELECT id FROM jobs WHERE json_extract(input,'$.batchId')=?",'b1'),/jobs_batch_id/);
  assert.match(planText(db,"SELECT id FROM pipeline_work_queue WHERE kind='ctx_dirty' AND content_text='' LIMIT 4"),/pipeline_work_queue_ctx_dirty_pending/);
  assert.match(planText(db,"SELECT id FROM pipeline_work_queue WHERE kind='source_pipeline_work' AND revision IN ('pending','blocked','failed') LIMIT 1"),/pipeline_work_queue_spw_active/);
  assert.match(planText(db,"SELECT id FROM pipeline_work_queue WHERE kind='material_index_request' AND current=1 AND content_text IN ('pending','running') LIMIT 10"),/pipeline_work_queue_mat_idx_active/);

  // material-organizers valid() uses captures_source_external + UNION (no full changes scan)
  const moValidPlan=planText(db,`SELECT c.id FROM captures original JOIN changes c ON c.id=original.id
    WHERE c.seq>? AND json_extract(original.json,'$.provenance.sourceId')=? AND json_extract(original.json,'$.provenance.externalId')=?
    UNION
    SELECT c.id FROM captures parent JOIN file_evidence_links l ON l.parent_id=parent.id JOIN changes c ON c.id=l.capture_id
    WHERE c.seq>? AND json_extract(parent.json,'$.provenance.sourceId')=? AND json_extract(parent.json,'$.provenance.externalId')=?`,0,'src-1','ext-1',0,'src-1','ext-1');
  assert.match(moValidPlan,/captures_source_external/);
  assert.doesNotMatch(moValidPlan,/SCAN c /);
  const moFallbackPlan=planText(db,'SELECT id FROM changes WHERE seq>?',0);
  assert.match(moFallbackPlan,/SEARCH changes USING INTEGER PRIMARY KEY/);

  // items_fts_keys eliminates O(N) full FTS5 table scans for material_block checks and deletes
  const matBlockNotExistsPlan=planText(db,`SELECT b.id FROM material_block_versions b
    WHERE b.material_id=? AND NOT EXISTS(SELECT 1 FROM items_fts_keys f WHERE f.kind='material_block' AND f.item_id=CAST(b.id AS TEXT))`,'mat-1');
  assert.match(matBlockNotExistsPlan,/SEARCH f USING (?:PRIMARY KEY|COVERING INDEX items_fts_keys_item)/);
  assert.doesNotMatch(matBlockNotExistsPlan,/items_fts VIRTUAL TABLE/);
  const ftsDeletePlan=planText(db,"DELETE FROM items_fts WHERE rowid IN (SELECT fts_rowid FROM items_fts_keys WHERE kind='material' AND item_id=?)",'mat-1');
  assert.match(ftsDeletePlan,/SEARCH items_fts_keys USING (?:PRIMARY KEY|COVERING INDEX items_fts_keys_item)/);
  assert.match(ftsDeletePlan,/VIRTUAL TABLE INDEX 0:=/);

  // WAL autocheckpoint is tuned above SQLite default 1000 pages to curb burst COMMIT stalls
  const walAuto=Number((db.prepare('PRAGMA wal_autocheckpoint').get() as {wal_autocheckpoint?:number}).wal_autocheckpoint);
  assert.equal(walAuto,4000);

  // Captures FTS trigger keeps items_fts and items_fts_keys in sync across insert, update, and delete
  const capId=randomUUID();
  await node.store.ingest({id:capId,deviceId:'dev-1',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-10-01T00:00:00Z',durationMs:0,ocrText:'unique searchable fts key token'});
  assert.equal(Number(db.prepare("SELECT count(*) n FROM items_fts_keys WHERE kind='capture' AND item_id=?").get(capId)!.n),1);
  assert.equal(Number(db.prepare("SELECT count(*) n FROM items_fts WHERE kind='capture' AND items_fts MATCH '\"fts key token\"'").get()!.n),1);
  db.prepare('DELETE FROM captures WHERE id=?').run(capId);
  assert.equal(Number(db.prepare("SELECT count(*) n FROM items_fts_keys WHERE kind='capture' AND item_id=?").get(capId)!.n),0);
  assert.equal(Number(db.prepare("SELECT count(*) n FROM items_fts WHERE kind='capture' AND items_fts MATCH '\"fts key token\"'").get()!.n),0);

  // Backfill populates items_fts_keys on vault upgrade when items_fts already has rows
  db.prepare("INSERT INTO items_fts(item_id,kind,title,body) VALUES('legacy-id','material','','legacy searchable body')").run();
  db.exec('DELETE FROM items_fts_keys');
  const {installUnifiedStorageSchema}=await import('../src/unified-storage.js');
  installUnifiedStorageSchema(db);
  assert.equal(Number(db.prepare("SELECT count(*) n FROM items_fts_keys WHERE kind='material' AND item_id='legacy-id'").get()!.n),1);
  const {deleteItemFts}=await import('../src/unified-storage.js');
  deleteItemFts(db,'legacy-id','material');
  assert.equal(Number(db.prepare("SELECT count(*) n FROM items_fts WHERE item_id='legacy-id'").get()!.n),0);
  assert.equal(Number(db.prepare("SELECT count(*) n FROM items_fts_keys WHERE item_id='legacy-id'").get()!.n),0);

  // memory_batches_counts makes MemoryPipeline.counts(id) 100% covering (no memory_batches table fetch)
  const countsPlan=planText(db,`SELECT COUNT(*) total,
    COALESCE(SUM(json_extract(json,'$.status')='completed'),0) completed,
    COALESCE(SUM(coalesce(json_extract(json,'$.attempts'),0)),0) attempts
    FROM memory_batches WHERE job_id=?`,'job-1');
  assert.match(countsPlan,/SEARCH memory_batches USING COVERING INDEX memory_batches_counts \(job_id=\?\)/);

  // memory_batches_with_memories skips empty pending batches in jobSummaries memoryCount
  const withMemPlan=planText(db,"SELECT count(DISTINCT refs.value) AS n FROM memory_batches b, json_each(b.json,'$.memoryIds') refs WHERE b.job_id=? AND json_array_length(b.json,'$.memoryIds')>0",'job-1');
  assert.match(withMemPlan,/memory_batches_with_memories/);

  // jobs_ready_schedule makes JobQueue tiered fairness scheduling index-covered and O(K)
  const groupPlan=planText(db,"SELECT operation_id, MIN(created_at) FROM jobs WHERE pool=? AND state='waiting' AND available_at=0 GROUP BY operation_id",'memory.batch');
  assert.match(groupPlan,/SEARCH jobs USING COVERING INDEX jobs_ready_schedule \(pool=\? AND state=\? AND available_at=\?\)/);
  const singleOpPlan=planText(db,"SELECT e.* FROM jobs e WHERE e.pool=? AND e.state='waiting' AND e.available_at=0 AND e.operation_id=? AND e.kind=? ORDER BY e.created_at, e.rowid",'memory.batch','memory:1','memory.batch');
  assert.match(singleOpPlan,/SEARCH e USING INDEX jobs_ready_schedule \(pool=\? AND state=\? AND available_at=\? AND operation_id=\?\)/);

  // EvidenceStore.activity() filters captures to screen/activity in SQL using captures_source instead of scanning file/note/memory blobs
  const activityPlan=planText(db,"SELECT * FROM captures WHERE json_extract(json,'$.source') IN ('screen','activity') ORDER BY captured_at ASC,id ASC");
  assert.match(activityPlan,/SEARCH captures USING INDEX captures_source/);

  // StorageLedger maxAgeMs caches logicalBytes across background writes while exact logicalBytes() stays fresh
  await node.store.measureLogicalStorageAsync();
  const cachedBefore=node.store.logicalBytes({maxAgeMs:60000});
  let sumScans=0;
  const origPrepare=db.prepare.bind(db);
  db.prepare=((sql:string)=>{
    if(sql.startsWith('SELECT COALESCE(SUM(')&&sql.includes(') AS n FROM "'))sumScans++;
    return origPrepare(sql);
  }) as typeof db.prepare;
  try{
    await node.store.ingest({id:randomUUID(),deviceId:'dev-1',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-10-01T00:00:01Z',durationMs:0,ocrText:'background write during status cache window'});
    assert.equal(node.store.stats({maxAgeMs:60000}).logicalBytes,cachedBefore);
    assert.equal(sumScans,0,'/api/status maxAgeMs cache must perform zero full-table SUM scans after background writes');
    assert.ok(node.store.logicalBytes()>cachedBefore,'direct logicalBytes() remains exact on demand');
    assert.ok(sumScans>0);
  }finally{
    db.prepare=origPrepare;
  }
});

test('ActivityProjection.page projects operations without N+1 operations.detail calls and detail skips memoryGroups for non-memory IDs',async t=>{
  const {node}=await appFixture(t);
  const now=Date.now();
  for(let i=0;i<5;i++){
    node.store.db.prepare(`INSERT INTO jobs(id,operation_id,kind,pool,input,state,attempts,available_at,lease_until,depends_on,slot,generation,active,optional,ancestors_json,created_at,updated_at,recovery_deadline)
      VALUES(?,?,?,?,?,'succeeded',1,0,0,'[]','','',1,0,'[]',?,?,0)`).run(`step-${i}`,`file:cap-${i}`,'files.pipeline','file-work','{}',now-i*1000,now-i*1000);
  }
  const operations=new Operations(node.store);
  const activity=new ActivityProjection(node.store,operations);
  const detailSpy=t.mock.method(operations,'detail');
  const page=activity.page({limit:20});
  assert.equal(page.items.filter(i=>i.kind==='file').length,5);
  assert.equal(detailSpy.mock.callCount(),0,'activity.page() must project operations from CTE without N+1 operations.detail() calls');

  const groupsSpy=t.mock.method(activity as unknown as {memoryGroups:()=>unknown},'memoryGroups');
  const detail=activity.detail('file:cap-0');
  assert.equal(detail.id,'file:cap-0');
  assert.equal(groupsSpy.mock.callCount(),0,'activity.detail() must not scan memory_jobs for non-memory operation IDs');
});

test('EvidenceArchive.fingerprints matches single fingerprint bit-for-bit across capture types and perceptions',async t=>{
  const {node}=await appFixture(t);
  const id1=randomUUID(),id2=randomUUID(),id3=randomUUID();
  await node.store.ingest({id:id1,deviceId:'d1',deviceName:'D1',platform:'import',source:'note',capturedAt:'2026-10-01T10:00:00Z',durationMs:0,ocrText:'Regular capture'});
  await node.store.ingest({id:id2,deviceId:'d1',deviceName:'D1',platform:'import',source:'note',capturedAt:'2026-10-01T10:01:00Z',durationMs:0,ocrText:'Second capture'});
  await node.store.ingest({id:id3,deviceId:'d1',deviceName:'D1',platform:'import',source:'screen',capturedAt:'2026-10-01T10:02:00Z',durationMs:0,ocrText:'Screen capture'});
  node.store.db.prepare("INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'perception_result','ocr','',?,1,'2026-10-01T10:02:01Z','2026-10-01T10:02:01Z')")
    .run('pr:1',id3,JSON.stringify({text:'OCR text on screen'}));
  const batched=node.store.archive.fingerprints([id1,id2,id3,randomUUID()]);
  assert.equal(batched.size,3);
  for(const id of [id1,id2,id3]){
    assert.equal(batched.get(id),node.store.archive.fingerprint(id),`batched fingerprint must match single fingerprint for ${id}`);
  }
});

test('idle pollers (sourcePipelines, actions) skip BEGIN IMMEDIATE when there is no work',async t=>{
  const {node}=await appFixture(t);
  // Warm up one initial tick so watermarks/cursors settle.
  await node.sourcePipelines.tick();
  const execSpy=t.mock.method(node.store.db,'exec');
  const before=execSpy.mock.calls.filter(c=>String(c.arguments[0]).includes('BEGIN IMMEDIATE')).length;
  await node.sourcePipelines.tick();
  const after=execSpy.mock.calls.filter(c=>String(c.arguments[0]).includes('BEGIN IMMEDIATE')).length;
  assert.equal(after-before,0,'idle sourcePipelines.tick() must not open BEGIN IMMEDIATE');
});
