import {openTestStore} from './helpers/pg-test-harness.js';
import {testScope} from './fixtures/plugin-scope.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {EvidenceStore as Store,sha256} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {FileStore} from '../src/files.js';
import {FileProcessing} from '../src/file-processing.js';
import {Operations} from '../src/operations.js';
import {FileReviews} from '../src/file-reviews.js';
import {fileSummaryInputFingerprint} from '../src/file-summary-lineage.js';
import {fixtureFilePolicy} from './fixtures/file-policy.js';

async function fixture(t:import('node:test').TestContext,held=false,count=1){
  const directory=mkdtempSync(join(tmpdir(),'mote-summary-lineage-')),store=await openTestStore(directory),sources=new SourceStore(store),files=new FileStore(store,sources);
  await sources.register({id:'generated',name:'Generated audio',kind:'local-files',deviceId:'generated',platform:'import',retention:'archive'});
  let start!:()=>void,release!:()=>void,calls=0;const started=new Promise<void>(resolve=>start=resolve),gate=new Promise<void>(resolve=>release=resolve);
  const processing=new FileProcessing(testScope(t),files,{transcribe:async()=>({durationMs:count*1000,segments:Array.from({length:count},(_,i)=>({startMs:i*1000,endMs:(i+1)*1000,text:'Generated launch is complete '+i,speaker:'SPEAKER_0'}))})},async records=>{
    const first=calls++===0;if(held&&first){start();await gate;}
    return {answer:held&&first?'OBSOLETE_HELD_RESPONSE':'CURRENT '+records.map(r=>r.ocrText+' '+JSON.stringify(r.fileEvidence?.speakerAttribution??{})).join('\n'),citations:records.map(r=>({id:r.id}))};
  });
  t.after(async()=>{release();await processing.close();await store.close();rmSync(directory,{recursive:true,force:true});});
  await processing.runtime.ready;const settings={...processing.view().settings,enabled:true,audioProcessor:'audio.http',summarize:true};
  await processing.update({revision:processing.view().revision,settings,policy:fixtureFilePolicy(settings,processing.runtime.registry)});
  const bytes=Buffer.from('Generated audio bytes'),upload=await files.begin({sourceId:'generated',item:{externalId:'generated.wav',revision:'1',observedAt:'2026-10-01T00:00:00Z',kind:'file',layer:'original',title:'Generated',text:'',mimeType:'audio/wav'},sizeBytes:bytes.length,sha256:sha256(bytes)},()=>{});
  await files.part(upload.uploadId,0,bytes,()=>{});const id=(await files.commit(upload.uploadId,()=>{})).id;
  const reviews=new FileReviews(files,processing);
  const correct=async(kind:'manual'|'review'|'speaker',offset=0)=>{
    const chunk=(await files.chunks(id,offset,1))[0],artifactId=chunk.fileEvidence!.artifactId;
    if(kind==='speaker'){await reviews.nameSpeakers(id,{artifactId,names:{SPEAKER_0:'Generated participant'}});return;}
    const originalText=String((await store.db.get('SELECT content_text AS text FROM item_chunks WHERE id=$1', [chunk.id]))!.text);
    if(kind==='manual'){await reviews.correct(id,{artifactId,chunkId:chunk.id,originalText,correctedText:originalText.replace('is complete','is NOT complete')});return;}
    processing.analyze=async()=>({answer:JSON.stringify({suggestions:[{chunkId:chunk.id,original:'is complete',replacement:'is NOT complete',reason:'Generated exact correction'}]}),citations:[{id:chunk.id}]});
    const proposal=await reviews.propose(id,{kind:'terms',offset});await reviews.confirm(id,proposal.id,{action:'accept',selected:[proposal.suggestions[0].id]});
  };
  return {store,files,processing,reviews,id,started,release,correct,calls:()=>calls};
}

for(const kind of ['manual','review','speaker'] as const){
  test(`saved summary retires immediately after ${kind} input change and reprocesses current evidence`,async t=>{
    const f=await fixture(t);await f.processing.tick();const previous=(await f.files.detail(f.id)).artifacts.find((a:any)=>a.kind==='summary')!;assert.ok(previous);
    await f.correct(kind);assert.equal((await f.files.detail(f.id)).artifacts.some((a:any)=>a.kind==='summary'),false);assert.equal((await f.files.detail(f.id)).job.summary_state,'waiting');assert.equal((await new Operations(f.store).detail('file:'+f.id)).operation.state,'waiting');
    await f.processing.tick();const current=(await f.files.detail(f.id)).artifacts.find((a:any)=>a.kind==='summary') as any;assert.ok(current);assert.notEqual(current.id,previous.id);
    assert.equal(current.inputFingerprint,await fileSummaryInputFingerprint(f.files,f.id));assert.match(current.sections[0].answer,kind==='speaker'?/Generated participant/:/NOT complete/);
  });
  test(`held summary cannot commit after ${kind} input change; replacement uses current proof`,async t=>{
    const f=await fixture(t,true),running=f.processing.tick();await f.started;
    const old=(await f.processing.engine.list({operationId:'file:'+f.id,kind:'files.summary'})).items.find(step=>step.state==='running')!;
    await f.correct(kind);f.release();await running;await f.processing.tick();
    // Confirming a review yields before enrolling the replacement, so the
    // shared engine can already own it when tick() discovers no waiting work.
    // Observe that exact durable replacement through its publication commit.
    const fingerprint=await fileSummaryInputFingerprint(f.files,f.id),replacement=(await f.processing.engine.list({operationId:'file:'+f.id,kind:'files.summary'})).items.find(step=>step.input.inputFingerprint===fingerprint)!;
    assert.ok(replacement,'updated evidence enrolls a replacement summary');await f.processing.engine.drain([replacement.id]);assert.equal((await f.processing.engine.get(replacement.id))!.state,'succeeded');
    assert.notEqual((await f.processing.engine.get(old.id))!.state,'succeeded');
    assert.equal(await f.store.db.get("SELECT 1 FROM item_outputs WHERE kind='file_artifact' AND revision='summary' AND metadata_json::text LIKE '%OBSOLETE_HELD_RESPONSE%'"),undefined);
    const current=(await f.files.detail(f.id)).artifacts.find((a:any)=>a.kind==='summary') as any;assert.ok(current);assert.equal(current.inputFingerprint,fingerprint);assert.equal(f.calls(),2,'only the held original and the current replacement call are issued');
    assert.match(current.sections[0].answer,kind==='speaker'?/Generated participant/:/NOT complete/);
  });
}

test('changing a later page while the first page is held never publishes a mixed-input summary',async t=>{
  const f=await fixture(t,true,25),running=f.processing.tick();await f.started;await f.correct('manual',24);f.release();await running;await f.processing.tick();
  const current=(await f.files.detail(f.id)).artifacts.find((a:any)=>a.kind==='summary') as any;
  assert.equal(current.sections.length,2);assert.match(current.sections[1].answer,/NOT complete 24/);
  assert.equal(current.inputFingerprint,await fileSummaryInputFingerprint(f.files,f.id));
  assert.equal(await f.store.db.get("SELECT 1 FROM item_outputs WHERE kind='file_artifact' AND revision='summary' AND metadata_json::text LIKE '%OBSOLETE_HELD_RESPONSE%'"),undefined);
});

test('restart retires summaries missing pinned inputFingerprint or transcriptFingerprint before exposing completion',async t=>{
  const f=await fixture(t);await f.processing.tick();
  await f.store.db.run("UPDATE item_outputs SET metadata_json=(metadata_json #- '{inputFingerprint}') WHERE kind='file_artifact' AND revision='summary'");
  await f.processing.close();const restarted=new FileProcessing(testScope(t),f.files,undefined,async records=>({answer:'Generated replacement after restart',citations:records.map(record=>({id:record.id}))}));
  try{
    await restarted.prepare();assert.equal((await f.files.detail(f.id)).artifacts.some((a:any)=>a.kind==='summary'),false);
    await restarted.tick();const current=(await f.files.detail(f.id)).artifacts.find((a:any)=>a.kind==='summary') as any;assert.equal(current.inputFingerprint,await fileSummaryInputFingerprint(f.files,f.id));
  }finally{await restarted.close();}
  await f.store.db.run("UPDATE item_outputs SET metadata_json=(metadata_json #- '{transcriptFingerprint}') WHERE kind='file_artifact' AND revision='summary'");
  const restarted2=new FileProcessing(testScope(t),f.files,undefined,async records=>({answer:'Generated replacement without legacy transcript fallback',citations:records.map(record=>({id:record.id}))}));
  try{
    await restarted2.prepare();assert.equal((await f.files.detail(f.id)).artifacts.some((a:any)=>a.kind==='summary'),false,'summaries without transcriptFingerprint must be retired rather than using legacy fallback');
    await restarted2.tick();const regenerated=(await f.files.detail(f.id)).artifacts.find((a:any)=>a.kind==='summary') as any;assert.ok(regenerated.transcriptFingerprint);
  }finally{await restarted2.close();}
});


test('an upgrade preserves the exact legacy summary input hash when no source description has been declared',async t=>{
 const f=await fixture(t);await f.processing.tick();const hash=createHash('sha256');
 for(const record of await f.files.chunks(f.id))hash.update(JSON.stringify([record.id,record.ocrText,record.fileEvidence]));
 const legacyHash=hash.digest('hex');assert.equal(await fileSummaryInputFingerprint(f.files,f.id),legacyHash);
 const summary=(await f.files.detail(f.id)).artifacts.find((item:any)=>item.kind==='summary')!;await f.processing.close();let newCalls=0;
 const restarted=new FileProcessing(testScope(t),f.files,undefined,async records=>{newCalls++;return {answer:'Unexpected historical model call',citations:records.map(record=>({id:record.id}))};});
 try{await restarted.tick();assert.equal(newCalls,0);assert.equal((await f.files.detail(f.id)).artifacts.find((item:any)=>item.kind==='summary')?.id,summary.id);}finally{await restarted.close();}
});
