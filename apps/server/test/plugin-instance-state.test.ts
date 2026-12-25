import {openTestStore} from './helpers/pg-test-harness.js';
import {rejectCheckpoint,testInstanceState as createInstanceState} from './fixtures/plugin-storage.js';
import {pauseNextTransaction,rejectPgWrites} from './fixtures/pg-writer.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {openManagedPostgres} from '../src/pg-runtime.js';
import {PluginHost} from '../src/runtime-scope.js';
import {StateError, stateLimits, type ScopeIdentity, type StateLimits, type StateStore} from '@mote/shared/plugin-contracts';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {bindInstanceStateCommit} from '../src/plugin-instance-state-storage.js';

const lifecycle = () => ({prepare() {}, start() {}, quiesce() {}, stop() {}, dispose() {}});
const hostIdentity = {kind: 'central' as const, id: 'generated-state-host'};
const identity = (instanceId: string, activationId = randomUUID()): ScopeIdentity => ({
  host: hostIdentity, packageId: 'generated.reading', installationId: 'generated-installation', instanceId, activationId,
});

const stateHost = (store: Store, limits: StateLimits = stateLimits) =>
  new PluginHost(hostIdentity, undefined, undefined, {stateFor: scope => createInstanceState(store, scope, limits)});

async function fixture(t: {after: (work: () => unknown) => void}) {
  const directory = mkdtempSync(join(tmpdir(), 'mote-instance-state-'));
  const store = await openTestStore(directory);
  const host = stateHost(store);
  t.after(async () => { try { await host.close(); await store.close(); } finally { rmSync(directory, {recursive: true, force: true}); } });
  return {directory, store, host};
}

async function install(host: PluginHost, instanceId: string, activationId = randomUUID()) {
  let state!: StateStore;
  const handle = await host.install({
    identity: identity(instanceId, activationId), contributions: [],
    factory: context => { state = context.state; return lifecycle(); },
  });
  return {handle, state};
}

test('a failed scan checkpoint leaves its exact cursor and revision available for replay', async t => {
  const {host, store} = await fixture(t);
  const {state} = await install(host, 'generated-scan');
  const key = 'generated.scan.0';
  await state.compareAndSet(key, null, {processed: 0});
  const restore = await rejectCheckpoint(store, key, 100);
  const prior = await state.compareAndSet(key, 1, {processed: 99, cursor: 'generated-99'});
  await assert.rejects(state.compareAndSet(key, 2, {processed: 100}), /generated checkpoint failure/);
  assert.deepEqual(await state.get(key), prior);
  await restore();
  assert.equal((await state.compareAndSet(key, 2, {processed: 100})).revision, 3);
});

test('state is instance-scoped, activation is not persistent, and disable retains state', async t => {
  const {host, store} = await fixture(t);
  const a = await install(host, 'instance-a'), b = await install(host, 'instance-b');
  await a.state.compareAndSet('review', null, {step: 1});
  await b.state.compareAndSet('review', null, {step: 2});
  assert.deepEqual((await a.state.get('review'))?.value, {step: 1});
  assert.deepEqual((await b.state.get('review'))?.value, {step: 2});

  await a.handle.close('disabled');
  const resumed = await install(host, 'instance-a', randomUUID());
  assert.deepEqual((await resumed.state.get('review'))?.value, {step: 1});
  assert.equal((await resumed.state.compareAndSet('review', 1, {step: 3})).revision, 2);
  assert.deepEqual((await b.state.get('review'))?.value, {step: 2});
});

test('a caller-supplied namespace or instance identity is rejected', async t => {
  const {host} = await fixture(t);
  const a = await install(host, 'instance-a'), b = await install(host, 'instance-b');
  await a.state.compareAndSet('review', null, {step: 1});
  const forged = {packageId: 'generated.reading', installationId: 'generated-installation', instanceId: 'instance-b'};
  const invoke = (method: 'get' | 'list' | 'compareAndSet' | 'checkpoint', ...args: unknown[]) =>
    (a.state as unknown as Record<string, (...input: unknown[]) => Promise<unknown>>)[method](...args, forged);
  for (const [method, ...args] of [
    ['get', 'review'], ['list', '', 10], ['compareAndSet', 'forged', null, 1], ['checkpoint'],
  ] as const) await assert.rejects(invoke(method, ...args), (error: StateError) => error.code === 'invalid_namespace');
  assert.equal(await b.state.get('review'), undefined);
  assert.deepEqual((await a.state.get('review'))?.value, {step: 1});
  assert.equal(await a.state.get('forged'), undefined);
});

test('compare-and-set admits exactly one writer, keeps revisions, and checkpoints only committed state', async t => {
  const {host, store} = await fixture(t);
  const a = await install(host, 'instance-a');
  await a.state.compareAndSet('review', null, {value: 1});
  const before = await a.state.checkpoint();
  const results = await Promise.allSettled([
    a.state.compareAndSet('review', 1, {value: 2}),
    a.state.compareAndSet('review', 1, {value: 3}),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const conflict = results.find(result => result.status === 'rejected');
  assert.equal((conflict as PromiseRejectedResult).reason instanceof StateError, true);
  assert.equal((conflict as PromiseRejectedResult).reason.code, 'conflict');
  const current = await a.state.get('review');
  assert.equal(current?.revision, 2);
  const after = await a.state.checkpoint();
  assert.notEqual(before.digest, after.digest);
  assert.equal(after.records, 1);
  assert.ok(after.bytes > 0);
  assert.equal(await a.state.get('missing'), undefined);
  await assert.rejects(a.state.compareAndSet('missing', 1, {value: 1}), (error: StateError) => error.code === 'not_found');
  await assert.rejects(a.state.compareAndSet('review', 0, {value: 1}), (error: StateError) => error.code === 'conflict');
  await assert.rejects(a.state.list('', 0), (error: StateError) => error.code === 'invalid_limit');
  assert.equal((await a.state.list('rev', 1)).length, 1);
});

test('keys, values and namespace accounting are bounded without partial writes', async t => {
  const {host, store} = await fixture(t);
  const a = await install(host, 'instance-a');
  await assert.rejects(a.state.compareAndSet('k'.repeat(stateLimits.keyBytes + 1), null, 1), (error: StateError) => error.code === 'invalid_key');
  await assert.rejects(a.state.compareAndSet('bad\0key', null, 1), (error: StateError) => error.code === 'invalid_key');
  await assert.rejects(a.state.compareAndSet('large', null, 'x'.repeat(stateLimits.valueBytes)), (error: StateError) => error.code === 'value_too_large');
  await assert.rejects(a.state.compareAndSet('nan', null, Number.NaN), (error: StateError) => error.code === 'invalid_value');
  await assert.rejects(a.state.compareAndSet('inf', null, {nested: Number.POSITIVE_INFINITY}), (error: StateError) => error.code === 'invalid_value');
  assert.equal(await a.state.get('nan'), undefined);

  const before = (await store.stats()).logicalBytes;
  await a.state.compareAndSet('metered', null, 'x'.repeat(1024));
  const afterWrite = (await store.stats()).logicalBytes;
  assert.ok(afterWrite >= before + 1024);
  await a.state.compareAndSet('metered', 1, Array.from({length:57},()=>randomUUID()).join('').slice(0,2048));
  assert.ok((await store.stats()).logicalBytes > afterWrite);

  for (let index = 0; index < 17; index++) {
    const key = 'bulk-' + index;
    if (index < 16) await a.state.compareAndSet(key, null, 'x'.repeat(65000));
    else await assert.rejects(a.state.compareAndSet(key, null, 'x'.repeat(65000)), (error: StateError) => error.code === 'namespace_limit');
  }
  assert.equal(await a.state.get('bulk-16'), undefined);
  assert.equal((await a.state.checkpoint()).records, 17);

  const strictHost = stateHost(store, {...stateLimits, valueBytes: 8});
  t.after(() => strictHost.close());
  const strict = await install(strictHost, 'instance-strict');
  await assert.rejects(strict.state.compareAndSet('k', null, '12345678'), (error: StateError) => error.code === 'value_too_large');
});

test('an actual PostgreSQL state write failure rolls back the value and checkpoint', async t => {
  const {host, store} = await fixture(t),a = await install(host, 'instance-a'),recover=await rejectPgWrites(store,'plugin_control_state','INSERT','plugin_instance_state');
  await assert.rejects(a.state.compareAndSet('large', null, 'x'.repeat(4096)), /Generated PostgreSQL write failure/);
  assert.equal(await a.state.get('large'), undefined);assert.equal((await a.state.checkpoint()).records, 0);
  await recover();await a.state.compareAndSet('small', null, 'ok');assert.equal((await a.state.get('small'))?.value, 'ok');
});

test('the Host fixed-key state commit joins the owning transaction and retains CAS, namespace and size boundaries',async t=>{
  const {store,host}=await fixture(t),a=await install(host,'instance-a'),b=await install(host,'instance-b');
  await a.state.compareAndSet('control',null,{step:1});await b.state.compareAndSet('control',null,{step:2});
  const commit=bindInstanceStateCommit(a.state,'control');
  assert.throws(()=>bindInstanceStateCommit({...a.state} as StateStore,'control'),{code:'invalid_namespace'});
  await assert.rejects(async ()=>await commit(1,{step:3}),{code:'invalid_condition'});
  const before=await a.state.checkpoint();
  await assert.rejects(store.db.transaction(async()=>{
    assert.equal((await commit(1,{step:3})).revision,2);assert.equal(store.db.inTransaction,true);
    await assert.rejects(commit(1,{step:4}),{code:'conflict'});assert.equal(store.db.inTransaction,true);
    await assert.rejects(commit(2,'x'.repeat(stateLimits.valueBytes)),{code:'value_too_large'});assert.equal(store.db.inTransaction,true);
    throw Error('generated rollback');
  }),/generated rollback/);
  assert.deepEqual(await a.state.checkpoint(),before);assert.deepEqual((await b.state.get('control'))!.value,{step:2});
  await store.db.transaction(()=>commit(1,{step:5}));assert.deepEqual((await a.state.get('control'))!.value,{step:5});
  await a.handle.close('disabled');
  await assert.rejects(store.db.transaction(()=>commit(2,{step:6})),{code:'stale_scope'});
});

test('the joined state commit preserves the PostgreSQL disk_full cause and rolls back its caller',async t=>{
  const {store,host}=await fixture(t),a=await install(host,'instance-a');await a.state.compareAndSet('control',null,{step:1});
  const before=await a.state.checkpoint(),commit=bindInstanceStateCommit(a.state,'control');
  await store.db.exec(`CREATE FUNCTION generated_state_full() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN RAISE EXCEPTION 'Generated state full' USING ERRCODE='53100'; END $$;
     CREATE TRIGGER generated_state_full BEFORE UPDATE ON plugin_control_state FOR EACH ROW
       WHEN (NEW.kind='plugin_instance_state') EXECUTE FUNCTION generated_state_full()`);
  await assert.rejects(store.db.transaction(async tx=>{
    await tx.run("INSERT INTO runtime_state(key,value) VALUES('generated-app-transaction','pending')");
    await commit(1,'x'.repeat(60000));
  }),(error:any)=>error.statusCode===507&&error.cause?.code==='53100');
  assert.equal(await store.db.get("SELECT 1 FROM runtime_state WHERE key='generated-app-transaction'"),undefined);
  assert.deepEqual(await a.state.checkpoint(),before);
  await store.db.exec('DROP TRIGGER generated_state_full ON plugin_control_state; DROP FUNCTION generated_state_full()');
  await store.db.transaction(()=>commit(1,{step:2}));assert.deepEqual((await a.state.get('control'))!.value,{step:2});
});

test('the logical state meter includes the full UTF-8 ledger row cost without a total quota', async t => {
  const directory=mkdtempSync(join(tmpdir(),'mote-instance-state-boundary-')),store=await openTestStore(directory),host=stateHost(store);
  t.after(async()=>{await host.close();await store.close();rmSync(directory,{recursive:true,force:true});});
  const a=await install(host,'instance-a'),before=await store.logicalBytes(),key='boundary-边界',value='值'.repeat(4000);
  await a.state.compareAndSet(key,null,value);
  const row=await store.db.get("SELECT pg_column_size(p) bytes FROM plugin_control_state p WHERE kind='plugin_instance_state'");
  assert.ok(Number(row!.bytes)>0);
  assert.equal(await store.logicalBytes()-before,row!.bytes);
  assert.equal((await a.state.checkpoint()).bytes,Buffer.byteLength(key)+Buffer.byteLength(JSON.stringify(value)));
  assert.equal((await a.state.get(key))?.value,value);assert.equal((await a.state.checkpoint()).records,1);
});

test('restart and the existing whole-database backup retain current-format state', async t => {
  const directory=mkdtempSync(join(tmpdir(),'mote-plugin-dump-'));
  const source=join(directory,'source'),restoreDirectory=join(directory,'restore'),dump=join(directory,'snapshot.dump');
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const write=async()=>{
    const store=await Store.open(source,{databaseUrl:''}),host=stateHost(store);
    try{
      const a=await install(host,'instance-a');
      await a.state.compareAndSet('review',null,{step:1});
      return await a.state.checkpoint();
    }finally{await host.close();await store.close();}
  };
  const checkpoint=await write();
  const verify=async(path:string)=>{
    const restored=await Store.open(path,{databaseUrl:''}),restoredHost=stateHost(restored);
    try{
      const restoredState=await install(restoredHost,'instance-a');
      assert.deepEqual((await restoredState.state.get('review'))?.value,{step:1});
      assert.deepEqual(await restoredState.state.checkpoint(),checkpoint);
    }finally{await restoredHost.close();await restored.close();}
  };
  await verify(source);
  const original=await openManagedPostgres({dataDir:source,databaseUrl:''});
  try{await original.dumpDatabase(dump);}finally{await original.stop();}
  const target=await openManagedPostgres({dataDir:restoreDirectory,databaseUrl:''});
  try{await target.restoreDatabase(dump);}finally{await target.stop();}
  await verify(restoreDirectory);
});

test('quiesce rejects new admissions, stop rejects the old scope, and state is absent from host snapshots', async t => {
  const {host, store} = await fixture(t);
  const a = await install(host, 'instance-a');
  await a.state.compareAndSet('secret', null, 'private-value');
  assert.equal(JSON.stringify(host.snapshot()).includes('private-value'), false);
  assert.equal(JSON.stringify(host.snapshot()).includes('secret'), false);

  const rejected = assert.rejects(a.state.compareAndSet('late', null, 1), (error: StateError) => error.code === 'quiesced');
  await a.handle.quiesce();
  await rejected;
  await assert.rejects(a.state.get('secret'), (error: StateError) => error.code === 'quiesced');
  await a.handle.close('disabled');
  await assert.rejects(a.state.get('secret'), (error: StateError) => error.code === 'stale_scope');
});

test('source-conditional state commits check the host-bound source kind and scope version after async admission',async t=>{
 const {store}=await fixture(t),{SourceStore}=await import('../src/sources.js'),sources=new SourceStore(store);
 await sources.register({id:'permitted-source',name:'Generated permitted source',kind:'custom',deviceId:'generated',platform:'import'});await sources.register({id:'other-source',name:'Generated other source',kind:'upload',deviceId:'generated',platform:'import'});
 const bound=new PluginHost(hostIdentity,undefined,undefined,{stateFor:scope=>createInstanceState(store,scope,undefined,['custom'])});t.after(()=>bound.close());const a=await install(bound,'source-condition');
 const pin={sourceId:'permitted-source',syncScopeVersion:0};
 const pending=await pauseNextTransaction(t,store,()=>a.state.compareAndSet('scan',null,{cursor:'old'},pin));
 const rejected=assert.rejects(pending.work,(error:StateError)=>error.code==='condition_failed');
 try{
   await sources.update(pin.sourceId,{initialSync:'new_only'});
   await sources.update(pin.sourceId,{initialSync:'all'});
 }finally{pending.release();await rejected;}
 assert.equal(await a.state.get('scan'),undefined,'the source may change after CAS admission and before its actual write');
 for(const sourceId of ['other-source','missing-source'])await assert.rejects(a.state.compareAndSet('foreign',null,{}, {sourceId,syncScopeVersion:0}),(error:StateError)=>error.code==='condition_failed');
 const ordinaryHost=stateHost(store);t.after(()=>ordinaryHost.close());const ordinary=await install(ordinaryHost,'ordinary-condition');await assert.rejects(ordinary.state.compareAndSet('scan',null,{}, {sourceId:pin.sourceId,syncScopeVersion:2}),(error:StateError)=>error.code==='condition_failed');await ordinary.handle.close();
 assert.equal((await a.state.compareAndSet('scan',null,{cursor:'new'},{sourceId:pin.sourceId,syncScopeVersion:2})).revision,1);
 await assert.rejects((a.state as any).compareAndSet('forged',null,{}, {...pin,instanceId:'another-instance'}),(error:StateError)=>error.code==='invalid_namespace');
});

test('a caller cannot replace an admitted source condition while the state writer awaits storage',async t=>{
  const {store}=await fixture(t),{SourceStore}=await import('../src/sources.js'),sources=new SourceStore(store);
  const pin={sourceId:'generated-condition',syncScopeVersion:0,syncAccessVersion:0};
  await sources.register({id:pin.sourceId,name:'Generated source',kind:'custom',deviceId:'generated',platform:'import'});
  const bound=new PluginHost(hostIdentity,undefined,undefined,{stateFor:scope=>createInstanceState(store,scope,undefined,['custom'])});
  t.after(()=>bound.close());
  const {state}=await install(bound,'generated-mutable-condition');
  const pending=await pauseNextTransaction(t,store,()=>state.compareAndSet('scan',null,{cursor:'stale'},pin));
  const rejected=assert.rejects(pending.work,{code:'condition_failed'});
  try{
    await sources.update(pin.sourceId,{enabled:false});
    await sources.update(pin.sourceId,{enabled:true});
    pin.syncAccessVersion=1;
  }finally{pending.release();await rejected;}
  assert.equal(await state.get('scan'),undefined);
  const sample={cursor:'admitted'};
  const written=state.compareAndSet('scan',null,sample,pin);
  sample.cursor='changed';
  assert.deepEqual((await written).value,{cursor:'admitted'});
  assert.deepEqual((await state.get('scan'))?.value,{cursor:'admitted'});
});

test('a joined state write cannot outlive its activation at the outer commit',async t=>{
  const {store,host}=await fixture(t),a=await install(host,'generated-retired');
  const old=await a.state.compareAndSet('control',null,{cursor:'prior'});
  const commit=bindInstanceStateCommit(a.state,'control');
  await assert.rejects(store.db.transaction(async()=>{
    assert.equal((await commit(old.revision,{cursor:'late'})).revision,2);
    await a.handle.close('disabled');
  }),{code:'stale_scope'});
  const fresh=await install(host,'generated-retired');
  assert.deepEqual(await fresh.state.get('control'),old);
});
