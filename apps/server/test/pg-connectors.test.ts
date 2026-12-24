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

import {randomUUID} from 'node:crypto';
import {transcriptSchema} from '@mote/shared';
import {RecordingConnector} from '../src/connectors/recordings.js';
import {FileStore} from '../src/files.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {GmailConnector} from '../src/connectors/gmail.js';
import {gmailContext} from '../src/connectors/google-oauth.js';
import {PrivateFile} from '../src/connectors/private-file.js';
import {sha256} from '../src/evidence-store.js';
import {OAuth2Client} from 'google-auth-library';

test('synthetic recording discovery publishes one transcript and its media through real leased jobs',async t=>{
  const {store,sources}=await setup(t);
  const files=new FileStore(store,sources),evidenceReader=new EvidenceReader(store,sources,files);
  const directory=store.directory+'/connector';
  sources.capabilities.register('fixture.recordings',{lifecycle:'continuous',discovery:'provider-list',listening:'polling',readOriginal:'explicit-provider-read',synchronization:'revisions',externalWrite:false});
  const connector=new RecordingConnector({store,sources,files,evidenceReader,config:{dataDir:store.directory,token:randomUUID(),allowedOrigins:[],connectors:{directory}}},{
    id:'fixture',version:'generated',account:async()=>({id:'generated'}),discover:async()=>({ids:['item']}),
    metadata:async()=>({id:'item',title:'Generated recording',durationMs:1000,recordedAt:'2026-09-09T09:00:00Z'}),
    transcript:async()=>({rawText:'Generated words',transcript:transcriptSchema.parse({durationMs:1000,coverage:'full',segments:[{startMs:0,endMs:1000,text:'Generated words'}]})}),
    media:async()=>({mimeType:'audio/wav',bytes:Buffer.from('generated media')}),
  });
  try{
    await connector.init();await connector.connect();
    await connector.select({enabled:true,start:'2026-09-08T00:00:00Z',end:'2026-09-10T00:00:00Z',autoSync:false,backupAudio:true});
    await connector.drain();
    const status=await connector.status();
    assert.equal(status.counts.failed,0,JSON.stringify(status.steps));
    assert.equal(status.counts.transcripts,1);
    assert.equal(status.counts.audio,1);
    assert.equal(status.stepsTotal,4);
    const [recording]=(await connector.items()).items;
    assert.equal(recording.title,'Generated recording');
    assert.ok(recording.audio);
    assert.equal((await connector.disconnect()).connected,false);
    assert.equal((await sources.getSource(status.sourceId!)).enabled,false);
  }finally{await connector.close();await files.close();}
});

test('generated mail full sync and replay use the source transaction and retain the immutable original',async t=>{
  const {store,sources}=await setup(t);
  const directory=store.directory+'/mail',account='generated@example.invalid',sourceId='gmail-'+sha256(account).slice(0,24);
  await sources.register({id:sourceId,name:'Generated',kind:'custom',platform:'import',deviceId:sourceId,retention:'snapshot',enabled:true});
  await new PrivateFile(directory,'gmail.json').write({version:1,account,tokens:{access_token:randomUUID(),refresh_token:randomUUID()}});
  const oauth=new OAuth2Client();
  t.mock.method(oauth,'getAccessToken',async()=>({token:randomUUID()}));
  const ctx=gmailContext({store,sources,config:{dataDir:store.directory,token:randomUUID(),allowedOrigins:[],connectors:{
    directory,googleClientId:randomUUID(),googleClientSecret:randomUUID(),googleRedirectUri:'http://127.0.0.1:39999/callback'}}});
  const mail=new GmailConnector(ctx,{oauthFactory:()=>oauth,fetch:async input=>{
    const path=new URL(String(input)).pathname;
    if(path.endsWith('/profile'))return Response.json({historyId:'1'});
    if(path.endsWith('/messages'))return Response.json({messages:[{id:'abc'}]});
    if(path.endsWith('/history'))return Response.json({historyId:'2',history:[{messages:[{id:'abc'}]}]});
    assert.ok(path.endsWith('/messages/abc'));
    return Response.json({id:'abc',threadId:'thread',internalDate:'1767225600000',payload:{mimeType:'text/plain',
      headers:[{name:'Subject',value:'Generated email'}],body:{data:Buffer.from('Generated words').toString('base64url')}}});
  }});
  try{
    await mail.init();assert.equal((await mail.sync()).imported,1);
    const prior=await sources.getItem(sourceId,'abc:0');
    assert.ok(prior?.document?.fileId);
    assert.equal((await mail.sync()).duplicates,1);
    assert.equal((await sources.getItem(sourceId,'abc:0'))?.document?.fileId,prior.document.fileId);
    await mail.disconnect();
    assert.equal((await sources.getSource(sourceId)).enabled,false);
  }finally{await mail.close();}
});

test('JSONB object order cannot change source revision or original capture identity',async t=>{
  const {sources}=await setup(t);
  const item={externalId:'generated',revision:'stable',observedAt:'2026-04-02T00:00:00.000Z',kind:'message',layer:'original',text:'Generated',
    document:{contentRole:'other',timeBasis:'unknown',originalMetadata:{z:'last',a:'first'}}};
  const first=await sources.upsert('generated',item);
  const retry=await sources.upsert('generated',{...item,document:{...item.document,originalMetadata:{a:'first',z:'last'}}});
  assert.equal(retry.id,first.id);assert.equal(retry.duplicate,true);
  await assert.rejects(sources.upsert('generated',{...item,text:'Changed'}),/different content/);
});
