import {ConfigService} from '../src/config-service.js';
import {registerBuiltinDomains} from '../src/config.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {fileProcessingSchema,type Transcript} from '@mote/shared';
import {EvidenceStore} from '../src/evidence-store.js';
import {HotwordService} from '../src/hotwords.js';
import {createAuxiliaryAsrPlugin} from '../src/plugins/auxiliary-asr.js';
import {applyVerifiedRefinementEdits,computeDualAsrDisagreement,decideRefinementGate,measureRefinementTelemetry,TranscriptRefinementService} from '../src/transcript-refinement.js';

async function tempStore(t:test.TestContext){
  const dir=await mkdtemp(join(tmpdir(),'mote-refine-'));
  const store=await openTestStore(dir);
  t.after(async()=>{await store.close();await rm(dir,{recursive:true,force:true});});
  return store;
}

const sampleTranscript=(texts:string[],durationMs=35_000):Transcript=>({
  durationMs,
  coverage:'full',
  uncorrected:true,
  segments:texts.map((text,i)=>({startMs:i*5000,endMs:(i+1)*5000,text,speaker:i%2===0?'SPEAKER_0':'SPEAKER_1'})),
});

test('decideRefinementGate handles silence, offline no-model, short clean skip, hotword trigger and dual-ASR negation divergence',async t=>{
  const store=await tempStore(t);
  const hotwords=new HotwordService(store);
  await hotwords.upsert({term:'林墨',category:'person',tier:'T1',source:'owner-manual',aliases:['林末']});

  // 1. Digital silence skips
  const silenceTelemetry=await measureRefinementTelemetry({
    transcript:{durationMs:5000,segments:[],coverage:'full'},title:'call.mp3',
    audioQuality:{classification:'digital_silence',peakDb:-75,rmsDb:-80,appliedGainDb:0,speechRatio:0},
  });
  assert.equal(decideRefinementGate({mode:'auto',telemetry:silenceTelemetry,hasModel:true,hasAuxiliary:false}).action,'skip');

  // 2. No LLM configured degrades silently offline
  const normalTelemetry=await measureRefinementTelemetry({
    transcript:sampleTranscript(['今天下午林末确认接口文档。']),title:'call.mp3',hotwords,
  });
  const offline=decideRefinementGate({mode:'auto',telemetry:normalTelemetry,hasModel:false,hasAuxiliary:false});
  assert.equal(offline.action,'skip');
  assert.equal(offline.reason,'skipped_no_model');

  // 3. Spotted hotword triggers immediate refinement when model is available
  const hotwordHit=decideRefinementGate({mode:'auto',telemetry:normalTelemetry,hasModel:true,hasAuxiliary:false});
  assert.equal(hotwordHit.action,'refine');
  assert.equal(hotwordHit.reason,'spotted_hotword_mismatch');
  assert.equal(hotwordHit.mode,'single_hyp');

  // 4. Short clean recording fast-skips without spending LLM tokens
  const shortClean=await measureRefinementTelemetry({
    transcript:sampleTranscript(['好的知道了，一会儿见。'],8000),title:'short.mp3',hotwords,
  });
  const shortGate=decideRefinementGate({mode:'auto',telemetry:shortClean,hasModel:true,hasAuxiliary:false});
  assert.equal(shortGate.action,'skip');
  assert.equal(shortGate.reason,'clean_short_recording');

  // 5. Dual-ASR negation divergence triggers dual_asr_fusion
  const dualDiv=computeDualAsrDisagreement('明天早上十点不要过来开会。','明天早上十点要过来开会。');
  assert.equal(dualDiv.negationDivergence,true);
  const dualTelemetry=await measureRefinementTelemetry({
    transcript:sampleTranscript(['明天早上十点不要过来开会。'],15_000),title:'call.mp3',
    auxiliary:{engine:'GLM-ASR-Nano-2512-8bit',text:'明天早上十点要过来开会。'},
  });
  const dualGate=decideRefinementGate({mode:'auto',telemetry:dualTelemetry,hasModel:true,hasAuxiliary:true});
  assert.equal(dualGate.action,'refine');
  assert.equal(dualGate.mode,'dual_asr_fusion');
});

test('applyVerifiedRefinementEdits preserves immutable speakers/timestamps and ignores non-matching edits',()=>{
  const base=sampleTranscript(['陈思元明天提交Fastfy补丁。','收到。']);
  const {transcript,applied}=applyVerifiedRefinementEdits(base,[
    {segmentIndex:0,from:'陈思元',to:'陈思远',reason:'T1 hotword homophone'},
    {segmentIndex:0,from:'Fastfy',to:'Fastify',reason:'T1 tech term'},
    {segmentIndex:0,from:'不存在的文本',to:'胡说',reason:'fabricated edit must be ignored'},
  ]);
  assert.equal(applied.length,2);
  assert.equal(transcript.segments[0].text,'陈思远明天提交Fastify补丁。');
  assert.equal(transcript.segments[0].speaker,'SPEAKER_0');
  assert.equal(transcript.segments[0].startMs,0);
  assert.equal(transcript.segments[1].text,'收到。');
});

test('Optional Auxiliary Dual-ASR plugin defaults OFF, accepts local/LAN HTTP(S) endpoints, and upgrades refinement to Combo 3 when enabled',async t=>{
  const store=await tempStore(t);
  const hotwords=new HotwordService(store);
  let calledUrl='';
  const config=new ConfigService({path:join(store.directory,'mote.yaml'),initialDocument:{version:1,revision:0}});
  registerBuiltinDomains(config);
  await config.initialize();
  t.after(()=>config.close());
  const aux=createAuxiliaryAsrPlugin(config,{
    fetchImpl:(async(url:string|URL)=>{
      calledUrl=String(url);
      return new Response(JSON.stringify({engine:'GLM-ASR-Nano-2512-8bit',text:'明天下午三点不要发货。'}),{status:200,headers:{'Content-Type':'application/json'}});
    }) as typeof fetch,
  });

  // Default OFF
  assert.equal((await aux.port.state()).enabled,false);
  // Rejects non-HTTP(S) schemes and embedded URL credentials
  await assert.rejects(async ()=>await aux.port.configure({endpoint:'file:///tmp/asr'}),/HTTP\(S\)/);
  await assert.rejects(async ()=>await aux.port.configure({endpoint:'http://user:pass@192.168.1.20:9012/transcribe'}),/credential-free/);

  // Accepts LAN / Tailscale / loopback HTTP(S) worker endpoints
  await aux.port.configure({enabled:true,endpoint:'http://192.168.1.20:9012/transcribe'});
  assert.equal((await aux.port.state()).enabled,true);

  const service=new TranscriptRefinementService(store,hotwords,aux.port);
  let promptSeen='';
  const fakeAnalyze=async(records:any[],prompt:string)=>{
    promptSeen=prompt+JSON.stringify(records);
    return {
      answer:JSON.stringify({edits:[{segmentIndex:0,from:'要发货',to:'不要发货',reason:'Dual-ASR acoustic confirmation of negation'}]}),
      citations:[],
    };
  };

  const base=sampleTranscript(['明天下午三点要发货。'],12_000);
  const out=await service.refine({
    captureId:randomUUID(),artifactId:randomUUID(),title:'order_20260405120000.mp3',sourceId:'src-1',
    transcript:base,signal:new AbortController().signal,settings:fileProcessingSchema.parse({}),
    analyze:fakeAnalyze,readOriginal:async function*(){yield Buffer.from('fake-audio');},
    mimeType:'audio/mpeg',sizeBytes:10,
  });

  assert.ok(out);
  assert.equal(calledUrl,'http://192.168.1.20:9012/transcribe');
  assert.equal(out.auxiliaryEngine,'GLM-ASR-Nano-2512-8bit');
  assert.equal(out.transcript.segments[0].text,'明天下午三点不要发货。');
  assert.equal(out.unrefinedTranscript.segments[0].text,'明天下午三点要发货。');
  assert.equal(out.edits.length,1);
  assert.ok(promptSeen.includes('auxiliaryAsr'));
});
