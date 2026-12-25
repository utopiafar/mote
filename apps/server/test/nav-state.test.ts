import {createTestPgDatabase,openTestStore} from './helpers/pg-test-harness.js';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import type {NavRevisionKey,NavState} from '@mote/shared';
import {buildApp,type QueryAgent} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {EvidenceStore} from '../src/evidence-store.js';
import {publishOperations} from '../src/operation-journal.js';
import {NavStateReader,readNavAggregates,registerNavBadge} from '../src/nav-state.js';

const owner='synthetic-owner-for-nav-state-tests';
const headers={authorization:`Bearer ${owner}`};
const inactive:QueryAgent={configured:false,query:async()=>{throw Error('No model calls belong in nav-state tests');},close:async()=>{}};
const revisionKeys:NavRevisionKey[]=['library','cards','commitments','matters','memory','sources','plugins'];

function config(directory:string):ConfigurationPlatformOptions{return {path:join(directory,'mote.yaml'),privateCredential:{token:owner,tokenPath:join(directory,'owner-token')},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:4*1024*1024},server:{host:'127.0.0.1',port:0,profile:'test',allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',baseUrl:'https://api.deepseek.com',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:true}}};}

async function fixture(t:TestContext,store?:EvidenceStore){
  const directory=await mkdtemp(join(tmpdir(),'mote-nav-state-')),value=store??await openTestStore(directory);
  const result=await buildApp(config(directory),{store:value,agent:inactive,backgroundWorker:false});
  t.after(async()=>{await result.app.close();await value.close();await rm(directory,{recursive:true,force:true});});
  return {...result,directory};
}

const read=(app:Awaited<ReturnType<typeof buildApp>>['app'])=>app.inject({url:'/api/nav-state',headers});
const state=(response:{json():unknown})=>response.json() as NavState;

test('NV2-01 a plugin badge count appears and changes the ETag',async t=>{
  const {app}=await fixture(t);
  let count=2;
  const unregister=registerNavBadge('generated.queue',()=>count);
  t.after(unregister);
  const first=await read(app);
  assert.equal(first.statusCode,200);
  assert.equal(state(first).badges['generated.queue'],2);
  assert.equal(typeof first.headers.etag,'string');
  assert.match(String(first.headers.etag),/^"[^"]+"$/);
  count=3;
  const second=await read(app);
  assert.equal(second.statusCode,200);
  assert.equal(state(second).badges['generated.queue'],3);
  assert.notEqual(second.headers.etag,first.headers.etag);
});

test('NV2-02 stopping a plugin removes its badge without touching the others',async t=>{
  const {app}=await fixture(t);
  const unregister=registerNavBadge('generated.queue',()=>4);
  const active=await read(app);
  assert.equal(state(active).badges['generated.queue'],4);
  unregister();
  const stopped=await read(app);
  assert.equal(stopped.statusCode,200);
  assert.equal('generated.queue' in state(stopped).badges,false);
  assert.equal(state(stopped).badges.connections,false);
  assert.equal(state(stopped).badges.ideas,state(active).badges.ideas);
});

test('NV2-03 adding a library item changes only the library revision',async t=>{
  const {app}=await fixture(t);
  // Seed the device's note capture source once so subsequent note creation only mutates library state.
  const seed={id:randomUUID(),deviceId:'generated-device',deviceName:'Generated device',platform:'import',capturedAt:new Date().toISOString(),text:'Generated seed note'};
  assert.equal((await app.inject({method:'POST',url:'/api/notes',headers,payload:seed})).statusCode,201);
  const before=state(await read(app));
  assert.deepEqual(Object.keys(before.revisions).sort(),[...revisionKeys].sort());
  const note={id:randomUUID(),deviceId:'generated-device',deviceName:'Generated device',platform:'import',capturedAt:new Date().toISOString(),text:'Generated navigation note'};
  const created=await app.inject({method:'POST',url:'/api/notes',headers,payload:note});
  assert.equal(created.statusCode,201);
  const after=state(await read(app));
  assert.notEqual(after.revisions.library,before.revisions.library);
  for(const key of revisionKeys)if(key!=='library')assert.equal(after.revisions[key],before.revisions[key],`${key} must not change for a library item`);
});

test('NV2-04 an unchanged poll returns 304 without a body',async t=>{
  const {app}=await fixture(t);
  const first=await read(app);
  assert.equal(first.statusCode,200);
  const second=await app.inject({url:'/api/nav-state',headers:{...headers,'if-none-match':String(first.headers.etag)}});
  assert.equal(second.statusCode,304);
  assert.equal(second.body,'');
  assert.equal(second.headers.etag,first.headers.etag);
  assert.equal((await read(app)).statusCode,200);
});

test('NV2-05 one failing badge is omitted, diagnosed, and the rest still answer',async t=>{
  const {app,diagnostics}=await fixture(t);
  const unregisterQueue=registerNavBadge('generated.queue',()=>2);
  const unregisterBroken=registerNavBadge('generated.failing',()=>{throw Error('Generated badge failure');});
  t.after(()=>{unregisterQueue();unregisterBroken();});
  const failures=()=>diagnostics.events(0,500).items.filter(event=>event.event==='request.failed'&&event.category==='internal').length;
  const before=failures();
  const response=await read(app);
  assert.equal(response.statusCode,200);
  const badges=state(response).badges;
  assert.equal(badges['generated.queue'],2);
  assert.equal('generated.failing' in badges,false);
  assert.ok(failures()>before,'the rejected badge is recorded as a diagnostic');
});

test('NV2-06 the connections dot follows existing source health',async t=>{
  const {app,sources}=await fixture(t);
  await sources.register({id:'generated-source',name:'Generated source',kind:'local-files',deviceId:'generated-device',platform:'import',retention:'snapshot',enabled:true});
  await sources.reportStatus('generated-source',{state:'permission_required',code:'generated_permission_required'});
  const attention=state(await read(app));
  assert.equal(attention.badges.connections,true);
  await sources.reportStatus('generated-source',{state:'idle'});
  const settled=state(await read(app));
  assert.equal(settled.badges.connections,false);
});

test('pausing and resuming a folder invalidates open Library lists without new captures',async t=>{
  const {app,sources}=await fixture(t);
  await sources.register({id:'generated-folder',name:'Generated folder',kind:'local-files',deviceId:'generated-device',platform:'macos',retention:'archive',enabled:true});
  const before=state(await read(app)).revisions.library;
  await sources.update('generated-folder',{enabled:false});
  const paused=state(await read(app)).revisions.library;
  assert.notEqual(paused,before);
  await sources.update('generated-folder',{enabled:true});
  assert.notEqual(state(await read(app)).revisions.library,paused);
});

test('NV2-07 a 100k item library still executes a fixed number of statements',async t=>{
  const {app,store}=await fixture(t);
  await store.db.exec(`INSERT INTO changes(seq,id,operation,changed_at)
    SELECT x,'generated-library-'||x,'upsert','2026-01-01T00:00:00Z' FROM generate_series(1,100000) x`);
  const execute=t.mock.method(store.db,'get');
  const response=await read(app);
  assert.equal(response.statusCode,200);
  assert.equal(state(response).revisions.library,'100000');
  // PostgreSQL computes all seven revisions and the connection badge in a single snapshot.
  const aggregates=execute.mock.calls.filter(({arguments:[sql]})=>sql.includes(' AS library'));
  assert.equal(aggregates.length,1);
  const [sql]=aggregates[0].arguments;
  for(const name of [...revisionKeys,'connections'])assert.equal(sql.split(' AS '+name).length,2,name);
  assert.deepEqual((await readNavAggregates(store.db)).revisions,state(response).revisions);
  assert.equal(Number((await store.db.get('SELECT COUNT(*) AS count FROM changes'))?.count),100000);
});

test('NV2-08 scoped Agent credentials are refused while the owner token succeeds',async t=>{
  const {app,connections}=await fixture(t),mcpConfig={directory:join(tmpdir(),'generated-agent-navigation'),mcpEnabled:true};
  const readToken=(await connections.mintMcp({serverUrl:'https://generated.invalid',label:'Generated read agent',access:'read'},mcpConfig)).config.mcpServers.mote.headers.Authorization;
  const writeToken=(await connections.mintMcp({serverUrl:'https://generated.invalid',label:'Generated write agent',access:'write'},{...mcpConfig,mcpWriteEnabled:true,mcpWriteSourceIds:['generated-source']})).config.mcpServers.mote.headers.Authorization;
  assert.equal((await app.inject({url:'/api/nav-state',headers:{authorization:readToken}})).statusCode,403);
  assert.equal((await app.inject({url:'/api/nav-state',headers:{authorization:writeToken}})).statusCode,403);
  assert.equal((await read(app)).statusCode,200);
});

test('nav-state revision aggregates use covering indexes without full-row JSON scans',async t=>{
  const {db,close}=await createTestPgDatabase();t.after(close);
  // Include the cursor and JSON bodies skipped by the production revision query.
  await db.transaction(async tx=>{
    await tx.exec('SET LOCAL synchronous_commit = on');
    await tx.exec(`
    INSERT INTO assistant_cards(seq,id,cursor_key,kind,revision,current_version,state)
      SELECT i,'c'||i,repeat(md5(i::text),16),'idea',i%5,'generated','active' FROM generate_series(1,2000) i;
    INSERT INTO assistant_commitments(seq,id,cursor_key,revision)
      SELECT i,'c'||i,repeat(md5(i::text),16),i%5 FROM generate_series(1,2000) i;
    INSERT INTO assistant_matters(id,state,revision,request_id,request_hash,json)
      SELECT 'm'||i,'active',i%5,i,'generated',jsonb_build_object('title',repeat('generated ',60)) FROM generate_series(1,2000) i;
    INSERT INTO memories(id,json)
      SELECT 'm'||i,jsonb_build_object('version',i%5,'statement',repeat('generated ',60)) FROM generate_series(1,2000) i`);
  });
  // Freeze the generated rows, then analyze a fully visible heap for the covering-index check.
  await db.exec('VACUUM (FULL, FREEZE) assistant_cards,assistant_commitments,assistant_matters,memories');
  await db.exec('VACUUM (FREEZE, ANALYZE) assistant_cards,assistant_commitments,assistant_matters,memories');
  const execute=t.mock.method(db,'get');
  const {revisions}=await readNavAggregates(db);
  for(const key of ['cards','commitments','matters','memory'] as const)assert.equal(revisions[key],'2000:4000');
  const [sql]=execute.mock.calls[0].arguments;
  const plan=(await db.all('EXPLAIN (ANALYZE, BUFFERS) '+sql)).map(row=>String(row['QUERY PLAN'])).join('\n');
  for(const index of ['assistant_cards_revision','assistant_commitments_revision','matters_revision','memories_version'])
    assert.match(plan,new RegExp('Index Only Scan using '+index+' on '),plan);
  assert.doesNotMatch(plan,/Seq Scan on (assistant_cards|assistant_commitments|assistant_matters|memories)\b/,plan);
});

test('operations and query progress from a peer cannot starve navigation reads',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'mote-nav-progress-'));
  const store=await openTestStore(directory),peer=await openTestStore(directory);
  t.after(async()=>{await peer.close();await store.close();await rm(directory,{recursive:true,force:true});});
  const reader=new NavStateReader({store});
  const get=store.db.get.bind(store.db);
  let writes=0;
  t.mock.method(store.db,'get',async(sql:string,params?:readonly unknown[])=>{
    const row=await get(sql,params);
    if(sql.includes(' AS library')){
      await publishOperations(peer.db,['generated-operation']);
      await publishOperations(peer.db,['generated-query'],true);
      writes++;
    }
    return row;
  });
  const first=await reader.read();
  assert.equal(JSON.parse(first.body).revisions.library,'0');
  assert.equal(writes,1);
  await publishOperations(peer.db,['generated-operation']);
  assert.equal((await reader.read()).etag,first.etag);
  assert.equal(writes,1,'unrelated progress must not evict the cached navigation snapshot');
});
