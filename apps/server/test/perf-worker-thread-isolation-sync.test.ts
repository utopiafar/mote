import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test,{type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {FeedPage} from '@mote/shared';
import {buildApp} from '../src/app.js';
import {readFollowupStatus} from '../src/assistant-followup-status.js';
import {BackgroundWorkerRunner} from '../src/background-worker-runner.js';
import {resolveDiskSqlitePath} from '../src/background-worker-protocol.js';
import {MaintenanceWorker} from '../src/maintenance.js';
import {openReadLanes} from '../src/read-lanes.js';
import {bumpProjectionRevision,FOLLOWUP_REVISION} from '../src/projection-revisions.js';

const token='generated-isolation-owner',headers={authorization:'Bearer '+token};
const all={kind:'all'} as const;
const feed='/api/assistant-cards?'+new URLSearchParams({scope:JSON.stringify(all),limit:'20',tz:'UTC'});
const nav='/api/nav-state';

async function fixture(t:TestContext,enabled=true){
  const saved=process.env.MOTE_BG_WORKER;
  process.env.MOTE_BG_WORKER=enabled?'1':'0';
  const directory=mkdtempSync(join(tmpdir(),'mote-worker-sync-'));
  t.after(()=>{
    if(saved===undefined)delete process.env.MOTE_BG_WORKER;else process.env.MOTE_BG_WORKER=saved;
    rmSync(directory,{recursive:true,force:true});
  });
  const node=await buildApp({
    path:join(directory,'mote.yaml'),privateCredential:{token,tokenPath:'fixture'},
    initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},
      server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},
      models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},
        embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'}}},
  {backgroundWorker:false,deferBackgroundStart:true,agent:{configured:false,query:async()=>{throw Error('Unexpected model call');},close:async()=>{}}});
  t.after(async()=>{await node.app.close();});
  await node.app.ready();
  const get=(url:string,etag?:string)=>node.app.inject({url,headers:etag?{...headers,'if-none-match':etag}:headers});
  const publish=(id:string,original?:string)=>node.featureServices.assistantCards.publish({
    id,kind:'suggestion',matterId:null,state:'open',version:'v1',title:'Generated review',body:'Generated card body',
    evidence:original?[{id:original,quote:'Generated original',offset:0}]:[],
    evidenceDependencies:{version:1,complete:true,ids:original?[original]:[]},
  },undefined,all,()=>{});
  return {...node,get,publish,directory};
}

function seed(db:DatabaseSync,n:number){
  const now=new Date().toISOString(),recent=new Date(Date.now()-15_000).toISOString();
  const card=db.prepare(`INSERT INTO assistant_cards(id,cursor_key,kind,revision,current_version,state,created_at,updated_at)
    VALUES(?,?,'activity',1,'v1','open',?,?)`);
  const version=db.prepare(`INSERT INTO assistant_card_versions(card_id,version,request_hash,state,private_json,created_at)
    VALUES(?,'v1',?,'open',?,?)`);
  const task=db.prepare(`INSERT INTO task_records(id,kind,state,operation_id,revision,request_id,request_hash,created_at,updated_at)
    VALUES(?,'assistant.change','blocked',?,1,?,?,?,?)`);
  const head=db.prepare(`INSERT INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
    VALUES(?,?,'material_head','1','generated-source',?,1,?,?)`);
  const work=db.prepare(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
    VALUES(?,?,'assistant_change_work','','generated-source',?,1,?,?)`);
  const item=db.prepare(`INSERT INTO items(id,kind,modality,source_id,source_kind,device_id,device_name,platform,
    external_id,revision,fingerprint,title,body_text,content_text,observed_at,occurred_at,context_at,context_end,time_basis,
    event_time_basis,payload_json,index_status,privacy_excluded,created_at,updated_at)
    VALUES(?,'capture','document','generated-source','note','fixture','Fixture','macos',?,'1',?,'Generated','Generated','Generated',
    ?,?,?,?,'observed','observed',?,'indexed',0,?,?)`);
  db.exec('BEGIN IMMEDIATE');
  try{
    for(let i=0;i<n;i++){
      const id=randomUUID(),capture=randomUUID(),material=randomUUID(),job=randomUUID();
      const at=i%4===0?recent:'2020-01-01T00:00:00.000Z';
      item.run(capture,capture,capture,now,now,now,now,JSON.stringify({id:capture,deviceId:'fixture',platform:'macos',source:'note',capturedAt:now,ocrText:'Generated'}),now,now);
      card.run(id,'a'.repeat(64),at,at);
      version.run(id,id,JSON.stringify({title:'Generated '+i,body:'Generated history',evidence:[],track:'main',category:'Review'}),at);
      task.run(job,job,job,job,now,now);
      head.run('mh:'+material,material,JSON.stringify({sequence:1,min_visible_sequence:1,last_at:now}),now,now);
      work.run('aw:'+job,job,JSON.stringify({task_id:job,capture_id:capture,material_id:material}),now,now);
    }
    bumpProjectionRevision(db,'assistant',FOLLOWUP_REVISION);
    db.exec('COMMIT');
  }catch(error){db.exec('ROLLBACK');throw error;}
}

test('disk WAL isolates assistant, follow-up, nav and status, shortcuts unchanged polls and fences owner mutations',async t=>{
  const {app,store,interactiveWorker,backgroundWorker,get,publish,featureServices,modelAuthorization}=await fixture(t);
  assert.ok(interactiveWorker&&backgroundWorker);
  const db=store.db,dbPath=resolveDiskSqlitePath(db)!;
  seed(db,2400);
  const rpc=t.mock.method(interactiveWorker,'run');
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
  assert.equal(storage.json().logical.bytes,store.storageBreakdown().bytes);
  const threads=new Set<number>();
  for(const type of ['assistant.feed','assistant.followupStatus','nav.read','storage.summary','storage.statistics','storage.breakdown']){
    const call=rpc.mock.calls.find(c=>c.arguments[0].type===type);
    assert.ok(call,type);
    const result=await call.result!;
    assert.ok(result.threadId>0);
    threads.add(result.threadId);
  }
  assert.equal(threads.size,1);
  const interactive=await interactiveWorker.healthCheck();
  assert.equal(interactive.journalMode,'wal');
  assert.equal(interactive.queryOnly,true);
  assert.ok(threads.has(interactive.threadId));
  const calls=rpc.mock.callCount(),latencies:number[]=[];
  for(let n=0;n<12;n++)for(const [url,etag] of [[feed,cold.headers.etag],[nav,badges.headers.etag]] as const){
    const start=performance.now(),res=await get(url,String(etag));
    latencies.push(performance.now()-start);
    assert.equal(res.statusCode,304,res.body);
    assert.equal(res.body,'');
  }
  assert.equal(rpc.mock.callCount(),calls,'conditional hits did not submit even a status or badge RPC');
  assert.equal((await app.inject({url:feed,headers:{'if-none-match':String(cold.headers.etag)}})).statusCode,401);
  const original=randomUUID();
  await store.ingest({id:original,deviceId:'generated',deviceName:'Fixture',platform:'import',source:'note',ocrText:'Generated original',durationMs:0,capturedAt:new Date().toISOString()});
  const card=publish(randomUUID(),original);
  const added=await get(feed,String(cold.headers.etag)),addedNav=await get(nav,String(badges.headers.etag));
  assert.equal(added.statusCode,200,added.body);
  assert.ok(added.json<FeedPage>().items.some(item=>item.id===card.id));
  assert.equal(addedNav.statusCode,200);
  assert.equal(addedNav.json().badges.ideas,1);
  featureServices.assistantCards.feedback(card.id,{expectedRevision:card.revision,action:'ignore'},all);
  const dismissed=await get(feed,String(added.headers.etag)),dismissedNav=await get(nav,String(addedNav.headers.etag));
  assert.equal(dismissed.statusCode,200);
  assert.equal(dismissedNav.statusCode,200);
  assert.equal(dismissedNav.json().badges.ideas,0);
  db.prepare("UPDATE task_records SET state='succeeded' WHERE id=(SELECT id FROM task_records WHERE kind='assistant.change' LIMIT 1)").run();
  const changed=await get(feed,String(dismissed.headers.etag));
  assert.equal(changed.statusCode,200);
  assert.equal(changed.json<FeedPage>().followupStatus?.blockedCount,2399);
  store.delete(original);
  const deleted=await get(feed,String(changed.headers.etag));
  assert.equal(deleted.statusCode,200);
  assert.ok(!deleted.json<FeedPage>().items.some(item=>item.id===card.id));
  assert.equal((await get(nav,String(dismissedNav.headers.etag))).statusCode,200);
  const exclude=(ids:string[])=>modelAuthorization.command({action:'exclude',operationId:randomUUID(),
    revision:modelAuthorization.view().revision,excludedSourceIds:ids});
  exclude(['generated-source']);
  const excluded=await get(feed,String(deleted.headers.etag));
  assert.equal(excluded.statusCode,200);
  assert.equal(excluded.json<FeedPage>().followupStatus,undefined);
  exclude([]);
  const restored=await get(feed,String(excluded.headers.etag));
  assert.equal(restored.statusCode,200);
  assert.equal(restored.json<FeedPage>().followupStatus?.blockedCount,2399);
  assert.equal(db.isTransaction,false);
  assert.equal(db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get()!.busy,0);

  // A single expensive real SQLite statement occupies the only background
  // slot. Force a fresh interactive miss and measure loop delay concurrently.
  await backgroundWorker.healthCheck();
  const slow=backgroundWorker.run({type:'vector.scan',dbPath,limit:1,vector:[1,0],queries:[{
    sql:`WITH RECURSIVE series(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM series WHERE x<10000000)
      SELECT CAST(sum(x) AS TEXT) AS id,'[1,0]' AS embedding FROM series`,values:[],
  }]});
  const started=performance.now(),health:number[]=[];
  let last=started,maxLag=0;
  const timer=setInterval(()=>{const now=performance.now();maxLag=Math.max(maxLag,now-last-10);last=now;},10);
  try{
    await delay(15);
    bumpProjectionRevision(db,'assistant');
    const reads=Promise.all([get(feed),get(nav)]);
    for(let i=0;i<20;i++){
      const start=performance.now();
      assert.equal((await get('/api/health')).statusCode,200);
      health.push(performance.now()-start);
      await delay(5);
    }
    for(const response of await reads)assert.equal(response.statusCode,200,response.body);
    const elapsed=performance.now()-started;
    assert.equal(backgroundWorker.stats().inFlight,1,'interactive requests completed before the slow scan');
    const background=await slow;
    assert.ok(background.threadId>0&&background.threadId!==interactive.threadId);
    const metrics={rowsPerTable:2400,interactiveThread:interactive.threadId,backgroundThread:background.threadId,
      conditionalRequests:latencies.length,conditionalMaxMs:Math.max(...latencies),healthMaxMs:Math.max(...health),
      interactiveAndHealthMs:elapsed,backgroundMs:performance.now()-started,maxLagMs:maxLag};
    t.diagnostic(JSON.stringify(metrics));
    assert.ok(elapsed<500&&maxLag<100&&Math.max(...health)<100,JSON.stringify(metrics));
  }finally{clearInterval(timer);await slow;}
});

test('expiry of a snoozed suggestion invalidates the badge without a database write',async t=>{
  const {publish,get,featureServices,interactiveWorker}=await fixture(t);
  assert.ok(interactiveWorker);
  const card=publish(randomUUID());
  let now=Date.now();
  const expires=now+60000;
  t.mock.method(Date,'now',()=>now);
  featureServices.assistantCards.feedback(card.id,{action:'later',until:new Date(expires).toISOString(),expectedRevision:card.revision},all);
  const hidden=await get(nav);
  assert.equal(hidden.json().badges.ideas,0);
  assert.equal(hidden.json().nextRefreshAt,expires);
  const rpc=t.mock.method(interactiveWorker,'run');
  now=expires-1;
  assert.equal((await get(nav,String(hidden.headers.etag))).statusCode,304);
  assert.equal(rpc.mock.callCount(),0);
  now=expires;
  const due=await get(nav,String(hidden.headers.etag));
  assert.equal(due.statusCode,200);
  assert.equal(due.json().badges.ideas,1);
  assert.equal(due.json().nextRefreshAt,undefined);
  assert.equal(rpc.mock.calls.filter(call=>call.arguments[0].type==='nav.read').length,1);
});

test('a deletion committed between worker completion and HTTP delivery discards the candidate snapshot',async t=>{
  const {store,interactiveWorker,publish,get}=await fixture(t);
  assert.ok(interactiveWorker);
  const id=randomUUID();
  await store.ingest({id,deviceId:'fixture',deviceName:'Fixture',platform:'import',source:'note',
    capturedAt:new Date().toISOString(),durationMs:0,ocrText:'Generated original'});
  const card=publish(randomUUID(),id);
  const run=interactiveWorker.run.bind(interactiveWorker);
  let completed=0;
  t.mock.method(interactiveWorker,'run',async (...args:Parameters<typeof run>)=>{
    const result=await run(...args);
    if(args[0].type==='assistant.feed'&&++completed===1){
      assert.ok('snapshot' in result&&result.snapshot.body.includes(card.id));
      store.delete(id);
    }
    return result;
  });
  const fresh=await get(feed);
  assert.equal(fresh.statusCode,200,fresh.body);
  assert.equal(completed,2);
  assert.ok(!fresh.body.includes(card.id));
  assert.equal((await get(feed,String(fresh.headers.etag))).statusCode,304);
  await interactiveWorker.close();
  const miss=await get(nav);
  assert.ok(miss.statusCode>=500,'unavailable worker must not trigger a synchronous disk read');
});

test('maintenance skips a clean vault and rechecks process-local asset pins before reclaiming a positive hint',async t=>{
  const {store,backgroundWorker}=await fixture(t);
  assert.ok(backgroundWorker);
  await store.ingest({id:randomUUID(),deviceId:'fixture',deviceName:'Fixture',platform:'import',source:'note',
    capturedAt:new Date().toISOString(),durationMs:0,ocrText:'Generated note for maintenance'});
  const sweep=t.mock.method(store,'sweep'),rpc=t.mock.method(backgroundWorker,'run');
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
  const discovery=rpc.mock.calls.find(c=>c.arguments[0].type==='maintenance.discover');
  assert.ok(discovery&&(await discovery.result!).threadId>0);
  const health=await backgroundWorker.healthCheck();
  assert.equal(health.queryOnly,true);
  assert.equal(health.journalMode,'wal');
  const asset=store.assets.put(Buffer.from('Generated pinned asset'));
  const stream=store.assets.bytes(asset.hash);
  assert.equal(stream.next().done,false);
  asset.release();
  const exists=()=>Boolean(store.db.prepare('SELECT 1 FROM assets WHERE hash=?').get(asset.hash));
  try{
    await cycle();
    assert.equal(sweep.mock.callCount(),1);
    assert.ok(exists());
  }finally{stream.return(undefined);}
  await cycle();
  assert.equal(sweep.mock.callCount(),2);
  assert.equal(exists(),false);
});

test('disabled worker and SQLite memory connections retain inline reads',async t=>{
  const {store,interactiveWorker,backgroundWorker,publish,get}=await fixture(t,false);
  assert.equal(interactiveWorker,undefined);
  assert.equal(backgroundWorker,undefined);
  const card=publish(randomUUID());
  const prepared=t.mock.method(store.db,'prepare');
  const res=await get(feed);
  assert.equal(res.json<FeedPage>().items[0]?.id,card.id);
  assert.equal((await get(feed,String(res.headers.etag))).statusCode,304);
  assert.equal((await get(nav)).json().badges.ideas,1);
  // Explain the production statements actually prepared by the inline path.
  const queries=prepared.mock.calls.map(c=>c.arguments[0]);
  const plan=(match:string)=>{
    const sql=queries.find(sql=>sql.includes(match));
    assert.ok(sql,match);
    assert.match(sql,/LIMIT (64|100|256)/);
    return store.db.prepare('EXPLAIN QUERY PLAN '+sql).all().map(row=>String(row.detail)).join('\n');
  };
  const cards=plan('assistant_card_versions_activity');
  assert.match(cards,/SEARCH c USING INDEX assistant_cards_created/);
  assert.match(cards,/SEARCH v USING INDEX assistant_card_versions_activity/);
  assert.match(plan('assistant_cards_open_ideas'),/SEARCH c USING INDEX assistant_cards_open_ideas/);
  const followup=plan('WITH active AS MATERIALIZED');
  assert.match(followup,/task_records_active_changes/);
  assert.match(followup,/SEARCH w USING INDEX pipeline_work_queue_item \(item_id=\? AND kind=\? AND current=\?\)/);
  process.env.MOTE_BG_WORKER='1';
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  assert.equal(openReadLanes(db),undefined);
  db.exec(`CREATE TABLE pipeline_work_queue(kind,current,item_id,revision,metadata_json,content_text);
    CREATE TABLE task_records(id,kind,state,operation_id,created_at);
    CREATE TABLE material_state(id,kind,current,metadata_json,created_at);
    CREATE TABLE items(id,fingerprint,deleted_at,context_at,occurred_at,payload_json,privacy_excluded);
    CREATE TABLE sources(id,kind,config_json);`);
  assert.deepEqual(readFollowupStatus(db,{autoOn:true,excludedSourceIds:[],maxAgeMs:1000}),
    {pendingCount:0,blockedCount:0,canRetry:false});
});

test('read lane backpressure, queued cancellation and shutdown settle all requests',async()=>{
  const worker=new BackgroundWorkerRunner({maxQueued:1});
  const abort=new AbortController();
  try{
    const first=worker.run({type:'ping'});
    const queued=worker.run({type:'ping'},{signal:abort.signal});
    await assert.rejects(worker.run({type:'ping'}),/queue_full/);
    abort.abort();
    await assert.rejects(queued,{name:'AbortError'});
    assert.equal((await first).ok,true);
  }finally{await worker.close();}
  assert.equal(worker.stats().activeWorkers,0);
  await assert.rejects(worker.run({type:'ping'}),/worker_closed/);
});
