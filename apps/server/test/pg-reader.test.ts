import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import test from 'node:test';
import {formatEvidenceRef} from '@mote/shared';
import {EvidenceReader} from '../src/evidence-reader.js';
import {EvidenceStore} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {FileStore} from '../src/files.js';
import {sourceContextDependenciesCurrent} from '../src/source-context-lineage.js';

async function setup(t:import('node:test').TestContext){
  const dir=await mkdtemp('/tmp/mote-pg-reader-');
  const store=await EvidenceStore.open(dir,{databaseUrl:''});
  const sources=new SourceStore(store),peer=new SourceStore(store);
  const files=new FileStore(store,sources);
  t.after(async()=>{await files.close();await store.close();await rm(dir,{recursive:true,force:true});});
  await sources.register({id:'generated',name:'Generated',deviceId:'device',kind:'upload',platform:'import',retention:'archive',enabled:true});
  const {id}=await sources.upsert('generated',{externalId:'record',revision:'1',observedAt:'2026-09-16T00:00:00Z',kind:'message',layer:'original',text:'generated body'});
  const refs=[formatEvidenceRef('capture',id)];
  const reader=new EvidenceReader(store,sources,files);
  return {store,sources,peer,files,id,refs,reader};
}

test('dependency authorization, scope and source context are fresh for every expansion',async t=>{
  const {reader,id,refs,sources,peer,store}=await setup(t);
  assert.equal(await reader.contextDependenciesAllowed([id]),true);
  assert.equal(await reader.contextDependenciesAllowed([id,'unknown']),false);
  assert.deepEqual(await reader.evidence(refs,{sourceIds:[]}),[]);
  assert.equal((await reader.evidence(refs))[0]?.ocrText,'generated body');
  await sources.updateContext('generated',{expectedVersion:0,description:'first'});
  const pin=await sources.contexts.identity('generated');
  assert.ok(pin);
  assert.equal(await sourceContextDependenciesCurrent(sources.contexts,[pin]),true);
  await peer.updateContext('generated',{expectedVersion:1,description:'second'});
  assert.equal(await sourceContextDependenciesCurrent(sources.contexts,[pin]),false);
  await peer.update('generated',{enabled:false});
  assert.equal(await reader.contextDependenciesAllowed([id]),false);
  assert.deepEqual(await reader.evidence(refs),[]);
  await peer.update('generated',{enabled:true});
  assert.equal(await reader.contextDependenciesAllowed([id]),true);
  await store.forget(id);
  assert.equal(await reader.contextDependenciesAllowed([id]),false);
  assert.deepEqual(await reader.evidence(refs),[]);
});

test('a source paused during hydration revokes the in-flight result',async t=>{
  const {reader,peer,refs,store}=await setup(t);
  const read=store.evidence.bind(store);
  let paused=false;
  store.evidence=async(...args)=>{
    const records=await read(...args);
    if(!paused){assert.equal(records.length,1);paused=true;await peer.update('generated',{enabled:false});}
    return records;
  };
  assert.deepEqual(await reader.evidence(refs),[]);
  assert.ok(paused);
});

test('agent expansion checks async grants and drops results when the reader is disposed',async t=>{
  const {store,id,reader,peer}=await setup(t);
  const {ServerDiagnostics}=await import('../src/diagnostics.js');
  const diagnostics=new ServerDiagnostics({directory:store.directory,enabled:false});
  const agent=reader.agent({diagnostics,assertSources:async()=>{await store.db.get('SELECT 1');throw Error('grant revoked');}});
  await assert.rejects(agent.sources!({}),/grant revoked/);
  const args={ids:[id]};
  assert.equal((await agent.evidence(args))[0]?.id,id);
  await peer.update('generated',{enabled:false});
  assert.deepEqual(await agent.evidence(args),[]);
  await peer.update('generated',{enabled:true});
  const reading=agent.evidence(args);
  reader.dispose();
  await assert.rejects(reading,{statusCode:503});
});
