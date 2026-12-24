import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {EvidenceStore} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {ArchivedFileStore} from '../src/archived-files.js';
import {gmailSyncState} from '../src/connectors/gmail-state.js';
import {mcpImportState} from '../src/connectors/mcp-import-state.js';
import {larkDocumentState} from '../src/connectors/lark-state.js';
import {recordingState,recordingWorkReadModel} from '../src/connectors/recording-state.js';
import {JobQueue} from '../src/job-queue.js';

async function setup(t:import('node:test').TestContext){
  const dir=await mkdtemp('/tmp/mote-pg-connectors-'),store=await EvidenceStore.open(dir,{databaseUrl:''});
  const queue=new JobQueue(store),sources=new SourceStore(store);
  t.after(async()=>{await queue.close();await store.close();await rm(dir,{recursive:true,force:true});});
  await sources.register({id:'generated',name:'Generated source',platform:'import',deviceId:'generated',kind:'custom',enabled:true});
  return {store,sources,queue};
}

test('Gmail and MCP memberships commit with the unified source batch, including empty results',async t=>{
  const {store,sources}=await setup(t),mail=gmailSyncState(store),mcp=mcpImportState(store);
  const item={externalId:'generated:part',observedAt:'2026-07-09T00:00:00Z',revision:'1',kind:'message' as const,layer:'original' as const,text:'Generated email'};
  await assert.rejects(mcp.transaction(async()=>{
    await sources.upsert('generated',item);
    await mail.touchMember('generated','generated','first');
    await mcp.save('generated','scope','["generated"]');
    throw Error('rollback');
  }),/rollback/);
  assert.deepEqual(await mail.staleMembers('generated','second'),[]);
  assert.deepEqual(await mail.partIds('generated','generated'),[]);
  assert.equal(await mcp.members('generated','scope'),undefined);
  await sources.upsert('generated',item);
  await mail.touchMember('generated','generated','first');
  assert.deepEqual(await mail.partIds('generated','generated'),['generated:part']);
  assert.deepEqual(await mail.staleMembers('generated','second'),['generated']);
  await mcp.transaction(async()=>{await mail.forgetMember('generated','generated');await mcp.save('generated','scope','[]');});
  assert.equal(await mcp.members('generated','scope'),'[]');
  assert.deepEqual(await mail.staleMembers('generated','second'),[]);
});

test('Lark aliases share identity within an account, while forgotten pending keys are removed across its scopes only',async t=>{
  const {store}=await setup(t);
  const first=larkDocumentState(store,'generated%_','generated','one'),second=larkDocumentState(store,'generated%_','generated','two');
  const unrelated=larkDocumentState(store,'generated-other','generated','one');
  assert.equal(await first.sourceExists(),true);
  await first.set('alias:token','document');
  assert.equal(await second.get<string>('alias:token'),'document');
  for(const state of [first,second,unrelated])await state.set('pending:token',{error:'generated'});
  await second.set('pending:keep',{});
  assert.equal(await second.count('pending:',true),1);
  assert.deepEqual((await second.rows('pending:',1)).map(row=>row.key),['pending:keep']);
  await store.db.run("INSERT INTO connector_sync_state(id,item_id,kind,revision) VALUES('ffg:generated:document','generated','file_forgotten','document')");
  await first.sweepForgotten();
  assert.equal(await first.count('pending:'),0);
  assert.equal(await second.count('pending:'),1);
  assert.equal(await unrelated.count('pending:'),1);
});

test('recording receipt rollback, scan watermarks and work pages share the current epoch',async t=>{
  const {store,queue}=await setup(t),state=recordingState(store,new ArchivedFileStore(store)),work=recordingWorkReadModel(store);
  const observedAt='2026-07-09T00:00:00.000Z',meta={id:'recording',title:'Generated',durationMs:1};
  await assert.rejects(store.db.transaction(async()=>{
    await state.exportReceipt('generated',meta.id,'file',meta,observedAt,'empty');
    await state.advanceCursor('generated','first',observedAt,10);
    throw Error('rollback');
  }),/rollback/);
  assert.equal(await state.cursor('generated','first'),undefined);
  assert.equal((await state.counts('generated')).empty,0);
  await state.exportReceipt('generated',meta.id,'file',meta,observedAt,'empty');
  assert.equal((await state.exports('generated'))[0].observed_at,observedAt);
  await state.advanceCursor('generated','first',observedAt,10);
  await state.advanceCursor('generated','first',observedAt,0);
  assert.equal((await state.cursor('generated','first'))?.full_at,10);
  assert.equal(await state.cursor('generated','second'),undefined);
  const kind='generated.recording';
  queue.register({kind,pool:'generated',concurrency:()=>1,validate:()=>true,execute:async()=>{},commit:()=>{}});
  for(const id of ['a','b','c'])await queue.enqueue('generated',kind,{epoch:'first',id},{id});
  assert.equal(await work.count([kind],['waiting'],'first'),3);
  const [head]=await work.steps([kind],'first',{limit:1});
  assert.equal(head.id,'c');
  assert.deepEqual((await work.steps([kind],'first',{limit:2,cursor:head.rowid})).map(row=>row.id),['b','a']);
});
