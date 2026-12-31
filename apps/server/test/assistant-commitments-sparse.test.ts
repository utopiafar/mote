import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import type {Commitment,CommitmentChanges} from '@mote/shared';
import {AssistantCommitments} from '../src/assistant-commitments.js';
import {AssistantMatters} from '../src/assistant-matters.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {PgTransaction} from '../src/pg-database.js';
import {SourceStore} from '../src/sources.js';
import {fixtureMemoryResult} from './fixtures/memory-result.js';
import {openTestStore} from './helpers/pg-test-harness.js';

test('sparse commitment pages batch only the timelines currently linked to the requested matter or person',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mote-sparse-commitments-')),store=await openTestStore(dir);
  const reader=new EvidenceReader(store,new SourceStore(store)),{memories}=reader;
  t.after(async()=>{reader.dispose();await store.close();await rm(dir,{recursive:true,force:true});});
  const commitments=new AssistantCommitments(store,reader),scope={kind:'all'} as const;
  const capturedAt='2026-01-10T00:00:00.000Z';
  async function note(quote:string,deviceId='desk'){
    const {id}=await store.ingest({id:randomUUID(),deviceId,deviceName:'Generated',platform:'import',
      source:'note',capturedAt,durationMs:0,ocrText:quote});
    return {id,quote,offset:0};
  }
  const proof=await note('Generated Alex coordinates the studio project.');
  const claim={title:'Alex',statement:proof.quote+' ['+proof.id+']',evidenceIds:[proof.id]};
  const result=await fixtureMemoryResult(memories,{answer:JSON.stringify({memories:[claim]}),runId:randomUUID(),
    trace:[],citations:[{id:proof.id,capturedAt,appName:'Generated',excerpt:proof.quote}]});
  const [draft]=(await memories.extract(result,'fixture')).items;
  const {id:personMemoryId}=await memories.publish(draft.id,draft.version);
  const {id:matterId}=await new AssistantMatters(store).command({type:'create',requestId:randomUUID(),
    goal:'Generated studio project',scope},{currentEvidence:()=>[],currentTask:()=>undefined});
  const both={matterId,personMemoryId},eventIds=new Set<string>();

  async function event(summary:string,deviceId?:string){
    const evidence=await note(summary,deviceId),eventId=randomUUID();
    eventIds.add(eventId);
    return {eventId,summary,occurredAt:capturedAt,evidence:[evidence],
      evidenceDependencies:{version:1 as const,complete:true,ids:[evidence.id]}};
  }
  async function create(title:string,links:CommitmentChanges={}){
    return commitments.publish({...await event(title),kind:'commitment',commitmentId:randomUUID(),
      changes:{title,...links}},undefined,scope,()=>{});
  }
  async function progress(item:Commitment,changes:CommitmentChanges,deviceId?:string){
    return commitments.publish({...await event('Generated update for '+item.title,deviceId),kind:'progress',
      commitmentId:item.id,changes},item.revision,scope,()=>{});
  }
  async function correct(item:Commitment,changes:CommitmentChanges){
    return commitments.correct({...await event('Generated correction for '+item.title),commitmentId:item.id,
      targetEventId:item.timeline[0].eventId,changes},item.revision,scope,()=>{});
  }

  const oldest=await create('Generated first plan',{matterId});
  const next=await create('Generated second plan',both);
  const matterOnly=await correct(await create('Generated remove person',both),{personMemoryId:null});
  const personOnly=await correct(await create('Generated remove matter',both),{matterId:null});
  const remote=await progress(next,{title:'Generated revised plan'},'remote');
  const mixed=await progress(remote,{deadline:{text:'Next week',at:null}});
  // Correct the original after a later proposal. This changes membership but never the head sequence.
  const cleared=await progress(oldest,{matterId:null});
  const restored=await correct(cleared,both);
  assert.deepEqual(restored.timeline.map(e=>e.changes.matterId),[matterId,null,matterId]);
  assert.deepEqual(await commitments.page({scope,...both}),{items:[mixed,restored],nextCursor:null});

  // Both ends are visible on desk. The remote middle event must still hide the whole timeline.
  const narrow={scope:{...scope,deviceId:'desk'},matterId,limit:1};
  const first=await commitments.page(narrow);
  assert.deepEqual(first.items,[matterOnly]);
  assert.ok(first.nextCursor);
  assert.deepEqual(await commitments.page({...narrow,cursor:first.nextCursor}),{items:[restored],nextCursor:null});
  await assert.rejects(commitments.page({scope:narrow.scope,personMemoryId,cursor:first.nextCursor}),/Invalid commitment cursor/);

  // Four full 30-head windows newer than every hit, each with its own readable original.
  for(let i=0;i<120;i++)await create('Generated unrelated promise '+i);
  for(const [name,filter,expected] of [
    ['matter',{matterId},[matterOnly,mixed,restored]],
    ['person',{personMemoryId},[personOnly,mixed,restored]],
  ] as const)await t.test(name,async t=>{
    const pool=t.mock.method(store.db,'query'),tx=t.mock.method(PgTransaction.prototype,'query');
    const page=await commitments.page({scope,...filter,limit:20});
    assert.deepEqual(page,{items:expected,nextCursor:null});

    // Observe returned bodies and event-keyed link lookups. A single bulk read of every body also fails.
    const expanded=new Set<string>();
    let eventRows=0,bodyReads=0,linkReads=0;
    for(const call of [...pool.mock.calls,...tx.mock.calls]){
      const rows=(await call.result!).rows as {commitment_id?:string;private_json?:unknown}[];
      const bodies=rows.filter(row=>row.commitment_id && row.private_json!=null);
      if(bodies.length)bodyReads++;
      for(const row of bodies)expanded.add(row.commitment_id!);
      eventRows+=bodies.length;
      if(call.arguments[1]?.flat().some(id=>typeof id==='string' && eventIds.has(id)))linkReads++;
    }
    t.diagnostic(JSON.stringify({expanded:expanded.size,eventRows,bodyReads,linkReads}));
    assert.equal(expanded.size,expected.length,'expand only current matches');
    assert.ok(expected.every(item=>expanded.has(item.id)),'load each requested timeline');
    assert.equal(eventRows,expected.flatMap(item=>item.timeline).length);
    assert.ok(bodyReads<=2 && linkReads<=2,'batch events and links for a single candidate window');
  });
});
