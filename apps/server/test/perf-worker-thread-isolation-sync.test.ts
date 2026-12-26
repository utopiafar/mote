import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PgDatabase} from '../src/pg-database.js';
import {testDatabaseUrl,createTestPgDatabase} from './helpers/pg-test-harness.js';
import {observeRowWrites} from './fixtures/pg-writer.js';
import test,{type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {FeedPage} from '@mote/shared';
import {TaskRecords} from '../src/task-records.js';
import {buildApp} from '../src/app.js';
import {AssistantFollowupStorage} from '../src/assistant-followup-storage.js';
import {MaintenanceWorker} from '../src/maintenance.js';
import {bumpProjectionRevision,FOLLOWUP_REVISION} from '../src/projection-revisions.js';

const token='generated-isolation-owner',headers={authorization:'Bearer '+token};
const all={kind:'all'} as const;
const feed='/api/assistant-cards?'+new URLSearchParams({scope:JSON.stringify(all),limit:'20',tz:'UTC'});
const nav='/api/nav-state';

async function fixture(t:TestContext){
  const directory=mkdtempSync(join(tmpdir(),'mote-worker-sync-'));
  const node=await buildApp({
    path:join(directory,'mote.yaml'),privateCredential:{token,tokenPath:'fixture'},
    initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},
      server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},
      models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},
        embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'}}},
  {backgroundWorker:false,deferBackgroundStart:true,agent:{configured:false,query:async()=>{throw Error('Unexpected model call');},close:async()=>{}}});
  t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  await node.app.ready();
  const get=(url:string,etag?:string)=>node.app.inject({url,headers:etag?{...headers,'if-none-match':etag}:headers});
  const publish=(id:string,original?:string)=>node.featureServices.assistantCards.publish({
    id,kind:'suggestion',matterId:null,state:'open',version:'v1',title:'Generated review',body:'Generated card body',
    evidence:original?[{id:original,quote:'Generated original',offset:0}]:[],
    evidenceDependencies:{version:1,complete:true,ids:original?[original]:[]},
  },undefined,all,()=>{});
  return {...node,get,publish,directory};
}

async function seed(db:PgDatabase,n:number){
  await db.transaction(async tx=>{
    await tx.run(`CREATE TEMP TABLE generated_rows ON COMMIT DROP AS
      SELECT i,gen_random_uuid()::text id,gen_random_uuid()::text capture,gen_random_uuid()::text material,
        gen_random_uuid()::text job,CASE WHEN i%4=0 THEN now()-interval '15 seconds' ELSE '2020-01-01 UTC' END AS at
      FROM generate_series(1,$1::int) AS s(i)`,[n]);
    await tx.exec(`
      INSERT INTO items(id,kind,modality,source_id,source_kind,device_id,device_name,platform,
        external_id,revision,fingerprint,title,body_text,content_text,observed_at,occurred_at,context_at,context_end,time_basis,
        event_time_basis,payload_json,index_status,privacy_excluded,created_at,updated_at)
      SELECT capture,'capture','document','generated-source','note','fixture','Fixture','macos',capture,'1',capture,
        'Generated','Generated','Generated',now(),now(),now(),now(),'observed','observed',
        jsonb_build_object('id',capture,'deviceId','fixture','platform','macos','source','note','capturedAt',now(),'ocrText','Generated'),
        'indexed',false,now(),now() FROM generated_rows;
      INSERT INTO assistant_cards(seq,id,cursor_key,kind,revision,current_version,state,created_at,updated_at)
      SELECT i,id,repeat('a',64),'activity',1,'v1','open',at,at FROM generated_rows;
      INSERT INTO assistant_card_versions(seq,card_id,version,request_hash,state,private_json,created_at)
      SELECT i,id,'v1',id,'open',jsonb_build_object('title','Generated '||i,'body','Generated history','evidence','[]'::jsonb,
        'track','main','category','Review'),at FROM generated_rows;
      UPDATE change_sequences SET value=(SELECT max(i) FROM generated_rows) WHERE name IN ('assistant_cards','assistant_card_versions');
      INSERT INTO task_records(id,kind,state,operation_id,revision,request_id,request_hash)
      SELECT job,'assistant.change','blocked',job,1,job,job FROM generated_rows;
      INSERT INTO material_state(id,item_id,kind,revision,content_text,metadata_json)
      SELECT 'mh:'||material,material,'material_head','1','generated-source',
        jsonb_build_object('sequence',1,'min_visible_sequence',1,'last_at',now()) FROM generated_rows;
      INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json)
      SELECT 'aw:'||job,job,'assistant_change_work','','generated-source',
        jsonb_build_object('task_id',job,'capture_id',capture,'material_id',material) FROM generated_rows;`);
    await bumpProjectionRevision(db,'assistant',FOLLOWUP_REVISION);
  });
}

// Pool sessions replace WAL read workers. Count the actual projection reads,
// allowing cheap revision checks, and detect writes by any backend.
test('PostgreSQL isolates assistant, follow-up, nav and status, shortcuts unchanged polls and fences owner mutations',async t=>{
  const {app,store,get,publish,featureServices,modelAuthorization}=await fixture(t);
  const db=store.db;
  await seed(db,2400);
  const calls=t.mock.method(db,'query');
  const writes=await observeRowWrites(store);
  const cold=await get(feed);
  assert.equal(cold.statusCode,200,cold.body);
  const page=cold.json<FeedPage>();
  assert.equal(page.items.length,20);
  assert.equal(page.followupStatus?.blockedCount,2400);
  assert.deepEqual(page.categories,[{name:'Review',count:600}]);
  const badges=await get(nav);
  assert.equal(badges.statusCode,200,badges.body);
  assert.equal(badges.json().revisions.cards,'2400:2400');
  const status=await get('/api/status');
  assert.equal(status.statusCode,200,status.body);
  assert.equal(status.json().storage.captures,2400);
  const storage=await get('/api/storage-statistics?refresh=1');
  assert.equal(storage.statusCode,200,storage.body);
  assert.equal(storage.json().logical.bytes,(await store.storageBreakdown()).bytes);
  const projections=['FROM assistant_cards c JOIN assistant_card_versions','SELECT DISTINCT ON(t.id)','AS cards,'];
  const statements=()=>calls.mock.calls.map(c=>String(c.arguments[0]));
  for(const query of projections)assert.ok(statements().some(sql=>sql.includes(query)),query);
  calls.mock.resetCalls();
  const latencies:number[]=[];
  for(let n=0;n<12;n++)for(const [url,etag] of [[feed,cold.headers.etag],[nav,badges.headers.etag]] as const){
    const start=performance.now(),res=await get(url,String(etag));
    latencies.push(performance.now()-start);
    assert.equal(res.statusCode,304,res.body);
    assert.equal(res.body,'');
  }
  for(const query of projections)assert.ok(!statements().some(sql=>sql.includes(query)),query);
  assert.equal(await writes(),false);
  assert.equal((await app.inject({url:feed,headers:{'if-none-match':String(cold.headers.etag)}})).statusCode,401);
  const original=randomUUID();
  await store.ingest({id:original,deviceId:'generated',deviceName:'Fixture',platform:'import',source:'note',ocrText:'Generated original',durationMs:0,capturedAt:new Date().toISOString()});
  const card=await publish(randomUUID(),original);
  const added=await get(feed,String(cold.headers.etag)),addedNav=await get(nav,String(badges.headers.etag));
  assert.equal(added.statusCode,200,added.body);
  assert.ok(added.json<FeedPage>().items.some(item=>item.id===card.id));
  assert.equal(addedNav.statusCode,200);
  assert.equal(addedNav.json().badges.ideas,1);
  await featureServices.assistantCards.feedback(card.id,{expectedRevision:card.revision,action:'ignore'},all);
  const dismissed=await get(feed,String(added.headers.etag)),dismissedNav=await get(nav,String(addedNav.headers.etag));
  assert.equal(dismissed.statusCode,200);
  assert.equal(dismissedNav.statusCode,200);
  assert.equal(dismissedNav.json().badges.ideas,0);
  // TaskRecords owns the transactional revision bump that the WAL trigger used to provide.
  const task=await db.get("SELECT id FROM task_records WHERE kind='assistant.change' LIMIT 1");
  await new TaskRecords(store).saveResult(task!.id,1,{cardIds:[],commitmentIds:[]},{version:1,complete:true,ids:[]},()=>{});
  const changed=await get(feed,String(dismissed.headers.etag));
  assert.equal(changed.statusCode,200);
  assert.equal(changed.json<FeedPage>().followupStatus?.blockedCount,2399);
  await store.delete(original);
  const deleted=await get(feed,String(changed.headers.etag));
  assert.equal(deleted.statusCode,200);
  assert.ok(!deleted.json<FeedPage>().items.some(item=>item.id===card.id));
  assert.equal((await get(nav,String(dismissedNav.headers.etag))).statusCode,200);
  const exclude=async(ids:string[])=>modelAuthorization.command({action:'exclude',operationId:randomUUID(),
    revision:(await modelAuthorization.view()).revision,excludedSourceIds:ids});
  await exclude(['generated-source']);
  const excluded=await get(feed,String(deleted.headers.etag));
  assert.equal(excluded.statusCode,200);
  assert.equal(excluded.json<FeedPage>().followupStatus,undefined);
  await exclude([]);
  const restored=await get(feed,String(excluded.headers.etag));
  assert.equal(restored.statusCode,200);
  assert.equal(restored.json<FeedPage>().followupStatus?.blockedCount,2399);
  assert.equal(db.inTransaction,false);
  assert.deepEqual(await db.all("SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND state LIKE 'idle in transaction%'"),[]);

  // Execute ten million products in the server process and require parallel
  // HTTP delivery on a different backend while that statement is running.
  const slow=db.get(`SELECT pg_backend_pid() pid,sum(x::numeric*y) AS total FROM generate_series(1,10000) x
    CROSS JOIN generate_series(1,1000) y`);
  const started=performance.now(),health:number[]=[];
  let last=started,maxLag=0;
  const timer=setInterval(()=>{const now=performance.now();maxLag=Math.max(maxLag,now-last-10);last=now;},10);
  try{
    await delay(15);
    await bumpProjectionRevision(db,'assistant');
    const reads=Promise.all([get(feed),get(nav)]);
    for(let i=0;i<20;i++){
      const start=performance.now();
      assert.equal((await get('/api/health')).statusCode,200);
      health.push(performance.now()-start);
      await delay(5);
    }
    for(const response of await reads)assert.equal(response.statusCode,200,response.body);
    const elapsed=performance.now()-started;
    const concurrent=await db.get(`SELECT pg_backend_pid() foreground,pid background FROM pg_stat_activity
      WHERE datname=current_database() AND state='active' AND pid<>pg_backend_pid() AND query LIKE '%sum(x::numeric*y)%'`);
    assert.ok(concurrent,'interactive requests completed before the slow scan');
    const background=await slow;
    assert.equal(background!.pid,concurrent.background);
    assert.notEqual(background!.pid,concurrent.foreground);
    assert.equal(Number(background!.total),50005000*500500);
    const metrics={rowsPerTable:2400,...concurrent,
      conditionalRequests:latencies.length,conditionalMaxMs:Math.max(...latencies),healthMaxMs:Math.max(...health),
      interactiveAndHealthMs:elapsed,backgroundMs:performance.now()-started,maxLagMs:maxLag};
    t.diagnostic(JSON.stringify(metrics));
    assert.ok(elapsed<500&&maxLag<100&&Math.max(...health)<100,JSON.stringify(metrics));
  }finally{clearInterval(timer);await slow;}
});

test('expiry of a snoozed suggestion invalidates the badge without a database write',async t=>{
  const {publish,get,featureServices,store}=await fixture(t);
  const card=await publish(randomUUID());
  let now=Date.now();
  const expires=now+60000;
  t.mock.method(Date,'now',()=>now);
  await featureServices.assistantCards.feedback(card.id,{action:'later',until:new Date(expires).toISOString(),expectedRevision:card.revision},all);
  const hidden=await get(nav);
  assert.equal(hidden.json().badges.ideas,0);
  assert.equal(hidden.json().nextRefreshAt,expires);
  const read=t.mock.method(store.db,'get');
  const aggregates=()=>read.mock.calls.filter(c=>String(c.arguments[0]).includes('AS cards,')).length;
  const writes=await observeRowWrites(store);
  now=expires-1;
  assert.equal((await get(nav,String(hidden.headers.etag))).statusCode,304);
  assert.equal(aggregates(),0);
  now=expires;
  const due=await get(nav,String(hidden.headers.etag));
  assert.equal(due.statusCode,200);
  assert.equal(due.json().badges.ideas,1);
  assert.equal(due.json().nextRefreshAt,undefined);
  assert.equal(aggregates(),1);
  assert.equal(await writes(),false);
});

test('a deletion committed between read completion and HTTP delivery discards the candidate snapshot',async t=>{
  const {store,featureServices,publish,get}=await fixture(t);
  const id=randomUUID();
  await store.ingest({id,deviceId:'fixture',deviceName:'Fixture',platform:'import',source:'note',
    capturedAt:new Date().toISOString(),durationMs:0,ocrText:'Generated original'});
  const card=await publish(randomUUID(),id);
  const cards=featureServices.assistantCards,read=cards.feed.bind(cards);
  let completed=0;
  t.mock.method(cards,'feed',async (...args:Parameters<typeof read>)=>{
    const result=await read(...args);
    if(++completed===1){
      assert.ok(JSON.stringify(result).includes(card.id));
      await store.delete(id);
    }
    return result;
  });
  const fresh=await get(feed);
  assert.equal(fresh.statusCode,200,fresh.body);
  assert.equal(completed,2);
  assert.ok(!fresh.body.includes(card.id));
  assert.equal((await get(feed,String(fresh.headers.etag))).statusCode,304);
  t.mock.method(store.db,'get',async()=>{throw Error('generated database read unavailable');});
  const miss=await get(nav);
  assert.ok(miss.statusCode>=500,'an unavailable backend must fail closed');
});

test('maintenance skips a clean vault and rechecks session-scoped asset pins before reclaiming a positive hint',async t=>{
  const {store}=await fixture(t);
  await store.ingest({id:randomUUID(),deviceId:'fixture',deviceName:'Fixture',platform:'import',source:'note',
    capturedAt:new Date().toISOString(),durationMs:0,ocrText:'Generated note for maintenance'});
  const sweep=t.mock.method(store.assets,'sweep');
  const cycle=async()=>{
    const maintenance=new MaintenanceWorker(store);
    const until=performance.now()+5000;
    try{
      while(maintenance.snapshot().status==='starting'&&performance.now()<until)await delay(10);
      assert.equal(maintenance.snapshot().status,'ready');
    }finally{await maintenance.close();}
  };
  await cycle();
  assert.equal(sweep.mock.callCount(),0);
  const asset=await store.assets.put(Buffer.from('Generated pinned asset'));
  const stream=store.assets.bytes(asset.hash);
  assert.equal((await stream.next()).done,false);
  await asset.release();
  const exists=async()=>Boolean(await store.db.get('SELECT 1 FROM assets WHERE hash=$1',[asset.hash]));
  try{
    await cycle();
    assert.equal(sweep.mock.callCount(),1);
    assert.ok(await exists());
  }finally{await stream.return(undefined);}
  await cycle();
  assert.equal(sweep.mock.callCount(),2);
  assert.equal(await exists(),false);
});

test('native read paths use bounded PostgreSQL queries and an empty vault reports no follow-ups',async t=>{
  const {store,publish,get}=await fixture(t);
  const db=store.db;
  await seed(db,4000);
  await db.exec(`UPDATE assistant_cards SET state='stale';
    UPDATE task_records SET state='succeeded' WHERE id<>(SELECT min(id) FROM task_records);
    ANALYZE assistant_cards; ANALYZE assistant_card_versions; ANALYZE task_records;
    ANALYZE pipeline_work_queue; ANALYZE material_state; ANALYZE items;`);
  const card=await publish(randomUUID());
  await db.exec('ANALYZE assistant_cards');
  const prepared=t.mock.method(store.db,'all');
  const res=await get(feed);
  assert.equal(res.json<FeedPage>().items[0]?.id,card.id);
  assert.equal((await get(feed,String(res.headers.etag))).statusCode,304);
  assert.equal((await get(nav)).json().badges.ideas,1);
  const plan=async(match:string,limit?:number)=>{
    const call=prepared.mock.calls.find(c=>String(c.arguments[0]).includes(match));
    assert.ok(call,match);
    const [sql,values]=call.arguments;
    if(limit)assert.ok(sql.includes('LIMIT '+limit),sql);
    return (await db.all('EXPLAIN (ANALYZE, BUFFERS) '+sql,values)).map(row=>row['QUERY PLAN']).join('\n');
  };
  const cards=await plan('AS version_seq',64);
  assert.match(cards,/assistant_cards_feed/);
  assert.match(cards,/assistant_card_versions_card_id_version_key|assistant_versions_history/);
  assert.match(await plan('ORDER BY c.id LIMIT 100',100),/assistant_cards_feed/);
  assert.match(await plan("SELECT id FROM task_records WHERE kind='assistant.change'",256),/tasks_active_changes/);
  const followup=await plan('SELECT DISTINCT ON(t.id)');
  assert.match(followup,/pipeline_work_queue_item/);
  assert.match(followup,/Index Cond: .*item_id = .*kind = .*current/);
  const empty=await createTestPgDatabase();
  t.after(empty.close);
  assert.deepEqual(await new AssistantFollowupStorage(empty).status({autoOn:true,excludedSourceIds:[],maxAgeMs:1000}),
    {pendingCount:0,blockedCount:0,canRetry:false});
});

test('a saturated single-session pool bounds waits, honors cancellation and drains on shutdown',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-pool-pressure-'));
  const db=new PgDatabase({connectionString:await testDatabaseUrl(directory),max:1,connectionTimeoutMillis:500});
  const acquired=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const first=db.transaction(async tx=>{acquired.resolve();await release.promise;return tx.get('SELECT 1 AS n');});
  t.after(async()=>{release.resolve();await db.close();rmSync(directory,{recursive:true,force:true});});
  await acquired.promise;
  const abort=new AbortController();
  await assert.rejects(db.get('SELECT 1'),/timeout/i);
  const queued=db.cancellableGet('SELECT 1/0',[],abort.signal);
  abort.abort();
  release.resolve();
  await assert.rejects(queued,{name:'AbortError'});
  assert.equal((await first)?.n,1);
  await db.close();
  await assert.rejects(db.get('SELECT 1'),/pool.*end|closed/i);
});
