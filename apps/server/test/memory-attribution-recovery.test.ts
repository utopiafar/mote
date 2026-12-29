import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import sharp from 'sharp';
import {SINGLE_PASS_PERSONAL_RECIPE} from '../src/memory-range-selection-policy.js';
import {memoryImageGrants} from '../src/memory-image-grants.js';
import {at,autonomyFixture,dialogue,fact,observation,prompt,question,quote,range,type AutonomyFixture} from './fixtures/memory-autonomy.js';
import {possible,published,roster,supported} from './fixtures/memory-attribution-review.js';
import {commands,historical,waiting} from './fixtures/memory-historical-wait.js';
import {assessment,checked} from './fixtures/memory-semantic.js';
import {uploadMemoryImage} from './fixtures/memory-image-intake.js';
import {withFixtureOwnerModelWork} from './fixtures/model-authorization.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';

const permission='May I send the restricted draft to the editor?';
const restricted='Sharing this draft with the editor requires the owner’s permission.';
const additional=(id:string)=>observation(id,quote,'A participant reported testing the amber lens.');
const noOwnerActivity=async(f:AutonomyFixture)=>{
  for(const table of ['owner_question_replies','context_annotations','action_proposals','voiceprint_profiles']){
    assert.equal((await f.node.store.db.get('SELECT count(*) n FROM '+table))!.n,0,table);
  }
};

for(const legacy of [false,true])for(const purpose of ['permission','decision','external_action'] as const){
  test('R8 empty assessment cannot retire a '+(legacy?'legacy untyped ':'typed ')+purpose+' wait',async t=>{
    const f=await autonomyFixture(t);
    const old=await waiting(t,f,'private',{text:restricted,authored:true,proposal:id=>({
      ...question(id,restricted,{permission,decision:'Do you choose to keep the draft private?',
        external_action:'Should I send the draft to the editor now?'}[purpose]).question,
      ...(!legacy?{purpose}:{}),reason:'Only the owner may decide whether to share.'})});
    assert.equal(old.job.memoryCount,0);
    f.respond(()=>({json:{memories:[]}}));
    const response=await old.retry();
    if(response.statusCode===202)await f.node.memoryPipeline.run(old.job.id);
    f.check();
    assert.deepEqual(await old.read(),old.pending);
    assert.deepEqual(await f.checkpoints(),[]);
    assert.deepEqual(await published(f),[]);
    if(legacy){
      assert.ok([409,202].includes(response.statusCode),response.body);
      assert.ok(f.calls.length<=3);
    }else{
      assert.equal(response.statusCode,409,response.body);assert.equal(f.calls.length,0);
    }
    await noOwnerActivity(f);
  });
}

const trialReplay=[assessment('T01','attribution_only'),assessment('presented','attribution_only')];

for(const corrected of [false,true]){
  test('R8 reason drift cannot duplicate a '+(corrected?'corrected':'published')+' claim in partial replay',async t=>{
    const f=await autonomyFixture(t);
    const old=await waiting(t,f,'partial',{memories:id=>[observation(id)]});
    assert.equal(old.job.memoryCount,1);
    const previous=await f.node.memories.get(old.job.memoryIds[0]);
    let kept=previous;
    if(corrected){
      const response=await f.api('POST','/api/memories/'+previous.id+'/correct',{version:previous.version,
        title:'Corrected trial',statement:'The move indoors was planned but did not happen.'});
      assert.equal(response.statusCode,200,response.body);kept=await f.node.memories.get(response.json().id);
    }
    const duplicate=observation(old.a.id);
    duplicate.admission.reason='Different explanation of the same trial conditions';
    f.respond(()=>({json:{memories:[duplicate,additional(old.a.id)],coverage:[checked('T01',[0,1])],
      attributionAssessments:trialReplay}}));
    const retry=await old.retry();assert.equal(retry.statusCode,202,retry.body);
    const done=await f.node.memoryPipeline.run(old.job.id);f.check();
    assert.equal(done.status,'completed',done.errorCode);
    assert.deepEqual(await f.node.memories.get(kept.id),kept);
    const cards=await published(f);
    assert.deepEqual(cards.map(c=>c.statement).sort(),[kept.statement,additional(old.a.id).statement].sort());
    assert.equal((await f.node.store.db.get('SELECT count(*) n FROM memories'))!.n,corrected?3:2);
    assert.deepEqual(await f.checkpoints(),[old.a.id]);
    assert.equal((await old.read()).state,'superseded');
    await noOwnerActivity(f);
  });
}

for(const kind of ['attribution','decision'] as const){
  test('R9 two '+kind+' gaps on distinct ranges of one material keep independent answer paths',async t=>{
    const f=await autonomyFixture(t),second='I inspected the violet filter.';
    const a=await f.add('split',dialogue.padEnd(256,' ')+second);
    const selected=await f.create([a],[],undefined,256);
    assert.equal(selected.batches.length,2);
    const prompts=kind==='decision'?['Keep the first report?','Keep the second report?']:[prompt,'Who inspected the violet filter?'];
    const {job,questions}=await historical(t,f,selected,{question:m=>({
      ...question(a.id,m.offset?second:quote,prompts[m.offset?1:0]).question,purpose:kind,
    })});
    assert.deepEqual(questions.map(q=>q.prompt).sort(),[...prompts].sort());
    const links=job.batches.map(b=>b.coverage![0].questionId);
    assert.equal(new Set(links).size,2);
    const [first,other]=prompts.map(p=>commands(f,job.id,questions.find(q=>q.prompt===p)!));
    if(kind==='attribution'){
      f.respond(turn=>{
        assert.deepEqual(turn.members.map(m=>[m.id,m.offset,m.length]),[[a.id,0,256]]);
        return {json:{memories:[observation(a.id)],coverage:[checked('T01',[0])],attributionAssessments:trialReplay}};
      });
      const response=await first.retry();assert.equal(response.statusCode,202,response.body);
      await f.node.memoryPipeline.run(job.id);f.check();
      assert.equal((await first.read()).state,'superseded');
      assert.equal(f.calls.length,1);assert.deepEqual(await f.checkpoints(),[a.id]);
    }else{
      assert.equal((await first.retry()).statusCode,409);
      await first.close('unknown');assert.equal((await first.read()).state,'closed');
      assert.equal(f.calls.length,0);
    }
    assert.deepEqual(await other.read(),other.pending);
    await other.close('defer');assert.equal((await other.read()).state,'deferred');
    await f.restart();assert.equal((await f.run(job.id)).status,'waiting_for_input');
    assert.deepEqual(await f.checkpoints(),[a.id]);
  });
}

// Use the installed file ingestion/processing path to mint a genuine image
// locator. Only OCR is generated. Pixel disclosure stays disabled throughout.
async function imageTarget(f:AutonomyFixture){
  const node=f.node;
  await node.processing.saveImageDefault({endpoint:'http://127.0.0.1:9011/generated-ocr'});
  node.processing.runtime.registry.get('image.http').process=async()=>({durationMs:0,segments:[]});
  await node.perception.save({revision:node.configService.revision,settings:{...node.perception.settings(),
    understandingEnabled:false,allowQueryImages:false}});
  await node.sources.register({id:'generated-memory-image',name:'Generated images',kind:'upload',deviceId:'generated-device',platform:'import',retention:'archive'});
  const bytes=await sharp({create:{width:16,height:16,channels:3,background:'#123456'}}).png().toBuffer();
  await uploadMemoryImage(node,bytes);
  await node.perception.tick();
  for(let i=0;i<30;i++)if(await node.materialOrganizer.tick(100)===0)break;
  f.check();assert.equal(f.calls.length,0);
  assert.equal(node.perception.settings().allowQueryImages,false);
  const [image]=(await node.materials.list({sourceId:'generated-memory-image'})).items;
  const pin=(await node.materials.input(image.ref,['image-original']))!;
  assert.ok(pin.ready);
  const grants=await memoryImageGrants(node.store,[pin]);assert.equal(grants.length,1);
  const [locator]=await node.memories.readCurrentEvidence([grants[0].id]);
  assert.ok(locator?.ocrText);
  return {id:locator.id,text:locator.ocrText};
}

test('R4/R9 one mixed text and image batch stays blocked before disclosure or replay',async t=>{
  const f=await autonomyFixture(t),image=await imageTarget(f),a=await f.add('call',dialogue);
  const selected=await withFixtureOwnerModelWork(f.node,()=>f.node.memoryPipeline.create({
    evidenceIds:[a.id,image.id],batchCharacters:12000,recipes:[SINGLE_PASS_PERSONAL_RECIPE],contextTime:at,timeZone:'UTC',
  }));
  assert.equal(selected.batches.length,1);
  assert.deepEqual(selected.batches[0].evidenceRanges.map(m=>m.id).sort(),[a.id,image.id].sort());
  const job=await f.run(selected.id);assert.equal(job.errorCode,'image_disclosure_disabled');
  assert.equal(job.batches[0].attempts,0);
  const denied=await f.api('POST','/api/memory-jobs/'+job.id+'/retry?target=attribution',
    {questionId:randomUUID(),expectedRevision:1,requestId:randomUUID()});
  assert.equal(denied.statusCode,409,denied.body);
  await f.restart();
  assert.equal((await f.node.memoryPipeline.get(job.id)).errorCode,'image_disclosure_disabled');
  assert.deepEqual(await f.checkpoints(),[]);assert.equal(f.calls.length,0);
});

test('R9 scoped text replay beside a failed publication and a blocked image touches neither sibling',async t=>{
  const f=await autonomyFixture(t),image=await imageTarget(f);
  // Keep the real locator intact and fill one separate batch per text original.
  const batchCharacters=Math.max(256,image.text.length);
  const a=await f.add('call',dialogue.padEnd(batchCharacters,'x')),b=await f.add('unrelated','Independent publication.'.padEnd(batchCharacters,'x'));
  const selected=await withFixtureOwnerModelWork(f.node,()=>f.node.memoryPipeline.create({
    evidenceIds:[a.id,b.id,image.id],batchCharacters,recipes:[SINGLE_PASS_PERSONAL_RECIPE],contextTime:at,timeZone:'UTC',
  }));
  assert.equal(selected.batches.length,3);
  assert.deepEqual(selected.batches.map(batch=>batch.evidenceRanges),[[range(a)],[range(b)],[range(image)]]);
  f.respond(turn=>{
    assert.deepEqual(turn.members.map(m=>m.id),[b.id]);
    return {json:{memories:[observation(b.id,'Independent publication.')]}};
  });
  const restore=await rejectPgWrites(f.node.store,'memory_checkpoints');
  const {job,questions}=await historical(t,f,selected,{question:m=>m.id===a.id?question(a.id).question:undefined}).finally(()=>restore());
  const siblings=job.batches.filter(batch=>batch.evidenceRanges.every(r=>r.id!==a.id));
  assert.deepEqual(siblings.map(b=>b.errorCode).sort(),['image_disclosure_disabled','memory_publication_failed']);
  assert.equal(siblings.find(batch=>batch.evidenceRanges[0].id===image.id)?.attempts,0);
  assert.equal(siblings.find(batch=>batch.evidenceRanges[0].id===b.id)?.errorCode,'memory_publication_failed');
  assert.equal(f.calls.length,1);
  assert.equal(job.memoryCount,0);
  const old=commands(f,job.id,questions[0]),before=f.calls.length;
  f.respond(turn=>{
    assert.deepEqual(turn.members.map(m=>m.id),[a.id]);
    assert.deepEqual(turn.seeds.map(s=>s.id),[a.id]);
    assert.ok(!turn.toolNames.includes('read_image')&&!turn.wire.includes('data:image/'));
    return {json:{memories:[observation(a.id)],coverage:[checked('T01',[0])],attributionAssessments:trialReplay}};
  });
  const response=await old.retry();assert.equal(response.statusCode,202,response.body);
  const done=await f.node.memoryPipeline.run(job.id);f.check();
  assert.equal(done.status,'waiting_for_input');assert.equal(done.errorCode,'image_disclosure_disabled');
  assert.equal((await old.read()).state,'superseded');
  assert.equal((await old.retry()).statusCode,202);
  await f.restart();
  const current=await f.node.memoryPipeline.get(job.id);
  for(const sibling of siblings)assert.deepEqual(current.batches.find(b=>b.id===sibling.id),sibling);
  assert.equal(f.calls.length,before+1);
  assert.equal(f.node.perception.settings().allowQueryImages,false);
  assert.deepEqual(await f.checkpoints(),[a.id]);
  assert.deepEqual((await published(f)).map(c=>c.evidenceIds),[[a.id]]);
  await noOwnerActivity(f);
});

test('R10 scoped replay after deletion preserves an independent span and suppresses the deleted match',async t=>{
  const f=await autonomyFixture(t),{a,b,card}=await supported(f,match=>({json:{
    memories:[match],coverage:[checked('T01',[0])],attributionAssessments:[assessment('T01','attribution_only')],
  }}));
  const target={id:a.id,text:a.text.slice(0,-1)};
  const {job,questions}=await historical(t,f,await f.create([target],[b]),{question:()=>question(a.id).question});
  const old=commands(f,job.id,questions[0]);
  const removed=await f.api('DELETE','/api/memories/'+card.id);assert.ok([200,204].includes(removed.statusCode),removed.body);
  await f.restart();
  const neutral=observation(a.id,fact.slice(0,-1),fact);
  let offered=false;
  f.respond(turn=>{
    if(!turn.results.length)return {tool:'context_evidence',args:range(b)};
    assert.ok(turn.results[0].includes(roster));offered=true;
    return {json:{memories:[possible(a.id,b.id),neutral],coverage:[checked('T01',[0,1])],attributionAssessments:trialReplay}};
  });
  const retry=await old.retry();assert.equal(retry.statusCode,202,retry.body);
  const done=await f.node.memoryPipeline.run(job.id);f.check();
  assert.ok(offered);assert.equal(done.status,'completed',done.errorCode);
  assert.deepEqual((await published(f)).map(c=>c.statement),[neutral.statement]);
  assert.equal(done.batches.find(b=>b.id!==job.batches[0].id)!.coverage![0].state,'checked');
  assert.equal((await old.read()).state,'superseded');
  assert.equal((await old.retry()).statusCode,202);
  assert.equal((await published(f)).length,1);
});

test('R8 a fully assessed explicit attribution can legitimately yield no candidates',async t=>{
  const f=await autonomyFixture(t),old=await waiting(t,f,'empty',{proposal:id=>({...question(id).question,purpose:'attribution'})});
  f.respond(turn=>{
    assert.ok(turn.wire.includes(prompt));
    return {json:{memories:[],coverage:[{key:'T01',state:'no_candidates',candidateIndexes:[]}],attributionAssessments:trialReplay}};
  });
  const result=await old.retry();assert.equal(result.statusCode,202,result.body);
  const done=await f.node.memoryPipeline.run(old.job.id);f.check();
  assert.equal(done.status,'completed',done.errorCode);
  assert.equal(f.calls.length,1);assert.deepEqual(await f.checkpoints(),[old.a.id]);
  assert.equal((await old.read()).state,'superseded');
  assert.deepEqual(await published(f),[]);
  await noOwnerActivity(f);
});
