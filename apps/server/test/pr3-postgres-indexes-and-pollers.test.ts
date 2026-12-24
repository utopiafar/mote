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

import {createTestPgDatabase} from './helpers/pg-test-harness.js';
import {installPgEpoch8Schema} from '../src/pg-schema.js';
import {PgParams} from '../src/pg-evidence.js';
import {observeRowWrites} from './fixtures/pg-writer.js';

test('PR-3 hot reads seek native PostgreSQL indexes across unrelated history',async t=>{
  const {db,close}=await createTestPgDatabase();
  t.after(close);
  // Analyze actual skew, including live and retired data, without planner overrides.
  await db.exec(`
    CREATE TEMP TABLE sample AS SELECT n,'id-'||n id FROM generate_series(1,5000) n;
    INSERT INTO items(id,kind,source_id,external_id,device_id,fingerprint,observed_at,occurred_at,observation_key,
      capture_source,asset_hash,index_status,payload_json)
      SELECT id,'capture','s',id,'d',id,now(),now(),id,CASE WHEN n=1 THEN 'activity' ELSE 'file' END,
        CASE WHEN n=2 THEN id END,'ready','{"source":"file","provenance":{"mimeType":"image/png"}}' FROM sample;
    INSERT INTO changes(seq,id,operation) SELECT n,id,CASE WHEN n>4998 THEN 'delete' ELSE 'upsert' END FROM sample;
    INSERT INTO assistant_control_state(id,item_id,kind,metadata_json)
      SELECT id,id,'assistant_task_turn',jsonb_build_object('turn_id',id,'conversation_id','chat','draft_revision',n) FROM sample;
    INSERT INTO material_state(id,item_id,kind,content_text,metadata_json)
      SELECT id,id,'material_searchable',CASE WHEN n=1 THEN 'rare indexed original' ELSE 'padding' END,'{}' FROM sample;
    INSERT INTO material_state(id,item_id,kind,metadata_json) VALUES ('mh:m','m','material_head','{"kind":"mote.file"}');
    INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json)
      SELECT 'material_rev',CASE WHEN n=1 THEN 'm@1' ELSE id END,'capture','capture:'||id,'evidence','{"idx":0}' FROM sample;
    INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json)
      SELECT 'file',id,'item',id,'file_evidence','{}' FROM sample;
    INSERT INTO jobs(id,operation_id,kind,pool,input,state,ancestors_json)
      SELECT id,id,'memory.phase',CASE WHEN n<10 THEN 'memory.batch' ELSE 'past' END,
        jsonb_build_object('batchId',id),CASE WHEN n<10 THEN 'waiting' ELSE 'succeeded' END,
        CASE WHEN n=5 THEN '["id-1"]'::jsonb ELSE '[]'::jsonb END FROM sample;
    INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,current)
      SELECT id,id,'file_job',CASE WHEN n=1 THEN 'waiting' ELSE 'succeeded' END,
        CASE WHEN n=2 THEN 'waiting' ELSE 'succeeded' END,n<3 FROM sample;
    INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text) VALUES
      ('dirty','one','ctx_dirty','1',''),('source','two','source_pipeline_work','pending',''),
      ('index','three','material_index_request','1','pending');
    INSERT INTO item_outputs(id,item_id,kind,revision,current)
      SELECT id,id,'file_artifact','summary',n<3 FROM sample;
    INSERT INTO item_chunks(id,item_id,seq,content_text,embedding,metadata_json)
      SELECT id,id,0,'text',CASE WHEN n>1 THEN '[1,0]'::vector END,
        jsonb_build_object('embedding_model',CASE WHEN n=2 THEN 'old' ELSE 'm1' END) FROM sample;
    INSERT INTO memory_jobs(id,json) SELECT id,jsonb_build_object('originKey',id,'importJobId',id) FROM sample;
    INSERT INTO memory_batches(id,job_id,idx,json)
      SELECT id,id,0,jsonb_build_object('status','completed','attempts',1,'memoryIds',CASE WHEN n=2 THEN '["m"]'::jsonb ELSE '[]'::jsonb END) FROM sample;
    INSERT INTO memory_events(id,item_id,kind,revision,seq)
      SELECT id,id,CASE WHEN n=2 THEN 'ctx_artifact_event' ELSE 'memory_event' END,CASE WHEN n=3 THEN 'extraction' ELSE 'consolidation' END,n FROM sample;
    INSERT INTO assistant_change_log(seq,kind,identity,at) SELECT n,'capture',id,now() FROM sample;
    INSERT INTO assistant_cards(seq,id,cursor_key,kind,revision,current_version,state,accepted_task_id)
      SELECT n,id,id,'suggestion',1,'v1','open',id FROM sample;
    DROP TABLE sample;`);
  // Freeze visibility so a covering scan must report zero heap fetches.
  await db.exec('VACUUM (FULL, FREEZE) items,memory_batches,jobs,material_state');
  await db.exec('VACUUM (FREEZE, ANALYZE) items,memory_batches,jobs,material_state');
  await db.exec('ANALYZE');
  const missing:string[]=[];
  async function seek(name:string,sql:string,values:unknown[]=[],cover=false){
    const plan=(await db.all('EXPLAIN (ANALYZE, BUFFERS) '+sql,values)).map(r=>r['QUERY PLAN']).join('\n');
    if(!new RegExp('Index .*('+name+')\\b').test(plan)||(cover&&(!plan.includes('Index Only Scan')||!plan.includes('Heap Fetches: 0')))){
      missing.push(name);t.diagnostic(name+' '+plan);
    }
  }
  // SQLite affinity workarounds map to text primary keys and typed JSONB expressions.
  const params=new PgParams(),predicate=materialTypePredicate('image',params);
  await seek('items_pkey',"SELECT h.id FROM material_state h WHERE h.kind='material_head' AND h.current AND "+predicate,params.values);
  await seek('assistant_task_turn',"SELECT item_id FROM assistant_control_state WHERE kind='assistant_task_turn' AND metadata_json->>'turn_id'=$1 AND metadata_json->>'conversation_id'=$2 AND (metadata_json->>'draft_revision')::bigint=$3",['id-1','chat',1]);
  await seek('items_observation',"SELECT id FROM items WHERE observation_key='id-1' AND device_id='d' ORDER BY occurred_at,id");
  await seek('jobs_operation',"SELECT id FROM jobs WHERE operation_id='id-1'");
  for(const active of ['',' AND active'])
    await seek('jobs_ancestors',`SELECT id FROM jobs WHERE ancestors_json @> '["id-1"]'`+active);
  // File job lanes, current artifacts and embedding gaps are now scoped records.
  for(const clause of ["revision='waiting'","revision='succeeded' AND content_text='waiting'"])
    await seek('pipeline_work_active',"SELECT item_id FROM pipeline_work_queue WHERE kind='file_job' AND current AND "+clause+" AND coalesce(metadata_json->>'available_at','0')::bigint<=$1",[Date.now()]);
  await seek('outputs_artifact',"SELECT item_id FROM item_outputs WHERE kind='file_artifact' AND revision='summary' AND current");
  await seek('chunks_unembedded','SELECT id FROM item_chunks WHERE index_error IS NULL AND embedding IS NULL');
  await seek('chunks_model',"SELECT id FROM item_chunks WHERE index_error IS NULL AND embedding IS NOT NULL AND (embedding_model<'m1' OR embedding_model>'m1')");
  await seek('memory_jobs_origin',"SELECT id FROM memory_jobs WHERE origin_key='id-2'");
  await seek('memory_jobs_import',"SELECT id FROM memory_jobs WHERE import_job_id='id-1'");
  await seek('memory_jobs_created','SELECT id FROM memory_jobs ORDER BY created_at DESC,id DESC LIMIT 10');
  await seek('memory_artifact_stream',"SELECT seq,item_id FROM memory_events WHERE kind='ctx_artifact_event' AND seq>0 ORDER BY seq LIMIT 10");
  await seek('memory_events_stream',"SELECT seq,item_id FROM memory_events WHERE kind='memory_event' AND revision='extraction' AND seq>0 ORDER BY seq LIMIT 10");
  await seek('changes_operation',"SELECT coalesce(max(seq),0) FROM changes WHERE operation IN ('delete','supersede')");
  await seek('items_asset',"SELECT count(*) FROM items WHERE asset_hash IS NOT NULL");
  await seek('items_capture_source',"SELECT count(*) FROM items WHERE capture_source='activity' AND deleted_at IS NULL");
  await seek('items_index_status','SELECT index_status,count(*) FROM items GROUP BY index_status');
  await seek('assistant_change_identity',"SELECT 1 FROM assistant_change_log WHERE kind='capture' AND identity='id-1'");
  await seek('assistant_cards_accepted',"SELECT id FROM assistant_cards WHERE accepted_task_id='id-1'");
  await seek('jobs_batch_id',"SELECT id FROM jobs WHERE input->>'batchId'='id-1'");
  for(const condition of ["kind='ctx_dirty' AND content_text=''","kind='source_pipeline_work' AND revision IN ('pending','blocked','failed')","kind='material_index_request' AND current AND content_text IN ('pending','running')"])
    await seek('pipeline_work_active|pipeline_work_queue_kind','SELECT id FROM pipeline_work_queue WHERE '+condition+' LIMIT 4');
  // Organizer changes include file evidence under the matched parent.
  const changes=`SELECT c.id FROM items i JOIN changes c ON c.id=i.id
    WHERE i.fingerprint IS NOT NULL AND i.deleted_at IS NULL AND c.seq>0 AND i.source_id='s' AND i.external_id='id-2'
    UNION
    SELECT c.id FROM items i JOIN evidence_links l ON l.owner_type='file' AND l.owner_id=i.id AND l.target_type='item' AND l.role='file_evidence'
      JOIN changes c ON c.id=l.target_id
    WHERE i.fingerprint IS NOT NULL AND i.deleted_at IS NULL AND c.seq>0 AND i.source_id='s' AND i.external_id='id-2'`;
  const changePlan=(await db.all('EXPLAIN (ANALYZE, BUFFERS) '+changes)).map(r=>r['QUERY PLAN']).join('\n');
  assert.equal(changePlan.match(/Index .*items_source_ext/g)?.length,2,changePlan);
  assert.equal(changePlan.match(/Index .*changes_entity/g)?.length,2,changePlan);
  assert.doesNotMatch(changePlan,/Seq Scan on changes/);
  await seek('changes_pkey','SELECT id FROM changes WHERE seq>4990');
  // Material search uses keyed rows with a partial GIN index instead of an FTS rowid map.
  await seek('material_search_text',"SELECT id FROM material_state WHERE kind='material_searchable' AND current AND content_text ILIKE '%indexed original%'");
  await seek('material_state_pkey',"SELECT b.id FROM material_state b WHERE b.id='id-1' AND NOT EXISTS (SELECT 1 FROM material_state f WHERE f.kind='material_searchable' AND f.id=b.id)");
  await seek('material_state_pkey',"DELETE FROM material_state WHERE kind='material_searchable' AND id='id-1'");
  await seek('memory_batches_counts',"SELECT count(*),count(*) FILTER(WHERE status='completed'),sum(attempts) FROM memory_batches WHERE job_id='id-2'",[],true);
  await seek('memory_batches_with_memories',`SELECT count(DISTINCT refs.value) FROM memory_batches b,
    jsonb_array_elements_text(b.json->'memoryIds') refs WHERE b.job_id='id-2' AND jsonb_array_length(b.json->'memoryIds')>0`);
  await seek('jobs_ready_schedule',"SELECT operation_id,min(created_at) FROM jobs WHERE active AND state='waiting' AND pool='memory.batch' AND available_at=0 GROUP BY operation_id",[],true);
  await seek('jobs_ready_schedule',"SELECT * FROM jobs WHERE active AND state='waiting' AND pool='memory.batch' AND available_at=0 AND operation_id='id-2' AND kind='memory.phase' ORDER BY created_at,queue_seq");
  await seek('items_capture_source',"SELECT id FROM items WHERE deleted_at IS NULL AND capture_source IN ('screen','activity') ORDER BY occurred_at,id");
  assert.deepEqual(missing,[]);
});

test('WAL durability, native search maintenance, index rebuild and logical storage caching',async t=>{
  const {node}=await appFixture(t);
  const db=node.store.db;
  // WAL checkpoint policy belongs to the cluster. Require flushed commits.
  assert.deepEqual(await db.get("SELECT current_setting('fsync') fsync,current_setting('synchronous_commit') sync,pg_current_wal_lsn() IS NOT NULL wal"),{fsync:'on',sync:'on',wal:true});
  const id=randomUUID();
  await node.store.ingest({id,deviceId:'dev-1',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-10-01T00:00:00Z',durationMs:0,ocrText:'unique searchable fts key token'});
  const matches=async (text:string)=>(await db.all('SELECT id FROM items WHERE search_text ILIKE $1',['%'+text+'%'])).map(row=>row.id);
  assert.deepEqual(await matches('fts key token'),[id]);
  await db.run('UPDATE items SET search_text=$1 WHERE id=$2',['updated search token',id]);
  assert.deepEqual(await matches('fts key token'),[]);
  assert.deepEqual(await matches('updated search token'),[id]);
  await db.exec('DROP INDEX items_search');
  await installPgEpoch8Schema(db);
  assert.equal((await db.get("SELECT indisvalid FROM pg_index WHERE indexrelid='items_search'::regclass"))!.indisvalid,true);
  assert.deepEqual(await matches('updated search token'),[id]);
  assert.equal((await db.run('DELETE FROM items WHERE id=$1',[id])).changes,1);
  assert.deepEqual(await matches('updated search token'),[]);

  await node.store.measureLogicalStorageAsync();
  const cachedBefore=await node.store.logicalBytes({maxAgeMs:60000});
  const reads=t.mock.method(db,'all');
  const sumScans=()=>reads.mock.calls.filter(c=>c.arguments[0].includes('pg_column_size(t)')).length;
  await node.store.ingest({id:randomUUID(),deviceId:'dev-1',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-10-01T00:00:01Z',durationMs:0,ocrText:'background write during refresh'});
  assert.equal((await node.store.stats({maxAgeMs:60000})).logicalBytes,cachedBefore);
  assert.equal(sumScans(),0);
  assert.ok(await node.store.logicalBytes()>cachedBefore);
  assert.ok(sumScans()>0);
});

test('ActivityProjection.page projects operations without N+1 operations.detail calls and detail skips memoryGroups for non-memory IDs',async t=>{
  const {node}=await appFixture(t);
  const now=Date.now();
  for(let i=0;i<5;i++){
    await node.store.db.run(`INSERT INTO jobs(id,operation_id,kind,pool,input,state,attempts,available_at,lease_until,depends_on,slot,generation,active,optional,ancestors_json,created_at,updated_at,recovery_deadline)
      VALUES($1,$2,$3,$4,$5,'succeeded',1,0,0,'[]','','',true,false,'[]',$6,$7,0)`, [`step-${i}`,`file:cap-${i}`,'files.pipeline','file-work','{}',now-i*1000,now-i*1000]);
  }
  const operations=new Operations(node.store);
  const activity=new ActivityProjection(node.store,operations);
  const detailSpy=t.mock.method(operations,'detail');
  const page=await activity.page({limit:20});
  assert.equal(page.items.filter(i=>i.kind==='file').length,5);
  assert.equal(detailSpy.mock.callCount(),0,'activity.page() must project operations from CTE without N+1 operations.detail() calls');

  const groupsSpy=t.mock.method(activity as unknown as {memoryGroups:()=>unknown},'memoryGroups');
  const detail=await activity.detail('file:cap-0');
  assert.equal(detail.id,'file:cap-0');
  assert.equal(groupsSpy.mock.callCount(),0,'activity.detail() must not scan memory_jobs for non-memory operation IDs');
});

test('EvidenceArchive.fingerprints matches single fingerprint bit-for-bit across capture types and perceptions',async t=>{
  const {node}=await appFixture(t);
  const id1=randomUUID(),id2=randomUUID(),id3=randomUUID();
  await node.store.ingest({id:id1,deviceId:'d1',deviceName:'D1',platform:'import',source:'note',capturedAt:'2026-10-01T10:00:00Z',durationMs:0,ocrText:'Regular capture'});
  await node.store.ingest({id:id2,deviceId:'d1',deviceName:'D1',platform:'import',source:'note',capturedAt:'2026-10-01T10:01:00Z',durationMs:0,ocrText:'Second capture'});
  await node.store.ingest({id:id3,deviceId:'d1',deviceName:'D1',platform:'import',source:'screen',capturedAt:'2026-10-01T10:02:00Z',durationMs:0,ocrText:'Screen capture'});
  await node.store.db.run("INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'perception_result','ocr','',$3,true,'2026-10-01T10:02:01Z','2026-10-01T10:02:01Z')", ['pr:1',id3,JSON.stringify({text:'OCR text on screen'})]);
  const batched=await node.store.archive.fingerprints([id1,id2,id3,randomUUID()]);
  assert.equal(batched.size,3);
  for(const id of [id1,id2,id3]){
    assert.equal(batched.get(id),await node.store.archive.fingerprint(id),`batched fingerprint must match single fingerprint for ${id}`);
  }
});

test('idle source and action pollers leave all tables untouched',async t=>{
  const {node}=await appFixture(t);
  await node.sourcePipelines.tick();await node.actions.tick();
  const wrote=await observeRowWrites(node.store);
  await node.sourcePipelines.tick();await node.actions.tick();
  assert.equal(await wrote(),false);
});
