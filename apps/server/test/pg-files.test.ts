import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import test from 'node:test';
import {transcriptSchema} from '@mote/shared';
import {ArchivedFileStore} from '../src/archived-files.js';
import {storedCaptureLibraryVersion} from '../src/capture-library-version.js';
import {EvidenceStore,sha256} from '../src/evidence-store.js';
import {FileAttachments,fileAttachmentParent,fileAttachmentChildren} from '../src/file-attachments.js';
import {writeFileTranscriptChunks} from '../src/file-transcript-chunks.js';
import {FileStore} from '../src/files.js';
import {retrieveMatches} from '../src/pg-retrieval.js';
import {browseSourceCatalog} from '../src/source-catalog.js';
import {SourceStore} from '../src/sources.js';
import {storageBreakdown,storageSummary} from '../src/storage-reads.js';
import {scanVectors} from '../src/vector-work.js';

async function setup(t:import('node:test').TestContext){
  const dir=mkdtempSync('/tmp/mote-pg-files-');
  const store=await EvidenceStore.open(dir,{databaseUrl:''});
  t.after(async()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
  const sources=new SourceStore(store);
  const files=new FileStore(store,sources);
  t.after(async()=>{await files.close();});
  await sources.register({id:'generated',name:'Generated',deviceId:'device',kind:'upload',platform:'import',retention:'archive',enabled:true});
  return {store,sources,files};
}
test('source revisions protect receipts, context version and authorization under concurrent replay',async t=>{
  const {store,sources}=await setup(t),peer=new SourceStore(store);
  const item={externalId:'ref',revision:'1',observedAt:'2026-09-16T00:00:00Z',kind:'message',layer:'original',text:'每日记录'};
  const results=await Promise.all([sources.upsert('generated',item),peer.upsert('generated',item)]);
  assert.equal(results.filter(r=>!r.duplicate).length,1);
  await assert.rejects(sources.upsert('generated',{...item,text:'different'}),{statusCode:409});
  const current=await sources.upsert('generated',{...item,revision:'2',text:'新的内容'});
  assert.equal((await sources.getItem('generated','ref'))?.captureId,current.id);
  assert.deepEqual(await store.search({query:'每日记录'}),[]);
  await sources.updateContext('generated',{expectedVersion:0,description:'Generated description'});
  await assert.rejects(sources.updateContext('generated',{expectedVersion:0,description:'Conflict'}),{statusCode:409});
  await sources.update('generated',{enabled:false});
  assert.equal((await store.evidence([current.id])).length,0);
  await assert.rejects(sources.upsert('generated',item),{statusCode:409});
});

test('file parts survive restart, scope changes fence commit, chunks use model-scoped vectors',async t=>{
  const {store,sources,files}=await setup(t),bytes=Buffer.from('generated recording');
  const manifest={sourceId:'generated',previousRevision:null,item:{externalId:'generated.wav',revision:'1',
    observedAt:'2026-01-01T00:00:00.000Z',title:'Generated',text:'',kind:'file',layer:'original',mimeType:'audio/wav',
    deleted:false},sizeBytes:bytes.length,sha256:sha256(bytes),relativePath:'generated.wav'};
  const allow=()=>{};
  const first=await files.begin(manifest,allow);
  await files.part(first.uploadId,0,bytes,allow);
  await sources.resetCoverage('generated');
  await assert.rejects(files.commit(first.uploadId,allow),{statusCode:409});
  const upload=await files.begin(manifest,allow);
  await files.part(upload.uploadId,0,bytes,allow);
  await assert.rejects(files.part(upload.uploadId,0,Buffer.alloc(bytes.length),allow),{statusCode:409});
  await files.close();await store.close();
  const reopened=await EvidenceStore.open(store.directory,{databaseUrl:''});
  const f=new FileStore(reopened,new SourceStore(reopened));
  try{
    assert.equal((await f.upload(upload.uploadId,allow)).parts.length,1);
    const ack=await f.commit(upload.uploadId,allow);
    assert.equal((await f.commit(upload.uploadId,allow)).id,ack.id);
    assert.deepEqual(await reopened.assets.read(manifest.sha256),bytes);
    const transcript=transcriptSchema.parse({durationMs:1000,segments:[{startMs:0,endMs:1000,text:'中文测试'}]});
    await reopened.db.transaction(async tx=>{
      await tx.run("INSERT INTO item_outputs(id,item_id,kind,revision) VALUES('056e12d3-7f35-45d7-88a8-0707db3a346a',$1,'file_artifact','transcript')",[ack.id]);
      await writeFileTranscriptChunks(reopened,ack.id,'056e12d3-7f35-45d7-88a8-0707db3a346a',transcript,{kind:'transcript'});
    });
    const hits=await f.search({query:'中文'});
    assert.equal(hits.length,1);
    assert.equal(hits[0].ocrText,'中文测试');
    assert.equal(await f.indexed(hits[0].id,[1,0],'model'),true);
    const [correct,wrong]=await scanVectors({db:reopened.db,queries:['model','other'].map(m=>f.vectorQuery(m,{})),vector:[1,0],limit:10},new AbortController().signal);
    assert.equal(correct.candidates[0].id,hits[0].id);
    assert.equal(wrong.candidates.length,0);
    const args={query:'词',source:'file' as const,sourceIds:['generated']};
    const capture=reopened.vectorQuery('model',args),file=f.vectorQuery('model',args);
    const [scan,fileScan]=await scanVectors({db:reopened.db,queries:[capture,file],vector:[1,0],limit:10},new AbortController().signal);
    const read=()=>retrieveMatches(reopened,f,args,{capture,file,scan,fileScan});
    assert.deepEqual((await read()).map(row=>row.id),[hits[0].id]);
    assert.equal((await f.list({query:'generated'})).items[0].captureId,ack.id);
    assert.equal((await f.fileView(ack.id)).coverage.embedding.status,'unsupported');
    assert.equal(await f.readableHistoricalFile(ack.id),true);
    const reader=f.bytesAsync(ack.id);
    await f.sources.update('generated',{enabled:false});
    await assert.rejects(reader.next(),{statusCode:404});
    assert.deepEqual(await read(),[]);
    assert.equal(await f.indexed(hits[0].id,[0,1],'model'),false);
    await f.sources.update('generated',{enabled:true});
    const active=f.bytesAsync(ack.id);
    assert.deepEqual((await active.next()).value,bytes);
    await f.forget(ack.id);
    assert.equal(await f.indexed(hits[0].id,[0,1],'model'),false);
    assert.equal(await reopened.assets.retained(manifest.sha256),true);
    await active.return(undefined);
    await f.sweep();
    await assert.rejects(reopened.assets.get(manifest.sha256),{statusCode:404});
    assert.deepEqual(await f.search({query:'中文'}),[]);
    await assert.rejects(f.begin(manifest,allow),{statusCode:410});
  }finally{await f.close();await reopened.close();}
});

test('provider file, chunks, processing receipt and speaker sample publish under the same source grant',async t=>{
  const {files,store}=await setup(t);
  const item={externalId:'transcript',title:'Generated',kind:'file' as const,observedAt:'2026-02-01T00:00:00.000Z',deleted:false};
  const transcript=transcriptSchema.parse({durationMs:1000,coverage:'full',segments:[{startMs:0,endMs:1000,text:'音频记录'}]});
  const send=()=>files.transcriptRevision('generated',item,'raw',transcript,()=>{});
  await assert.rejects(store.db.transaction(async()=>{
    await send();
    throw new Error('roll back publication');
  }),/roll back publication/);
  assert.deepEqual(await files.search({query:'音'}),[]);
  const ack=await send();
  assert.equal((await send()).duplicate,true);
  const detail=await files.detail(ack.id);
  assert.equal(detail.job?.state,'succeeded');
  const artifact=detail.artifacts[0].id,name='speaker_samples/SPEAKER_01.wav';
  await files.saveAsset(artifact,name,'audio/wav',Buffer.from('sample'));
  assert.equal((await files.asset(ack.id,artifact,name)).bytes.toString(),'sample');
  assert.equal((await files.chunks(ack.id))[0].ocrText,'音频记录');
  await files.forget(ack.id);
  await assert.rejects(files.asset(ack.id,artifact,name),{statusCode:404});
});

test('archived attachments deduplicate, export verified bytes and honor live capture links during GC',async t=>{
  const {store}=await setup(t),archive=new ArchivedFileStore(store);
  const input={name:'test.txt',mimeType:'text/plain',bytes:Buffer.from('Generated text')};
  const [a,b]=await Promise.all([archive.put(input),archive.put(input)]);
  assert.equal(a.id,b.id);
  const n={id:randomUUID(),deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',
    capturedAt:'2026-09-20T20:00:00Z',durationMs:0,ocrText:'generated'};
  await store.ingest(n,()=>archive.attach(n.id,[a.id,a.id]));
  assert.deepEqual((await archive.listForCapture(n.id)).map(r=>r.id),[a.id]);
  assert.equal((await archive.removeUnreferenced([b.id],new Set())).files,0);
  const data=await archive.exportPortable();
  assert.deepEqual(archive.preparePortable(data)[0].bytes,input.bytes);
  assert.throws(()=>archive.preparePortable([{...data[0],dataBase64:'AA=='}]),/checksum/);
  const summary=await storageSummary(store);
  assert.equal(summary.captures,1);
  assert.equal(summary.fileBytes,input.bytes.length);
  assert.equal(summary.assetBytes,input.bytes.length);
  assert.ok((await storageBreakdown(store)).bytes>0);
  await store.delete(n.id);
  assert.equal((await archive.removeUnreferenced([a.id],new Set())).files,1);
  await assert.rejects(archive.get(a.id),{statusCode:404});
  await archive.restorePortable(archive.preparePortable(data));
  assert.deepEqual(await archive.read(a.id),input.bytes);
});

test('attachment grant and identity end when their parent is forgotten',async t=>{
  const {store,files,sources}=await setup(t);
  const archive=new ArchivedFileStore(store),links=new FileAttachments(files);
  const file=await archive.put({name:'attachment.txt',mimeType:'text/plain',bytes:Buffer.from('Generated text')});
  const item={externalId:'with-attachment',revision:'1',observedAt:'2026-09-16T00:00:00Z',kind:'message',
    layer:'original',text:'Generated parent',document:{attachments:[{id:file.id,mimeType:file.mimeType,name:file.name}]}};
  const parent=await sources.upsert('generated',item);
  await archive.attach(parent.id,[file.id]);
  assert.match((await storedCaptureLibraryVersion(store,parent.id))!,/^[a-f0-9]{64}$/);
  const child=await links.prepare(parent.id,file.id,{},()=>{});
  assert.equal((await fileAttachmentParent(store,child.captureId))?.record.id,parent.id);
  assert.equal((await fileAttachmentChildren(store,parent.id))[0].record.id,child.captureId);
  await store.forget(parent.id);
  assert.equal(await fileAttachmentParent(store,child.captureId),undefined);
  assert.equal(await files.readableFile(child.captureId),undefined);
  assert.equal(await store.db.get('SELECT id FROM files WHERE id=$1',[child.captureId]),undefined);
  assert.equal(await storedCaptureLibraryVersion(store,parent.id),undefined);
});

test('archive revalidates all parent origins when a source is paused, restored and then unregistered',async t=>{
  const {store,sources}=await setup(t);
  const {id}=await sources.upsert('generated',{externalId:'text',revision:'1',observedAt:'2026-09-16T00:00:00Z',
    kind:'message',layer:'original',text:'Private fixture'});
  const fingerprint=(await store.archive.fingerprint(id))!;
  const output={kind:'segment',text:'Generated',metadata:{}};
  await store.archive.save('parent','group','1',output,[{id,fingerprint}],'generated','1','fp');
  const child=()=>store.archive.save('child','group2','1',output,[],'generated','1','fp',[],[{id:'parent',revision:'1'}]);
  await child();
  assert.equal((await store.archive.page({sourceIds:['generated']})).items.length,2);
  await sources.update('generated',{enabled:false});
  assert.equal(await store.archive.get('child'),undefined);
  assert.deepEqual((await store.archive.page()).items,[]);
  await assert.rejects(child(),/evidence_changed/);
  await sources.update('generated',{enabled:true});
  assert.equal((await store.archive.get('child'))?.text,'Generated');
  await sources.update('generated',{retention:'reference'});
  assert.deepEqual(await sources.history('generated','text'),[]);
  assert.equal(await store.archive.get('child'),undefined);
  assert.deepEqual(await store.search({query:'Private'}),[]);
  await sources.update('generated',{retention:'archive'});
  assert.equal((await sources.history('generated','text'))[0]?.captureId,id);
  await sources.deleteSource('generated');
  assert.deepEqual(await store.historicalEvidence([id]),[]);
  assert.deepEqual(await store.evidence([id]),[]);
  assert.deepEqual((await store.archive.page()).items,[]);
});

test('catalog seeks over authorized current heads and discards pages raced by a pause',async t=>{
  const {sources,store}=await setup(t);
  const add=(path:string,title:string)=>sources.upsert('generated',{externalId:path,revision:'1',
    observedAt:'2026-09-16T00:00:00Z',title,kind:'file',layer:'snapshot',text:'Generated',
    uri:'file:///fixture/'+path+'?discarded=true#ignore'});
  await add('a/a','A');
  const hidden=await add('a/b','B');
  await add('b/c','C');
  const browse=(input:{parent?:string;cursor?:string},authorize:(id:string)=>boolean|Promise<boolean>=id=>id!==hidden.id)=>
    browseSourceCatalog(store.db,'generated',{...input,limit:1},authorize);
  const first=await browse({});
  assert.deepEqual(first.directories,[{parent:'file:///fixture/a/',files:1,indexed:1}]);
  assert.equal((await browse({cursor:first.nextCursor!})).directories[0].parent,'file:///fixture/b/');
  const args={parent:first.directories[0].parent};
  const files=await browse(args,()=>true);
  assert.equal(files.items[0].title,'A');
  assert.equal((await browse({...args,cursor:files.nextCursor!},()=>true)).items[0].title,'B');
  let paused=false;
  const page=await browse({},async()=>{
    if(!paused){paused=true;await sources.update('generated',{enabled:false});}
    return true;
  });
  assert.deepEqual(page.directories,[]);
});

test('portable JSON refuses incomplete exports and rechecks attachment grants after reading bytes',async t=>{
  const {store,sources}=await setup(t);
  class RevokingArchive extends ArchivedFileStore {
    override async *bytesAsync(id:string){
      yield* super.bytesAsync(id);
      await sources.update('generated',{enabled:false});
    }
  }
  const archive=new ArchivedFileStore(store);
  const attachment=await archive.put({name:'test.txt',bytes:Buffer.from('synthetic')});
  const {id}=await sources.upsert('generated',{externalId:'parent',revision:'1',observedAt:'2026-09-16T00:00:00Z',
    kind:'message',layer:'original',text:'Generated parent'});
  await archive.attach(id,[attachment.id]);
  await store.db.run("INSERT INTO item_outputs(id,item_id,kind) VALUES('generated-product',$1,'image_product')",[id]);
  await assert.rejects(archive.exportPortable(),{statusCode:409,message:/backup/});
  await store.db.run("DELETE FROM item_outputs WHERE id='generated-product'");
  await store.db.run("INSERT INTO file_control_state(id,item_id,kind) VALUES('generated-version',$1,'file_version')",[id]);
  await assert.rejects(archive.exportPortable(),{statusCode:409,message:/backup/});
  await store.db.run("DELETE FROM file_control_state WHERE id='generated-version'");
  assert.equal((await archive.exportPortable()).length,1);
  await assert.rejects(new RevokingArchive(store).exportPortable(),{statusCode:409});
  await assert.rejects(archive.exportPortable(),{statusCode:409});
});

test('transcript corrections serialize conflicting owners, invalidate summaries and preserve current attribution',async t=>{
  const {store,files}=await setup(t);
  const {FileReviews,latestFileTranscript}=await import('../src/file-reviews.js');
  const {fileSummaryInputFingerprint}=await import('../src/file-summary-lineage.js');
  const item={externalId:'generated-correction',title:'Generated',kind:'file' as const,observedAt:'2026-02-01T00:00:00.000Z',deleted:false};
  const transcript=transcriptSchema.parse({durationMs:1000,coverage:'full',segments:[{startMs:0,endMs:1000,text:'Generated transcript',speaker:'SPEAKER_01'}]});
  const {id}=await files.transcriptRevision('generated',item,'raw',transcript,()=>{});
  const {artifactId}=await latestFileTranscript(files,id);
  const [chunk]=await files.chunks(id,0,1);
  const notified:string[]=[];
  const reviews=new FileReviews(files,{analyze:async()=>{throw Error('No model expected');},refreshSummaryReceipt:async key=>{
    assert.equal(store.db.inTransaction,false);
    notified.push(key);
  }});
  const before=await fileSummaryInputFingerprint(files,id);
  await reviews.nameSpeakers(id,{artifactId,names:{SPEAKER_01:'Generated'}});
  assert.notEqual(await fileSummaryInputFingerprint(files,id),before);
  await store.db.run("INSERT INTO item_outputs(id,item_id,kind,revision) VALUES($1,$2,'file_artifact','summary')",[randomUUID(),id]);
  const edits=await Promise.allSettled(['first','second'].map(correctedText=>reviews.correct(id,{
    artifactId,chunkId:chunk.id,originalText:'Generated transcript',correctedText,
  })));
  assert.equal(edits.filter(result=>result.status==='fulfilled').length,1);
  assert.equal(edits.find(result=>result.status==='rejected')?.reason.statusCode,409);
  const current=await latestFileTranscript(files,id);
  assert.ok(['first','second'].includes(current.transcript.segments[0].text));
  assert.notEqual(current.artifactId,artifactId);
  const {fileExportEntries}=await import('../src/file-export.js');
  const entries=await fileExportEntries(files,id);
  const manifest=JSON.parse(entries.find(entry=>entry.name==='manifest.json')!.bytes.toString());
  assert.equal(manifest.selectedTranscript.artifactId,current.artifactId);
  assert.ok(entries.some(entry=>entry.name==='artifacts/'+artifactId+'.json'));
  await assert.rejects(fileExportEntries(files,id,32),{statusCode:413});
  assert.equal((await files.speakerAttributions(id,current.artifactId)).SPEAKER_01.name,'Generated');
  assert.equal(await store.db.get("SELECT 1 FROM item_outputs WHERE revision='summary' AND current"),undefined);
  assert.deepEqual(notified,[id,id]);
  assert.deepEqual((await reviews.list(id)).items,[]);
});

test('file review proposals revalidate source authority after generated analysis',async t=>{
  const {store,files,sources}=await setup(t);
  const {FileReviews}=await import('../src/file-reviews.js');
  const item={externalId:'generated-review',title:'Generated',kind:'file' as const,observedAt:'2026-02-01T00:00:00.000Z',deleted:false};
  const transcript=transcriptSchema.parse({durationMs:1000,coverage:'full',segments:[{startMs:0,endMs:1000,text:'Generated review'}]});
  const {id}=await files.transcriptRevision('generated',item,'raw',transcript,()=>{});
  let analyzed=false;
  const reviews=new FileReviews(files,{analyze:async()=>{
    analyzed=true;
    await sources.update('generated',{enabled:false});
    return {answer:'{"suggestions":[]}',citations:[],trace:[],runId:randomUUID()};
  },refreshSummaryReceipt:()=>{}});
  await assert.rejects(reviews.propose(id,{kind:'terms'}),{statusCode:409});
  assert.ok(analyzed);
  assert.equal(await store.db.get("SELECT id FROM item_outputs WHERE kind='file_review'"),undefined);
});

test('playback waits for source checks and a retired grant cannot authorize a late response',async()=>{
  const {PlaybackGrants}=await import('../src/plugins/files-source.js');
  const grants=new PlaybackGrants(),id=randomUUID();
  const {token}=grants.issue(id,'generated',async()=>{await Promise.resolve();grants.retire();});
  assert.equal(await grants.verify(id,token),false);
  const next=new PlaybackGrants(),issued=next.issue(id,'generated',async()=>{throw Error('revoked');});
  assert.equal(await next.verify(id,issued.token),false);
});

test('image upload commits a single pinned file input and erases it with its original',async t=>{
  const {store,files}=await setup(t);
  const bytes=await (await import('sharp')).default({create:{width:12,height:12,channels:3,background:'#1188aa'}}).png().toBuffer();
  const input={sourceId:'generated',previousRevision:null,item:{externalId:'image.png',revision:'1',
    observedAt:'2026-11-07T00:00:00Z',kind:'file',layer:'original',mimeType:'image/png',title:'Generated',text:''},
    relativePath:'image.png',sizeBytes:bytes.length,sha256:sha256(bytes)};
  await store.db.run("INSERT INTO runtime_state(key,value) VALUES('perception-effective',$1)",[JSON.stringify({understandingEnabled:false})]);
  const allow=()=>{},session=await files.begin(input,allow);
  await files.part(session.uploadId,0,bytes,allow);
  const first=await files.commit(session.uploadId,allow);
  assert.equal((await files.commit(session.uploadId,allow)).id,first.id);
  const read=()=>store.db.all(`SELECT item_id,revision,content_text,metadata_json->>'adapter' adapter,
    metadata_json->>'mime' mime,metadata_json->'understanding_enabled' enabled FROM pipeline_work_queue
    WHERE kind='image_input' AND current`);
  assert.deepEqual(await read(),[{item_id:first.id,revision:'generated',content_text:input.sha256,
    adapter:'mote.file-image',mime:'image/png',enabled:0}]);
  await files.forget(first.id);
  assert.deepEqual(await read(),[]);
});

test('history accepts an unscoped device note only while the original is visible',async t=>{
  const {store}=await setup(t),id=randomUUID();
  await store.ingest({id,deviceId:'generated-local',deviceName:'Generated',platform:'import',source:'note',
    capturedAt:'2026-09-20T20:00:00Z',durationMs:0,ocrText:'generated private note'});
  const read=async ()=>(await store.historicalEvidence([id],true)).map(row=>row.id);
  assert.deepEqual(await read(),[id]);
  for(const flag of [true,false]){
    await store.db.run('UPDATE items SET privacy_excluded=$1 WHERE id=$2',[flag,id]);
    assert.deepEqual(await read(),flag?[]:[id]);
  }
  await store.delete(id);
  assert.deepEqual(await read(),[]);
});
