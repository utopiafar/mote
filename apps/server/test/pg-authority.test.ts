import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import test from 'node:test';
import {EvidenceStore} from '../src/evidence-store.js';
import {BackgroundModelAuthorization} from '../src/background-model-authorization.js';
import {JobQueue} from '../src/job-queue.js';

async function setup(t:import('node:test').TestContext){
  const dir=await mkdtemp('/tmp/mote-pg-authority-');
  const store=await EvidenceStore.open(dir,{databaseUrl:''});
  const authority=new BackgroundModelAuthorization(store,()=>[]);
  const engine=new JobQueue(store);
  engine.bindModelAuthority(authority);
  t.after(async()=>{await engine.close();authority.close();await store.close();await rm(dir,{recursive:true,force:true});});
  return {store,authority,engine};
}

test('authorization commands serialize revisions and invalidate outstanding disclosures only after commit',async t=>{
  const {store,authority}=await setup(t);
  assert.deepEqual(await authority.view(),{state:'on',revision:0,excludedSourceIds:[]});
  await store.db.transaction(async()=>{
    await authority.receive('generated-original',{sourceId:'source'});
    authority.derive('generated-derived',['generated-original']);
  });
  await authority.automatic('generated-work',['generated-derived'],'image');
  const start=Promise.withResolvers<AbortSignal>(),release=Promise.withResolvers<void>();
  const late=authority.run('generated-work',async signal=>{
    await authority.assertDisclosure(()=>[{sourceId:'extra'}]);
    start.resolve(signal);
    await release.promise;
    return 'late';
  });
  const signal=await start.promise;
  const command={revision:0,operationId:randomUUID(),action:'exclude',excludedSourceIds:['extra']};
  try{
    await assert.rejects(store.db.transaction(async()=>{
      await authority.command(command);
      assert.equal(signal.aborted,false);
      throw Error('undo');
    }),/undo/);
    assert.equal(signal.aborted,false);
    const result=await authority.command(command);
    assert.equal(signal.aborted,true);
    assert.deepEqual(await authority.command(command),result);
    const updates=await Promise.allSettled(['on','off'].map(action=>authority.command({revision:1,operationId:randomUUID(),action})));
    assert.equal(updates.filter(item=>item.status==='fulfilled').length,1);
    assert.equal((await authority.view()).revision,2);
  }finally{release.resolve();}
  await assert.rejects(late);
});

test('aborted receipts, lineage and automatic step authority never leak across savepoints',async t=>{
  const {authority,store,engine}=await setup(t);
  await store.db.transaction(async()=>{
    await authority.receive('original',{sourceId:'private'},false);
    await assert.rejects(store.db.transaction(async()=>{
      authority.derive('derived',['original']);
      assert.equal(await authority.deniedOriginal('derived'),true);
      throw Error('undo');
    }),/undo/);
    assert.deepEqual(authority.roots('derived'),['derived']);
  });
  assert.equal(await authority.deniedOriginal('original'),true);
  engine.register({kind:'fixture.authority',pool:'generated',concurrency:()=>1,validate:()=>true,execute:async()=>1,commit:()=>{}});
  await assert.rejects(authority.automaticCommand('generated',['other'],'semantic',async()=>{
    await engine.enqueue('generated','fixture.authority',{},{id:'generated-step'});
    assert.equal(await authority.stepAuthority('generated-step'),'generated');
    throw Error('undo');
  }),/undo/);
  assert.equal(await engine.get('generated-step'),undefined);
  assert.equal(await authority.stepAuthority('generated-step'),undefined);
  assert.equal(authority.automaticTriggers('generated','semantic'),undefined);
});

test('a source excluded during an automatic execution blocks its grant and result',async t=>{
  const {authority,store,engine}=await setup(t);
  await store.db.transaction(async()=>{await authority.receive('original',{sourceId:'source'});});
  const start=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  let committed=false;
  engine.register({kind:'fixture.authority',pool:'generated',concurrency:()=>1,validate:()=>true,execute:async()=>{
    start.resolve();await release.promise;return 1;
  },commit:()=>{committed=true;}});
  const id=await authority.automaticCommand('work',['original'],'semantic',()=>engine.enqueue('generated','fixture.authority',{}));
  const work=engine.drain([id]);
  await start.promise;
  try{await authority.command({action:'exclude',revision:0,operationId:randomUUID(),excludedSourceIds:['source']});}finally{release.resolve();}
  await work;
  assert.equal(committed,false);
  assert.notEqual((await engine.get(id))?.state,'succeeded');
  assert.equal(await authority.deniedOriginal('original'),true);
});

import {ModelAuthorizationHost,captureModelIdentity} from '../src/model-authorization-host.js';
import {MaterialStore} from '../src/materials.js';
import {captureSchema} from '@mote/shared';

test('automatic source checks resolve live capture lineage and abort deferred reads on exclusion',async t=>{
  const {store,authority}=await setup(t);
  const host=new ModelAuthorizationHost(authority,store,new MaterialStore(store));
  const id=randomUUID();
  await store.ingest(captureSchema.parse({id,capturedAt:'2026-09-24T01:03:00Z',platform:'import',source:'note',deviceId:'generated',deviceName:'Generated',durationMs:0,ocrText:'Generated disclosure'}));
  assert.deepEqual(await host.evidenceTriggers([id,id]),[captureModelIdentity(id)]);
  assert.deepEqual(await host.disclosure([id]),[{sourceId:'device:generated'}]);
  const started=Promise.withResolvers<AbortSignal>(),release=Promise.withResolvers<void>();
  const result=host.automatic('generated','semantic',['other'],async signal=>{
    await host.assertEvidence([id]);
    started.resolve(signal);
    await release.promise;
  });
  const signal=await started.promise;
  try{
    await authority.command({revision:0,action:'exclude',operationId:randomUUID(),excludedSourceIds:['device:generated']});
    assert.equal(signal.aborted,true);
  }finally{release.resolve();}
  await assert.rejects(result);
  assert.deepEqual(await authority.freshTriggers([captureModelIdentity(id)],'semantic'),[]);
});

import {createModelEvidenceAuthority} from '../src/model-evidence-authority.js';
import {Conversations} from '../src/conversations.js';
import {resolveDependencies} from '../src/conversation-lineage.js';
import {SourceStore} from '../src/sources.js';
import {FileStore} from '../src/files.js';
import {EvidenceReader} from '../src/evidence-reader.js';

test('interactive model boundaries await current source selection, explicit evidence and lazy scope checks',async t=>{
  const {store,authority:authorization}=await setup(t);
  const sources=new SourceStore(store),files=new FileStore(store,sources);
  t.after(async()=>{await files.close();});
  const reader=new EvidenceReader(store,sources,files);
  const host=new ModelAuthorizationHost(authorization,store,new MaterialStore(store),files);
  const conversations=new Conversations(store);
  const authority=createModelEvidenceAuthority({reader,conversations,sourceContexts:sources.contexts,host,authorization,
    resolveLineage:value=>resolveDependencies(store,value),readEvidence:ids=>store.evidence(ids)});
  await sources.register({id:'generated',name:'Generated',deviceId:'device',kind:'upload',platform:'import',retention:'archive',enabled:true});
  const {id}=await sources.upsert('generated',{externalId:'record',revision:'1',observedAt:'2026-09-16T00:00:00Z',kind:'message',layer:'original',text:'Generated'});
  const input={question:'Generated',executionLane:'interactive' as const,evidenceIds:[id],sourceIds:['generated']};
  assert.deepEqual(await authority.selectedQuerySources(['missing','generated','generated']),['generated']);
  await authority.assert(input);
  await authority.assertAsync(input);
  const outside={...input,sourceIds:[]};
  await assert.rejects(authority.assert(outside),/context_evidence_restricted/);
  await assert.rejects(authority.assertAsync({...input,assertContextAuthority:async()=>{throw Error('withdrawn');}}),/withdrawn/);
  await sources.update('generated',{enabled:false});
  assert.deepEqual(await authority.selectedQuerySources(['generated']),[]);
  await assert.rejects(authority.assert(input),/context_evidence_restricted/);
  await assert.rejects(authority.assertAsync(input),/context_evidence_restricted/);
});
