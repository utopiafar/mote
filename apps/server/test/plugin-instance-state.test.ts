import {testInstanceState as createInstanceState} from './fixtures/plugin-storage.js';
import {rejectSqliteWrites} from './fixtures/sqlite-writer.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {copyFileSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {backup} from 'node:sqlite';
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

function fixture(t: {after: (work: () => unknown) => void}, options: ConstructorParameters<typeof Store>[1] = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'mote-instance-state-'));
  const store = new Store(directory, options);
  const host = stateHost(store);
  t.after(() => { try { store.close(); } finally { rmSync(directory, {recursive: true, force: true}); } });
  t.after(async () => { await host.close().catch(() => {}); });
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

test('state is instance-scoped, activation is not persistent, and disable retains state', async t => {
  const {host, store} = fixture(t);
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
  const {host} = fixture(t);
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
  const {host, store} = fixture(t);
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
  const {host, store} = fixture(t);
  const a = await install(host, 'instance-a');
  await assert.rejects(a.state.compareAndSet('k'.repeat(stateLimits.keyBytes + 1), null, 1), (error: StateError) => error.code === 'invalid_key');
  await assert.rejects(a.state.compareAndSet('bad\0key', null, 1), (error: StateError) => error.code === 'invalid_key');
  await assert.rejects(a.state.compareAndSet('large', null, 'x'.repeat(stateLimits.valueBytes)), (error: StateError) => error.code === 'value_too_large');
  await assert.rejects(a.state.compareAndSet('nan', null, Number.NaN), (error: StateError) => error.code === 'invalid_value');
  await assert.rejects(a.state.compareAndSet('inf', null, {nested: Number.POSITIVE_INFINITY}), (error: StateError) => error.code === 'invalid_value');
  assert.equal(await a.state.get('nan'), undefined);

  const before = store.stats().logicalBytes;
  await a.state.compareAndSet('metered', null, 'x'.repeat(1024));
  const afterWrite = store.stats().logicalBytes;
  assert.ok(afterWrite >= before + 1024);
  await a.state.compareAndSet('metered', 1, 'x'.repeat(2048));
  assert.ok(store.stats().logicalBytes > afterWrite);

  for (let index = 0; index < 17; index++) {
    const key = 'bulk-' + index;
    if (index < 16) await a.state.compareAndSet(key, null, 'x'.repeat(65000));
    else await assert.rejects(a.state.compareAndSet(key, null, 'x'.repeat(65000)), (error: StateError) => error.code === 'namespace_limit');
  }
  assert.equal(await a.state.get('bulk-16'), undefined);
  assert.equal((await a.state.checkpoint()).records, 17);

  const strictHost = stateHost(store, {...stateLimits, valueBytes: 8});
  t.after(() => strictHost.close().catch(() => {}));
  const strict = await install(strictHost, 'instance-strict');
  await assert.rejects(strict.state.compareAndSet('k', null, '12345678'), (error: StateError) => error.code === 'value_too_large');
});

test('an actual SQLite state write failure rolls back the value and checkpoint', async t => {
  const {host, store} = fixture(t),a = await install(host, 'instance-a'),recover=rejectSqliteWrites(store,'plugin_instance_state');
  await assert.rejects(a.state.compareAndSet('large', null, 'x'.repeat(4096)), /Generated SQLite write failure/);
  assert.equal(await a.state.get('large'), undefined);assert.equal((await a.state.checkpoint()).records, 0);
  recover();await a.state.compareAndSet('small', null, 'ok');assert.equal((await a.state.get('small'))?.value, 'ok');
});

test('the Host fixed-key state commit joins the owning transaction and retains CAS, namespace and size boundaries',async t=>{
  const {store,host}=fixture(t),a=await install(host,'instance-a'),b=await install(host,'instance-b');
  await a.state.compareAndSet('control',null,{step:1});await b.state.compareAndSet('control',null,{step:2});
  const commit=bindInstanceStateCommit(a.state,'control');
  assert.throws(()=>bindInstanceStateCommit({...a.state} as StateStore,'control'),{code:'invalid_namespace'});
  assert.throws(()=>commit(1,{step:3}),{code:'invalid_condition'});
  const before=await a.state.checkpoint();
  store.db.exec('BEGIN IMMEDIATE');
  assert.equal(commit(1,{step:3}).revision,2);assert.equal(store.db.isTransaction,true);
  assert.throws(()=>commit(1,{step:4}),{code:'conflict'});assert.equal(store.db.isTransaction,true);
  assert.throws(()=>commit(2,'x'.repeat(stateLimits.valueBytes)),{code:'value_too_large'});assert.equal(store.db.isTransaction,true);
  store.db.exec('ROLLBACK');assert.deepEqual(await a.state.checkpoint(),before);assert.deepEqual((await b.state.get('control'))!.value,{step:2});
  store.db.exec('BEGIN IMMEDIATE');commit(1,{step:5});store.db.exec('COMMIT');assert.deepEqual((await a.state.get('control'))!.value,{step:5});
  await a.handle.close('disabled');store.db.exec('BEGIN IMMEDIATE');assert.throws(()=>commit(2,{step:6}),{code:'stale_scope'});store.db.exec('ROLLBACK');
});

test('the Host joined state commit preserves a real SQLite FULL cause and rolls back the enclosing write',async t=>{
  const {store,host}=fixture(t),a=await install(host,'instance-a');await a.state.compareAndSet('control',null,{step:1});const before=await a.state.checkpoint(),commit=bindInstanceStateCommit(a.state,'control');
  const pages=Number(store.db.prepare('PRAGMA page_count').get()!.page_count);store.db.exec('PRAGMA max_page_count='+pages);store.db.exec('BEGIN IMMEDIATE');
  store.db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run('generated-app-transaction','pending');
  assert.throws(()=>commit(1,'x'.repeat(60000)),(error:any)=>error.statusCode===507&&(error.cause?.errcode&255)===13);
  // SQLite 3.54+ automatically rolls back the enclosing transaction on SQLITE_FULL;
  // older SQLite leaves the transaction open for the owner to roll back.
  if(store.db.isTransaction)store.db.exec('ROLLBACK');
  assert.equal(store.db.prepare('SELECT 1 FROM settings WHERE key=?').get('generated-app-transaction'),undefined);assert.deepEqual(await a.state.checkpoint(),before);
  store.db.exec('PRAGMA max_page_count=1073741823');store.db.exec('BEGIN IMMEDIATE');commit(1,{step:2});store.db.exec('COMMIT');assert.deepEqual((await a.state.get('control'))!.value,{step:2});
});

test('the logical state meter includes the full UTF-8 ledger row cost without a total quota', async t => {
  const directory=mkdtempSync(join(tmpdir(),'mote-instance-state-boundary-')),store=new Store(directory),host=stateHost(store);
  t.after(async()=>{await host.close().catch(()=>{});store.close();rmSync(directory,{recursive:true,force:true});});
  const a=await install(host,'instance-a'),before=store.logicalBytes(),key='boundary',value='x'.repeat(4000),scope=identity('instance-a');
  const fixed=Buffer.byteLength(scope.packageId)+Buffer.byteLength(scope.installationId)+Buffer.byteLength(scope.instanceId)+24+32;
  await a.state.compareAndSet(key,null,value);assert.equal(store.logicalBytes()-before,Buffer.byteLength(key)+Buffer.byteLength(JSON.stringify(value))+fixed);
  assert.equal((await a.state.get(key))?.value,value);assert.equal((await a.state.checkpoint()).records,1);
});

test('restart and the existing whole-database backup retain current-format state', async t => {
  const {directory, host, store} = fixture(t);
  const a = await install(host, 'instance-a');
  await a.state.compareAndSet('review', null, {step: 1});
  const checkpoint = await a.state.checkpoint();
  await a.handle.close('disabled');
  await host.close();
  store.close();

  const reopened = new Store(directory), reopenedHost = stateHost(reopened);
  t.after(async () => { await reopenedHost.close().catch(() => {}); reopened.close(); });
  const resumed = await install(reopenedHost, 'instance-a');
  assert.deepEqual((await resumed.state.get('review'))?.value, {step: 1});
  assert.equal((await resumed.state.checkpoint()).digest, checkpoint.digest);

  const backupDirectory = mkdtempSync(join(tmpdir(), 'mote-instance-state-backup-'));
  const restoreDirectory = mkdtempSync(join(tmpdir(), 'mote-instance-state-restore-'));
  t.after(() => { rmSync(backupDirectory, {recursive: true, force: true}); rmSync(restoreDirectory, {recursive: true, force: true}); });
  await backup(reopened.db, join(backupDirectory, 'mote.sqlite'));
  await resumed.handle.close('disabled');
  await reopenedHost.close();
  reopened.close();
  copyFileSync(join(backupDirectory, 'mote.sqlite'), join(restoreDirectory, 'mote.sqlite'));

  const restored = new Store(restoreDirectory), restoredHost = stateHost(restored);
  t.after(async () => { await restoredHost.close().catch(() => {}); restored.close(); });
  const restoredState = await install(restoredHost, 'instance-a');
  assert.deepEqual((await restoredState.state.get('review'))?.value, {step: 1});
  assert.equal((await restoredState.state.checkpoint()).digest, checkpoint.digest);
});

test('quiesce rejects new admissions, stop rejects the old scope, and state is absent from host snapshots', async t => {
  const {host, store} = fixture(t);
  const a = await install(host, 'instance-a');
  await a.state.compareAndSet('secret', null, 'private-value');
  assert.equal(JSON.stringify(host.snapshot()).includes('private-value'), false);
  assert.equal(JSON.stringify(host.snapshot()).includes('secret'), false);

  const pending = a.state.compareAndSet('late', null, 1);
  await a.handle.quiesce();
  await assert.rejects(pending, (error: StateError) => error.code === 'quiesced');
  await assert.rejects(a.state.get('secret'), (error: StateError) => error.code === 'quiesced');
  await a.handle.close('disabled');
  await assert.rejects(a.state.get('secret'), (error: StateError) => error.code === 'stale_scope');
});

test('source-conditional state commits check the host-bound source kind and scope version after async admission',async t=>{
 const {store}=fixture(t),{SourceStore}=await import('../src/sources.js'),sources=new SourceStore(store);
 sources.register({id:'permitted-source',name:'Generated permitted source',kind:'custom',deviceId:'generated',platform:'import'});sources.register({id:'other-source',name:'Generated other source',kind:'upload',deviceId:'generated',platform:'import'});
 const bound=new PluginHost(hostIdentity,undefined,undefined,{stateFor:scope=>createInstanceState(store,scope,undefined,['custom'])});t.after(()=>bound.close());const a=await install(bound,'source-condition');
 const pin={sourceId:'permitted-source',syncScopeVersion:0};const pending=a.state.compareAndSet('scan',null,{cursor:'old'},pin);sources.update(pin.sourceId,{initialSync:'new_only'});sources.update(pin.sourceId,{initialSync:'all'});
 await assert.rejects(pending,(error:StateError)=>error.code==='condition_failed');assert.equal(await a.state.get('scan'),undefined,'the source may change after CAS admission and before its actual write');
 for(const sourceId of ['other-source','missing-source'])await assert.rejects(a.state.compareAndSet('foreign',null,{}, {sourceId,syncScopeVersion:0}),(error:StateError)=>error.code==='condition_failed');
 const ordinaryHost=stateHost(store);t.after(()=>ordinaryHost.close());const ordinary=await install(ordinaryHost,'ordinary-condition');await assert.rejects(ordinary.state.compareAndSet('scan',null,{}, {sourceId:pin.sourceId,syncScopeVersion:2}),(error:StateError)=>error.code==='condition_failed');await ordinary.handle.close();
 assert.equal((await a.state.compareAndSet('scan',null,{cursor:'new'},{sourceId:pin.sourceId,syncScopeVersion:2})).revision,1);
 await assert.rejects((a.state as any).compareAndSet('forged',null,{}, {...pin,instanceId:'another-instance'}),(error:StateError)=>error.code==='invalid_namespace');
});
