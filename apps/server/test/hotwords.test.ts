import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {EvidenceStore} from '../src/evidence-store.js';
import {cjkPinyinSyllable,fuzzyPhoneticKey,phoneticKey} from '../src/phonetic.js';
import {HotwordRegistry,HotwordService,MAX_INJECTED_HOTWORDS} from '../src/hotwords.js';
import {fileProcessingSchema} from '@mote/shared';

async function tempStore(t:test.TestContext){
  const dir=await mkdtemp(join(tmpdir(),'mote-hotwords-'));
  const store=await openTestStore(dir);
  t.after(async()=>{await store.close();await rm(dir,{recursive:true,force:true});});
  return store;
}

test('phoneticKey produces identical tone-stripped pinyin for synthetic CJK homophones',()=>{
  assert.equal(cjkPinyinSyllable('陈'),'chen');
  assert.equal(phoneticKey('林墨'),phoneticKey('林末'));
  assert.equal(phoneticKey('陈思远'),phoneticKey('陈思元'));
  assert.equal(fuzzyPhoneticKey('张明'),fuzzyPhoneticKey('章民'));
  assert.equal(phoneticKey('Fastify'),'fastify');
});

test('HotwordService enforces T1 > T2 > T3 phonetic anti-poisoning in both insertion orders',async t=>{
  const store=await tempStore(t);
  const service=new HotwordService(store);

  // T1 contact added first -> T3 ASR homophone is blocked and turned into a confusion alias
  const t1=await service.upsert({term:'林墨',category:'person',tier:'T1',source:'mote.hotwords.contacts'});
  assert.equal(t1.action,'inserted');
  const t3=await service.upsert({term:'林末',category:'person',tier:'T3',source:'asr-transcript'});
  assert.equal(t3.action,'blocked_as_alias');
  assert.equal(t3.canonicalTerm,'林墨');
  assert.equal(t3.aliasRegistered,'林末');

  // Reverse order: T2 noisy memory added first, then authoritative T1 added -> T2 is demoted into alias!
  const t2=await service.upsert({term:'陈思元',category:'person',tier:'T2',source:'mote.hotwords.memories'});
  assert.equal(t2.action,'inserted');
  const t1Later=await service.upsert({term:'陈思远',category:'person',tier:'T1',source:'owner-manual'});
  assert.equal(t1Later.action,'inserted');

  const active=await service.list();
  assert.deepEqual(active.map(e=>e.term).sort(),['林墨','陈思远']);
  const chen=active.find(e=>e.term==='陈思远')!;
  assert.ok(chen.aliases.includes('陈思元'));
  const lin=active.find(e=>e.term==='林墨')!;
  assert.ok(lin.aliases.includes('林末'));

  // Promotion path: two T2 homophones coexist initially, then promoting one to T1 demotes the sibling T2 into an alias!
  assert.equal((await service.upsert({term:'赵明宇',category:'person',tier:'T2',source:'mote.hotwords.memories'})).action,'inserted');
  assert.equal((await service.upsert({term:'赵明羽',category:'person',tier:'T2',source:'mote.hotwords.memories'})).action,'inserted');
  const promoted=await service.upsert({term:'赵明羽',category:'person',tier:'T1',source:'owner-manual'});
  assert.equal(promoted.action,'updated');
  const afterPromo=await service.list();
  assert.equal(afterPromo.some(e=>e.term==='赵明宇'),false);
  const zhao=afterPromo.find(e=>e.term==='赵明羽');
  assert.ok(zhao);
  assert.equal(zhao.tier,'T1');
  assert.ok(zhao.aliases.includes('赵明宇'));
});

test('HotwordService caps dynamic recording injection at <=30 terms and prioritizes filename contacts',async t=>{
  const store=await tempStore(t);
  const service=new HotwordService(store);
  for(let i=0;i<50;i++){
    await service.upsert({term:`SynthTech${i}`,category:'tech',tier:'T1',source:'mote.hotwords.coding',weight:2});
  }
  await service.upsert({term:'MoteCore',category:'project',tier:'T1',source:'owner-manual',weight:10});
  const selected=await service.selectForRecording({title:'AlphaContact(13800001111)_20260405120000.mp3'});
  assert.equal(selected.length,MAX_INJECTED_HOTWORDS);
  assert.equal(selected[0],'AlphaContact');
  assert.ok(selected.includes('MoteCore'));
});

test('PhoneticHotwordSpotter detects confusion aliases, homophones, and ASCII tech near-misses',async t=>{
  const store=await tempStore(t);
  const service=new HotwordService(store);
  await service.upsert({term:'陈思远',category:'person',tier:'T1',source:'owner-manual',aliases:['陈思元']});
  await service.upsert({term:'林墨',category:'person',tier:'T1',source:'owner-manual'});
  await service.upsert({term:'Fastify',category:'tech',tier:'T1',source:'mote.hotwords.coding'});

  const matches=await service.spotInTranscript('今天下午陈思元和林末在讨论Fastfy服务端接口。');
  assert.ok(matches.some(m=>m.matchedText==='陈思元'&&m.canonicalTerm==='陈思远'&&m.matchType==='confusion_alias'));
  assert.ok(matches.some(m=>m.matchedText==='林末'&&m.canonicalTerm==='林墨'&&m.matchType==='exact_phonetic'));
  assert.ok(matches.some(m=>m.matchedText==='Fastfy'&&m.canonicalTerm==='Fastify'&&m.matchType==='ascii_near'));
});

test('Pluggable HotwordRegistry refreshes providers in strict T1 -> T2 -> T3 authority order',async t=>{
  const store=await tempStore(t);
  const registry=new HotwordRegistry();
  const service=new HotwordService(store,registry);

  // Register T3 BEFORE T1 to prove refresh enforces authority order regardless of registration order
  registry.register({
    id:'test.provider.asr',version:'1',defaultTier:'T3',
    collect:()=>[{term:'周明宇',tier:'T3',source:'test.provider.asr'}],
  });
  registry.register({
    id:'test.provider.contacts',version:'1',defaultTier:'T1',
    collect:()=>[{term:'周明羽',category:'person',tier:'T1',source:'test.provider.contacts'}],
  });

  const stats=await service.refreshFromProviders();
  assert.equal(stats.providersRun,2);
  assert.equal(stats.inserted,1);
  assert.equal(stats.blockedAsAlias,1);
  const entries=await service.list();
  assert.equal(entries.length,1);
  assert.equal(entries[0].term,'周明羽');
  assert.deepEqual(entries[0].aliases,['周明宇']);
});

test('distillWithModel degrades silently when no LLM is configured and integrates when provided',async t=>{
  const store=await tempStore(t);
  const service=new HotwordService(store);
  const skipped=await service.distillWithModel([{term:'NebulaDB',tier:'T2',source:'test'}]);
  assert.equal(skipped.skippedReason,'no_model_configured');

  const fakeAnalyze=async()=>({
    answer:JSON.stringify({terms:[{term:'NebulaDB',category:'tech',aliases:['NebulaD']}]}),
    citations:[],
  });
  const ok=await service.distillWithModel([{term:'NebulaDB',tier:'T2',source:'test'}],fakeAnalyze,fileProcessingSchema.parse({}));
  assert.equal(ok.distilled,1);
  assert.equal((await service.list())[0].term,'NebulaDB');
  assert.deepEqual((await service.list())[0].aliases,['NebulaD']);
});
