import {openTestStore} from './helpers/pg-test-harness.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {MemoryInputAuthorization} from '../src/memory-input-authorization.js';

test('receipt grants are immutable, scoped, transactional and recover only their own job',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-memory-input-grants-')),store=await openTestStore(directory);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  await new SourceStore(store).register({id:'source',name:'Generated',kind:'custom',deviceId:'fixture',platform:'import'});
  let enabled=false;const grants=new MemoryInputAuthorization(store,()=>enabled);
  const transaction=<T>(run:()=>Promise<T>)=>store.db.transaction(run);
  const input={sourceId:'source',inputKey:'generated-raw'};
  await assert.rejects(async ()=>await grants.receive(input),/receive transaction/);
  await transaction(async ()=>await grants.receive(input));enabled=true;
  await transaction(async ()=>await grants.receive(input));
  assert.equal(await grants.available('source','generated-raw'),false,'repeated delivery does not change a denied receipt');
  const next={sourceId:'source',inputKey:'new-raw'};
  await transaction(async ()=>{await grants.receive({...next,scope:'personal'});await grants.receive({...next,scope:'coding'});});
  assert.equal(await grants.available('source','new-raw'),false,'one scope cannot authorize an unselected scope');
  assert.equal(await transaction(async ()=>await grants.claim('source','new-raw','personal-job','personal')),true);
  assert.equal(await transaction(async ()=>await grants.claim('source','new-raw','another-job','personal')),false);
  assert.equal(await transaction(async ()=>await grants.claim('source','new-raw','coding-job','coding')),true,'one strategy does not consume another strategy scope');
  const recovered=new MemoryInputAuthorization(store,()=>enabled);
  assert.equal(await recovered.available('source','new-raw','personal-job','personal'),true);
  assert.equal(await recovered.available('source','new-raw','coding-job','personal'),false);
  await assert.rejects(store.db.transaction(async()=>{
    await grants.receive({sourceId:'source',inputKey:'rolled-back'});
    throw new Error('Rollback generated grant');
  }),/Rollback generated grant/);
  assert.equal(await grants.available('source','rolled-back'),false);
  await store.logicalBytes();assert.ok(await store.tableBytes('memory_input_authorizations')>0);
  await store.db.run('DELETE FROM sources WHERE id=$1', ['source']);
  assert.equal((await store.db.get('SELECT count(*) n FROM memory_input_authorizations'))!.n,0,'source erasure propagates to grants');
  assert.equal(await store.tableBytes('memory_input_authorizations'),0);
});

test('capture erasure removes the receipt grant and rollback cannot leave a paid authorization',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-memory-capture-grants-')),store=await openTestStore(directory);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  const grants=new MemoryInputAuthorization(store,()=>true),sources=new SourceStore(store,undefined,grants);
  await sources.register({id:'source',name:'Generated',kind:'custom',deviceId:'fixture',platform:'import'});
  const input={externalId:'original',revision:'1',observedAt:'2020-01-01T00:00:00Z',text:'Generated original',kind:'message',layer:'original'};
  await assert.rejects(sources.upsert('source',input,undefined,()=>{throw Error('Generated commit rejection');}),/Generated commit rejection/);
  assert.equal((await store.db.get('SELECT count(*) n FROM memory_input_authorizations'))!.n,0);
  assert.equal((await store.db.get('SELECT count(*) n FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL'))!.n,0);
  const received=await sources.upsert('source',input);
  assert.equal(await grants.available('source',received.id),true);
  await store.delete(received.id);
  assert.equal(await grants.available('source',received.id),false);
});

test('receipt authorization writes roll back on a real PostgreSQL failure',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-memory-grant-quota-')),options={},store=await openTestStore(directory,options);
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  await new SourceStore(store).register({id:'source',name:'Generated',kind:'custom',deviceId:'fixture',platform:'import'});
  const grants=new MemoryInputAuthorization(store,()=>true);
  const recover=await rejectPgWrites(store,'memory_input_authorizations');
  await assert.rejects(store.db.transaction(async()=>await grants.receive({sourceId:'source',inputKey:'over-quota'})),/Generated PostgreSQL write failure/);
  assert.equal(await grants.available('source','over-quota'),false);await recover();
});
