import {checkOldEpochRefusal,assertNativeSearchIndexes} from './helpers/pg-catalog.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';
import {testScope} from './fixtures/plugin-scope.js';
import {z} from 'zod';
import {fileEvidenceSchema,fileViewSchema} from '@mote/shared';
import {decodeSourceText} from '@mote/shared';
const formalValue=(record:{ocrText:string}):any=>decodeSourceText('speech-text-v2',record.ocrText)??{text:record.ocrText};
import {fixtureCaptureRefs} from './fixtures/evidence-refs.js';
import {fixtureMemoryResult,fixtureMemoryPipeline} from './fixtures/memory-result.js';
import {fixtureFilePolicy} from './fixtures/file-policy.js';
import {ServerDiagnostics} from '../src/diagnostics.js';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {gunzipSync} from 'node:zlib';
import sharp from 'sharp';
import {type Plugin} from '@deepseek-ai/cordis';
import {ProviderFailure,providerHttpFailure,type Transcript,diarizationSchema,transcriptSchema,fileProcessingSchema} from '@mote/shared';
import {EvidenceStore as Store,StoreError,sha256} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {FileStore} from '../src/files.js';
import {FileProcessing,HttpTranscriptionProvider} from '../src/file-processing.js';
import {BackgroundModelAuthorization} from '../src/background-model-authorization.js';
import type {ModelProcessingAuthority} from '../src/model-processing-authority.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {FileProcessorRuntime} from '../src/file-processors.js';
import {alignDialogue,applySemanticGroups} from '../src/file-dialogue.js';
import {FileReviews} from '../src/file-reviews.js';
import {defaultFileOutput,defaultFileRecipe,FileOutputRegistry,FileRecipeRegistry,installFileRecipes} from '../src/file-recipes.js';
import {Conversations} from '../src/conversations.js';
import {fileExportEntries,exportTar} from '../src/file-export.js';
import {MemoryStore,memoryEvidenceFingerprint} from '../src/memory.js';
import {MemoryPipeline} from '../src/memory-pipeline.js';
import {MaterialStore,materialId} from '../src/materials.js';
import {MaterialOrganizerRuntime} from '../src/material-organizers.js';
import {MaterialMemoryWork} from '../src/material-memory-work.js';
import {Operations} from '../src/operations.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {evidenceDependents} from '../src/evidence-dependencies.js';
import {sourceMaterialView} from '../src/source-material-view.js';
import {createServer} from 'node:http';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {mkdirSync,writeFileSync} from 'node:fs';
import {buildApp} from '../src/app.js';
import type {HostDependencies} from '../src/host.js';
import {} from '../src/config.js';
import {MediaAssets,MEDIA_CATALOG,dialogueCatalog,mediaModelIdentities} from '../src/media-assets.js';
import {FUNASR_PINS,FUNASR_PROTOCOL,parseFunasrRequest,parseFunasrResponse,parseFunasrArchive,funasrDialogueOutput,type FunasrRequest} from '../src/funasr-contract.js';
import {authorizeFixtureModels,setFixtureModelProcessing} from './fixtures/model-authorization.js';
import type {FileDialogueCleanup} from '../src/file-recipes.js';

const raw:Transcript={durationMs:3000,segments:[{startMs:0,endMs:1000,text:'使用扣迪斯插件。',words:[{startMs:0,endMs:300,text:'使用'},{startMs:300,endMs:700,text:'扣迪斯'},{startMs:700,endMs:1000,text:'插件。'}]},{startMs:1500,endMs:2500,text:'嗯，对，尚未完成。'}]};
const wave=Buffer.alloc(32044);wave.write('RIFF');wave.writeUInt32LE(wave.length-8,4);wave.write('WAVEfmt ',8);wave.writeUInt32LE(16,16);wave.writeUInt16LE(1,20);wave.writeUInt16LE(1,22);wave.writeUInt32LE(16000,24);wave.writeUInt32LE(32000,28);wave.writeUInt16LE(2,32);wave.writeUInt16LE(16,34);wave.write('data',36);wave.writeUInt32LE(32000,40);
const diary=diarizationSchema.parse({durationMs:3000,engine:'synthetic',expectedSpeakers:2,observedSpeakers:2,overlapDetection:'unknown',segments:[{startMs:0,endMs:1100,speaker:'SPEAKER_0'},{startMs:1400,endMs:2600,speaker:'SPEAKER_1'}],samples:[{speaker:'SPEAKER_0',startMs:0,endMs:1000,wavBase64:wave.toString('base64')}]});
const overlappingRaw:Transcript={durationMs:3000,segments:[
 {startMs:0,endMs:2200,text:'Alpha beta',words:[{startMs:0,endMs:700,text:'Alpha '},{startMs:1800,endMs:2200,text:'beta'}]},
 {startMs:1500,endMs:2800,text:'Gamma delta',words:[{startMs:1500,endMs:2100,text:'Gamma '},{startMs:2600,endMs:2800,text:'delta'}]},
]};
const overlappingDiarization={...diary,segments:[{startMs:0,endMs:1700,speaker:'SPEAKER_0'},{startMs:1900,endMs:3000,speaker:'SPEAKER_1'}]};
async function fixture(t:any,options:any={}){
 const dir=mkdtempSync(join(tmpdir(),'mote-processing-')),store=await openTestStore(dir),sources=new SourceStore(store),files=new FileStore(store,sources);
 await sources.register({id:'phone',name:'Synthetic phone',kind:'local-files',deviceId:'phone',platform:'android',retention:'archive'});
 const bytes=options.file?.bytes??wave,filename=options.file?.name??'fixture.wav';
 const manifest={sourceId:'phone',item:{externalId:filename,revision:'1',observedAt:new Date().toISOString(),title:options.file?.name??'Synthetic interview.wav',kind:'file',layer:'original',text:'',mimeType:options.file?.mimeType??'audio/wav',deleted:false},sizeBytes:bytes.length,sha256:sha256(bytes)};
 const begun=await files.begin(manifest,()=>{});await files.part(begun.uploadId,0,bytes,()=>{});const ack=await files.commit(begun.uploadId,()=>{});let asrCalls=0,diaryCalls=0,summaries=0,disposed=false;
 const provider={transcribe:async(input:any)=>{asrCalls++;return options.transcribe?options.transcribe(input):raw;}};
 // Generic extension coverage keeps its independently authored Transcript and
 // alignment semantics. The public FunASR tests below use the native transport.
 const plugin:Plugin={name:'fixture-diarizer',inject:['moteFileProcessors'],apply(ctx){
  const native=ctx.moteFileProcessors.get('audio.local-dialogue');
  ctx.effect(()=>ctx.moteFileProcessors.register({...native,id:'fixture.dialogue',version:'1',output:undefined,recipe:undefined,
    process:input=>provider.transcribe({body:input.readOriginal(),sizeBytes:input.file.sizeBytes,mimeType:input.file.mimeType,settings:input.settings,localOnly:true,maxAudioMs:input.maxAudioMs,signal:input.signal,request:input.request,authorizeModel:input.authorizeModel})}));
  ctx.effect(()=>{const dispose=ctx.moteFileProcessors.register({id:'fixture.diarize',name:'Synthetic diarizer',version:'1',stage:'diarize',localOnly:true,mediaTypes:['audio/'],async process(input){diaryCalls++;if(options.failFirst&&diaryCalls===1)throw Error('generated failure');return options.diarize?options.diarize(input):options.diarization??diary;}});return()=>{disposed=true;dispose();};});}};
 const diagnostics=new ServerDiagnostics({directory:join(dir,'logs'),debug:true});await diagnostics.init();
 const instances:FileProcessing[]=[];const createProcessing=(executor?:ExecutionEngine)=>{const instance=new FileProcessing(testScope(t),files,provider,async()=>{summaries++;throw Error('Unexpected cloud summary');},{executor,plugins:[plugin],media:options.media,analyze:options.analyze,diagnostics,configuration:instances.at(-1)?.configurationSnapshot(),...(options.modelAuthority?{modelAuthority:options.modelAuthority}:{})});instances.push(instance);return instance;};const processing=createProcessing();
 await processing.runtime.ready;await processing.initializeConfiguration();
 await processing.update({revision:processing.view().revision,settings:{...processing.view().settings,enabled:true,audioProcessor:'fixture.dialogue',diarizationProcessor:'fixture.diarize',speakerCount:2,summarize:false,...options.settings},policy:fixtureFilePolicy({...processing.view().settings,enabled:true,audioProcessor:'fixture.dialogue',diarizationProcessor:'fixture.diarize',speakerCount:2,summarize:false,...options.settings},processing.runtime.registry)});
 t.after(async()=>{for(const instance of instances)await instance.close();await diagnostics.close();await store.close();rmSync(dir,{recursive:true,force:true});});
 return {dir,store,sources,files,processing,createProcessing,diagnostics,id:ack.id,counts:()=>({asrCalls,diaryCalls,summaries,disposed})};
}

test('summary page checkpoints count toward logical quota and retire transactionally with their file',async t=>{
 const {store,id}=await fixture(t),fingerprint=sha256('generated summary page'),json=JSON.stringify({answer:'Generated private summary '.repeat(100),citationIds:['generated-fragment']}),baseline=await store.logicalBytes();
 const page='fsp:'+id+':'+fingerprint;
 const charged=async()=>Number((await store.db.get("SELECT coalesce(sum(pg_column_size(o)),0) n FROM item_outputs o WHERE kind='file_summary_page' AND item_id=$1",[id]))!.n);
 await store.db.run("INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json) VALUES($1,$2,'file_summary_page',$3,'',$4)",[page,id,fingerprint,json]);
 const bytes=await charged();assert.ok(bytes>0);assert.equal(await store.logicalBytes()-baseline,bytes);
 const reopened=await openTestStore(store.directory);assert.equal(await reopened.logicalBytes(),await store.logicalBytes());await reopened.close();
 const rollback=Error('Generated summary rollback');
 await assert.rejects(store.db.transaction(async tx=>{
  assert.equal((await tx.run('DELETE FROM item_outputs WHERE id=$1',[page])).changes,1);
  assert.equal(await store.logicalBytes(),baseline);throw rollback;
 }),rollback);
 assert.equal(await store.logicalBytes(),baseline+bytes);
 await store.delete(id);assert.equal((await store.db.get("SELECT count(*) n FROM item_outputs WHERE kind='file_summary_page' AND item_id=$1",[id]))!.n,0);
 assert.equal(await charged(),0);
});

test('unverified acoustic labels can outnumber bounded speaker previews without losing the transcript',async t=>{
 const data={...diary,durationMs:9450,expectedSpeakers:null,observedSpeakers:189,segments:Array.from({length:189},(_,i)=>({startMs:i*50,endMs:(i+1)*50,speaker:'SPEAKER_'+i})),samples:[{...diary.samples[0],speaker:'SPEAKER_188',startMs:9400,endMs:9450}],warnings:['Generated labels are not confirmed people.']};
 assert.doesNotThrow(()=>diarizationSchema.parse(data));
 assert.throws(()=>diarizationSchema.parse({...data,observedSpeakers:100001}));
 assert.throws(()=>diarizationSchema.parse({...data,segments:[{startMs:0,endMs:1000,speaker:'SPEAKER_100000'}]}));
 assert.throws(()=>diarizationSchema.parse({...data,samples:Array(17).fill(diary.samples[0])}));
 const f=await fixture(t,{diarization:data,transcribe:async()=>({durationMs:9450,segments:[{startMs:9400,endMs:9450,text:'Generated final cluster'}]}),settings:{speakerCount:null}});await f.processing.tick();
 const detail=await f.files.detail(f.id);assert.equal(detail.job.state,'succeeded');
 const artifact=detail.artifacts.find((a:any)=>a.kind==='diarization')!;assert.equal(artifact.observedSpeakers,189);
 assert.equal((await f.files.chunks(f.id))[0].fileEvidence?.speaker,'SPEAKER_188');
 assert.equal((await f.files.chunks(f.id))[0].fileEvidence?.speakerAttribution,undefined);
 assert.deepEqual((await f.files.asset(f.id,artifact.id,'speaker_samples/SPEAKER_188.wav')).bytes,wave);
 const reviews=new FileReviews(f.files,f.processing),dialogueId=(await f.files.chunks(f.id))[0].fileEvidence!.artifactId;
 await assert.rejects(async ()=>await reviews.nameSpeakers(f.id,{artifactId:dialogueId,names:{SPEAKER_189:'Generated unknown'}}));
 await reviews.nameSpeakers(f.id,{artifactId:dialogueId,names:{SPEAKER_188:'Generated owner-confirmed participant'}});
 assert.equal((await f.files.chunks(f.id))[0].fileEvidence?.speakerAttribution?.confirmedBy,'owner');
 const exported=await fileExportEntries(f.files,f.id);
 assert.ok(exported.some(e=>e.name==='speaker_samples/SPEAKER_188.wav'));
 assert.match(exported.find(e=>e.name==='已确认说话人.json')!.bytes.toString(),/Generated owner-confirmed participant/);
 assert.ok(detail.artifacts.some((a:any)=>a.kind==='transcript'));assert.ok((await f.files.chunks(f.id)).length>0);
 assert.equal(f.counts().asrCalls,1);assert.equal(f.counts().diaryCalls,1);
});

test('raw ASR word times outside a sentence retain evidence and use uncertain sentence alignment',()=>{
 for(const words of [[{startMs:1000,endMs:2056,text:'Generated evidence'}],[{startMs:944,endMs:2000,text:'Generated evidence'}]]){
  const input=transcriptSchema.parse({durationMs:3000,segments:[{startMs:1000,endMs:2000,text:'Generated evidence',words}]}),saved=structuredClone(input);
  const aligned=alignDialogue(input,diary);
  assert.deepEqual(input,saved);
  assert.equal(aligned.segments[0].text,input.segments[0].text);
  assert.equal(aligned.segments[0].startMs,1000);assert.equal(aligned.segments[0].endMs,2000);
  assert.equal(aligned.segments[0].uncertain,true);
  assert.ok(aligned.warnings?.some(w=>w.includes('超出句子范围')));
 }
 for(const words of [[{startMs:-1,endMs:1000,text:'Negative'}],[{startMs:2000,endMs:1000,text:'Invalid'}],[{startMs:1000,endMs:4001,text:'Outside recording'}],[{startMs:1500,endMs:1700,text:'First'},{startMs:1400,endMs:1600,text:'Backwards'}]])
  assert.throws(()=>transcriptSchema.parse({durationMs:3000,segments:[{startMs:1000,endMs:2000,text:'Generated evidence',words}]}));
});

test('MVP installs one current transcript contract and rejects retired audio components',()=>{
 const recipes=new FileRecipeRegistry(),outputs=new FileOutputRegistry(),dispose=installFileRecipes(recipes,outputs);
 try{
  assert.deepEqual(defaultFileOutput({mediaTypes:['image/']}),{id:'mote.transcript',version:'2'});
  assert.deepEqual(defaultFileOutput({mediaTypes:['text/']}),{id:'mote.transcript',version:'2'});
  const audioOutput=defaultFileOutput({mediaTypes:['audio/']}),audioRecipe=defaultFileRecipe({dialogue:true});
  assert.equal(audioOutput.version,'2');assert.equal(audioRecipe.version,'2');
  assert.equal(recipes.resolve(audioRecipe,{semanticTurns:false}).pins.find(pin=>pin.name==='align')?.version,'2');
  const legacy={id:'mote.audio-dialogue',version:'1'};
  assert.throws(()=>recipes.resolve(legacy,{semanticTurns:false}),/unavailable/);
  assert.ok(!recipes.list().stages.some(stage=>stage.id==='mote.align'&&stage.version==='1'));
  assert.throws(()=>outputs.decode({id:'mote.transcript',version:'1'},raw),/unavailable/);
  const boundary={durationMs:3000,segments:[{startMs:1000,endMs:2000,text:'Generated',words:[{startMs:1000,endMs:2056,text:'Generated'}]}]};
  assert.deepEqual(outputs.decode(audioOutput,boundary).transcript,boundary);
  assert.throws(()=>outputs.decode({id:'mote.transcript',version:'1'},boundary));
  assert.equal(alignDialogue(boundary,diary).segments[0].uncertain,true);
 }finally{dispose();}
});

test('retained recording publishes ASR with a 56ms sentence-boundary discrepancy and survives restart',async t=>{
 const raw={durationMs:3000,segments:[{startMs:1000,endMs:2000,text:'Generated evidence',words:[{startMs:1000,endMs:2056,text:'Generated evidence'}]}],uncorrected:true as const};
 const f=await fixture(t,{transcribe:async()=>structuredClone(raw)});await f.processing.tick();
 assert.equal((await f.files.detail(f.id)).job.state,'succeeded');
 const original=(await f.files.detail(f.id)).artifacts.find((a:any)=>a.kind==='transcript')!.id;
 assert.deepEqual((await f.processing.artifact(original)).transcript,raw);
 assert.equal((await f.files.chunks(f.id))[0].fileEvidence?.uncertain,true);
 await f.processing.close();const resumed=f.createProcessing();await resumed.runtime.ready;await resumed.initializeConfiguration();await resumed.tick();
 assert.equal((await f.files.detail(f.id)).job.state,'succeeded');assert.equal(f.counts().asrCalls,1);assert.equal(f.counts().diaryCalls,1);
 assert.deepEqual((await resumed.artifact(original)).transcript,raw);
});

test('a local meeting recording uploads one audio revision into the existing central transcript pipeline',async t=>{
 const f=await fixture(t);
 await f.sources.register({id:'mac-meeting',name:'Local meetings',kind:'local-meeting-recording',deviceId:'mac-meeting',platform:'macos',retention:'archive'});
 // Two independent recordings must carry distinct PCM. Identical originals
 // are intentionally shadowed by cross-source deduplication.
 const bytes=Buffer.from(wave);bytes.writeInt16LE(512,44);
 const hash=sha256(bytes),manifest={sourceId:'mac-meeting',previousRevision:null,sizeBytes:bytes.length,sha256:hash,relativePath:'meetings/generated.m4a',item:{externalId:'meeting:generated',revision:hash,observedAt:'2026-11-11T09:00:00Z',title:'本机会议录音 · 2026-11-11 09:00',kind:'file',layer:'original',text:'',mimeType:'audio/wav',deleted:false,document:{recordedAt:'2026-11-11T09:00:00Z',timeBasis:'recorded',contentRole:'other',originalMetadata:{meeting:{version:1,startedAt:'2026-11-11T09:00:00Z',endedAt:'2026-11-11T09:01:00Z',durationMs:60000,microphone:true,systemAudio:true,noticeAcknowledgedAt:'2026-11-11T08:59:00Z',platform:'macos',warnings:[]}}}}};
 const begun=await f.files.begin(manifest,()=>{});await f.files.part(begun.uploadId,0,bytes,()=>{});const ack=await f.files.commit(begun.uploadId,()=>{});
 assert.equal((await f.files.detail(ack.id)).item.mimeType,'audio/wav');
 await f.processing.tick();
 assert.equal((await f.files.detail(ack.id)).job.state,'succeeded',JSON.stringify((await f.files.detail(ack.id)).job));
 assert.equal(f.counts().asrCalls,2,"the fixture's original audio and the meeting revision both use the same central ASR pipeline");
 assert.match((await f.files.chunks(ack.id)).map(chunk=>chunk.ocrText).join(' '),/扣迪斯/);
 assert.equal((await f.sources.getSource('mac-meeting')).kind,'local-meeting-recording');
});

for(const timing of ['integer','fractional segment','fractional word'] as const)test(`audio publication retains ${timing} timing in searchable dialogue`,async t=>{
 const startMs=timing==='integer'?10:10.0625,endMs=timing==='integer'?800:800.9375;
 const segment={startMs,endMs,text:'Generated passage'};
 const transcript=transcriptSchema.parse({durationMs:3000,segments:[
  timing==='fractional word'?{...segment,startMs:0,endMs:1000,words:[segment]}:segment,
 ]});
 const f=await fixture(t,{transcribe:async()=>transcript});
 await f.processing.tick();
 const detail=await f.files.detail(f.id);
 assert.equal(detail.job?.state,'succeeded');
 const rawArtifact=detail.artifacts.find(a=>a.kind==='transcript');
 assert.ok(rawArtifact);
 assert.deepEqual((await f.processing.artifact(rawArtifact.id)).transcript.segments,transcript.segments);
 const chunks=await f.files.chunks(f.id);
 assert.deepEqual(chunks.map(c=>[c.fileEvidence?.startMs,c.fileEvidence?.endMs]),[[startMs,endMs]]);
 assert.equal(chunks[0].ocrText,'[SPEAKER_0] Generated passage');
 assert.deepEqual((await f.files.search({query:'passage'})).map(c=>c.id),[chunks[0].id]);
 await f.processing.tick();
 assert.equal(f.counts().asrCalls,1);
 assert.equal(f.counts().diaryCalls,1);
});

// Freeze the fields decoded by already-installed MoteCentral OriginalFilePage
// (Models.swift). Unknown sibling keys are ignored by that Decodable model.
const installedOriginalFilePage=z.object({
 items:z.array(z.object({ocrText:z.string(),fileEvidence:z.object({
  artifactId:z.string().nullish(),startMs:z.number().int().nullish(),speaker:z.string().nullish(),
  speakerAttribution:z.object({name:z.string().nullish()}).nullish(),
 }).nullish()})),
 nextOffset:z.number().int().nullish(),
});

async function audioWireFixture(t:import('node:test').TestContext,transcript:Transcript,align=false){
 const f=await fixture(t,{settings:align?{}:{audioProcessor:'audio.http'},transcribe:async()=>transcript});
 await f.processing.tick();
 assert.equal((await f.files.detail(f.id)).job?.state,'succeeded');
 assert.equal(f.counts().diaryCalls,align?1:0);
 const {default:Fastify}=await import('fastify'),{registerFileRoutes}=await import('../src/file-routes.js');
 const app=Fastify();t.after(()=>app.close());
 const reader=new EvidenceReader(f.store,f.sources,f.files);t.after(()=>reader.dispose());
 registerFileRoutes(app,f.files,f.processing,{} as any,async()=>{},()=>undefined,reader,undefined,async(_id,task)=>task(),async(_ids,task)=>task());
 const get=async(url:string)=>{
  const response=await app.inject({method:'GET',url});
  assert.equal(response.statusCode,200);
  return JSON.parse(response.body);
 };
 return {f,app,reader,get};
}

const fractionalWord={startMs:10.0625,endMs:800.9375,text:'Generated placement'};
const alignedWireTranscript=transcriptSchema.parse({durationMs:3000,segments:[
 {startMs:0,endMs:1000,text:fractionalWord.text,words:[fractionalWord]},
]});
const integerWireSegments=[
 {startMs:0,endMs:0,untimed:true as const,text:'Generated untimed'},
 {startMs:0,endMs:8,text:'Generated zero'},
 {startMs:9,endMs:10,text:'Generated integer'},
];

for(const scenario of ['integer and absent','aligned fractional word','fractional end only','mixed paginated'] as const)
test(`installed iOS chunks wire accepts ${scenario} timing without losing precision`,async t=>{
 const align=scenario==='aligned fractional word';
 const segments:Transcript['segments']=align?[fractionalWord]:scenario==='integer and absent'?integerWireSegments:
  scenario==='fractional end only'?[{startMs:10,endMs:800.9375,text:'Generated endpoint'}]:[
   ...integerWireSegments,fractionalWord,{startMs:999.9375,endMs:1000,text:'Generated second boundary'},
   ...Array.from({length:95},(_,i)=>({startMs:1000+10*i,endMs:1001+10*i,text:'Generated integer '+i})),
   {startMs:2100.0625,endMs:2100.5,text:'Generated short interval'},
  ];
 const notice={kind:'window_timing',startMs:10.125,endMs:10.875};
 const {f,get}=await audioWireFixture(t,align?alignedWireTranscript:transcriptSchema.parse({durationMs:3000,segments,
  ...(scenario==='fractional end only'?{transcription:{automatic:true,notices:[notice]}}:{})}),align);
 const pages=[await get('/api/files/'+f.id+'/chunks?offset=0')];
 if(segments.length>100){
  assert.equal(pages[0].nextOffset,100);
  pages.push(await get('/api/files/'+f.id+'/chunks?offset='+pages[0].nextOffset));
 }
 assert.equal(pages.at(-1).nextOffset,null);
 assert.deepEqual(pages.map(p=>p.items.length),segments.length>100?[100,1]:[segments.length]);
 const rows=pages.flatMap(p=>p.items);
 const chunks=await f.files.preferredChunks(f.id);
 assert.equal(chunks.length,segments.length);
 for(const [i,s] of segments.entries()){
  const c=chunks[i];
  assert.deepEqual([c.fileEvidence?.startMs,c.fileEvidence?.endMs],s.untimed?[undefined,undefined]:[s.startMs,s.endMs]);
  assert.ok(rows[i].id===c.id&&rows[i].ocrText===c.ocrText&&rows[i].fileEvidence?.chunkId===c.id);
 }
 assert.deepEqual(pages.map(p=>installedOriginalFilePage.safeParse(p).success),pages.map(()=>true),'every complete page must decode with the installed integer-only reader');
 for(const [i,s] of segments.entries()){
  const {fileEvidence:e,exactFileTiming}=rows[i];
  assert.ok(fileEvidenceSchema.safeParse(e).success);
  if(scenario==='fractional end only')assert.deepEqual(e.transcription?.notices,[notice]);
  assert.equal(Object.hasOwn(e,'startMs'),!s.untimed);
  assert.equal(Object.hasOwn(e,'endMs'),!s.untimed);
  const whole=s.untimed?[undefined,undefined]:[Math.floor(s.startMs),Math.floor(s.endMs)];
  assert.deepEqual([e.startMs,e.endMs],whole);
  const fractional=!s.untimed&&(!Number.isInteger(s.startMs)||!Number.isInteger(s.endMs));
  assert.deepEqual(exactFileTiming,fractional?{startMs:s.startMs,endMs:s.endMs}:undefined);
  if(align)assert.equal(e.speaker,'SPEAKER_0');
 }
});

test('fractional evidence wire retains exact searchable timing across capture, memory and material reads',async t=>{
 const {f,app,reader,get}=await audioWireFixture(t,alignedWireTranscript,true);
 const {registerEvidenceRoutes}=await import('../src/evidence-routes.js'),{registerCaptureBrowser}=await import('../src/capture-browser.js');
 const {Connections}=await import('../src/connections.js'),{registerSourceMaterialView}=await import('../src/source-material-view.js');
 const materials=new MaterialStore(f.store),organizers=new MaterialOrganizerRuntime(f.store,materials);
 registerEvidenceRoutes(app,reader);
 registerCaptureBrowser(app,{store:f.store,evidenceReader:reader,connections:new Connections(f.store,f.sources),credential:()=>undefined,
  deletion:{capability:async()=>({available:false,kind:null}),delete:async()=>{throw Error('Unexpected deletion');}}});
 registerSourceMaterialView(app,materials);
 try{
  while(await organizers.tick(100));
  const material=await materials.get(materialId('phone','fixture.wav'));assert.ok(material);
  const hits=await f.files.search({query:'placement'});assert.equal(hits.length,1);
  const [hit]=hits;
  const exact=(interval:{startMs?:number;endMs?:number})=>assert.deepEqual([interval.startMs,interval.endMs],[10.0625,800.9375]);
  const evidence=(record:{id:string;fileEvidence?:unknown})=>{
   assert.ok(record.id===hit.id);
   const parsed=fileEvidenceSchema.safeParse(record.fileEvidence);assert.ok(parsed.success);
   assert.ok(parsed.data.chunkId===hit.id);exact(parsed.data);
  };
  evidence(hit);
  evidence((await f.files.evidence([hit.id]))[0]);
  evidence((await reader.chunks({id:fixtureCaptureRefs([f.id])[0]}))[0]);
  const memories=reader.memories;
  const result=await fixtureMemoryResult(memories,{answer:JSON.stringify({memories:[{title:'Generated timing',
   statement:'Generated speech ['+hit.id+']',uncertainty:'Fixture',evidenceIds:[hit.id]}]}),
   citations:[{id:hit.id,capturedAt:hit.capturedAt,appName:hit.appName,excerpt:hit.ocrText}],trace:[],runId:randomUUID()});
  const memory=(await memories.extract(result,'fixture')).items[0];
  await memories.publish(memory.id);
  const original=fileViewSchema.safeParse(await get('/api/files/'+f.id+'/view'));
  assert.ok(original.success&&original.data.captureId===f.id&&original.data.canOpenOriginal);
  evidence(await get('/api/captures/'+hit.id));
  const browser=await get('/api/capture-browser/'+hit.id);
  assert.equal(browser.durationMs,0);evidence(browser);
  const proof=(await get('/api/memories/'+memory.id)).evidence[0];
  assert.deepEqual([proof.offset,proof.length],[0,hit.ocrText.length]);evidence(proof);
  evidence((await get('/api/memories/'+memory.id+'/evidence')).items[0]);
  const view=await get('/api/materials/'+material.id+'/source-view?revision='+material.revision);
  const item=view.items.find((row:{locator?:{chunkId?:string}})=>row.locator?.chunkId===hit.id);
  assert.ok(item);exact(item);exact(item.locator);
 }finally{await organizers.close();}
});

test('a returned local ASR body followed by a failed chunk write is a publication failure, with ordinary retry',async t=>{
 let returned=0;
 const f=await fixture(t,{settings:{localWorkerApiKey:'generated-local-worker-token'},transcribe:async(input:any)=>{
  await input.request.onRequest();
  await input.request.onExecutionFacts(false);
  returned++;
  return raw;
 }});
 const restore=await rejectPgWrites(f.store,'item_chunks');
 try{await f.processing.tick();}finally{await restore();}
 assert.equal(returned,1);
 const detail=await f.files.detail(f.id);
 assert.equal(detail.steps.find(step=>step.step==='extract')?.state,'failed');
 assert.equal(detail.artifacts.length,0);
 assert.equal(detail.job?.state,'failed');
 assert.equal((await f.processing.cancellation(f.id)).wait,null);
 const [parent]=(await f.processing.engine.list({operationId:'file:'+f.id,kind:'files.pipeline'})).items;
 assert.equal(parent.state,'failed');
 assert.equal(parent.attempts,1);
 await f.processing.tick();
 assert.equal(f.counts().asrCalls,1,'a successful worker response must not trigger automatic redispatch after a local write failure');
 await f.processing.retry(f.id);
 await f.processing.tick();
 assert.equal((await f.files.detail(f.id)).job?.state,'succeeded');
 assert.equal(f.counts().asrCalls,2);
});

async function outstandingLocalAsr(t:import('node:test').TestContext,returned:boolean){
 // A later persisted fact enables probes. Keep even those requests inside
 // the fixture, independent of any installed worker.
 const worker=createServer((_req,res)=>{res.writeHead(404);res.end();});
 await new Promise<void>(resolve=>worker.listen(0,'127.0.0.1',resolve));
 t.after(()=>{worker.closeAllConnections();worker.close();});
 const address=worker.address();assert.ok(address&&typeof address!=='string');
 let restore:Awaited<ReturnType<typeof rejectPgWrites>>|undefined;
 const f=await fixture(t,{media:{asrEndpoint:'http://127.0.0.1:'+address.port+'/transcribe'},
  settings:{localWorkerApiKey:'generated-local-worker-token'},transcribe:async(input:any)=>{
   await input.request.onRequest();
   await input.request.onExecutionFacts(false);
   if(!restore){
    // Both issuance and capability detection must already be durable.
    restore=await rejectPgWrites(f.store,'file_control_state','UPDATE','media_execution_call');
    if(!returned)throw new TypeError('generated lost response');
   }
   return raw;
  }});
 try{await f.processing.tick();}finally{await restore?.();}
 assert.ok(restore,'the fault must start after issuance');
 const calls=await f.processing.mediaCalls.pending();
 assert.equal(calls.length,1);
 const [call]=calls;
 assert.deepEqual([call.state,call.stage,call.issuedAttempt,call.supported],['issued','transcribe',1,0]);
 assert.equal((await f.processing.cancellation(f.id)).wait,'unknown');
 assert.equal((await f.files.detail(f.id)).artifacts.length,0);
 assert.equal(f.counts().asrCalls,1);
 return {f,call};
}

for(const returned of [true,false])test(`outstanding ASR wait preserves ${returned?'failed publication when cleanup fails':'a genuinely ambiguous request'} across restart`,async t=>{
 const {f,call}=await outstandingLocalAsr(t,returned);
 const state=returned?'failed':'blocked',code=returned?'step_failed':'processor_response_unknown';
 const check=async(processing:FileProcessing)=>{
  const step=await processing.engine.get(call.stepId),receipt=await processing.engine.failure(call.stepId);
  assert.deepEqual([step?.state,step?.error,step?.attempts],[state,code,1]);
  assert.deepEqual([receipt?.state,receipt?.category,receipt?.code,receipt?.attempt],[state,returned?'permanent':'blocked',code,1]);
  assert.ok(receipt&&receipt.stepId===call.stepId&&receipt.at);
  const extract=(await f.files.detail(f.id)).steps.find(step=>step.step==='extract');
  assert.deepEqual([extract?.state,extract?.attempts],[state,1]);
  assert.equal((await processing.mediaCalls.get(call.requestId))?.state,'issued');
  assert.equal((await processing.cancellation(f.id)).wait,'unknown');
  await assert.rejects(processing.retry(f.id),{statusCode:409});
  assert.equal(f.counts().asrCalls,1);
  assert.equal(f.counts().diaryCalls,0);
  return receipt.at;
 };
 const failedAt=await check(f.processing);
 await f.processing.tick();assert.equal(await check(f.processing),failedAt);
 await f.processing.close();
 const resumed=f.createProcessing();await resumed.initializeConfiguration();
 assert.equal(await check(resumed),failedAt);
 await resumed.tick();assert.equal(await check(resumed),failedAt);
});

for(const outcome of ['completed','worker_restarted','receipt_unavailable','ambiguous then completed'] as const)
test(`late ASR fact after lease recovery with an outstanding wait (${outcome})`,async t=>{
 const returned=outcome!=='ambiguous then completed';
 const {f,call}=await outstandingLocalAsr(t,returned);
 await f.processing.close();
 // Cross the old lease using the queue clock. A rolled-back failure would
 // now look like interrupted work and have its only charged attempt refunded.
 const engine=new ExecutionEngine(f.store,()=>Date.now()+60_000),resumed=f.createProcessing(engine);
 t.after(()=>engine.close());
 await resumed.initializeConfiguration();
 assert.equal((await resumed.cancellation(f.id)).wait,'unknown');
 await engine.tick();
 assert.equal((await resumed.cancellation(f.id)).wait,'unknown');
 assert.equal(f.counts().asrCalls,1);
 const now=Date.now(),base={version:1,requestId:call.requestId} as const;
 const worker={...base,incarnation:randomUUID(),stage:'transcribe',acceptedAt:now-2000} as const;
 assert.equal(await resumed.mediaCalls.observe(call.requestId,
  outcome==='receipt_unavailable'?{...base,state:'unknown',outcome}:
  outcome==='worker_restarted'?{...worker,state:'unknown',outcome}:
  {...worker,state:'succeeded',startedAt:now-1500,finishedAt:now-1000,outcome:'completed'}),true);
 await resumed.prepare();await resumed.tick();await resumed.tick();
 if(!returned){
  assert.equal(f.counts().asrCalls,2,'a proved completion can recover a genuinely lost response');
  assert.equal((await resumed.cancellation(f.id)).wait,null);
  assert.equal((await f.files.detail(f.id)).job?.state,'succeeded');
  return;
 }
 assert.equal(f.counts().asrCalls,1,'worker facts must not resend a returned body');
 assert.equal(f.counts().diaryCalls,0);
 assert.equal((await f.files.detail(f.id)).artifacts.length,0);
 const step=await engine.get(call.stepId),receipt=await engine.failure(call.stepId);
 assert.deepEqual([step?.state,step?.attempts,receipt?.state,receipt?.code,receipt?.attempt],['failed',1,'failed','step_failed',1]);
});

async function unansweredAsr(t:import('node:test').TestContext,mode:'disconnect'|'timeout'){
 const received=Promise.withResolvers<void>(),posts:{requestId:unknown;budget:number}[]=[];
 const worker=createServer((req,res)=>{
  req.resume();
  if(req.method!=='POST'||req.url!=='/transcribe'){res.writeHead(404);res.end();return;}
  req.on('end',()=>{
   posts.push({requestId:req.headers['x-mote-request-id'],budget:Number(req.headers['x-mote-max-audio-ms'])});
   if(posts.length===1){
    received.resolve();
    if(mode==='disconnect')res.destroy();
    return; // The timeout case sends no headers or body before the client aborts.
   }
   res.writeHead(200,{'Content-Type':'application/json','X-Mote-Execution':'local'});
   res.end(JSON.stringify(raw));
  });
 });
 await new Promise<void>(resolve=>worker.listen(0,'127.0.0.1',resolve));
 t.after(()=>{worker.closeAllConnections();worker.close();});
 const address=worker.address();assert.ok(address&&typeof address!=='string');
 const provider=new HttpTranscriptionProvider();
 let transport:AbortSignal|undefined;
 const f=await fixture(t,{media:{asrEndpoint:'http://127.0.0.1:'+address.port+'/transcribe'},
  settings:{localWorkerApiKey:'generated-local-worker-token',...(mode==='timeout'?{timeoutMs:1000}:{})},
  transcribe:(input:Parameters<HttpTranscriptionProvider['transcribe']>[0])=>{
   transport??=input.signal;
   return provider.transcribe(input);
  }});
 const running=f.processing.tick();
 try{
  await Promise.race([received.promise,running.then(()=>{throw Error('Expected an issued HTTP upload');})]);
  if(mode==='timeout'){
   // Hold only the projection row on another connection. The real queue
   // deadline must reach publication, and the transport must finish unwinding
   // before the parent classifies the child failure.
   await f.store.db.transaction(async tx=>{
    const row=await tx.get("SELECT content_text AS state FROM pipeline_work_queue WHERE kind='file_step' AND item_id=$1 AND revision='extract' FOR UPDATE",[f.id]);
    assert.equal(row?.state,'running');
    await t.waitFor(async()=>{
     assert.ok(await tx.get('SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))'));
     assert.equal((await f.processing.cancellation(f.id)).wait,'unknown');
    },{timeout:5000});
    assert.equal(transport?.reason?.name,'TimeoutError');
   });
  }
 }finally{await running;}
 assert.equal(posts.length,1);
 assert.equal(transport?.aborted,mode==='timeout');
 const {processing:p,id}=f,calls=await p.mediaCalls.pending();
 assert.equal(calls.length,1);
 const [call]=calls;
 assert.ok(posts[0].requestId===call.requestId);
 assert.deepEqual([call.state,call.stage,call.issuedAttempt,!!call.fact],['issued','transcribe',1,false]);
 const operations=new Operations(f.store),steps=async()=>(await operations.detail('file:'+id)).steps;
 const initial=await steps(),parent=initial.find(s=>s.kind==='files.pipeline'&&s.current);
 assert.ok(parent&&initial.some(s=>s.id===call.stepId&&s.current));
 const failure=await p.engine.failure(call.stepId),pipeline=await p.engine.failure(parent.id);
 const expected=mode==='timeout'?['failed','step_failed',1]:['blocked','processor_response_unknown',1];
 assert.deepEqual([failure?.state,failure?.code,failure?.attempt],expected);
 assert.deepEqual([parent.state,parent.reason],['blocked','processor_response_unknown']);
 assert.deepEqual([pipeline?.state,pipeline?.code],['blocked','processor_response_unknown']);
 const checkChild=async(current:boolean)=>{
  const child=(await steps()).find(s=>s.id===call.stepId);
  assert.deepEqual([child?.state,child?.reason,child?.attempts,child?.current],[...expected,current]);
  assert.ok(isDeepStrictEqual(await p.engine.failure(call.stepId),failure),'the issued attempt retains its receipt');
 };
 await checkChild(true);
 const checkHeld=async()=>{
  assert.equal((await p.mediaCalls.get(call.requestId))?.state,'issued');
  assert.equal((await p.cancellation(id)).wait,'unknown');
  await assert.rejects(p.retry(id),{statusCode:409});
  assert.deepEqual([posts.length,f.counts().asrCalls,f.counts().diaryCalls,(await f.files.detail(id)).artifacts.length],[1,1,0,0]);
 };
 const checkRecovered=async(budget:number)=>{
  assert.equal((await p.cancellation(id)).wait,null,'proof must release the outstanding wait');
  assert.ok(!(await p.mediaCalls.pending()).some(c=>c.requestId===call.requestId),'the original receipt must be retired');
  assert.deepEqual(posts.map(post=>post.budget),[120*60000,budget*60000]);
  assert.ok(posts[1].requestId&&posts[1].requestId!==call.requestId);
  const detail=await f.files.detail(id);
  assert.equal(detail.job?.state,'succeeded');
  assert.deepEqual([f.counts().asrCalls,f.counts().diaryCalls,detail.artifacts.filter(a=>a.kind==='transcript').length],[2,1,1]);
 };
 return {f,call,parent,steps,checkChild,checkHeld,checkRecovered};
}

const interruptionProofs=['worker_restarted','receipt_unavailable'] as const;
async function interruptIssuedAsr(p:FileProcessing,requestId:string,proof:typeof interruptionProofs[number]){
 const fact={version:1,requestId,state:'unknown',outcome:proof} as const;
 assert.equal(await p.mediaCalls.observe(requestId,proof==='receipt_unavailable'?fact:
  {...fact,stage:'transcribe',incarnation:randomUUID(),acceptedAt:Date.now()}),true);
 assert.equal((await p.mediaCalls.get(requestId))?.fact?.outcome,proof);
 await p.prepare();await p.tick();await p.tick();
}

for(const proof of ['no proof',...interruptionProofs] as const){
 test(`obsolete ASR generation leaves its historical child untouched (${proof})`,async t=>{
  const {f,call,parent,steps,checkChild,checkHeld,checkRecovered}=await unansweredAsr(t,'disconnect');
  const p=f.processing,next=p.configurationSnapshot();
  assert.equal(next.settings.maxAudioMinutes,120);
  next.settings.maxAudioMinutes=121;
  await p.update({revision:p.view().revision,...next});
  assert.ok(isDeepStrictEqual(p.configurationSnapshot(),next),'only the audio limit changes');
  await p.tick();await p.tick();
  const blocked=await steps(),replacement=blocked.find(s=>s.kind==='files.pipeline'&&s.current);
  assert.ok(blocked.some(s=>s.id===parent.id&&!s.current&&s.state==='cancelled'));
  assert.ok(replacement&&replacement.id!==parent.id);
  assert.deepEqual([replacement.state,replacement.reason,replacement.attempts],['blocked','processor_response_unknown',0]);
  await checkChild(false);await checkHeld();
  if(proof==='no proof')return;
  await interruptIssuedAsr(p,call.requestId,proof);
  await checkChild(false);
  const final=await steps(),prior=final.find(s=>s.id===parent.id);
  assert.deepEqual([prior?.current,prior?.state],[false,'cancelled']);
  await checkRecovered(121);
  assert.ok(final.some(s=>s.id===replacement.id&&s.current&&s.state==='succeeded'));
  const extract=(await p.engine.list({operationId:'file:'+f.id})).items.filter(s=>s.input.name==='extract');
  assert.equal(extract.length,2);
  const fresh=extract.find(s=>s.id!==call.stepId);
  assert.ok(fresh&&final.some(s=>s.id===fresh.id&&s.current&&s.state==='succeeded'&&s.attempts===1));
 });

 test(`timed out ASR child retains its charged attempt during recovery (${proof})`,async t=>{
  const {f,call,parent,steps,checkChild,checkHeld,checkRecovered}=await unansweredAsr(t,'timeout');
  const p=f.processing;
  await p.tick();await checkChild(true);await checkHeld();
  if(proof==='no proof')return;
  await interruptIssuedAsr(p,call.requestId,proof);
  await checkRecovered(120);
  const current=await steps(),extract=current.find(s=>s.id===call.stepId);
  assert.deepEqual([extract?.current,extract?.state,extract?.attempts],[true,'succeeded',2]);
  assert.ok(current.some(s=>s.id===parent.id&&s.current&&s.state==='succeeded'));
 });
}

for(const proof of interruptionProofs)test(`confirmed ASR publication failure stays terminal on interruption proof (${proof})`,async t=>{
 const {f,call}=await outstandingLocalAsr(t,true),p=f.processing;
 const [parent]=(await p.engine.list({operationId:'file:'+f.id,kind:'files.pipeline'})).items;
 const receipt=await p.engine.failure(call.stepId),pipeline=await p.engine.failure(parent.id);
 assert.deepEqual([receipt?.state,receipt?.code,receipt?.attempt],['failed','step_failed',1]);
 assert.deepEqual([parent.state,parent.error],['failed','step_failed']);
 assert.deepEqual([pipeline?.state,pipeline?.code],['failed','step_failed']);
 await interruptIssuedAsr(p,call.requestId,proof);
 assert.ok(isDeepStrictEqual(await p.engine.failure(call.stepId),receipt));
 assert.ok(isDeepStrictEqual(await p.engine.failure(parent.id),pipeline));
 for(const id of [call.stepId,parent.id]){
  const step=await p.engine.get(id);
  assert.deepEqual([step?.state,step?.error,step?.attempts],['failed','step_failed',1]);
 }
 assert.deepEqual([f.counts().asrCalls,f.counts().diaryCalls,(await f.files.detail(f.id)).artifacts.length],[1,0,0]);
});

// Exercise the built-in HTTP processor with a real upload. Status probes never
// supply proof on their own. Only the selected fact is observed by each case.
async function recoveryAsrWorker(t:import('node:test').TestContext,answerFirst:boolean){
 const uploaded=Promise.withResolvers<void>();
 const posts:{requestId:unknown;budget:number;timeout:number;complete:boolean}[]=[];
 const server=createServer((req,res)=>{
  if(req.method!=='POST'||req.url!=='/transcribe'){req.resume();res.writeHead(404).end();return;}
  const post={requestId:req.headers['x-mote-request-id'],budget:Number(req.headers['x-mote-max-audio-ms']),
   timeout:Number(req.headers['x-mote-processing-timeout-ms']),complete:false};
  posts.push(post);
  const parts:Buffer[]=[];
  req.on('data',part=>parts.push(part));
  req.on('end',()=>{
   post.complete=Buffer.concat(parts).equals(wave);
   if(post===posts[0]){
    uploaded.resolve();
    if(!answerFirst)return;
   }
   res.writeHead(200,{'Content-Type':'application/json','X-Mote-Execution':'local','X-Mote-Receipt-Id':String(post.requestId)});
   res.end(JSON.stringify(raw));
  });
 });
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
 const address=server.address();assert.ok(address&&typeof address!=='string');
 const issued=async(p:FileProcessing,running:Promise<unknown>)=>{
  await Promise.race([uploaded.promise,running.then(()=>assert.fail('expected an issued HTTP upload'))]);
  assert.equal(posts.length,1);assert.ok(posts[0].complete);
  const calls=await p.mediaCalls.pending();assert.equal(calls.length,1);
  const [call]=calls;
  assert.ok(call.requestId===posts[0].requestId);
  assert.deepEqual([call.stage,call.state,call.issuedAttempt,!!call.fact],['transcribe','issued',1,false]);
  return call;
 };
 return {endpoint:'http://127.0.0.1:'+address.port+'/transcribe',port:address.port,posts,issued};
}

async function refundedAsr(t:import('node:test').TestContext){
 const worker=await recoveryAsrWorker(t,false),provider=new HttpTranscriptionProvider();
 const f=await fixture(t,{settings:{audioProcessor:'audio.http',endpoint:worker.endpoint,apiKey:'generated-asr-key'},
  media:{asrEndpoint:worker.endpoint},transcribe:provider.transcribe.bind(provider)});
 const {processing:first,id,files}=f,operations=new Operations(f.store),steps=async()=>(await operations.detail('file:'+id)).steps;
 const running=first.tick();
 const call=await worker.issued(first,running);
 const live=await steps(),original=live.find(s=>s.current&&s.kind==='files.pipeline');
 assert.ok(original&&live.some(s=>s.id===call.stepId&&s.current&&s.state==='running'&&s.attempts===1));
 // Shutdown interrupts the real in-flight request and refunds its local attempt.
 await first.settle();await running;
 const p=f.createProcessing();await p.initializeConfiguration();
 const receipt=await p.engine.failure(call.stepId);
 assert.deepEqual([receipt?.state,receipt?.code,receipt?.attempt],['waiting','interrupted',0]);
 const checkRefund=async(current:boolean)=>{
  const child=(await steps()).find(s=>s.id===call.stepId);
  assert.deepEqual([child?.current,child?.state,child?.reason,child?.attempts],[current,'waiting','interrupted',0]);
  assert.ok(isDeepStrictEqual(await p.engine.failure(call.stepId),receipt),'keep the historical refund unchanged');
 };
 await checkRefund(true);
 return {worker,p,id,files,steps,original,call,checkRefund};
}

test('refunded ASR issuance recovers under the original configuration',async t=>{
 const {worker,p,id,files,steps,original,call,checkRefund}=await refundedAsr(t);
 await p.tick();await checkRefund(true);
 assert.equal((await p.cancellation(id)).wait,'unknown');assert.equal(worker.posts.length,1);
 await assert.rejects(p.retry(id),{statusCode:409});
 await interruptIssuedAsr(p,call.requestId,'receipt_unavailable');
 assert.equal((await p.cancellation(id)).wait,null);
 const final=await steps();
 assert.ok(final.some(s=>s.id===original.id&&s.current&&s.state==='succeeded'));
 assert.ok(final.some(s=>s.id===call.stepId&&s.current&&s.state==='succeeded'&&s.attempts===1));
 assert.deepEqual(worker.posts.map(post=>post.budget),[120*60000,120*60000]);
 assert.ok(worker.posts[1].complete&&worker.posts[1].requestId&&worker.posts[1].requestId!==call.requestId);
 assert.equal((await files.detail(id)).artifacts.filter(a=>a.kind==='transcript').length,1);
});

for(const proof of ['no proof',...interruptionProofs] as const)
test(`refunded ASR issuance after restart and a new audio limit (${proof})`,async t=>{
 const {worker,p,id,files,steps,original,call,checkRefund}=await refundedAsr(t);
 const next=p.configurationSnapshot();assert.equal(next.settings.maxAudioMinutes,120);
 next.settings.maxAudioMinutes=121;
 await p.update({revision:p.view().revision,...next});
 assert.ok(isDeepStrictEqual(p.configurationSnapshot(),next));
 await p.tick();await p.tick();
 await checkRefund(false);
 const blocked=await steps(),replacement=blocked.find(s=>s.current&&s.kind==='files.pipeline');
 assert.ok(blocked.some(s=>s.id===original.id&&!s.current&&s.state==='cancelled'));
 assert.ok(replacement&&replacement.id!==original.id);
 assert.deepEqual([replacement.state,replacement.reason,replacement.attempts],['blocked','processor_response_unknown',0]);
 assert.equal((await p.mediaCalls.get(call.requestId))?.state,'issued');
 assert.equal((await p.cancellation(id)).wait,'unknown');
 await assert.rejects(p.retry(id),{statusCode:409});
 assert.equal(worker.posts.length,1);assert.equal((await files.detail(id)).artifacts.length,0);
 if(proof==='no proof')return;
 await interruptIssuedAsr(p,call.requestId,proof);
 await checkRefund(false);
 assert.equal((await p.cancellation(id)).wait,null,'interruption proof must retire the refunded historical issuance');
 assert.ok(!(await p.mediaCalls.pending()).some(c=>c.requestId===call.requestId));
 const final=await steps(),extracts=(await p.engine.list({operationId:'file:'+id})).items.filter(s=>s.input.name==='extract');
 assert.equal(extracts.length,2);
 const fresh=extracts.find(s=>s.id!==call.stepId);
 assert.ok(fresh&&final.some(s=>s.id===fresh.id&&s.current&&s.state==='succeeded'&&s.attempts===1));
 assert.ok(final.some(s=>s.id===replacement.id&&s.current&&s.state==='succeeded'));
 assert.ok(final.some(s=>s.id===original.id&&!s.current&&s.state==='cancelled'));
 assert.deepEqual(worker.posts.map(post=>post.budget),[120*60000,121*60000]);
 assert.ok(worker.posts[1].complete&&worker.posts[1].requestId&&worker.posts[1].requestId!==call.requestId);
 assert.equal((await files.detail(id)).artifacts.filter(a=>a.kind==='transcript').length,1);
});

async function authorizedAsrFailure(t:import('node:test').TestContext,mode:'unanswered'|'authorization'|'cleanup'){
 const reply=mode!=='unanswered';
 const worker=await recoveryAsrWorker(t,reply),dir=mkdtempSync(join(tmpdir(),'mote-asr-deadline-'));
 const key='generated-asr-key',entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
 const node=await buildApp({path:join(dir,'mote.yaml'),initialDocument:{version:1,revision:0,storage:{dataDir:join(dir,'data')},
  audio:{refinement:{mode:'off'}},media:{asrEndpoint:worker.endpoint,asrPort:worker.port,workerToken:key,modelDirectory:join(dir,'models')}},
  privateCredential:{token:'generated-asr-owner',tokenPath:join(dir,'owner-token')}},{backgroundWorker:false});
 t.after(async()=>{release.resolve();try{await node.app.close();}finally{rmSync(dir,{recursive:true,force:true});}});
 await node.app.ready();
 const {processing:p,files,store,modelAuthorization:control}=node;
 const settings={...p.currentSettings(),enabled:true,audioProcessor:'audio.http',endpoint:worker.endpoint,apiKey:key,timeoutMs:1000,summarize:false};
 await p.save({revision:p.view().revision,settings,policy:fixtureFilePolicy(settings,p.runtime.registry)});
 await authorizeFixtureModels(node);
 await node.sources.register({id:'audio',name:'Generated audio',kind:'local-files',deviceId:'generated',platform:'import',retention:'archive'});
 const upload=await files.begin({sourceId:'audio',sizeBytes:wave.length,sha256:sha256(wave),item:{externalId:'generated.wav',
  title:'Generated audio',revision:'1',observedAt:new Date().toISOString(),kind:'file',layer:'original',mimeType:'audio/wav',text:'',deleted:false}},()=>{});
 await files.part(upload.uploadId,0,wave,()=>{});
 const {id}=await files.commit(upload.uploadId,()=>{});
 const processor=p.runtime.registry.get('audio.http'),processAudio=processor.process.bind(processor),check=control.assertCurrent.bind(control);
 // Observe the actual processor return, including HTTP decoding. Delay only
 // the next check of the ASR connection. Every authorization check still runs.
 let transport:AbortSignal|undefined,returned=false,held=false,checked=false;
 t.mock.method(processor,'process',async (input:Parameters<typeof processAudio>[0])=>{
  transport??=input.signal;
  const body=await processAudio(input);
  if(input.signal===transport)returned=!transport.aborted&&isDeepStrictEqual(body,raw);
  return body;
 });
 t.mock.method(control,'assertCurrent',async (...args:Parameters<typeof check>)=>{
  await check(...args);
  if(args[0]?.id!=='media:asr-api:audio.http')return;
  if(!transport)checked=true;
  if(reply&&returned&&!held&&!transport?.aborted){held=true;entered.resolve();await release.promise;}
 });
 const running=p.tick();
 let marked=false;
 const first=async()=>{
  const call=await worker.issued(p,running);
  if(mode==='cleanup'){
   // Both issuance and receipt support were recorded before the fault.
   await Promise.race([entered.promise,running.then(()=>assert.fail('expected the post-response check'))]);
   assert.ok(checked&&returned&&held);
   assert.equal((await p.mediaCalls.get(call.requestId))?.supported,1);
   const restore=await rejectPgWrites(store,'file_control_state','UPDATE','media_execution_call');
   try{assert.equal(transport?.aborted,false);release.resolve();await running;}finally{await restore();}
   return call;
  }
  await store.db.transaction(async tx=>{
   const row=await tx.get("SELECT content_text AS state FROM pipeline_work_queue WHERE kind='file_step' AND item_id=$1 AND revision='extract' FOR UPDATE",[id]);
   assert.equal(row?.state,'running');
   // Both deadlines are real. Keep the parent from observing the child until
   // the queue is projecting failure and the physical callback has unwound.
   await t.waitFor(async()=>{
    assert.ok(await tx.get('SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))'));
    assert.equal(transport?.reason?.name,'TimeoutError');
   },{timeout:5000});
   assert.deepEqual([checked,returned,held],[true,reply,reply],'only a decoded response enters the delayed authority check');
   release.resolve();
   await t.waitFor(async()=>{assert.notEqual((await p.cancellation(id)).wait,'running');},{timeout:5000});
   marked=Boolean(await tx.get(`SELECT 1 FROM file_control_state WHERE kind='media_execution_call' AND id=$1
     AND metadata_json->'transport_timed_out'='true'::jsonb`,['mec:'+call.requestId]));
  });
  return call;
 };
 const call=await first().finally(async()=>{release.resolve();await running;});
 const operations=new Operations(store),steps=async()=>(await operations.detail('file:'+id)).steps;
 const initial=await steps(),parent=initial.find(s=>s.current&&s.kind==='files.pipeline');
 assert.ok(parent&&initial.some(s=>s.current&&s.id===call.stepId&&s.state==='failed'&&s.attempts===1));
 const receipt=await p.engine.failure(call.stepId);
 assert.deepEqual([receipt?.state,receipt?.code,receipt?.attempt],['failed','step_failed',1]);
 assert.equal(worker.posts.length,1);assert.equal((await files.detail(id)).artifacts.length,0);
 if(!reply){
  assert.deepEqual([parent.state,parent.reason],['blocked','processor_response_unknown']);
  assert.equal((await p.mediaCalls.get(call.requestId))?.state,'issued');
  assert.equal((await p.cancellation(id)).wait,'unknown');
  await assert.rejects(p.retry(id),{statusCode:409});
 }
 return {p,id,files,call,receipt,parent,steps,marked,posts:worker.posts};
}

for(const scenario of ['no proof',...interruptionProofs,'confirmed publication failure'] as const)
test(`timeout-only ASR change preserves the extraction identity (${scenario})`,async t=>{
  const confirmed=scenario==='confirmed publication failure';
  const {p,id,files,call,parent,receipt,steps,posts}=await authorizedAsrFailure(t,confirmed?'cleanup':'unanswered');
  if(confirmed)assert.deepEqual([parent.state,parent.reason,parent.attempts],['failed','step_failed',1]);
  const next=p.configurationSnapshot();assert.equal(next.settings.timeoutMs,1000);
  next.settings.timeoutMs=2000;
  await p.save({revision:p.view().revision,...next});
  assert.ok(isDeepStrictEqual(p.configurationSnapshot(),next),'only the transport limit changes');
  await p.tick();await p.tick();
  const blocked=await steps(),replacement=blocked.find(s=>s.current&&s.kind==='files.pipeline');
  assert.ok(replacement&&replacement.id!==parent.id);
  assert.deepEqual([replacement.state,replacement.reason,replacement.attempts],['blocked','processor_response_unknown',0]);
  assert.ok(blocked.some(s=>s.id===parent.id&&!s.current&&s.state==='cancelled'));
  assert.ok(blocked.some(s=>s.id===call.stepId&&!s.current&&s.state==='failed'&&s.attempts===1));
  assert.ok(isDeepStrictEqual(await p.engine.failure(call.stepId),receipt));
  assert.equal((await p.mediaCalls.get(call.requestId))?.state,'issued');
  assert.equal((await p.cancellation(id)).wait,'unknown');await assert.rejects(p.retry(id),{statusCode:409});
  assert.deepEqual(posts.map(post=>post.timeout),[1000]);assert.equal((await files.detail(id)).artifacts.length,0);
  if(scenario==='no proof')return;
  await interruptIssuedAsr(p,call.requestId,confirmed?'receipt_unavailable':scenario);
  if(confirmed){
   assert.equal(posts.length,1,'rebinding must not authorize an unrelated publication failure');
   assert.ok(isDeepStrictEqual(await p.engine.failure(call.stepId),receipt));
   assert.ok((await steps()).some(s=>s.id===call.stepId&&s.state==='failed'&&s.attempts===1));
   assert.equal((await files.detail(id)).artifacts.length,0);
   return;
  }
  assert.equal((await p.cancellation(id)).wait,null);
  assert.ok(!(await p.mediaCalls.pending()).some(c=>c.requestId===call.requestId));
  const final=await steps(),extracts=(await p.engine.list({operationId:'file:'+id})).items.filter(s=>s.input.name==='extract');
  assert.equal(extracts.length,1);
  assert.ok(extracts[0].id===call.stepId&&isDeepStrictEqual(extracts[0].input,call.input));
  assert.ok(final.some(s=>s.id===call.stepId&&s.current),'the replacement binds the same extraction');
  assert.deepEqual(posts.map(post=>post.timeout),[1000,2000],'the rebound child must issue once under the new deadline');
  assert.ok(posts[1].complete&&posts[1].requestId&&posts[1].requestId!==call.requestId);
  assert.deepEqual([extracts[0].state,extracts[0].attempts],['succeeded',2]);
  assert.ok(final.some(s=>s.id===replacement.id&&s.current&&s.state==='succeeded'));
  assert.ok(final.some(s=>s.id===parent.id&&!s.current&&s.state==='cancelled'));
  assert.equal((await files.detail(id)).artifacts.filter(a=>a.kind==='transcript').length,1);
});

for(const proof of ['no proof',...interruptionProofs] as const){
 test(`post-response ASR authorization delay keeps the returned body terminal (${proof})`,async t=>{
  const {p,id,files,call,parent,receipt,steps,marked,posts}=await authorizedAsrFailure(t,'authorization');
  if(proof!=='no proof')await interruptIssuedAsr(p,call.requestId,proof);
  await p.tick();await p.tick();
  assert.equal(posts.length,1,'a post-response authority deadline must never redispatch the returned upload');
  assert.equal(marked,false,'a returned body cannot be durable evidence of a transport timeout');
  assert.ok(isDeepStrictEqual(await p.engine.failure(call.stepId),receipt));
  const final=await steps();
  for(const stepId of [parent.id,call.stepId]){
   const step=final.find(s=>s.id===stepId);
   assert.deepEqual([step?.current,step?.state,step?.reason,step?.attempts],[true,'failed','step_failed',1]);
  }
  assert.equal((await files.detail(id)).artifacts.length,0,'expired authority cannot publish the late result');
 });

 test(`unanswered authorized ASR upload requires interruption proof (${proof})`,async t=>{
  const {p,id,files,call,parent,receipt,steps,posts}=await authorizedAsrFailure(t,'unanswered');
  if(proof==='no proof'){
   await p.tick();await p.tick();
   assert.equal((await p.mediaCalls.get(call.requestId))?.state,'issued');
   assert.equal((await p.cancellation(id)).wait,'unknown');await assert.rejects(p.retry(id),{statusCode:409});
   assert.ok(isDeepStrictEqual(await p.engine.failure(call.stepId),receipt));
   assert.equal(posts.length,1);assert.equal((await files.detail(id)).artifacts.length,0);
   return;
  }
  await interruptIssuedAsr(p,call.requestId,proof);
  assert.equal((await p.cancellation(id)).wait,null);
  assert.ok(!(await p.mediaCalls.pending()).some(c=>c.requestId===call.requestId));
  assert.deepEqual(posts.map(post=>post.timeout),[1000,1000]);
  assert.ok(posts[1].complete&&posts[1].requestId&&posts[1].requestId!==call.requestId);
  const final=await steps();
  assert.ok(final.some(s=>s.id===call.stepId&&s.current&&s.state==='succeeded'&&s.attempts===2));
  assert.ok(final.some(s=>s.id===parent.id&&s.current&&s.state==='succeeded'));
  assert.equal((await files.detail(id)).artifacts.filter(a=>a.kind==='transcript').length,1);
 });
}

test('actual Cordis registration and disposal; local pipeline checkpoints resume without repeating ASR',async t=>{
 const f=await fixture(t,{failFirst:true});await f.processing.tick();assert.equal((await f.files.detail(f.id)).job.state,'failed');assert.equal((await f.processing.cancellation(f.id)).wait,'unknown');assert.equal((await f.files.detail(f.id)).artifacts.filter((a:any)=>a.kind==='transcript').length,1);
 // Reconstruct the engine and Cordis runtime, leaving the persisted checkpoint in place.
 await f.processing.close();const resumed=f.createProcessing();await resumed.runtime.ready;await resumed.initializeConfiguration();
 await resumed.retry(f.id,'diarize',false,true);
 await f.store.db.run("UPDATE jobs SET available_at=0 WHERE kind='files.pipeline'");await f.store.db.run("UPDATE pipeline_work_queue SET metadata_json=metadata_json||jsonb_build_object('available_at',0) WHERE kind='file_job'");await resumed.tick();assert.equal((await f.files.detail(f.id)).job.state,'succeeded');assert.deepEqual(f.counts(),{asrCalls:1,diaryCalls:2,summaries:0,disposed:true});
 const chunks=await f.files.chunks(f.id);assert.equal(chunks.length,2);assert.equal(chunks[0].ocrText,'[SPEAKER_0] 使用扣迪斯插件。');assert.equal(chunks[1].fileEvidence?.speaker,'SPEAKER_1');
 assert.equal((await f.files.pendingIndex('cloud-model')).length,2);assert.equal((await f.files.pendingIndex('local-model')).length,2);
 await f.processing.close();assert.equal(f.counts().disposed,true);assert.equal(f.processing.runtime.registry.list().length,0);
});

test('diarization retries invalidate corrected downstream content while preserving raw extraction',async t=>{
 const f=await fixture(t);await f.processing.tick();const before=(await f.files.detail(f.id)).artifacts.find((a:any)=>a.kind==='transcript')!.id;
 await f.processing.retry(f.id,'diarize');await f.processing.tick();assert.equal((await f.files.detail(f.id)).job.state,'succeeded');assert.equal(f.counts().asrCalls,1);assert.equal(f.counts().diaryCalls,2);assert.equal((await f.files.detail(f.id)).artifacts.find((a:any)=>a.kind==='transcript')!.id,before);
});

test('alignment preserves Chinese characters, anonymous overlap/unknown markers, and grouping cannot rewrite or omit evidence',()=>{
 const result=alignDialogue(raw,diary);assert.equal(result.segments[0].text,raw.segments[0].text);assert.equal(result.segments[1].text,raw.segments[1].text);assert.ok(result.warnings?.length);
 const overlap=alignDialogue(raw,{...diary,segments:[...diary.segments,{startMs:0,endMs:1000,speaker:'SPEAKER_1'}]});assert.ok(overlap.segments[0].overlap);assert.ok(overlap.segments[0].uncertain);
 assert.equal(alignDialogue(raw,{...diary,segments:[]}).segments[0].speaker,'SPEAKER_UNKNOWN');
 assert.throws(()=>applySemanticGroups(result,[[1],[0]]));assert.throws(()=>applySemanticGroups(result,[[0]]));assert.throws(()=>applySemanticGroups(result,[[0,1]]));assert.deepEqual(applySemanticGroups(result,[[0],[1]]).segments,result.segments);
 assert.throws(()=>transcriptSchema.parse({...raw,segments:[{...raw.segments[0],words:[{startMs:900,endMs:100,text:'bad'}]}]}));
});

test('alignment retains overlapping ASR sentences without producing a backwards word timeline',()=>{
 const input=transcriptSchema.parse(overlappingRaw),saved=structuredClone(input);
 const result=alignDialogue(input,diary);
 assert.doesNotThrow(()=>transcriptSchema.parse(result));
 assert.deepEqual(input,saved,'the original recognized text and timestamps remain unchanged');
 assert.equal(result.segments[0].text,input.segments[0].text);
 assert.equal(result.segments[0].startMs,input.segments[0].startMs);
 assert.equal(result.segments[0].endMs,input.segments[0].endMs);
 assert.equal(result.segments[0].uncertain,true);
 assert.equal(result.segments.map(s=>s.text).join('').replaceAll('\n',''),input.segments.map(s=>s.text).join(''));
 assert.ok(result.warnings?.some(w=>w.includes('词级时间')));
 const conflict=alignDialogue(input,overlappingDiarization);
 assert.doesNotThrow(()=>transcriptSchema.parse(conflict));
 assert.equal(conflict.segments.map(s=>s.text).join('').replaceAll('\n',''),input.segments.map(s=>s.text).join(''));
 assert.equal(conflict.segments[0].uncertain,true);
});

test('retained recording finishes alignment of overlapping ASR and preserves the original transcript across restart',async t=>{
 const f=await fixture(t,{transcribe:async()=>structuredClone(overlappingRaw),diarization:overlappingDiarization});
 await f.processing.tick();assert.equal((await f.files.detail(f.id)).job.state,'succeeded');
 const original=(await f.files.detail(f.id)).artifacts.find((a:any)=>a.kind==='transcript')!.id;
 assert.deepEqual((await f.processing.artifact(original)).transcript,overlappingRaw);
 const chunks=await f.files.chunks(f.id);assert.ok(chunks.length);assert.equal(chunks[0].fileEvidence?.uncertain,true);
 await f.processing.close();const resumed=f.createProcessing();await resumed.runtime.ready;await resumed.initializeConfiguration();await resumed.tick();
 assert.equal((await f.files.detail(f.id)).job.state,'succeeded');assert.equal(f.counts().asrCalls,1);assert.equal(f.counts().diaryCalls,1);
 assert.deepEqual((await resumed.artifact(original)).transcript,overlappingRaw);
});

test('export contains raw and speaker transcripts, valid tar headers, encrypted samples, and forget cascades derived state',async t=>{
 const f=await fixture(t);await f.processing.tick();const entries=await fileExportEntries(f.files,f.id);
 for(const name of ['原始转写_未校正.md','带说话人_未校正完整记录.csv','diarization.rttm','diarization.json','diarization.csv','speaker_samples/SPEAKER_0.wav'])assert.ok(entries.some(e=>e.name===name),name);
 const parts:Buffer[]=[];for await(const part of exportTar(entries))parts.push(part);const tar=gunzipSync(Buffer.concat(parts));let offset=0;
 for(const entry of entries){const header=tar.subarray(offset,offset+512);assert.equal(header.subarray(0,100).toString().replace(/\0.*$/s,''),entry.name);const length=parseInt(header.subarray(124,136).toString(),8);assert.equal(length,entry.bytes.length);assert.deepEqual(tar.subarray(offset+512,offset+512+length),entry.bytes);offset+=512+Math.ceil(length/512)*512;}
 const hash=String((await f.store.db.get("SELECT metadata_json->>'objectHash' AS object_hash FROM file_control_state WHERE kind='file_asset'"))!.object_hash);assert.deepEqual(await f.store.assets.read(hash),wave);
 await assert.rejects(async ()=>await f.files.asset(f.id,(await f.files.detail(f.id)).artifacts.find((a:any)=>a.kind==='diarization')!.id,'../original'),{statusCode:404});
 await f.files.forget(f.id);for(const query of ["pipeline_work_queue WHERE kind='file_step'","file_control_state WHERE kind='file_asset'","item_outputs WHERE kind='file_review'","item_chunks"])
  assert.equal((await f.store.db.get(`SELECT COUNT(*) n FROM ${query}`))!.n,0,query);
});

test('term proposals require exact cited text and explicit selection; correction preserves raw export and rejects stale proposals',async t=>{
 const f=await fixture(t,{analyze:async(records:any[],_prompt:string,_settings:any)=>{const chunk=JSON.parse(records[0].ocrText);return {answer:JSON.stringify({suggestions:[{chunkId:chunk.chunkId,original:'扣迪斯',replacement:'Cordis',reason:'请确认框架名称'}]}),citations:[{id:chunk.chunkId}]};}});await f.processing.tick();const reviews=new FileReviews(f.files,f.processing),proposal=await reviews.propose(f.id,{kind:'terms'}),other=await reviews.propose(f.id,{kind:'terms'});
 assert.match((await f.files.chunks(f.id))[0].ocrText,/扣迪斯/);await assert.rejects(async ()=>await reviews.confirm(f.id,proposal.id,{action:'accept'}));
 const before=(await f.files.chunks(f.id))[0];await reviews.nameSpeakers(f.id,{artifactId:before.fileEvidence!.artifactId,names:{SPEAKER_0:'Generated Alice'}});const attribution=(await f.files.chunks(f.id))[0].fileEvidence!.speakerAttribution;
 const suggestion=proposal.suggestions[0];await reviews.confirm(f.id,proposal.id,{action:'accept',selected:[suggestion.id]});assert.match((await f.files.chunks(f.id))[0].ocrText,/Cordis/);await assert.rejects(async ()=>await reviews.confirm(f.id,other.id,{action:'accept',selected:[other.suggestions[0].id]}),{statusCode:409});
 assert.deepEqual((await f.files.chunks(f.id))[0].fileEvidence!.speakerAttribution,attribution,'text-only correction preserves the actual owner confirmation');
 const entries=await fileExportEntries(f.files,f.id);assert.match(entries.find(e=>e.name==='原始转写_未校正.md')!.bytes.toString(),/扣迪斯/);assert.match(entries.find(e=>e.name==='带说话人_已确认校正记录.md')!.bytes.toString(),/Cordis/);
 await f.processing.retry(f.id,'diarize');await f.processing.tick();assert.match((await f.files.chunks(f.id))[0].ocrText,/扣迪斯/);assert.equal((await f.files.chunks(f.id))[0].fileEvidence!.speakerAttribution,undefined,'new acoustic separation cannot inherit old label identities');
});

for(const manual of [false,true])test(`confirmed ${manual?'manual':'model'} text correction preserves unrelated raw and formal memories and invalidates only replaced speech`,async t=>{
 const f=await fixture(t,{analyze:async(records:any[])=>{const chunk=JSON.parse(records[0].ocrText);return {answer:JSON.stringify({suggestions:[{chunkId:chunk.chunkId,original:'扣迪斯',replacement:'Cordis',reason:'Generated exact correction'}]}),citations:[{id:chunk.chunkId}]};}});
 await f.processing.tick();const reviews=new FileReviews(f.files,f.processing),artifactId=(await f.files.chunks(f.id))[0].fileEvidence!.artifactId;
 await reviews.nameSpeakers(f.id,{artifactId,names:{SPEAKER_0:'Generated Alice',SPEAKER_1:'Generated Bob'}});
 const materials=new MaterialStore(f.store),work=new MaterialMemoryWork(f.store,materials),organizers=new MaterialOrganizerRuntime(f.store,materials,[],undefined,work);
 try{
  while(await organizers.tick(100));const material=(await materials.get(materialId('phone','fixture.wav')))!;
  const raw=await f.files.chunks(f.id),formal=(await materials.evidence(await materials.evidenceIds(material.ref))).filter(r=>formalValue(r).speaker);
  const memories=new MemoryStore(f.store,async ids=>[...await f.files.evidence(ids),...await materials.evidence(ids)],async id=>await f.files.isCurrentEvidence(id)||await materials.isCurrentEvidence(id));
  const save=async (record:typeof raw[number]|typeof formal[number])=>await memories.publish((await memories.extract(await fixtureMemoryResult(memories,{answer:JSON.stringify({memories:[{title:'Generated correction fixture',statement:`Generated speech [${record.id}]`,uncertainty:'Fixture',evidenceIds:[record.id],evidence:[{id:record.id,quote:record.ocrText}]}]}),citations:[{id:record.id,capturedAt:record.capturedAt,appName:record.appName,excerpt:record.ocrText}],trace:[],runId:'generated-text-correction'}),'fixture')).items[0].id);
  const savedRaw=await Promise.all(raw.map(save)),savedFormal=await Promise.all(formal.map(save)),stableFingerprint=memoryEvidenceFingerprint(raw[1]);
  const conversations=new Conversations(f.store),answers=await Promise.all(raw.map(async record=>await conversations.append(undefined,{question:'Generated question'},{answer:'Generated answer '+record.id,citations:[],trace:[],runId:'generated',evidenceDependencies:{version:1,complete:true,ids:[record.id]}})));
  const derivedAnswers=await Promise.all([formal.map(record=>record.id),[savedFormal[0].id],[savedFormal[1].id]].map(async ids=>await conversations.append(undefined,{question:'Generated derived read without citations'},{answer:'Generated derived answer',citations:[],trace:[],runId:'generated',evidenceDependencies:{version:1,complete:true,ids}})));
  if(manual){const text=String((await f.store.db.get('SELECT content_text AS text FROM item_chunks WHERE id=$1', [raw[0].id]))!.text);await reviews.correct(f.id,{artifactId,chunkId:raw[0].id,originalText:text,correctedText:text.replace('扣迪斯','Cordis')});}
  else{const proposal=await reviews.propose(f.id,{kind:'terms'});await reviews.confirm(f.id,proposal.id,{action:'accept',selected:[proposal.suggestions[0].id]});}
  const after=await f.files.chunks(f.id);
  assert.equal(after[1].id,raw[1].id,'the unedited segment keeps its immutable evidence identity');
  assert.equal(memoryEvidenceFingerprint(after[1]),stableFingerprint);
  assert.equal((await conversations.get(answers[0].conversationId)).turns[0].evidenceStale,true);
  assert.equal((await conversations.get(derivedAnswers[0].conversationId)).turns[0].evidenceStale,true,'aggregate material read depends on the changed segment even without citations');
  assert.equal((await conversations.get(derivedAnswers[1].conversationId)).turns[0].evidenceStale,true,'derived memory read retains its segment lineage');
  assert.equal((await conversations.get(derivedAnswers[2].conversationId)).turns[0].result?.answer,'Generated derived answer');
  assert.equal((await conversations.get(answers[1].conversationId)).turns[0].result?.answer,'Generated answer '+raw[1].id);
  assert.notEqual(after[0].id,raw[0].id);assert.match(after[0].ocrText,/Cordis/);
  assert.equal((await memories.get(savedRaw[0].id)).status,'stale');assert.equal((await memories.get(savedFormal[0].id)).status,'stale');
  assert.equal((await memories.get(savedRaw[1].id)).status,'published');assert.equal((await memories.get(savedFormal[1].id)).status,'published');
  assert.deepEqual(after.map(r=>r.fileEvidence!.speakerAttribution),raw.map(r=>r.fileEvidence!.speakerAttribution));
  await assert.rejects(async ()=>await materials.read(material.ref),{statusCode:409});assert.equal(await work.readyForMemory(material.ref),false);
  while(await organizers.tick(100));const corrected=(await materials.get(material.id))!;
  assert.ok((await materials.evidenceIds(corrected.ref)).includes(formal[1].id));assert.equal(await materials.isCurrentEvidence(formal[0].id),false);
  assert.equal((await memories.get(savedFormal[1].id)).status,'published');assert.match((await materials.read(corrected.ref)).text,/Cordis/);
  assert.match((await materials.read(material.ref)).text,/扣迪斯/);
  const entries=await fileExportEntries(f.files,f.id);assert.match(entries.find(e=>e.name==='原始转写_未校正.md')!.bytes.toString(),/扣迪斯/);
 }finally{await organizers.close();}
});

test('a model cannot inject corrections outside cited chunks or guess a speaker name',async t=>{
 const f=await fixture(t,{analyze:async(records:any[])=>({answer:JSON.stringify({suggestions:[{chunkId:records[0].id,original:'not in evidence',replacement:'rewrite',reason:'bad'}]}),citations:[{id:records[0].id}]})});await f.processing.tick();const reviews=new FileReviews(f.files,f.processing);
 await assert.rejects(reviews.propose(f.id,{kind:'terms'}),{statusCode:502});assert.equal((await reviews.list(f.id)).items.length,0);
 const artifact=(await f.files.detail(f.id)).artifacts.find((a:any)=>a.kind==='dialogue')!;await assert.rejects(async ()=>await reviews.nameSpeakers(f.id,{artifactId:artifact.id,names:{SPEAKER_9:'Unknown'}}));await reviews.nameSpeakers(f.id,{artifactId:artifact.id,names:{SPEAKER_0:'用户确认名'}});assert.ok((await fileExportEntries(f.files,f.id)).some(e=>e.name==='已确认说话人.json'));
});

test('confirmed speaker identities reach evidence without rewriting speech and only invalidate changed labels',async t=>{
 const f=await fixture(t);await f.processing.tick();const reviews=new FileReviews(f.files,f.processing),raw=await f.files.chunks(f.id),artifactId=raw[0].fileEvidence!.artifactId;
 const save=async (names:Record<string,string>)=>await reviews.nameSpeakers(f.id,{artifactId,names});
 await save({SPEAKER_0:'Generated Alice',SPEAKER_1:'Generated Bob'});
 const named=await f.files.chunks(f.id);assert.deepEqual(named.map(r=>r.ocrText),raw.map(r=>r.ocrText));assert.deepEqual(named.map(r=>r.id),raw.map(r=>r.id));
 assert.equal(named[0].fileEvidence!.speakerAttribution!.name,'Generated Alice');assert.equal(named[0].fileEvidence!.speakerAttribution!.confirmedBy,'owner');
 assert.deepEqual((await f.files.evidence(named.map(r=>r.id))).map(r=>r.fileEvidence),named.map(r=>r.fileEvidence));
 const memories=new MemoryStore(f.store,async ids=>[...await f.store.evidence(ids),...await f.files.evidence(ids)],async id=>await f.files.isCurrentEvidence(id)||await f.store.isCurrentEvidence(id));
 const saved=await Promise.all(named.map(async r=>(await memories.extract(await fixtureMemoryResult(memories,{answer:JSON.stringify({memories:[{title:'Generated attribution',statement:`Recorded speech [${r.id}]`,uncertainty:'Generated fixture',evidenceIds:[r.id],evidence:[{id:r.id,quote:r.ocrText}]}]}),citations:[{id:r.id,capturedAt:r.capturedAt,appName:r.appName,excerpt:r.ocrText}],trace:[],runId:'generated-attribution'}),'fixture')).items[0]));
 for(const memory of saved)await memories.publish(memory.id);
 await save({SPEAKER_0:'Generated Carol',SPEAKER_1:'Generated Bob'});
 const renamed=await f.files.chunks(f.id);assert.notEqual(memoryEvidenceFingerprint(renamed[0]),memoryEvidenceFingerprint(named[0]));assert.equal(memoryEvidenceFingerprint(renamed[1]),memoryEvidenceFingerprint(named[1]));
 assert.equal((await memories.get(saved[0].id)).status,'stale');assert.equal((await memories.get(saved[1].id)).status,'published');await assert.rejects(async ()=>await memories.publish(saved[0].id),{statusCode:409});
 const count=(await f.store.db.get("SELECT COUNT(*) n FROM item_outputs WHERE kind='file_artifact' AND revision='speaker-names'"))!.n;
 await save({SPEAKER_0:'Generated Carol',SPEAKER_1:'Generated Bob'});assert.equal((await f.store.db.get("SELECT COUNT(*) n FROM item_outputs WHERE kind='file_artifact' AND revision='speaker-names'"))!.n,count,'re-saving unchanged names is idempotent');
 await save({SPEAKER_0:'Generated Carol'});assert.equal((await f.files.chunks(f.id))[1].fileEvidence!.speakerAttribution,undefined);assert.equal((await memories.get(saved[1].id)).status,'stale');
 assert.deepEqual((await f.files.chunks(f.id)).map(r=>r.ocrText),raw.map(r=>r.ocrText));
});

test('speaker correction during Memory extraction fences the late response and clears checkpoints',async t=>{
 const f=await fixture(t);await f.processing.tick();const reviews=new FileReviews(f.files,f.processing),chunk=(await f.files.chunks(f.id))[0];
 await reviews.nameSpeakers(f.id,{artifactId:chunk.fileEvidence!.artifactId,names:{SPEAKER_0:'Generated Alice'}});
 const materials=new MaterialStore(f.store),work=new MaterialMemoryWork(f.store,materials);
 const organizers=new MaterialOrganizerRuntime(f.store,materials,[],undefined,work);
 t.after(()=>organizers.close());
 const speech=async()=>{
  while(await organizers.tick(100));
  const material=(await materials.get(materialId('phone','fixture.wav')))!;
  return (await materials.evidence(await materials.evidenceIds(material.ref))).find(r=>formalValue(r).speaker==='SPEAKER_0')!;
 };
 const record=await speech();
 const memories=new MemoryStore(f.store,async ids=>[...await f.files.evidence(ids),...await materials.evidence(ids)],async id=>await f.files.isCurrentEvidence(id)||await materials.isCurrentEvidence(id));
 let enter!:()=>void,finish!:()=>void;const entered=new Promise<void>(resolve=>enter=resolve),release=new Promise<void>(resolve=>finish=resolve);
 const pipeline=fixtureMemoryPipeline({store:f.store,memories,admission:{materialAllowedForMemory:ref=>work.readyForMemory(ref)},models:{configured:()=>true,model:()=> 'fixture'},phases:{query:async()=>{enter();await release;return {answer:JSON.stringify({memories:[{title:'Old attribution',statement:`Old speaker [${record.id}]`,uncertainty:'Generated',evidenceIds:[record.id],evidence:[{id:record.id,quote:record.ocrText}]}]}),citations:[{id:record.id,capturedAt:record.capturedAt,appName:record.appName,excerpt:record.ocrText}],trace:[],runId:'generated-old-attribution'};}}});
 t.after(()=>pipeline.close());
 await assert.rejects(pipeline.create({evidenceIds:[chunk.id]}),/requires a published Material/);
 const job=await pipeline.create({evidenceIds:[record.id]}),running=pipeline.run(job.id);await entered;
 await reviews.nameSpeakers(f.id,{artifactId:chunk.fileEvidence!.artifactId,names:{SPEAKER_0:'Generated Carol'}});finish();
 const done=await running;assert.equal(done.status,'superseded');assert.equal(done.batches[0].status,'superseded');assert.equal((await memories.list({includeStale:true})).length,0);
 assert.equal((await f.store.db.get('SELECT COUNT(*) n FROM memory_checkpoints'))!.n,0);assert.equal((await f.store.db.get("SELECT COUNT(*) n FROM memory_phase_drafts WHERE kind='memory_phase_output'"))!.n,0);
 const corrected=await speech();assert.notEqual(corrected.id,record.id);
 assert.equal((await pipeline.create({evidenceIds:[corrected.id]})).totalBatches,1,'corrected attribution remains eligible for fresh extraction');
});

test('formal audio material preserves anonymous and confirmed speakers and republishes corrections',async t=>{
 const f=await fixture(t);await f.processing.tick();
 const materials=new MaterialStore(f.store),work=new MaterialMemoryWork(f.store,materials),organizers=new MaterialOrganizerRuntime(f.store,materials,[],undefined,work);
 const reviews=new FileReviews(f.files,f.processing),raw=await f.files.chunks(f.id),artifactId=raw[0].fileEvidence!.artifactId;
 const id=materialId('phone','fixture.wav');
 const publish=async()=>{while(await organizers.tick(100));return (await materials.get(id))!;};
 try{
  const anonymous=await publish(),anonymousEvidence=await materials.evidence(await materials.evidenceIds(anonymous.ref));
  assert.ok(anonymousEvidence.some(record=>formalValue(record).speaker==='SPEAKER_0'));
  assert.ok(anonymousEvidence.every(record=>formalValue(record).speakerAttribution===undefined));
  await reviews.nameSpeakers(f.id,{artifactId,names:{SPEAKER_0:'Generated Alice',SPEAKER_1:'Generated Bob'}});
  const named=await publish();assert.notEqual(named.revision,anonymous.revision);assert.equal(await work.readyForMemory(named.ref),true);
  const namedRecords=await materials.evidence(await materials.evidenceIds(named.ref)),dialogue=namedRecords.map(record=>formalValue(record)).filter(value=>value.speaker);
  assert.deepEqual(dialogue.map(value=>value.text),raw.map(record=>record.ocrText.replace(/^\[SPEAKER_\d+\] /,'')));
  assert.deepEqual(dialogue.map(value=>value.speakerAttribution),(await f.files.chunks(f.id)).map(record=>record.fileEvidence!.speakerAttribution));
  const memories=new MemoryStore(f.store,async ids=>await materials.evidence(ids),async anchor=>await materials.isCurrentEvidence(anchor));
  const record=namedRecords.find(record=>formalValue(record).speaker==='SPEAKER_0')!;
  const memory=(await memories.extract(await fixtureMemoryResult(memories,{answer:JSON.stringify({memories:[{title:'Generated owner experience',statement:`Generated speech [${record.id}]`,uncertainty:'Fixture',evidenceIds:[record.id],evidence:[{id:record.id,quote:record.ocrText}]}]}),citations:[{id:record.id,capturedAt:record.capturedAt,appName:record.appName,excerpt:record.ocrText}],trace:[],runId:'generated-material-speaker'}),'fixture')).items[0];
  await memories.publish(memory.id);
  const other=namedRecords.find(record=>formalValue(record).speaker==='SPEAKER_1')!;
  const otherFingerprint=memoryEvidenceFingerprint(other);
  const otherMemory=(await memories.extract(await fixtureMemoryResult(memories,{answer:JSON.stringify({memories:[{title:'Unchanged speaker',statement:`Generated speech [${other.id}]`,uncertainty:'Fixture',evidenceIds:[other.id],evidence:[{id:other.id,quote:other.ocrText}]}]}),citations:[{id:other.id,capturedAt:other.capturedAt,appName:other.appName,excerpt:other.ocrText}],trace:[],runId:'generated-unchanged-speaker'}),'fixture')).items[0];
  await memories.publish(otherMemory.id);
  assert.ok((await evidenceDependents(f.store,{kind:'file_chunk',id:raw[0].id})).some(node=>node.kind==='material_evidence'&&node.id===record.id));
  await reviews.nameSpeakers(f.id,{artifactId,names:{SPEAKER_0:'Generated Carol',SPEAKER_1:'Generated Bob'}});
  assert.equal((await memories.get(memory.id)).status,'stale','old formal attribution is invalid immediately, before rebuilding');
  assert.equal(await materials.isCurrentEvidence(record.id),false);
  assert.equal(await materials.isCurrentEvidence(other.id),true);
  assert.equal((await memories.get(otherMemory.id)).status,'published');
  assert.equal((await materials.get(id))?.coverage.reason,'source_evidence_changed');
  assert.equal(await work.readyForMemory(named.ref),false);
  await assert.rejects(async ()=>await materials.read(named.ref),{statusCode:409},'current whole-body read cannot expose old names while rebuilding');
  const corrected=await publish();assert.notEqual(corrected.revision,named.revision);assert.equal(await work.readyForMemory(named.ref),false);
  assert.equal((await memories.get(memory.id)).status,'stale');assert.equal(await materials.isCurrentEvidence(record.id),false);
  assert.equal(await materials.isCurrentEvidence(other.id),true,'unaffected block anchor survives publication');
  assert.equal((await memories.get(otherMemory.id)).status,'published');
  assert.equal(memoryEvidenceFingerprint((await materials.evidence([other.id]))[0]),otherFingerprint);
  assert.ok((await materials.evidenceIds(corrected.ref)).includes(other.id));
  const reader=new EvidenceReader(f.store,f.sources,f.files,undefined,undefined,materials);
  assert.equal((await reader.evidence(fixtureCaptureRefs([record.id]))).length,0);
  assert.ok((await reader.evidence(fixtureCaptureRefs([other.id])))[0].provenance!.uri!.startsWith(corrected.ref+'#'));
  assert.ok((await materials.read(named.ref)).text.includes('Generated Alice'),'pinned history remains distinguishable from current state');
  const correctedDialogue=(await materials.evidence(await materials.evidenceIds(id))).map(record=>formalValue(record)).filter(value=>value.speaker);
  assert.equal(correctedDialogue[0].speakerAttribution.name,'Generated Carol');assert.equal(correctedDialogue[1].speakerAttribution.name,'Generated Bob');
  assert.deepEqual(correctedDialogue.map(value=>value.text),dialogue.map(value=>value.text));
  await reviews.nameSpeakers(f.id,{artifactId,names:{SPEAKER_0:'Generated Carol',SPEAKER_1:'Generated Bob'}});assert.equal((await publish()).revision,corrected.revision);
  await reviews.nameSpeakers(f.id,{artifactId,names:{SPEAKER_0:'Generated Carol'}});
  assert.equal((await memories.get(otherMemory.id)).status,'stale','withdrawing confirmation invalidates that speaker immediately');
  await publish();assert.equal((await materials.evidence(await materials.evidenceIds(id))).map(r=>formalValue(r)).find(r=>r.speaker==='SPEAKER_1').speakerAttribution,undefined);
 }finally{await organizers.close();}
});

for(const correction of ['speaker','text'] as const)test(`formal ${correction} correction fences a late Memory result before organizer rebuild`,async t=>{
 const f=await fixture(t,{analyze:async(records:any[])=>{const chunk=JSON.parse(records[0].ocrText);return {answer:JSON.stringify({suggestions:[{chunkId:chunk.chunkId,original:'扣迪斯',replacement:'Cordis',reason:'Generated exact correction'}]}),citations:[{id:chunk.chunkId}]};}});await f.processing.tick();
 const materials=new MaterialStore(f.store),work=new MaterialMemoryWork(f.store,materials),organizers=new MaterialOrganizerRuntime(f.store,materials,[],undefined,work);
 const reviews=new FileReviews(f.files,f.processing),artifactId=(await f.files.chunks(f.id))[0].fileEvidence!.artifactId;
 await reviews.nameSpeakers(f.id,{artifactId,names:{SPEAKER_0:'Generated Alice'}});
 const proposal=correction==='text'?await reviews.propose(f.id,{kind:'terms'}):undefined;
 while(await organizers.tick(100));
 const material=(await materials.get(materialId('phone','fixture.wav')))!;
 const record=(await materials.evidence(await materials.evidenceIds(material.ref))).find(r=>formalValue(r).speaker==='SPEAKER_0')!;
 const memories=new MemoryStore(f.store,async ids=>await materials.evidence(ids),async id=>await materials.isCurrentEvidence(id));
 let enter!:()=>void,finish!:()=>void;const entered=new Promise<void>(resolve=>enter=resolve),release=new Promise<void>(resolve=>finish=resolve);
 const pipeline=fixtureMemoryPipeline({store:f.store,memories,admission:{materialAllowedForMemory:async ref=>await work.readyForMemory(ref)},models:{configured:()=>true,model:()=> 'fixture'},phases:{query:async()=>{enter();await release;return {answer:JSON.stringify({memories:[{title:'Old formal attribution',statement:`Old speaker [${record.id}]`,uncertainty:'Generated',evidenceIds:[record.id],evidence:[{id:record.id,quote:record.ocrText}]}]}),citations:[{id:record.id,capturedAt:record.capturedAt,appName:record.appName,excerpt:record.ocrText}],trace:[],runId:'generated-old-formal-attribution'};}}});
 try{
  const job=await pipeline.create({evidenceIds:[record.id]}),running=pipeline.run(job.id);await entered;
  if(proposal)await reviews.confirm(f.id,proposal.id,{action:'accept',selected:[proposal.suggestions[0].id]});
  else await reviews.nameSpeakers(f.id,{artifactId,names:{SPEAKER_0:'Generated Carol'}});
  finish();
  const done=await running;assert.equal(done.status,'superseded');assert.equal(done.batches[0].status,'superseded');
  assert.equal((await memories.list({includeStale:true})).length,0);
  assert.equal((await f.store.db.get('SELECT COUNT(*) n FROM memory_checkpoints'))!.n,0);
  assert.equal((await f.store.db.get("SELECT COUNT(*) n FROM memory_phase_drafts WHERE kind='memory_phase_output'"))!.n,0);
  await assert.rejects(async ()=>await pipeline.create({evidenceIds:[record.id]}));
 }finally{finish();await pipeline.close();await organizers.close();}
});

test('repeated text corrections retain simultaneous segment order and remove only obsolete word alignment',async t=>{
 let original='扣迪斯',replacement='Cordis';
 const transcript:Transcript={durationMs:3000,segments:[raw.segments[0],{startMs:0,endMs:1000,text:'尚未完成。',words:[{startMs:0,endMs:1000,text:'尚未完成。'}]}]};
 const f=await fixture(t,{settings:{audioProcessor:'audio.http',summarize:false},transcribe:async()=>transcript,analyze:async(records:any[])=>{const chunk=JSON.parse(records[0].ocrText);return {answer:JSON.stringify({suggestions:[{chunkId:chunk.chunkId,original,replacement,reason:'Generated correction'}]}),citations:[{id:chunk.chunkId}]};}});
 await f.processing.tick();const reviews=new FileReviews(f.files,f.processing),initial=await f.files.chunks(f.id),initialArtifact=initial[0].fileEvidence!.artifactId;
 const before=(await f.processing.artifact(initialArtifact)).transcript as Transcript;assert.ok(before.segments[0].words?.length);assert.ok(before.segments[1].words?.length);
 for(const word of ['Cordis','Mote']){
  replacement=word;const proposal=await reviews.propose(f.id,{kind:'terms'});await reviews.confirm(f.id,proposal.id,{action:'accept',selected:[proposal.suggestions[0].id]});
  const chunks=await f.files.chunks(f.id),after=(await f.processing.artifact(chunks[0].fileEvidence!.artifactId)).transcript as Transcript;
  assert.deepEqual(chunks.map(c=>c.ocrText.replace(/^\[SPEAKER_\w+\] /,'')),after.segments.map(s=>s.text));
  assert.equal(chunks[1].id,initial[1].id);assert.ok(chunks[0].ocrText.includes(word));
  assert.equal(after.segments[0].words,undefined);assert.deepEqual(after.segments[1].words,before.segments[1].words);
  original=word;
 }
 assert.equal((await f.processing.artifact(initialArtifact)).transcript.segments[0].text,before.segments[0].text);
});

test('document text correction retains original locations without inventing audio times or replacing unchanged formal blocks',async t=>{
 const f=await fixture(t,{file:{name:'generated.txt',mimeType:'text/plain',bytes:Buffer.from('Wrong '+ 'generated '.repeat(1800))},settings:{summarize:false},
  analyze:async(records:any[])=>{const chunk=JSON.parse(records[0].ocrText);return {answer:JSON.stringify({suggestions:[{chunkId:chunk.chunkId,original:'Wrong',replacement:'Right',reason:'Generated correction'}]}),citations:[{id:chunk.chunkId}]};}});
 await f.processing.tick();const before=await f.files.chunks(f.id);assert.ok(before.length>1);
 const materials=new MaterialStore(f.store),organizers=new MaterialOrganizerRuntime(f.store,materials);
 try{
  while(await organizers.tick(100));const material=(await materials.get(materialId('phone','generated.txt')))!;
  const anchors=await materials.evidence(await materials.evidenceIds(material.ref)),stable=anchors.find(r=>r.ocrText===before.at(-1)!.ocrText)!;assert.ok(stable);
  assert.equal(stable.provenance?.document?.contentRole,'other');
  const reviews=new FileReviews(f.files,f.processing),proposal=await reviews.propose(f.id,{kind:'terms'});
  await reviews.confirm(f.id,proposal.id,{action:'accept',selected:[proposal.suggestions[0].id]});
  const after=await f.files.chunks(f.id);assert.equal(after.length,before.length);assert.equal(after.at(-1)!.id,before.at(-1)!.id);
  assert.deepEqual(after.map(r=>r.fileEvidence!.documentLocation),before.map(r=>r.fileEvidence!.documentLocation));
  assert.ok(after.every(r=>r.fileEvidence!.startMs===undefined&&r.fileEvidence!.endMs===undefined));
  while(await organizers.tick(100));assert.equal(await materials.isCurrentEvidence(stable.id),true);
  assert.equal((await materials.evidence([stable.id]))[0]?.provenance?.document?.contentRole,'other','corrected document text is not an audio transcript');
  assert.ok((await materials.evidenceIds(material.id)).includes(stable.id));assert.match((await materials.read(material.id)).text,/Right/);
 }finally{await organizers.close();}
});

for(const change of ['geometry','text'] as const)test(`image ${change} changes preserve unrelated evidence and carry original-pixel locations through file and Material reads`,async t=>{
 const location=(x:number,y:number)=>({width:128,height:600,polygon:[[x,y],[x+30,y],[x+30,y+12],[x,y+12]] as [number,number][]});
 const transcript:Transcript={durationMs:0,segments:[{startMs:0,endMs:0,text:'Same words',imageLocation:location(8,40)},{startMs:0,endMs:0,text:'Same words',imageLocation:location(75,300)}]};
 const bytes=await sharp({create:{width:128,height:600,channels:3,background:'#ffffff'}}).png().toBuffer();
 const f=await fixture(t,{file:{name:'generated.png',mimeType:'image/png',bytes},settings:{imageProcessor:'image.http',imageEndpoint:'http://127.0.0.1:9008/ocr',summarize:false},
  analyze:async(records:any[])=>{const chunk=JSON.parse(records[0].ocrText);return {answer:JSON.stringify({suggestions:[{chunkId:chunk.chunkId,original:'Same words',replacement:'Corrected first line',reason:'Generated correction'}]}),citations:[{id:chunk.chunkId}]};}});
 let calls=0;f.processing.runtime.registry.get('image.http').process=async()=>{calls++;return structuredClone(transcript);};
 await f.processing.tick();assert.equal(calls,1);const before=await f.files.chunks(f.id);
 assert.equal(before.length,2);assert.notEqual(before[0].id,before[1].id,'repeated words in different regions remain distinct evidence');
 assert.deepEqual(before.map(r=>r.fileEvidence!.imageLocation),transcript.segments.map(s=>s.imageLocation));
 assert.ok(before.every(r=>r.fileEvidence!.startMs===undefined&&r.fileEvidence!.speaker===undefined));
 const materials=new MaterialStore(f.store),work=new MaterialMemoryWork(f.store,materials),organizers=new MaterialOrganizerRuntime(f.store,materials,[],undefined,work);
 try{
  while(await organizers.tick(100));const first=(await materials.get(materialId('phone','generated.png')))!;
  const anchors=(await materials.evidence(await materials.evidenceIds(first.ref))).filter(r=>formalValue(r).imageLocation);
  assert.equal(anchors.length,2);assert.deepEqual(anchors.map(r=>formalValue(r).imageLocation),transcript.segments.map(s=>s.imageLocation));
  assert.deepEqual((await materials.block(first.ref,1))!.block.locator!.imageLocation,transcript.segments[0].imageLocation);
  const view=await sourceMaterialView(materials,first.id,{revision:first.revision});
  assert.deepEqual(view.items.filter(i=>i.type==='text').map(i=>i.text),['Same words','Same words']);
  assert.ok(view.items.every(i=>!i.speaker&&!i.confirmedName&&i.startMs===undefined));
  const memories=new MemoryStore(f.store,async ids=>await materials.evidence(ids),async id=>await materials.isCurrentEvidence(id));
  const saved=await Promise.all(anchors.map(async r=>await memories.publish((await memories.extract(await fixtureMemoryResult(memories,{answer:JSON.stringify({memories:[{title:'Generated image fixture',statement:`Generated text [${r.id}]`,uncertainty:'Fixture',evidenceIds:[r.id],evidence:[{id:r.id,quote:r.ocrText}]}]}),citations:[{id:r.id,capturedAt:r.capturedAt,appName:r.appName,excerpt:r.ocrText}],trace:[],runId:'generated-image'}),'fixture')).items[0].id)));
  if(change==='geometry'){transcript.segments[0].imageLocation=location(12,45);await f.processing.retry(f.id);await f.processing.tick();assert.equal(calls,2);}
  else {const reviews=new FileReviews(f.files,f.processing),proposal=await reviews.propose(f.id,{kind:'terms'});await reviews.confirm(f.id,proposal.id,{action:'accept',selected:[proposal.suggestions[0].id]});assert.equal(calls,1);}
  const after=await f.files.chunks(f.id);assert.notEqual(after[0].id,before[0].id);assert.equal(after[1].id,before[1].id);
  assert.deepEqual(after.map(r=>r.fileEvidence!.imageLocation),transcript.segments.map(s=>s.imageLocation));
  assert.equal((await memories.get(saved[0].id)).status,'stale');assert.equal((await memories.get(saved[1].id)).status,'published');
  while(await organizers.tick(100));assert.equal(await materials.isCurrentEvidence(anchors[1].id),true);
  const second=(await materials.get(first.id))!;assert.notEqual(second.ref,first.ref);
  assert.equal(decodeSourceText('speech-text-v2',(await materials.block(first.ref,1))!.block.text)!.text,'Same words','historical OCR stays readable');
  assert.deepEqual(decodeSourceText('speech-text-v2',(await materials.block(first.ref,1))!.block.text)!.imageLocation,before[0].fileEvidence!.imageLocation);
  assert.deepEqual(decodeSourceText('speech-text-v2',(await materials.block(second.ref,1))!.block.text)!.imageLocation,after[0].fileEvidence!.imageLocation);
 }finally{await organizers.close();}
});

test('A1-25: an image file received while off waits for the switch and processes once after opening',async t=>{
 let control!:BackgroundModelAuthorization;
 const bytes=await sharp({create:{width:8,height:8,channels:3,background:'#ddeeff'}}).png().toBuffer();
 const f=await fixture(t,{file:{name:'generated-authority.png',mimeType:'image/png',bytes},settings:{imageProcessor:'image.http',imageEndpoint:'http://127.0.0.1:9008/ocr',summarize:false},
  modelAuthority:(async(request,signal,task)=>{
   const id=request.ownerIntentId??control.currentId??'automatic-media:'+request.captureId;
   if(request.ownerIntentId)await control.assertOwnerIntent(id,'capture:'+request.captureId);
   if(!request.ownerIntentId&&!control.currentId)await control.automatic(id,['capture:'+request.captureId],'file');
   return control.run(id,async authorizedSignal=>{const check=async ()=>{authorizedSignal.throwIfAborted();await control.assertCurrent(request.connection);};await check();const result=await task(authorizedSignal,check);await check();return result;},signal);
  }) as ModelProcessingAuthority});
 control=new BackgroundModelAuthorization(f.store,()=>[]);
 await control.command({action:'off',revision:(await control.view()).revision,operationId:randomUUID()});
 let calls=0;f.processing.runtime.registry.get('image.http').process=async()=>{calls++;return {durationMs:0,segments:[{startMs:0,endMs:0,text:'Generated image text'}]};};
 await f.store.db.transaction(()=>control.receive('capture:'+f.id,{sourceId:'phone'}));
 await f.processing.tick();assert.equal(calls,0,'closed switch sends no OCR or understanding request');assert.equal((await f.files.detail(f.id)).job?.error,'background_model_authorization_required');
 const due=async ()=>{await f.store.db.run('UPDATE jobs SET available_at=0 WHERE operation_id=$1', ['file:'+f.id]);await f.store.db.run("UPDATE pipeline_work_queue SET metadata_json=metadata_json||jsonb_build_object('available_at',0) WHERE kind='file_job' AND item_id=$1", [f.id]);};
 await control.command({action:'on',revision:(await control.view()).revision,operationId:randomUUID()});await due();await f.processing.tick();
 assert.equal(calls,1);assert.equal((await f.files.detail(f.id)).job?.state,'succeeded');assert.equal((await f.files.chunks(f.id))[0].ocrText,'Generated image text');
});

test('A1-26: an explicit owner retry processes one file immediately while the switch is off',async t=>{
 let control!:BackgroundModelAuthorization;
 const bytes=await sharp({create:{width:8,height:8,channels:3,background:'#ffddee'}}).png().toBuffer();
 const authority=(async(request,signal,task)=>{
  const id=request.ownerIntentId??control.currentId??'automatic-media:'+request.captureId;
  if(request.ownerIntentId)await control.assertOwnerIntent(id,'capture:'+request.captureId);
  if(!request.ownerIntentId&&!control.currentId)await control.automatic(id,['capture:'+request.captureId],'file');
  return control.run(id,async authorizedSignal=>{const check=async ()=>{authorizedSignal.throwIfAborted();await control.assertCurrent(request.connection);};await check();const result=await task(authorizedSignal,check);await check();return result;},signal);
 }) as ModelProcessingAuthority;
 authority.ownerIntent=captureId=>control.ownerIntent('capture:'+captureId);;
 const f=await fixture(t,{file:{name:'generated-retry.png',mimeType:'image/png',bytes},settings:{imageProcessor:'image.http',imageEndpoint:'http://127.0.0.1:9008/ocr',summarize:false},modelAuthority:authority});
 control=new BackgroundModelAuthorization(f.store,()=>[]);
 await control.command({action:'off',revision:(await control.view()).revision,operationId:randomUUID()});
 let calls=0;f.processing.runtime.registry.get('image.http').process=async()=>{calls++;return {durationMs:0,segments:[{startMs:0,endMs:0,text:'Generated explicit retry text'}]};};
 await f.store.db.transaction(()=>control.receive('capture:'+f.id,{sourceId:'phone'}));
 await f.processing.tick();assert.equal(calls,0);
 const work='generated-owner-retry:'+randomUUID();control.manual(work,'manual',['capture:'+f.id],f.processing.modelConnections());
 assert.equal(authority.ownerIntent(f.id),undefined);
 await control.run(work,async()=>{
  assert.equal(authority.ownerIntent!(f.id),work);
  assert.equal(authority.ownerIntent!(randomUUID()),undefined);
  await f.processing.retry(f.id,'transcribe');
 });
 assert.equal(authority.ownerIntent(f.id),undefined);
 await f.processing.tick();assert.equal(calls,1);assert.equal((await f.files.detail(f.id)).job?.state,'succeeded');
 await f.processing.tick();assert.equal(calls,1,'the single owner retry issues exactly one request');
});

test('local semantic grouping blocks without a local model and never invokes the default summarizer',async t=>{
 const f=await fixture(t,{settings:{semanticTurns:true}});await f.processing.tick();assert.equal((await f.files.detail(f.id)).job.state,'blocked');assert.equal(f.counts().summaries,0);assert.ok((await f.files.detail(f.id)).artifacts.some((a:any)=>a.kind==='dialogue'));
});

test('local settings redact all credentials and reject remote destinations',async t=>{
 const f=await fixture(t);await f.processing.update({revision:f.processing.view().revision,settings:{...f.processing.view().settings,apiKey:'cloud-test-secret',localWorkerApiKey:'worker-test-secret'},policy:fixtureFilePolicy({...f.processing.view().settings,apiKey:'cloud-test-secret',localWorkerApiKey:'worker-test-secret'},f.processing.runtime.registry)});assert.ok(!JSON.stringify(f.processing.view()).includes('test-secret'));
 for(const field of ['localEndpoint'])assert.throws(()=>fileProcessingSchema.parse({[field]:'https://example.test/api',allowRemote:true}));
 await assert.rejects(async ()=>await f.processing.update({revision:f.processing.view().revision,settings:{...f.processing.view().settings,localEndpoint:'http://127.0.0.1:12345/transcribe'},policy:fixtureFilePolicy({...f.processing.view().settings,localEndpoint:'http://127.0.0.1:12345/transcribe'},f.processing.runtime.registry)}),{statusCode:409});
});

test('Cordis rejects duplicate registrations and missing deployment modules',async(t)=>{
 const runtime=new FileProcessorRuntime(undefined,undefined,undefined,undefined,testScope(t));await runtime.ready;assert.throws(()=>runtime.registry.register(runtime.registry.get('text.utf8')));await runtime.close();
 const missing=new FileProcessorRuntime(undefined,[],['/no-such-generated-mote-plugin.mjs'],undefined,testScope(t));await assert.rejects(missing.ready);await missing.close();
});

test('calendar association is model-proposed, requires evidence from both sides, and rejects a superseded event',async t=>{
 let eventId='';const f=await fixture(t,{analyze:async(records:any[])=>({answer:JSON.stringify({calendarId:eventId,confidence:'medium',reason:'合成录音时间与候选一致，尚需确认',alternatives:[]}),citations:[{id:records[0].id},{id:eventId}]})});
 await f.sources.register({id:'calendar',name:'Synthetic schedule',kind:'custom',deviceId:'phone',platform:'import',retention:'snapshot'});
 const now=new Date().toISOString(),event={externalId:'interview',revision:'1',observedAt:now,title:'Synthetic session',kind:'calendar',layer:'snapshot',text:'Synthetic planned session',calendar:{start:now,end:new Date(Date.now()+3600000).toISOString(),allDay:false,timeZone:'UTC',status:'confirmed'}};
 eventId=(await f.sources.upsert('calendar',event)).id;await f.processing.tick();const reviews=new FileReviews(f.files,f.processing),proposal=await reviews.propose(f.id,{kind:'calendar'});assert.equal((await f.files.detail(f.id)).artifacts.some((a:any)=>a.kind==='calendar-link'),false);
 await reviews.confirm(f.id,proposal.id,{action:'accept'});assert.ok((await fileExportEntries(f.files,f.id)).some(e=>e.name==='已确认场次.json'));
 const second=await reviews.propose(f.id,{kind:'calendar'});await f.sources.upsert('calendar',{...event,revision:'2',observedAt:new Date(Date.now()+1000).toISOString(),title:'Changed session'});await assert.rejects(async ()=>await reviews.confirm(f.id,second.id,{action:'accept'}),{statusCode:409});
});

test('changing defaults preserves the explicit summary choice of a completed file',async t=>{
 const f=await fixture(t);await f.processing.tick();await f.processing.update({revision:f.processing.view().revision,settings:{...f.processing.view().settings,audioProcessor:'audio.http',summarize:true},policy:fixtureFilePolicy({...f.processing.view().settings,audioProcessor:'audio.http',summarize:true},f.processing.runtime.registry)});await f.processing.tick();assert.equal(f.counts().summaries,0);assert.equal((await f.processing.explain(f.id)).applied?.profile.summarize,false);
});


test('file diagnostics trace retries and checkpoint reuse without original content or provider errors',async t=>{
 const f=await fixture(t,{failFirst:true});await f.processing.tick();
 assert.equal((await f.processing.cancellation(f.id)).wait,'unknown');await f.processing.retry(f.id,'diarize',false,true);
 await f.store.db.run("UPDATE jobs SET available_at=0 WHERE kind='files.pipeline'");await f.store.db.run("UPDATE pipeline_work_queue SET metadata_json=metadata_json||jsonb_build_object('available_at',0) WHERE kind='file_job'");await f.processing.tick();
 const events=f.diagnostics.events().items;
 assert.ok(events.some(e=>e.event==='file.step.started'&&e.operation==='extract'&&e.level==='debug'));
 assert.ok(events.some(e=>e.event==='file.step.failed'&&e.operation==='diarize'&&e.level==='error'));
 assert.ok(events.some(e=>e.event==='file.blocked'&&e.category==='processor_response_unknown'));
 assert.ok(events.every(e=>e.retryAfterMs===undefined),'unknown outcomes never advertise an automatic retry');
 assert.ok(events.some(e=>e.event==='file.cached'&&e.operation==='extract'));
 assert.ok(events.some(e=>e.event==='file.completed'&&e.attempt===1));
 assert.ok(events.some(e=>e.event==='file.blocked'&&e.category==='summary_disabled'));
 assert.ok(events.filter(e=>e.operation==='extract').every(e=>e.jobId===f.id&&e.requestId));
 const serialized=JSON.stringify(events);for(const privateText of ['Synthetic interview','generated failure','使用扣迪斯','fixture.diarize'])assert.ok(!serialized.includes(privateText));
});


test('shared engine shutdown fences an uncooperative file provider and resumes the durable program',async t=>{
 let begin!:()=>void,release!:(v:Transcript)=>void,calls=0;const started=new Promise<void>(r=>begin=r);
 const f=await fixture(t,{transcribe:()=>{if(++calls===1){begin();return new Promise<Transcript>(r=>release=r);}return raw;}});
 await f.processing.close();const engine=new ExecutionEngine(f.store),processing=f.createProcessing(engine);await processing.runtime.ready;await processing.initializeConfiguration();
 const ids=await processing.prepare(),run=engine.drain(ids);await started;
 await engine.close();await run;await processing.close();
 assert.equal((await engine.get(ids[0]))!.state,'waiting');assert.equal((await f.files.detail(f.id)).artifacts.length,0);
 const resumed=f.createProcessing();await resumed.tick();assert.equal((await f.files.detail(f.id)).job.state,'succeeded');
 release({...raw,segments:[{startMs:0,endMs:1000,text:'Late synthetic result must not replace committed output'}]});await new Promise(r=>setImmediate(r));
 assert.equal(calls,2);assert.equal((await f.files.detail(f.id)).artifacts.filter((a:any)=>a.kind==='transcript').length,1);assert.ok(!JSON.stringify(await f.files.chunks(f.id)).includes('Late synthetic'));
 const steps=(await resumed.engine.list({operationId:'file:'+f.id,limit:100})).items;assert.equal(steps.find(s=>s.kind==='files.pipeline')!.state,'succeeded');assert.equal(steps.filter(s=>s.kind.startsWith('file-step.')).length,3);
});

test('file module disposal interrupts its program without cancelling the shared backlog or engine',async t=>{
 let entered!:()=>void,release!:(value:Transcript)=>void,signal!:AbortSignal;const started=new Promise<void>(resolve=>entered=resolve);
 const f=await fixture(t,{transcribe:(input:any)=>{signal=input.signal;entered();return new Promise<Transcript>(resolve=>release=resolve);}});
 await f.processing.close();const engine=new ExecutionEngine(f.store),processing=f.createProcessing(engine);await processing.runtime.ready;await processing.initializeConfiguration();t.after(()=>engine.close());
 const ids=await processing.prepare(),run=engine.drain(ids);await started;
 const queued=await engine.enqueue('generated-queued','files.pipeline',{captureId:f.id,revision:(await engine.get(ids[0]))!.input.revision},{id:'generated-queued'});
 await processing.close();await run;
 assert.equal(engine.closed,false);assert.equal(signal.aborted,true);assert.equal((await engine.get(ids[0]))!.state,'waiting');assert.equal((await engine.get(queued))!.state,'waiting');assert.equal((await engine.get(queued))!.attempts,0);
 assert.ok((await engine.list({operationId:'file:'+f.id,limit:100})).items.every(step=>step.state!=='cancelled'));assert.deepEqual(await processing.prepare(),[]);
 let committed=false;engine.register({kind:'generated-unrelated',pool:'generated-unrelated',concurrency:()=>1,validate:()=>true,execute:async()=>null,commit:()=>{committed=true;}});
 await engine.drain([await engine.enqueue('generated-unrelated','generated-unrelated',{})]);assert.equal(committed,true);
 release(raw);await new Promise(resolve=>setImmediate(resolve));assert.equal((await f.files.detail(f.id)).artifacts.length,0);assert.equal((await processing.cancellation(f.id)).wait,'unknown');
});

test('a legacy FTS vault is refused and native chunk GIN search stays current through updates and reopen',async t=>{
 const f=await fixture(t);
 await f.processing.tick();assert.equal((await f.files.detail(f.id)).job.state,'succeeded');
 const db=f.store.db;
 // Retired FTS5 tables, usage counters and maintenance triggers are never
 // adopted by the new epoch. PostgreSQL maintains the search keys itself.
 await checkOldEpochRefusal(db,`
  CREATE TABLE captures_fts(id text,text text);
  CREATE TABLE file_chunks_fts(id text,text text);
  CREATE TABLE file_usage(day text PRIMARY KEY,audio_ms real NOT NULL);
  INSERT INTO captures_fts VALUES('legacy-id','Generated legacy capture');
  INSERT INTO file_chunks_fts VALUES('legacy-chunk','Generated legacy chunk');
  INSERT INTO file_usage VALUES('2026-01-01',86400000);`);
 await assertNativeSearchIndexes(db);
 assert.deepEqual(await db.all("SELECT relname FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname IN ('captures_fts','file_chunks_fts','file_usage','file_chunks_trigram')"),[]);
 const chunkId=String((await db.get('SELECT id FROM item_chunks WHERE item_id=$1 ORDER BY seq LIMIT 1',[f.id]))!.id);
 const search="SELECT id FROM item_chunks WHERE content_text ILIKE '%upgraded trigram%'";
 assert.deepEqual(await db.all(search),[]);
 assert.equal((await db.run('UPDATE item_chunks SET content_text=$1 WHERE id=$2',['Generated upgraded trigram text',chunkId])).changes,1);
 assert.deepEqual(await db.all(search),[{id:chunkId}]);
 await f.processing.close();await f.store.close();
 const reopened=await openTestStore(f.store.directory);t.after(()=>reopened.close());
 await assertNativeSearchIndexes(reopened.db);
 assert.deepEqual(await reopened.db.all(search),[{id:chunkId}]);
 await reopened.db.run('UPDATE item_chunks SET content_text=$1 WHERE id=$2',['Generated replacement',chunkId]);
 assert.deepEqual(await reopened.db.all(search),[]);
});
test('configurable per-file audio limit rejects incomplete long results',async t=>{
 const f=await fixture(t,{settings:{maxAudioMinutes:1},transcribe:()=>({...raw,durationMs:61000})});
 await f.processing.tick();assert.equal((await f.files.detail(f.id)).job.state,'failed');assert.equal((await f.files.detail(f.id)).job.error,'processing_limit');assert.equal(f.counts().asrCalls,1);assert.equal(f.counts().diaryCalls,0);
});


test('manual correction uses exact stored text, is idempotent and rejects stale or foreign segments without model calls',async t=>{
 let modelCalls=0;
 const f=await fixture(t,{settings:{summarize:false},analyze:async()=>{modelCalls++;throw Error('No model allowed');}});await f.processing.tick();
 const reviews=new FileReviews(f.files,f.processing),before=await f.files.chunks(f.id),artifactId=before[0].fileEvidence!.artifactId;
 const originalText=String((await f.store.db.get('SELECT content_text AS text FROM item_chunks WHERE id=$1', [before[0].id]))!.text),input={artifactId,chunkId:before[0].id,originalText,correctedText:originalText};
 const artifact=await f.processing.artifact(artifactId),count=async ()=>(await f.store.db.get("SELECT COUNT(*) n FROM item_outputs WHERE kind='file_artifact'"))!.n;
 const initialCount=await count();assert.equal((await reviews.correct(f.id,input)).status,'unchanged');assert.equal(await count(),initialCount);
 await assert.rejects(async ()=>await reviews.correct(f.id,{...input,chunkId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'}),{statusCode:409});
 await assert.rejects(async ()=>await reviews.correct(f.id,{...input,originalText:originalText+' '}),{statusCode:409});
 await reviews.correct(f.id,{...input,correctedText:'[SPEAKER_0] Generated owner correction'});
 await assert.rejects(async ()=>await reviews.correct(f.id,{...input,correctedText:'Late correction'}),{statusCode:409});
 const after=await f.files.chunks(f.id),next=await f.processing.artifact(after[0].fileEvidence!.artifactId);
 assert.equal(after[1].id,before[1].id);assert.notEqual(after[0].id,before[0].id);
 assert.equal(next.transcript.segments[0].text,'[SPEAKER_0] Generated owner correction');assert.equal(next.transcript.segments[0].words,undefined);
 assert.deepEqual(await f.processing.artifact(artifactId),artifact);assert.equal(modelCalls,0);assert.equal(f.counts().summaries,0);
 assert.deepEqual(Buffer.concat(await Array.fromAsync(f.files.bytesAsync(f.id))),wave);
});

test('manual correction route rejects device credentials and validates owner segment identity',async t=>{
 const f=await fixture(t,{settings:{summarize:false}});await f.processing.tick();
 const {default:Fastify}=await import('fastify'),{registerFileRoutes}=await import('../src/file-routes.js');
 const app=Fastify();t.after(()=>app.close());
 registerFileRoutes(app,f.files,f.processing,{} as any,async()=>{},req=>req.headers['x-generated-device']?'generated-device':undefined,{evidence:async()=>[{}]} as any,undefined,async(_id,task)=>task(),async(_ids,task)=>task());
 const before=(await f.files.chunks(f.id))[0],originalText=String((await f.store.db.get('SELECT content_text AS text FROM item_chunks WHERE id=$1', [before.id]))!.text);
 const payload={artifactId:before.fileEvidence!.artifactId,chunkId:before.id,originalText,correctedText:'Generated manual correction'};
 const request={method:'POST' as const,url:'/api/files/'+f.id+'/corrections',payload};
 assert.equal((await app.inject({...request,headers:{'x-generated-device':'true'}})).statusCode,403);
 assert.equal((await app.inject({...request,payload:{...payload,originalText:'stale'}})).statusCode,409);
 assert.equal((await app.inject(request)).statusCode,200);
 assert.equal((await app.inject(request)).statusCode,409);
});


test('cancel fences a held processor result, blocks retry until it returns, and preserves original',async t=>{
 let release!:()=>void,entered!:()=>void;const started=new Promise<void>(resolve=>entered=resolve),gate=new Promise<void>(resolve=>release=resolve);let signal:AbortSignal|undefined;
 const f=await fixture(t,{transcribe:async(input:any)=>{signal=input.signal;entered();await gate;return raw;}}),original=JSON.stringify(await f.files.version(f.id));
 const task=f.processing.tick();await started;
 assert.equal((await f.processing.cancel(f.id)).state,'cancelled');await task;
 assert.equal(signal!.aborted,false,'manual cancellation does not misrepresent HTTP physical completion');
 assert.equal((await f.processing.cancellation(f.id)).wait,'running');await assert.rejects(async ()=>await f.processing.retry(f.id),{statusCode:409});
 release();await new Promise(resolve=>setImmediate(resolve));
 assert.equal((await f.processing.cancellation(f.id)).wait,null);assert.equal((await f.files.detail(f.id)).job.state,'cancelled');assert.equal((await f.files.detail(f.id)).artifacts.length,0);assert.equal(f.counts().diaryCalls,0);
 assert.equal(JSON.stringify(await f.files.version(f.id)),original);await f.processing.tick();assert.equal(f.counts().asrCalls,1,'background ticks cannot revive cancellation');
 await f.processing.retry(f.id);await f.processing.tick();assert.equal((await f.files.detail(f.id)).job.state,'succeeded');assert.equal(f.counts().asrCalls,2);
 assert.equal((await f.processing.cancel(f.id)).state,'completed','disabled optional summary does not make completed pipeline cancellable');
});

test('ambiguous transport failure requires explicit acknowledgement before retry',async t=>{
 let fail=true;const f=await fixture(t,{transcribe:async()=>{if(fail)throw new TypeError('generated lost connection');return raw;}});
 await f.processing.tick();assert.equal((await f.processing.cancellation(f.id)).wait,'unknown');
 await f.processing.tick();assert.equal(f.counts().asrCalls,1);await assert.rejects(async ()=>await f.processing.retry(f.id),{statusCode:409});
 fail=false;await f.processing.retry(f.id,'transcribe',false,true);await f.processing.tick();assert.equal(f.counts().asrCalls,2);assert.equal((await f.files.detail(f.id)).job.state,'succeeded');assert.equal((await f.processing.cancellation(f.id)).wait,null);
});

async function lostLocalAsr(t:any){
 let first=true;
 const f=await fixture(t,{settings:{localWorkerApiKey:'generated-local-worker-token'},transcribe:async(input:any)=>{
   if(first){first=false;assert.ok(input.request);await input.request.onRequest();throw new TypeError('generated lost local ASR response');}
   return raw;
 }});
 await f.processing.tick();
 assert.equal((await f.processing.cancellation(f.id)).wait,'unknown');
 const call=(await f.processing.mediaCalls.pending())[0];assert.ok(call);assert.equal(call.stage,'transcribe');
 return {f,call};
}

test('a restarted local ASR worker fact clears its unknown wait and requeues without confirmUnknown',async t=>{
 const {f,call}=await lostLocalAsr(t),acceptedAt=Date.now()-2000;
 assert.equal(await f.processing.mediaCalls.observe(call.requestId,{version:1,requestId:call.requestId,incarnation:randomUUID(),stage:'transcribe',state:'running',acceptedAt,startedAt:acceptedAt+100}),true,'the pre-restart running fact is retained');
 assert.equal(await f.processing.mediaCalls.observe(call.requestId,{version:1,requestId:call.requestId,incarnation:randomUUID(),stage:'transcribe',state:'unknown',acceptedAt,outcome:'worker_restarted'}),true,'a new incarnation may report that the old call was lost');
 const queued=await f.processing.prepare();
 assert.ok(queued.length,'prepare must requeue the retained input');
 assert.equal((await f.processing.cancellation(f.id)).wait,null);
 assert.notEqual((await f.files.detail(f.id)).job.execution.waiting?.requiredAction,'acknowledge_unknown_execution');
 await f.processing.tick();
 assert.equal((await f.files.detail(f.id)).job.state,'succeeded');
 assert.equal(f.counts().asrCalls,2);
 assert.ok((await f.files.detail(f.id)).artifacts.some((artifact:any)=>artifact.kind==='transcript'));
});

test('a local ASR worker that lost its receipt clears the unknown wait without confirmUnknown',async t=>{
 const {f,call}=await lostLocalAsr(t);
 assert.equal(await f.processing.mediaCalls.observe(call.requestId,{version:1,requestId:call.requestId,state:'unknown',outcome:'receipt_unavailable'}),true,'a missing receipt has no incarnation but still proves the old call is unknown');
 const queued=await f.processing.prepare();
 assert.ok(queued.length,'prepare must requeue the retained input');
 assert.equal((await f.processing.cancellation(f.id)).wait,null);
 await f.processing.tick();
 assert.equal((await f.files.detail(f.id)).job.state,'succeeded');
 assert.equal(f.counts().asrCalls,2);
});

test('a succeeded local ASR worker fact restores artifacts and finishes the step without acknowledgement',async t=>{
 const {f,call}=await lostLocalAsr(t),now=Date.now();
 await f.processing.mediaCalls.observe(call.requestId,{version:1,requestId:call.requestId,incarnation:randomUUID(),stage:'transcribe',state:'succeeded',acceptedAt:now-2000,startedAt:now-1500,finishedAt:now-1000,outcome:'completed'});
 const queued=await f.processing.prepare();
 assert.ok(queued.length,'prepare must requeue the retained input');
 assert.equal((await f.processing.cancellation(f.id)).wait,null);
 assert.notEqual((await f.files.detail(f.id)).job.execution.waiting?.requiredAction,'acknowledge_unknown_execution');
 await f.processing.tick();
 const detail=await f.files.detail(f.id);
 assert.equal(detail.job.state,'succeeded');
 assert.ok(detail.artifacts.some((artifact:any)=>artifact.kind==='transcript'),'a known successful worker call publishes the derived artifacts');
 assert.equal(f.counts().asrCalls,2);
});

test('an issued-call fact cannot release an unrelated model-authorization block',async t=>{
 const {f,call}=await lostLocalAsr(t),now=Date.now();
 await new Promise(resolve=>setImmediate(resolve));
 await f.store.db.run("UPDATE pipeline_work_queue SET revision='blocked',metadata_json=metadata_json||jsonb_build_object('error','background_model_authorization_required') WHERE kind='file_job' AND item_id=$1", [f.id]);
 await f.processing.mediaCalls.observe(call.requestId,{version:1,requestId:call.requestId,incarnation:randomUUID(),stage:'transcribe',state:'succeeded',acceptedAt:now-2000,startedAt:now-1500,finishedAt:now-1000,outcome:'completed'});
 assert.deepEqual(await f.processing.prepare(),[]);
 assert.equal((await f.processing.cancellation(f.id)).wait,'unknown');
 assert.equal((await f.store.db.get("SELECT metadata_json->>'error' AS error FROM pipeline_work_queue WHERE kind='file_job' AND item_id=$1", [f.id]))!.error,'background_model_authorization_required');
});

test('a processing-not-finished wait is a recoverable interruption, never processor_not_configured',async t=>{
 const {ExecutionFailure}=await import('../src/execution-engine.js'),f=await fixture(t);
 (f.processing as any).processorWaitMap.set('generated-resource',{resource_key:'generated-resource',capture_id:f.id,token:'generated-token',state:'unknown'});
 await assert.rejects((f.processing as any).waitForProcessor(f.id,async()=>raw),(error:any)=>{
   assert.ok(error instanceof ExecutionFailure);
   assert.equal(error.category,'blocked');
   assert.equal(error.code,'processor_response_unknown');
   assert.notEqual(error.code,'processor_not_configured');
   return true;
 });
});


test('same original on another capture shares the physical processor exclusion',async t=>{
 let release!:()=>void,entered!:()=>void;const started=new Promise<void>(r=>entered=r),gate=new Promise<void>(r=>release=r);
 const f=await fixture(t,{transcribe:async()=>{entered();await gate;return raw;}});const task=f.processing.tick();await started;await f.processing.cancel(f.id);await task;
 const upload=await f.files.begin({sourceId:'phone',item:{externalId:'second.wav',revision:'1',observedAt:new Date().toISOString(),title:'Generated second alias',kind:'file',layer:'original',text:'',mimeType:'audio/wav',deleted:false},sizeBytes:wave.length,sha256:sha256(wave)},()=>{});
 await f.files.part(upload.uploadId,0,wave,()=>{});const second=await f.files.commit(upload.uploadId,()=>{});
 assert.equal((await f.processing.cancellation(second.id)).wait,'running');await assert.rejects(async ()=>await f.processing.retry(second.id),{statusCode:409});await f.processing.tick();assert.equal(f.counts().asrCalls,1);
 release();await new Promise(resolve=>setImmediate(resolve));assert.equal((await f.processing.cancellation(second.id)).wait,null);assert.equal((await f.files.detail(f.id)).job.state,'cancelled');
});


test('explicit worker busy rejection permits ordinary retry without unknown acknowledgement',async t=>{
 let first=true;const f=await fixture(t,{transcribe:async()=>{if(first){first=false;throw new ProviderFailure(providerHttpFailure(429));}return raw;}});
 await f.processing.tick();assert.equal((await f.processing.cancellation(f.id)).wait,null);await f.processing.retry(f.id);await f.processing.tick();assert.equal((await f.files.detail(f.id)).job.state,'succeeded');
});

test('cancelling diarization retains already committed raw transcript and prevents later stages',async t=>{
 let release!:()=>void,entered!:()=>void;const started=new Promise<void>(r=>entered=r),gate=new Promise<void>(r=>release=r);
 const f=await fixture(t,{diarize:async()=>{entered();await gate;return diary;}});const task=f.processing.tick();await started;
 const rawBefore=JSON.stringify((await f.files.detail(f.id)).artifacts);assert.ok((await f.files.detail(f.id)).artifacts.some((a:any)=>a.kind==='transcript'));
 await f.processing.cancel(f.id);await task;release();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(JSON.stringify((await f.files.detail(f.id)).artifacts),rawBefore);assert.equal((await f.files.detail(f.id)).job.state,'cancelled');assert.equal(f.counts().summaries,0);
});

test('summary receives cancellation signal and its late response is not published',async t=>{
 let release!:()=>void,entered!:()=>void;const started=new Promise<void>(r=>entered=r),gate=new Promise<void>(r=>release=r);let signal:AbortSignal|undefined;
 const f=await fixture(t,{settings:{audioProcessor:'audio.http',summarize:true},analyze:async(records:any[],_prompt:any,_settings:any,current:AbortSignal)=>{signal=current;entered();await gate;return {answer:'Generated summary',citations:[{id:records[0].id}]};}});
 const task=f.processing.tick();await started;const before=JSON.stringify((await f.files.detail(f.id)).artifacts);await f.processing.cancel(f.id);assert.equal(signal!.aborted,true);await task;
 await assert.rejects(async ()=>await f.processing.retry(f.id,'summary'),{statusCode:409});release();await new Promise(resolve=>setImmediate(resolve));assert.equal(JSON.stringify((await f.files.detail(f.id)).artifacts),before);assert.equal((await f.files.detail(f.id)).job.summary_state,'cancelled');
});

test('actual loopback HTTP response remains held after cancel until bounded call settles',async t=>{
 const {createServer}=await import('node:http');let respond!:()=>void,entered!:()=>void;const started=new Promise<void>(r=>entered=r);
 const server=createServer((req,res)=>{req.resume();req.on('end',()=>{respond=()=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify(raw));};entered();});});
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>{server.closeAllConnections();server.close();});const address=server.address();assert.ok(address&&typeof address!=='string');
 const provider=new HttpTranscriptionProvider(),f=await fixture(t,{transcribe:(input:any)=>provider.transcribe({...input,localOnly:false,settings:{...input.settings,endpoint:'http://127.0.0.1:'+address.port}})});
 const task=f.processing.tick();await started;await f.processing.cancel(f.id);await task;assert.equal((await f.processing.cancellation(f.id)).wait,'running');await assert.rejects(async ()=>await f.processing.retry(f.id),{statusCode:409});
 respond();for(let i=0;i<100&&(await f.processing.cancellation(f.id)).wait==='running';i++)await new Promise(resolve=>setTimeout(resolve,5));
 assert.equal((await f.processing.cancellation(f.id)).wait,null);assert.equal((await f.files.detail(f.id)).artifacts.length,0);assert.equal(f.counts().diaryCalls,0);
});

test('late old processor cannot clear the replacement attempt token after acknowledgement',async t=>{
 let enterOld!:()=>void,enterNew!:()=>void,releaseOld!:()=>void,releaseNew!:()=>void,calls=0;
 const oldStarted=new Promise<void>(r=>enterOld=r),newStarted=new Promise<void>(r=>enterNew=r),oldGate=new Promise<void>(r=>releaseOld=r),newGate=new Promise<void>(r=>releaseNew=r);
 const f=await fixture(t,{transcribe:async()=>{if(++calls===1){enterOld();await oldGate;}else{enterNew();await newGate;}return raw;}});
 const oldTask=f.processing.tick();await oldStarted;await f.processing.cancel(f.id);await oldTask;
 assert.equal((await f.processing.cancellation(f.id)).wait,'running');
 await assert.rejects(async ()=>await f.processing.retry(f.id),{statusCode:409});
 releaseOld();await new Promise(resolve=>setImmediate(resolve));assert.equal((await f.processing.cancellation(f.id)).wait,null);
 await f.processing.retry(f.id,'transcribe',false,true);
 const newTask=f.processing.tick();await newStarted;assert.equal((await f.processing.cancellation(f.id)).wait,'running');
 await assert.rejects(async ()=>await f.processing.retry(f.id),{statusCode:409});releaseNew();await newTask;assert.equal((await f.files.detail(f.id)).job.state,'succeeded');
});

test('file cancel/retry routes enforce owner access, completion races and explicit unknown consent',async t=>{
 const f=await fixture(t,{transcribe:async()=>{throw new TypeError('generated transport loss');}});await f.processing.tick();
 const {default:Fastify}=await import('fastify'),{registerFileRoutes}=await import('../src/file-routes.js');const app=Fastify();t.after(()=>app.close());
 registerFileRoutes(app,f.files,f.processing,{} as any,async()=>{},req=>req.headers['x-generated-device']?'generated-device':undefined,{evidence:async()=>[{}]} as any,undefined,async(_id,task)=>task(),async(_ids,task)=>task());
 for(const action of ['cancel','retry'])assert.equal((await app.inject({method:'POST',url:'/api/files/'+f.id+'/'+action,payload:{},headers:{'x-generated-device':'true'}})).statusCode,403);
 assert.equal((await app.inject({method:'POST',url:'/api/files/'+f.id+'/cancel',payload:{}})).json().state,'cancelled');
 assert.equal((await app.inject({method:'POST',url:'/api/files/'+f.id+'/retry',payload:{}})).statusCode,409);
 assert.equal((await app.inject({method:'POST',url:'/api/files/'+f.id+'/retry',payload:{confirmUnknown:true}})).statusCode,200);
});

test('every retry reaches the owner intent wrapper with the file ID before processing is queued',async t=>{
 const f=await fixture(t);
 const {default:Fastify}=await import('fastify'),{registerFileRoutes}=await import('../src/file-routes.js');const app=Fastify();t.after(()=>app.close());
 const calls:string[]=[];
 registerFileRoutes(app,f.files,f.processing,{} as any,async()=>{},()=>undefined,{evidence:async()=>[{}]} as any,undefined,async(id,task)=>{calls.push(id);return task();},async(_ids,task)=>task());
 const response=await app.inject({method:'POST',url:'/api/files/'+f.id+'/retry',payload:{}});
 assert.equal(response.statusCode,200,response.body);
 assert.deepEqual(calls,[f.id],'retry must call the owner intent wrapper exactly once with this file ID');
 assert.deepEqual(response.json(),{queued:true});
 await f.processing.tick();
 assert.equal((await f.files.detail(f.id)).job.state,'succeeded','the wrapped retry must still run the normal processing pipeline');
 assert.equal(f.counts().asrCalls,1);
});

test('reprocessing passes the frozen file targets through the owner batch wrapper exactly once',async t=>{
 const f=await fixture(t);
 const {default:Fastify}=await import('fastify'),{registerFileRoutes}=await import('../src/file-routes.js');const app=Fastify();t.after(()=>app.close());
 const batches:string[][]=[];
 registerFileRoutes(app,f.files,f.processing,{} as any,async()=>{},()=>undefined,{evidence:async ()=>await f.store.evidence([f.id]),contextDependenciesAllowed:()=>true} as any,undefined,async(_id,task)=>task(),async(ids,task)=>{batches.push([...ids]);return task();});
 const preview=await f.processing.preview({revision:f.processing.view().revision,scope:{kind:'all'}});
 assert.deepEqual(preview.items.map(item=>item.id),[f.id]);
 const response=await app.inject({method:'POST',url:'/api/file-processing/reprocess',payload:{token:preview.token}});
 assert.equal(response.statusCode,200,response.body);
 assert.deepEqual(batches,[[f.id]],'reprocess must call the owner batch wrapper exactly once with the requested file IDs');
 assert.deepEqual(response.json(),{queued:1});
 await f.processing.tick();
 assert.equal((await f.files.detail(f.id)).job.state,'succeeded');
 assert.equal(f.counts().asrCalls,1);
});

test('a rejected owner wrapper returns 403 and leaves retry and reprocess without a processing call',async t=>{
 const f=await fixture(t);
 const {default:Fastify}=await import('fastify'),{registerFileRoutes}=await import('../src/file-routes.js');const app=Fastify();t.after(()=>app.close());
 const calls:string[]=[],processing={retry:(id:string)=>{calls.push('retry:'+id);return {queued:true};},reprocessTargets:async (raw:unknown)=>await f.processing.reprocessTargets(raw),reprocess:()=>{calls.push('reprocess');return {queued:1};}} as any;
 const denied=()=>{throw new StoreError('Owner access required',403);};
 registerFileRoutes(app,f.files,processing,{} as any,async()=>{},()=>undefined,{evidence:async()=>[{}]} as any,undefined,async(_id,_task)=>denied(),async(_ids,_task)=>denied());
 const preview=await f.processing.preview({revision:f.processing.view().revision,scope:{kind:'all'}}),before=JSON.stringify(await f.store.db.get("SELECT * FROM pipeline_work_queue WHERE kind='file_job' AND item_id=$1", [f.id]));
 const retry=await app.inject({method:'POST',url:'/api/files/'+f.id+'/retry',payload:{}});
 assert.equal(retry.statusCode,403,retry.body);
 const reprocess=await app.inject({method:'POST',url:'/api/file-processing/reprocess',payload:{token:preview.token}});
 assert.equal(reprocess.statusCode,403,reprocess.body);
 assert.deepEqual(calls,[],'a rejected owner wrapper must not call retry or reprocess');
 assert.equal(JSON.stringify(await f.store.db.get("SELECT * FROM pipeline_work_queue WHERE kind='file_job' AND item_id=$1", [f.id])),before);
 assert.equal((await f.files.detail(f.id)).job.state,'waiting');
});

test('actual HTTP timeout persists unknown across restart and only explicit retry sends another request',async t=>{
 const {createServer}=await import('node:http');let requests=0,answer=false;
 const server=createServer((req,res)=>{requests++;req.resume();req.on('end',()=>{if(answer){res.setHeader('Content-Type','application/json');res.end(JSON.stringify(raw));}});});
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>{server.closeAllConnections();server.close();});const address=server.address();assert.ok(address&&typeof address!=='string');
 const provider=new HttpTranscriptionProvider(),f=await fixture(t,{settings:{timeoutMs:1000},transcribe:(input:any)=>provider.transcribe({...input,localOnly:false,settings:{...input.settings,endpoint:'http://127.0.0.1:'+address.port}})});
 await f.processing.tick();for(let i=0;i<100&&(await f.processing.cancellation(f.id)).wait==='running';i++)await new Promise(resolve=>setTimeout(resolve,5));
 assert.equal((await f.processing.cancellation(f.id)).wait,'unknown');assert.equal(requests,1);await assert.rejects(async ()=>await f.processing.retry(f.id),{statusCode:409});
 answer=true;await f.processing.retry(f.id,'transcribe',false,true);await f.processing.tick();assert.equal(requests,2);assert.equal((await f.files.detail(f.id)).job.state,'succeeded');
});


test('ordinary cooperative processor still receives cancellation and cannot publish its late result',async t=>{
 let enter!:()=>void,release!:()=>void;const started=new Promise<void>(r=>enter=r),gate=new Promise<void>(r=>release=r);let signal:AbortSignal|undefined;
 const f=await fixture(t,{diarize:async(input:any)=>{signal=input.signal;enter();await gate;return diary;}});const task=f.processing.tick();await started;const saved=JSON.stringify((await f.files.detail(f.id)).artifacts);
 await f.processing.cancel(f.id);assert.equal(signal!.aborted,true,'plugins without transport opt-in retain cooperative cancellation');await task;assert.equal((await f.processing.cancellation(f.id)).wait,'running');release();await new Promise(resolve=>setImmediate(resolve));assert.equal((await f.processing.cancellation(f.id)).wait,null);assert.equal(JSON.stringify((await f.files.detail(f.id)).artifacts),saved);
 assert.throws(()=>f.processing.runtime.registry.register({id:'fixture.invalid-cancel',version:'1',name:'Generated',stage:'extract',mediaTypes:['text/'],awaitResponseOnCancel:'yes' as any,process:async()=>raw}));
});


test('explicit retry leaves cancelled children from an obsolete configuration untouched',async t=>{
 const f=await fixture(t,{transcribe:async()=>{throw new ProviderFailure(providerHttpFailure(429));}});await f.processing.tick();const original=(await f.processing.engine.list({operationId:'file:'+f.id,kind:'files.pipeline'})).items[0].id;
 await f.processing.update({revision:f.processing.view().revision,settings:{...f.processing.view().settings,localEndpoint:'http://127.0.0.1:9047/generated-new-endpoint'},policy:fixtureFilePolicy({...f.processing.view().settings,localEndpoint:'http://127.0.0.1:9047/generated-new-endpoint'},f.processing.runtime.registry)});
 assert.equal((await f.processing.engine.get(original))!.state,'cancelled','fixture must actually revoke the old configuration');
 const historical=async ()=>await f.store.db.all("SELECT * FROM jobs WHERE operation_id=$1 AND kind LIKE 'file-step.%'", ['file:'+f.id]);
 const before=JSON.stringify(await historical());assert.ok((await historical()).length);await f.processing.retry(f.id);assert.equal(JSON.stringify(await historical()),before,'only current-generation child backoff may reset');
});


test('archive-only vendor summary is not scheduled and old membership is corrected without model replay',async t=>{
 const f=await fixture(t);const ack=await f.files.transcriptRevision('phone',{externalId:'generated-export',kind:'file',title:'Generated vendor export',observedAt:new Date().toISOString(),deleted:false},'Generated original export',{...raw,coverage:'full'},()=>{});
 await f.processing.tick();const operations=new Operations(f.store);let detail=await operations.detail('file:'+ack.id);assert.equal(detail.operation.notScheduled,1);assert.equal(detail.operation.counts.blocked,0);assert.equal(detail.operation.state,'skipped');assert.equal((await f.files.detail(ack.id)).job.summary_state,'skipped');
 const summary=detail.steps.find(s=>s.kind==='files.summary')!;assert.equal(summary.attempts,0);assert.equal(summary.reason,'archive_only');
 await f.store.db.run('UPDATE jobs SET optional=false WHERE id=$1', [summary.id]);assert.equal((await operations.detail('file:'+ack.id)).operation.state,'blocked');
 await f.processing.close();const restored=f.createProcessing();await restored.runtime.ready;await restored.initializeConfiguration();await restored.tick();detail=await operations.detail('file:'+ack.id);assert.equal(detail.operation.state,'skipped');assert.equal(detail.steps.find(s=>s.id===summary.id)!.attempts,0);assert.equal(f.counts().summaries,0);
});
test('definitive local rejection can retry while ambiguous 503 retains its issued-call guard',async t=>{
 let fail=true;const f=await fixture(t,{transcribe:async()=>{if(fail)throw new ProviderFailure({...providerHttpFailure(503),executionStarted:false});return raw;}});
 await f.processing.tick();assert.equal((await f.processing.cancellation(f.id)).wait,null);assert.equal((await f.files.detail(f.id)).job.execution.status,'retry_wait');
 fail=false;await f.processing.retry(f.id);await f.processing.tick();assert.equal((await f.files.detail(f.id)).job.state,'succeeded');
 const g=await fixture(t,{transcribe:async()=>{throw new ProviderFailure(providerHttpFailure(503));}});await g.processing.tick();assert.equal((await g.processing.cancellation(g.id)).wait,'unknown');await assert.rejects(async ()=>await g.processing.retry(g.id),{statusCode:409});
});
test('file details use the recovered child receipt even when its old program mirror remains waiting',async t=>{
 const f=await fixture(t,{transcribe:async()=>{throw new ProviderFailure(providerHttpFailure(503));}});await f.processing.tick();await f.processing.close();
 const child=(await f.processing.engine.list({operationId:'file:'+f.id,limit:100})).items.find(step=>step.kind.startsWith('file-step.'))!;
 await f.processing.engine.fail(child.id,'processing_limit');
 const restored=f.createProcessing();await restored.runtime.ready;await restored.initializeConfiguration();await restored.tick();const detail=await f.files.detail(f.id);
 assert.equal(detail.steps.find(s=>s.step==='extract')!.state,'failed');assert.equal(detail.steps.find(s=>s.step==='extract')!.error,'processing_limit');assert.equal(detail.job.state,'failed');assert.equal((await new Operations(f.store).detail('file:'+f.id)).operation.state,'failed');assert.equal(f.counts().asrCalls,1);
});

test('archive-only original pipeline is skipped without executing a content processor',async t=>{
 const f=await fixture(t),view=f.processing.view(),policy=structuredClone(view.policy);policy.rules=[{type:'*/*',profileId:'archive'}];await f.processing.update({revision:view.revision,settings:view.settings,policy});await f.processing.tick();
 assert.equal((await f.files.detail(f.id)).job.state,'skipped');assert.equal((await new Operations(f.store).detail('file:'+f.id)).operation.state,'skipped');assert.equal((await f.processing.cancellation(f.id)).canCancel,false);assert.equal(f.counts().asrCalls,0);assert.equal(f.counts().summaries,0);
});


test('file call defaults are generous while an explicit call budget does not cap a multi-stage recording',async t=>{
 assert.equal(fileProcessingSchema.parse({}).timeoutMs,3600000);
 const {createServer}=await import('node:http'),{requestLocalJson}=await import('../src/local-http.js');
 const requests:string[]=[],headers:Record<string,string>={};
 const server=createServer((req,res)=>{req.resume();req.on('end',()=>{requests.push(req.url!);headers[req.url!]=String(req.headers['x-mote-processing-timeout-ms']);setTimeout(()=>{res.setHeader('Content-Type','application/json');res.setHeader('X-Mote-Execution','local');res.end(JSON.stringify(req.url==='/diarize'?diary:raw));},650);});});
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>{server.closeAllConnections();server.close();});
 const address=server.address();assert.ok(address&&typeof address!=='string');const endpoint=`http://127.0.0.1:${address.port}`;
 const provider=new HttpTranscriptionProvider(),f=await fixture(t,{settings:{endpoint:endpoint+'/transcribe',localEndpoint:endpoint+'/transcribe',timeoutMs:1000},
  transcribe:(input:any)=>provider.transcribe(input),
  diarize:(input:any)=>requestLocalJson(endpoint+'/diarize',{method:'POST',headers:{'Content-Length':String(input.file.sizeBytes),'X-Mote-Processing-Timeout-Ms':String(input.settings.timeoutMs)},body:input.readOriginal(),signal:input.signal,requireOfflineExecution:true})});
 const recordedResources:Array<{name:string;resourceKeys:string[]}>=[];
 const originalRunStep=ExecutionEngine.prototype.runStep;
 t.mock.method(ExecutionEngine.prototype,'runStep',function(this:ExecutionEngine,options:Parameters<ExecutionEngine['runStep']>[0]){
  if(options.kind==='file-step'&&options.resourceKeys?.length)recordedResources.push({name:String(options.input.name),resourceKeys:[...options.resourceKeys]});
  return originalRunStep.call(this,options);
 });
 const started=performance.now();await f.processing.tick();
 assert.ok(performance.now()-started>1000,'the generated ASR + diarization journey exceeds the former overall deadline');
 assert.equal((await f.files.detail(f.id)).job.state,'succeeded');assert.deepEqual(requests,['/transcribe','/diarize']);
 assert.deepEqual(headers,{'/transcribe':'1000','/diarize':'1000'},'explicit legacy values protect individual calls');
 assert.equal((await f.processing.cancellation(f.id)).wait,null);assert.equal((await f.files.detail(f.id)).artifacts.filter((a:any)=>a.kind==='transcript').length,1);
 assert.equal(recordedResources.length,2);assert.deepEqual(recordedResources.map(r=>r.name).sort(),['diarize','extract']);assert.deepEqual(recordedResources[0].resourceKeys,recordedResources[1].resourceKeys,'ASR and diarization share actual worker capacity; alignment does not');
});

test('25 uploaded recordings survive repeated real HTTP busy responses, share durable waiting and finish after restart',async t=>{
 const {createServer}=await import('node:http');let busy=true,requests=0;
 const server=createServer((req,res)=>{requests++;if(busy){res.writeHead(429,{'Content-Type':'application/json','X-Mote-Execution':'local','X-Mote-Execution-Started':'false','Retry-After':'5'});res.end(JSON.stringify({executionStarted:false}));return;}req.resume();req.on('end',()=>{res.writeHead(200,{'Content-Type':'application/json','X-Mote-Execution':'local'});res.end(JSON.stringify(raw));});});
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>{server.closeAllConnections();server.close();});
 const address=server.address();assert.ok(address&&typeof address!=='string');const endpoint=`http://127.0.0.1:${address.port}/transcribe`;
 t.mock.timers.enable({apis:['Date'],now:Date.now()});
 const provider=new HttpTranscriptionProvider(),f=await fixture(t,{settings:{endpoint,localEndpoint:endpoint},transcribe:(input:any)=>provider.transcribe(input)});
 const ids=[f.id];for(let i=1;i<25;i++){
  const manifest={sourceId:'phone',item:{externalId:'generated-bulk-'+i,revision:'1',observedAt:new Date().toISOString(),title:'Generated recording '+i,kind:'file' as const,layer:'original' as const,text:'',mimeType:'audio/wav',deleted:false},sizeBytes:wave.length,sha256:sha256(wave)};
  const session=await f.files.begin(manifest,()=>{});await f.files.part(session.uploadId,0,wave,()=>{});ids.push((await f.files.commit(session.uploadId,()=>{})).id);
 }
 for(let round=0;round<6;round++){
  await f.processing.tick();assert.equal(requests,round+1,'one physical busy rejection cools down all recordings');
  assert.ok((await Promise.all(ids.map(async id=>(await f.files.detail(id)).job.state==='waiting'))).every(Boolean));
  assert.equal((await f.store.db.get("SELECT count(*) n FROM jobs WHERE kind LIKE 'file-step.%' AND attempts!=0"))!.n,0,'confirmed capacity wait spends no child attempt');
  assert.equal((await f.store.db.get("SELECT count(*) n FROM jobs WHERE kind='files.pipeline' AND attempts!=0"))!.n,0,'parent waiting spends no failure budget');
  assert.equal((await f.processing.cancellation(f.id)).wait,null,'explicit non-execution never leaves an unknown-call guard');
  await f.processing.tick();assert.equal(requests,round+1,'no outbound retry occurs before the persisted eligibility time');
  if(round<5)t.mock.timers.tick(5001);
 }
 const waiting=(await f.processing.engine.list({operationId:'file:'+f.id,kind:'files.pipeline'})).items[0];
 assert.equal(waiting.error,'rate_limited');const event=f.diagnostics.events().items.find(e=>e.event==='file.waiting'&&e.jobId===f.id)!;
 assert.equal(event.category,'rate_limited');assert.ok(event.retryAfterMs!>0&&event.retryAfterMs!<=5000);
 assert.equal((await f.files.detail(f.id)).job.execution.status,'retry_wait');
 await f.processing.close();const resumed=f.createProcessing();await resumed.runtime.ready;await resumed.initializeConfiguration();
 assert.equal((await f.store.db.get("SELECT count(*) n FROM jobs WHERE kind LIKE 'file-step.%' AND recovery_deadline!=0"))!.n,0);
 busy=false;t.mock.timers.tick(7*3600000);await resumed.tick();
 assert.equal(requests,31);assert.ok((await Promise.all(ids.map(async id=>(await f.files.detail(id)).job.state==='succeeded'))).every(Boolean));assert.equal(f.counts().diaryCalls,25);
 assert.ok((await Promise.all(ids.map(async id=>(await f.files.detail(id)).hasOriginal))).every(Boolean));assert.equal((await resumed.cancellation(f.id)).wait,null);
});


test('deployment defaults do not automatically reopen a historical terminal file failure',async t=>{
 const {StoreError}=await import('../src/evidence-store.js');let calls=0;
 const f=await fixture(t,{transcribe:async()=>{calls++;throw new StoreError('Generated unsupported format',422);}});await f.processing.tick();
 assert.equal((await f.files.detail(f.id)).job.state,'failed');await f.processing.close();
 const configuration=f.processing.configurationSnapshot();configuration.settings.timeoutMs=1000;
 const restored=new FileProcessing(testScope(t),f.files,{transcribe:async()=>{calls++;return raw;}},undefined,{configuration});t.after(()=>restored.close());
 await restored.runtime.ready;await restored.initializeConfiguration();await restored.tick();assert.equal(calls,1);assert.equal((await f.files.detail(f.id)).job.state,'failed');
});

test('summary pages retain successful model calls across later capacity waits and restart before atomic publication',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.now()});
 const calls=new Map<number,number>();let busy=true;
 const generated:Transcript={durationMs:41000,segments:Array.from({length:41},(_,index)=>({startMs:index*1000,endMs:(index+1)*1000,text:'Generated summary evidence '+index}))};
 const f=await fixture(t,{settings:{audioProcessor:'audio.http',summarize:true},transcribe:async()=>generated,analyze:async(records:any[])=>{
  const first=records[0].fileEvidence.startMs;calls.set(first,(calls.get(first)??0)+1);
  if(first===20000&&busy)throw new ProviderFailure({category:'transient',code:'rate_limited',executionStarted:false,retryAfterMs:1000});
  return {answer:'Generated page '+first,citations:[{id:records[0].id}]};
 }});
 for(let round=0;round<3;round++){
  await f.processing.tick();assert.equal(calls.get(0),1,'a completed first page must not be billed again when a later page waits');assert.equal(calls.get(20000),round+1);
  const detail=await f.files.detail(f.id);assert.equal(detail.job.state,'succeeded');assert.equal(detail.job.summary_state,'waiting');assert.equal(detail.job.execution.status,'succeeded');assert.equal(detail.job.summaryExecution.status,'retry_wait');assert.equal(detail.job.summaryExecution.failure.code,'rate_limited');assert.equal(detail.job.summaryAvailableAt,Date.now()+1000);assert.ok(!detail.artifacts.some((artifact:any)=>artifact.kind==='summary'),'partial pages are checkpoints, never a completed summary');
  assert.equal((await f.store.db.get("SELECT count(*) n FROM item_outputs WHERE kind='file_summary_page'"))!.n,1);assert.equal((await f.processing.cancellation(f.id)).wait,null);
  if(round<2)t.mock.timers.tick(1001);
 }
 await f.processing.close();const resumed=f.createProcessing();await resumed.runtime.ready;await resumed.initializeConfiguration();busy=false;t.mock.timers.tick(1001);await resumed.tick();
 assert.equal(calls.get(0),1);assert.equal(calls.get(20000),4);assert.equal(calls.get(40000),1);assert.equal(f.counts().asrCalls,1);
 const summary=(await f.files.detail(f.id)).artifacts.find((artifact:any)=>artifact.kind==='summary')!;assert.equal(summary.sections.length,3);assert.equal((await f.files.detail(f.id)).job.summary_state,'succeeded');
 await resumed.retry(f.id,'summary');await resumed.tick();assert.equal(calls.get(0),2,'explicit full summary reprocessing can request fresh model output');assert.equal(f.counts().asrCalls,1);
 await f.files.forget(f.id);assert.equal((await f.store.db.get("SELECT count(*) n FROM item_outputs WHERE kind='file_summary_page'"))!.n,0,'page checkpoints follow the original deletion lifecycle');
});

test('a failed summary page keeps successful file processing and its canonical failure separate',async t=>{
 let calls=0;
 const f=await fixture(t,{settings:{audioProcessor:'audio.http',summarize:true},analyze:async()=>{calls++;throw new ProviderFailure({...providerHttpFailure(413),executionStarted:false});}});
 await f.processing.tick();const detail=await f.files.detail(f.id);
 assert.equal(detail.job.state,'succeeded');assert.equal(detail.job.execution.status,'succeeded');assert.equal(detail.job.error,null);
 assert.equal(detail.job.summary_state,'failed');assert.equal(detail.job.summaryExecution.status,'failed');assert.equal(detail.job.summaryExecution.failure.code,'processing_limit');
 assert.ok(!detail.artifacts.some((artifact:any)=>artifact.kind==='summary'));await f.processing.tick();assert.equal(calls,1,'unchanged deterministic summary failure is not reopened');
});


for(const outcome of ['success','busy','failure'] as const)test(`closed file provider ${outcome} and late execution headers cannot touch the retired Store`,async t=>{
 let entered!:()=>void,release!:()=>void;const started=new Promise<void>(resolve=>entered=resolve),held=new Promise<void>(resolve=>release=resolve);
 let request:import('../src/file-processors.js').MediaRequestIdentity|undefined;
 const f=await fixture(t,{settings:{localWorkerApiKey:'generated-held-provider-token'},transcribe:async(input:any)=>{
   request=input.request;assert.ok(request);await request!.onRequest();entered();await held;
   await request!.onExecutionFacts?.(true);await assert.rejects(async ()=>await request!.onRequest(),/interrupted/);await assert.rejects(async()=>{for await(const _bytes of input.body){assert.fail('Closed provider cannot read original bytes');}});
   if(outcome==='busy')throw new ProviderFailure({category:'transient',code:'rate_limited',executionStarted:false,retryAfterMs:5000});
   if(outcome==='failure')throw new TypeError('Generated late provider failure');
   return raw;
 }});
 t.after(()=>release());const running=f.processing.tick();await started;await f.processing.close();await running;
 assert.equal(f.counts().disposed,false,'issued call retains its plugin resources after logical close');await assert.rejects(async ()=>await f.processing.retry(f.id),/interrupted/);
 assert.equal((await f.processing.cancellation(f.id)).wait,'running');
 await f.store.close();const queries=t.mock.method(f.store.db,'query'),transactions=t.mock.method(f.store.db,'transaction');
 release();await f.processing.settle();await new Promise<void>(resolve=>setImmediate(resolve));
 assert.equal(queries.mock.callCount(),0,'late success, failure, facts and admission must not access PostgreSQL');assert.equal(transactions.mock.callCount(),0);assert.equal(f.counts().disposed,true);
});


test('a delayed recipe stage cannot invoke builtins against a Store retired after logical close',async t=>{
 const f=await fixture(t);let entered!:()=>void,release!:()=>void;
 const started=new Promise<void>(resolve=>entered=resolve),held=new Promise<void>(resolve=>release=resolve);
 t.after(()=>release());
 f.processing.runtime.recipes.registerStage({id:'fixture.held-builtin',version:'1',async run(context){
   entered();await held;
   for(const operation of ['diarize','align','turns'] as const)await assert.rejects(context.builtin(operation),/interrupted/);
   return 'generated-unpublished-stage-result';
 }});
 const recipe={id:'fixture.held-builtin-recipe',version:'1'};
 f.processing.runtime.recipes.registerRecipe({...recipe,steps:[
   {name:'extract',stage:{id:'mote.extract',version:'1'},dependsOn:[]},
   {name:'diarize',stage:{id:'mote.diarize',version:'1'},dependsOn:['extract']},
   {name:'align',stage:{id:'mote.align',version:'2'},dependsOn:['extract','diarize']},
   {name:'held',stage:{id:'fixture.held-builtin',version:'1'},dependsOn:['extract','diarize','align']},
 ],output:'held'});
 f.processing.runtime.registry.get('fixture.dialogue').recipe=recipe;await f.processing.retry(f.id);
 const running=f.processing.tick();await Promise.race([started,running.then(()=>assert.fail('Generated delayed recipe stage did not start'))]);
 await f.processing.close();await running;assert.equal(f.counts().disposed,false);
 await f.store.close();const queries=t.mock.method(f.store.db,'query'),transactions=t.mock.method(f.store.db,'transaction');
 release();await f.processing.settle();assert.equal(queries.mock.callCount(),0);assert.equal(transactions.mock.callCount(),0);assert.equal(f.counts().disposed,true);
});

// Only the unavailable model/ASR-02 worker boundary is generated. This producer
// calls the real Python checkpoint and CAM serializers for each actual request.
const generatedFunasrProducer=String.raw`
import sys,json,hashlib
sys.path.insert(0,sys.argv[1])
import mote_asr_contract as c
from test_mote_asr_contract import generated_bundle,generated_source
v=json.load(sys.stdin);r=c.parse_request(v['request']);b=generated_bundle();source=generated_source()
assert source['audioSha256']==v['audioSha256']==r['audioSha256']
actual={**v['loaded'],**c.PINS,'settingsFingerprint':r['identity']['settingsFingerprint']}
if v.get('failure'):
 print(c.worker_failure(r['operation'],v['failure']))
elif r['operation']=='recognize':
 print(c.recognize_to_checkpoint(r,source,actual,{'value':[[0,1000]]},b['native'],[{'text':b['native']['text']}]))
else:
 result=json.loads(b['diarizeResponse'])['diarization'];result['speakers']=r['speakers']
 print(c.diarize_from_checkpoint(r,source,actual,lambda cp,options:result))
`;
async function nativeFunasrFixture(t:any,options:{authorize?:boolean;cleanup?:boolean;managed?:boolean;deferModels?:boolean}={}){
 const directory=mkdtempSync(join(tmpdir(),'mote-native-funasr-')),bundle=join(directory,'bundle'),previous=MEDIA_CATALOG.dialogue;
 const modelBytes=Buffer.from('Generated ASR component; no model weights.');
 const cpu=dialogueCatalog(false).models!;
 const files=Object.keys(cpu).map(role=>({name:role+'/model.bin',size:modelBytes.length,sha256:sha256(modelBytes),official:'https://example.invalid/'+role}));
 MEDIA_CATALOG.dialogue={version:'generated-funasr-v1',files,models:Object.fromEntries(Object.entries(cpu).map(([role,model])=>[role,{...model,revision:sha256('generated revision '+role)}]))};
 const identity={sdkVersion:'1.4.25',...FUNASR_PINS,settingsFingerprint:sha256('generated inference settings'),models:mediaModelIdentities('dialogue'),dependencies:{torch:'2.10.0',numpy:'2.2.0'},backend:'cpu',threads:1};
 const requests:FunasrRequest[]=[],wires:string[]=[],errors:unknown[]=[],modelCalls:{model:string;question:string}[]=[];
 let central:Awaited<ReturnType<typeof buildApp>>|undefined,fail:string|undefined,serial=0,cleanupCalls=0,healthChecks=0,health:Record<string,unknown>|'disconnect'|undefined;
 let preparationInput:Parameters<NonNullable<HostDependencies['prepareMediaRuntime']>>[0]|undefined,releasePreparation!:()=>void,failPreparation!:(error:Error)=>void;
 let preparationGate:Promise<void>;
 const holdPreparation=()=>{preparationInput=undefined;preparationGate=new Promise<void>((resolve,reject)=>{releasePreparation=resolve;failPreparation=reject;});};holdPreparation();
 let releaseModels!:()=>void;const modelGate=new Promise<void>(resolve=>releaseModels=resolve);
 if(options.deferModels){
  // Keep the real asset owner and bundle verification. Stub its download
  // transport before activation so the preparation port uses the same assets.
  t.mock.method(MediaAssets.prototype,'installAsync',async function(this:MediaAssets,role:Parameters<MediaAssets['installAsync']>[0],_source?:'auto'|'official'|'mirror',signal?:AbortSignal){
   assert.equal(role,'dialogue');await modelGate;signal?.throwIfAborted();await this.importBundle(role,bundle,signal);
  });
 }
 let held:{path:string;started:()=>void;gate:Promise<void>;release:()=>void}|undefined;
 const token='generated-funasr-worker-token-00001';
 const worker=createServer((req,res)=>{void(async()=>{
  assert.equal(req.headers.authorization,'Bearer '+token);
  res.setHeader('Content-Type','application/json');res.setHeader('X-Mote-Execution','local');
  if(req.url==='/health'){healthChecks++;if(health==='disconnect'){req.socket.destroy();return;}res.end(JSON.stringify(health??{protocol:FUNASR_PROTOCOL,execution:'local',asr:true,diarization:true,identity}));return;}
  if(req.url?.startsWith('/executions/')){res.writeHead(404).end('{}');return;}
  assert.ok(req.url==='/transcribe'||req.url==='/diarize');
  const buffers:Buffer[]=[];for await(const part of req)buffers.push(Buffer.from(part));const body=Buffer.concat(buffers);
  assert.equal(body.length,Number(req.headers['content-length']));assert.equal(req.headers['x-mote-offline'],'1');
  const boundary=/boundary=([^;]+)$/.exec(String(req.headers['content-type']))![1],separator=Buffer.from('\r\n--'+boundary),first=body.indexOf('\r\n\r\n')+4,next=body.indexOf(separator,first),audioStart=body.indexOf('\r\n\r\n',next)+4,audioEnd=body.lastIndexOf(separator);
  const request=parseFunasrRequest(body.subarray(first,next)),audio=body.subarray(audioStart,audioEnd);
  assert.deepEqual(audio,wave);assert.equal(request.audioSha256,sha256(audio));
  assert.equal(request.operation,req.url==='/transcribe'?'recognize':'diarize');requests.push(request);
  if(request.operation==='diarize'){
   const saved=await central!.store.db.get("SELECT metadata_json::text AS json FROM item_outputs WHERE kind='file_artifact' AND revision='transcript' AND current ORDER BY created_at DESC,id DESC LIMIT 1");assert.ok(saved,'raw transcript must be committed before CAM++ receives a request');
   assert.deepEqual(JSON.parse(String(saved.json)).output.payload.checkpoint,request.checkpoint);
  }
  if(held?.path===req.url){const gate=held;held=undefined;gate.started();await gate.gate;}
  const wire=execFileSync('python3',['-c',generatedFunasrProducer,fileURLToPath(new URL('../../../workers',import.meta.url))],{input:JSON.stringify({request,loaded:identity,audioSha256:sha256(audio),...(request.operation==='diarize'&&fail?{failure:fail}:{})}),encoding:'utf8',maxBuffer:4*1024*1024,timeout:30000}).trim();
  parseFunasrResponse(wire,request);wires.push(wire);res.end(wire);
 })().catch(error=>{errors.push(error);res.writeHead(500).end();});});
 await new Promise<void>(resolve=>worker.listen(0,'127.0.0.1',resolve));const upstreamPort=(worker.address() as {port:number}).port;
 let port=upstreamPort;
 const python=join(directory,'generated-python.cjs');
 if(options.managed){
  const reservation=createServer();await new Promise<void>(resolve=>reservation.listen(0,'127.0.0.1',resolve));port=(reservation.address() as {port:number}).port;await new Promise<void>(resolve=>reservation.close(()=>resolve()));
  // Only the unavailable Python runtime is replaced. MediaPreparation still
  // launches and reaps its own process, and the real HTTP transport reaches
  // the controlled FunASR producer through this process-owned listener.
  writeFileSync(python,`#!${process.execPath}\nconst http=require('node:http');http.createServer((req,res)=>{const outgoing=http.request({hostname:'127.0.0.1',port:${upstreamPort},path:req.url,method:req.method,headers:req.headers},incoming=>{res.writeHead(incoming.statusCode,incoming.headers);incoming.pipe(res);});outgoing.on('error',()=>{res.writeHead(503);res.end('{}');});req.pipe(outgoing);}).listen(Number(process.argv.at(-1)),'127.0.0.1');\n`,{mode:0o700});
 }
 const endpoint=`http://127.0.0.1:${port}/transcribe`;
 const configuration={path:join(directory,'mote.yaml'),initialDocument:{version:1,revision:0,...(options.managed?{server:{runtime:'native'}}:{}),storage:{dataDir:join(directory,'data')},media:{modelDirectory:join(directory,'models'),asrEndpoint:endpoint,asrPort:port,workerToken:token}},privateCredential:{token:'generated-funasr-owner',tokenPath:join(directory,'owner-token')}};
 const factory:import('../src/model-agent.js').ModelAgentFactory=async(settings,reader)=>({configured:true,close:async()=>{},query:async input=>{
  modelCalls.push({model:settings.model,question:input.question});const records=(await reader.timeline({limit:100})).items;
  return {answer:input.question===importedTurnPrompt?JSON.stringify({groups:records.map((_,i)=>[i])}):'Generated chosen-model summary',citations:records.slice(0,1).map(record=>({id:record.id,capturedAt:record.capturedAt,appName:record.appName,excerpt:record.ocrText})),trace:[],runId:randomUUID()};
 }});
 const cleanup:FileDialogueCleanup={id:'mote.generated-cleanup',version:'1',output:{id:'mote.generated-cleanup-output',version:'1',kind:'dialogue',parse:value=>value,project:value=>transcriptSchema.parse((value as {transcript:unknown}).transcript)},process:input=>{
  cleanupCalls++;input.signal.throwIfAborted();return {transcript:input.transcript,version:'generated-only',mapping:input.checkpoint.sentences.map((_,index)=>({source:index,output:index}))};
 }};
 const installCleanup=(node:Awaited<ReturnType<typeof buildApp>>)=>{node.processing.uninstallContributions();node.processing.installContributions([],{imageRecipes:false,dialogueCleanup:cleanup});};
 const start=async()=>{const node=await buildApp(configuration,{backgroundWorker:false,createModelAgent:factory,...(options.managed?{prepareMediaRuntime:async(input:NonNullable<typeof preparationInput>)=>{preparationInput=input;await preparationGate;input.signal.throwIfAborted();return {python};}}:{})});central=node;if(options.cleanup)installCleanup(node);return node;};
 let node=await start();
 t.after(async()=>{held?.release();releasePreparation();releaseModels();try{await node.app.close();}finally{worker.closeAllConnections();await new Promise<void>(resolve=>worker.close(()=>resolve()));MEDIA_CATALOG.dialogue=previous;rmSync(directory,{recursive:true,force:true});}assert.deepEqual(errors,[],'worker boundary assertions must surface');});
 for(const file of files){mkdirSync(join(bundle,file.name.split('/')[0]),{recursive:true});writeFileSync(join(bundle,file.name),modelBytes);}
 if(!options.deferModels)await node.featureServices.mediaAssets.importBundle('dialogue',bundle);
 await setFixtureModelProcessing(node,options.authorize===false?'off':'on');
 await node.sources.register({id:'generated-native-audio',name:'Generated native audio',kind:'upload',deviceId:'generated-native',platform:'import',retention:'archive'});
 const headers={authorization:'Bearer '+configuration.privateCredential.token};
 const save=async(change:(policy:any)=>void)=>{const v=node.processing.view(),policy=structuredClone(v.policy);change(policy);const response=await node.app.inject({method:'PUT',url:'/api/file-processing',headers,payload:{revision:v.revision,settings:v.settings,policy}});assert.equal(response.statusCode,200,response.body);};
 if(!options.cleanup)await save(policy=>{policy.profiles.find((p:any)=>p.processorId==='audio.local-dialogue').parameters.deduplicate=false;});
 const upload=async(name='generated-'+(++serial)+'.wav',revision='1',previousRevision:string|null=null)=>{
  const response=await node.app.inject({method:'POST',url:'/api/file-sync/v1/uploads',headers,payload:{sourceId:'generated-native-audio',previousRevision,sizeBytes:wave.length,sha256:sha256(wave),item:{externalId:name,revision,observedAt:'2026-11-14T00:00:00Z',title:name,kind:'file',layer:'original',text:'',mimeType:'audio/wav'}}});assert.equal(response.statusCode,200,response.body);
  const session=response.json();if(session.ack)return String(session.ack.id);
  const part=await node.app.inject({method:'PUT',url:`/api/file-sync/v1/uploads/${session.uploadId}/parts/0`,headers:{...headers,'content-type':'application/octet-stream'},payload:wave});assert.equal(part.statusCode,200,part.body);
  const committed=await node.app.inject({method:'POST',url:`/api/file-sync/v1/uploads/${session.uploadId}/commit`,headers,payload:{}});assert.equal(committed.statusCode,200,committed.body);return String(committed.json().id);
 };
 const details=async(id:string)=>{const response=await node.app.inject({url:'/api/files/'+id,headers});assert.equal(response.statusCode,200,response.body);return response.json();};
 const retry=async(id:string,payload:unknown={stage:'transcribe'})=>{const response=await node.app.inject({method:'POST',url:'/api/files/'+id+'/retry',headers,payload});assert.equal(response.statusCode,200,response.body);};
 const reprocess=async(id:string)=>{const preview=await node.app.inject({method:'POST',url:'/api/file-processing/preview',headers,payload:{revision:node.processing.view().revision,scope:{kind:'selection',evidenceIds:[id]}}});assert.equal(preview.statusCode,200,preview.body);assert.equal(preview.json().count,1);const response=await node.app.inject({method:'POST',url:'/api/file-processing/reprocess',headers,payload:{token:preview.json().token}});assert.equal(response.statusCode,200,response.body);};
 const settle=async(id:string)=>{for(const until=Date.now()+5000;Date.now()<until;){await node.processing.tick();await new Promise<void>(resolve=>setImmediate(resolve));const job=(await node.files.detail(id)).job;if(!['running','waiting'].includes(job.state)&&(job.state!=='succeeded'||!['running','waiting'].includes(job.summary_state))||job.state==='waiting'&&job.error)return;}assert.fail('Generated native file work did not settle: '+JSON.stringify((await node.files.detail(id)).job));};
 const preparation=async()=>{const response=await node.app.inject({url:'/api/media-preparation',headers});assert.equal(response.statusCode,200,response.body);return response.json().dialogue as {state:string;runtimeReady:boolean;error?:string};};
 const waitPreparation=async(state:string)=>{for(const until=Date.now()+5000;Date.now()<until;){const value=await preparation();if(value.state===state)return value;await new Promise(resolve=>setTimeout(resolve,10));}assert.fail('Generated preparation did not reach '+state+': '+JSON.stringify(await preparation()));};
 return {get node(){return node;},headers,identity,requests,wires,cleanup,installCleanup,modelCalls,save,upload,details,retry,reprocess,settle,preparation,waitPreparation,
  async wake(id:string){await node.store.db.run("UPDATE jobs SET available_at=0 WHERE operation_id=$1 AND state='waiting'", ['file:'+id]);for(const step of (await node.executor.list({operationId:'file:'+id})).items)if(step.state==='waiting')await node.executor.project(step.id);},
  async startPreparation(){const response=await node.app.inject({method:'POST',url:'/api/media-preparation/dialogue',headers,payload:{}});assert.equal(response.statusCode,202,response.body);await waitPreparation('dependencies');},
  preparationStage(stage:'dependencies'|'verifying_dependencies'){assert.ok(preparationInput);preparationInput.onStage?.(stage);},holdPreparation,releasePreparation:()=>releasePreparation(),releaseModels,failPreparation:()=>failPreparation(Error('media.runtime.generated_dependency_failure')),
  externalEndpoint:`http://127.0.0.1:${upstreamPort}/transcribe`,async disconnectWorker(){worker.closeAllConnections();await new Promise<void>(resolve=>worker.close(()=>resolve()));},
  counts:()=>({recognize:requests.filter(r=>r.operation==='recognize').length,diarize:requests.filter(r=>r.operation==='diarize').length,cleanup:cleanupCalls}),healthChecks:()=>healthChecks,health(value?:typeof health){health=value;},failure(code?:string){fail=code;},async restart(){await node.app.close();node=await start();},hold(path='/diarize'){
  let started!:()=>void,release!:()=>void;const began=new Promise<void>(resolve=>started=resolve),gate=new Promise<void>(resolve=>release=resolve);held={path,started,gate,release};t.after(release);return {started:began,release};
 }};
}
const importedTurnPrompt=(await import('../src/file-dialogue.js')).TURN_GROUP_PROMPT;

test('scoped reprocess after restart retries failed alignment without repeating either media call',async t=>{
 const f=await nativeFunasrFixture(t),held=f.hold(),id=await f.upload(),running=f.node.processing.tick();
 await Promise.race([held.started,running.then(()=>assert.fail('Expected diarization after extraction'))]);
 const restore=await rejectPgWrites(f.node.store,'item_chunks');
 try{held.release();await running;}finally{await restore();}
 const before=await f.node.files.detail(id),align=before.steps.find(step=>step.step==='align');
 assert.equal(before.job.state,'failed');assert.equal(align?.state,'failed');assert.equal(align?.attempts,1);
 const checkpoints=before.artifacts.filter(a=>a.kind==='transcript'||a.kind==='diarization');
 assert.equal(checkpoints.length,2);
 await f.restart();await f.reprocess(id);await f.settle(id);
 const after=await f.node.files.detail(id);
 assert.equal(after.job.state,'succeeded');assert.equal(after.steps.find(step=>step.step==='align')?.state,'succeeded');
 for(const checkpoint of checkpoints)assert.ok(after.artifacts.some(a=>a.id===checkpoint.id));
 assert.deepEqual(f.counts(),{recognize:1,diarize:1,cleanup:0});
});

test('public upload uses the current FunASR recipe, persists raw bytes before CAM and exposes exact shared sentence attribution',async t=>{
 const f=await nativeFunasrFixture(t,{cleanup:true}),id=await f.upload();await f.node.processing.tick();
 const detail=await f.details(id);assert.equal(detail.job.state,'succeeded',JSON.stringify(detail.job));assert.deepEqual(f.counts(),{recognize:1,diarize:1,cleanup:1});
 const raw=detail.artifacts.find((a:any)=>a.kind==='transcript'),diarization=detail.artifacts.find((a:any)=>a.kind==='diarization');assert.ok(raw);assert.ok(diarization);
 const recognition=(await f.node.processing.artifact(raw.id)).output.payload,checkpoint=parseFunasrArchive(recognition.checkpoint);
 assert.equal(checkpoint.text,'  合成原文：零、二十、一百、一百零一、一千。\n尾段保留。  ');assert.equal(raw.processorVersion,FUNASR_PINS.extract.version);
 assert.deepEqual((await f.node.files.chunks(id)).map(r=>r.fileEvidence?.speaker),['SPEAKER_0','SPEAKER_0','SPEAKER_UNKNOWN','SPEAKER_1','SPEAKER_1']);
 assert.deepEqual((await f.node.files.chunks(id)).map(r=>[r.fileEvidence?.startMs,r.fileEvidence?.endMs]),[[0,20],[20,100],[100,101],[101,1000],[900,1000]]);
 assert.equal(diarization.estimate,undefined);assert.equal(diarization.modelProvenance,undefined);assert.equal(diarization.engine,'CAM++ / FunASR 1.4.25');
 assert.deepEqual((await f.node.processing.artifact(diarization.id)).output.payload.checkpoint,recognition.checkpoint);
 const current=(await f.node.files.chunks(id))[0].fileEvidence!.artifactId,payload=(await f.node.processing.artifact(current)).output.payload;
 assert.equal(payload.mapping.length,5);assert.equal(payload.version,'generated-only');
 const snapshot=(await f.node.processing.explain(id)).snapshots[0],recipe=snapshot.recipe as {id:string;version:string};
 assert.deepEqual({id:recipe.id,version:recipe.version},FUNASR_PINS.recipe);assert.ok((snapshot.stagePins as any[]).some(p=>p.id===FUNASR_PINS.align.id));
 if(process.env.MOTE_ASR03_EXAMPLE_PATH)writeFileSync(process.env.MOTE_ASR03_EXAMPLE_PATH,JSON.stringify({protocol:FUNASR_PROTOCOL,pins:FUNASR_PINS,requests:f.requests,responses:f.wires.map(wire=>JSON.parse(wire)),job:detail.job,configurationReceipt:snapshot,raw:await f.node.processing.artifact(raw.id),diarization:await f.node.processing.artifact(diarization.id),selectedDialogue:await f.node.processing.artifact(current)},null,2)+'\n');
 const materials=new MaterialStore(f.node.store),organizers=new MaterialOrganizerRuntime(f.node.store,materials);try{while(await organizers.tick(100));const result=(await materials.get(materialId('generated-native-audio','generated-1.wav')))!;assert.ok(result);assert.match((await materials.read(result.ref)).text,/一百零一/);}finally{await organizers.close();}
});

for(const code of ['inference_failed','inference_timeout','output_limit'] as const)test(`CAM ${code} leaves the committed transcript readable and scoped range retry after restart never repeats recognition`,async t=>{
 const f=await nativeFunasrFixture(t),id=await f.upload();f.failure(code);await f.node.processing.tick();
 const before=await f.details(id),raw=before.artifacts.find((a:any)=>a.kind==='transcript');assert.ok(raw);assert.equal(before.job.state,'failed');assert.equal((await f.node.processing.cancellation(id)).wait,null);assert.equal((await f.node.files.chunks(id)).length,5);
 assert.equal(before.job.error,code);assert.equal(before.steps.find((step:any)=>step.step==='diarize').attempts,1,'a terminated real failure still spends an attempt');
 const checkpoint=(await f.node.processing.artifact(raw.id)).output.payload.checkpoint,global=f.node.processing.view().policy;
 await f.restart();f.failure();await f.retry(id,{stage:'diarize',diarization:{artifactId:raw.id,options:{processor:'audio.diarize',speakerCount:null,range:{min:2,max:4}}}});await f.settle(id);
 assert.equal((await f.details(id)).job.state,'succeeded',JSON.stringify({detail:(await f.details(id)).job,steps:(await f.node.processing.engine.list({operationId:'file:'+id})).items}));assert.equal(f.counts().recognize,1);assert.equal(f.counts().diarize,2);
 assert.deepEqual((f.requests.at(-1) as any).checkpoint,checkpoint);assert.deepEqual((f.requests.at(-1) as any).speakers,{mode:'range',min:2,max:4});
 assert.deepEqual(f.node.processing.view().policy,global);assert.equal((await f.node.files.detail(id)).artifacts.find((a:any)=>a.kind==='transcript')!.id,raw.id);
 assert.deepEqual((await f.node.files.detail(id)).artifacts.find((a:any)=>a.kind==='diarization')!.declaredRange,{min:2,max:4});
});

test('omitting the cleanup dependency blocks explicitly and installing it restores the retained dialogue without another ASR or CAM call',async t=>{
 const f=await nativeFunasrFixture(t),id=await f.upload();f.node.processing.uninstallContributions();f.node.processing.installContributions([],{imageRecipes:false});await f.save(policy=>{policy.profiles.find((p:any)=>p.processorId==='audio.local-dialogue').parameters.deduplicate=true;});await f.node.processing.tick();
 assert.equal((await f.details(id)).job.error,'dialogue_cleanup_unavailable');assert.deepEqual(f.counts(),{recognize:1,diarize:1,cleanup:0});
 const original=(await f.node.files.chunks(id))[0].fileEvidence!.artifactId;f.installCleanup(f.node);await f.reprocess(id);await f.settle(id);
 assert.equal((await f.details(id)).job.state,'succeeded');assert.deepEqual(f.counts(),{recognize:1,diarize:1,cleanup:1});assert.notEqual((await f.node.files.chunks(id))[0].fileEvidence!.artifactId,original);
 const history=JSON.stringify((await f.node.files.detail(id)).artifacts);await f.save(policy=>{policy.profiles.find((p:any)=>p.processorId==='audio.local-dialogue').parameters.deduplicate=false;});await f.node.processing.tick();
 assert.equal(JSON.stringify((await f.node.files.detail(id)).artifacts),history,'saving defaults never reprocesses completed history');
 await f.reprocess(id);await f.settle(id);assert.equal((await f.details(id)).job.state,'succeeded',JSON.stringify((await f.details(id)).job));assert.deepEqual(f.counts(),{recognize:1,diarize:1,cleanup:1});assert.equal((await f.node.files.chunks(id))[0].fileEvidence!.artifactId,original);
});

for(const action of ['cancel','delete','replace','withdraw'] as const)test(`a held native CAM response cannot publish after ${action}`,async t=>{
 const f=await nativeFunasrFixture(t),held=f.hold(),id=await f.upload('held.wav'),running=f.node.processing.tick();await Promise.race([held.started,running.then(()=>assert.fail('CAM did not receive the request'))]);
 if(action==='cancel'){const response=await f.node.app.inject({method:'POST',url:'/api/files/'+id+'/cancel',headers:f.headers,payload:{}});assert.equal(response.statusCode,200,response.body);}
 if(action==='delete')await f.node.files.forget(id);
 if(action==='replace')await f.upload('held.wav','2','1');
 if(action==='withdraw'){const view=await f.node.modelAuthorization.view();await f.node.modelAuthorization.command({action:'stop',revision:view.revision,operationId:randomUUID()});}
 held.release();await running;await new Promise<void>(resolve=>setImmediate(resolve));
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM item_outputs WHERE kind='file_artifact' AND item_id=$1 AND revision IN ('diarization','dialogue')", [id]))!.n,0);
 if(action!=='delete')assert.equal((await f.node.store.db.get("SELECT count(*) n FROM item_outputs WHERE kind='file_artifact' AND item_id=$1 AND revision='transcript'", [id]))!.n,1,'already committed raw text is retained');
});

test('ready native models do not bypass background authorization or invoke the remote transcription provider',async t=>{
 const f=await nativeFunasrFixture(t,{authorize:false}),id=await f.upload();await f.node.processing.tick();assert.deepEqual(f.counts(),{recognize:0,diarize:0,cleanup:0});
 assert.equal((await f.details(id)).hasOriginal,true);assert.equal((await f.node.files.chunks(id)).length,0);assert.equal(f.modelCalls.length,0);
 await authorizeFixtureModels(f.node);for(const row of (await f.node.processing.engine.list({operationId:'file:'+id})).items)if(row.state==='waiting')await f.node.processing.engine.retry(row.id);await f.node.processing.tick();assert.equal(f.counts().recognize,1);
});

for(const completed of [false,true])test(`retired pinned audio ${completed?'history remains unchanged':'work blocks until explicit transcription retry selects current versions'}`,async t=>{
 const f=await nativeFunasrFixture(t),id=await f.upload();if(completed)await f.node.processing.tick();
 const db=f.node.store.db,applied=(await f.node.processing.explain(id)).current,oldRevision=sha256('generated retired audio receipt'),receipt={owner:'file-processing',processorId:'audio.local-dialogue',processorVersion:'4',processors:[{id:'audio.local-dialogue',version:'4'},{id:'audio.diarize',version:'3'}],recipe:{id:'mote.audio-dialogue',version:'2'},output:{id:'mote.transcript',version:'2'}};
 await db.run("INSERT INTO file_control_state(id,item_id,kind,revision,content_text,metadata_json) VALUES('fcs:'||$1||':'||$2,$1,'file_config_snapshot',$2,'',$3)", [id,oldRevision,JSON.stringify(receipt)]);await db.run("UPDATE pipeline_work_queue SET metadata_json=metadata_json||jsonb_build_object('config_revision',$1::text,'policy_json',$2::text) WHERE kind='file_job' AND item_id=$3", [oldRevision,JSON.stringify(applied),id]);
 const policyBefore=(await db.get("SELECT metadata_json->>'policy_json' AS policy_json FROM pipeline_work_queue WHERE kind='file_job' AND item_id=$1", [id]))!.policy_json,before=f.counts(),artifacts=JSON.stringify((await f.node.files.detail(id)).artifacts);
 await f.node.processing.tick();await f.save(policy=>{policy.profiles.find((p:any)=>p.processorId==='audio.local-dialogue').parameters.speakerCount=2;});await f.node.processing.tick();
 assert.deepEqual(f.counts(),before);assert.equal((await db.get("SELECT metadata_json->>'policy_json' AS policy_json FROM pipeline_work_queue WHERE kind='file_job' AND item_id=$1", [id]))!.policy_json,policyBefore);assert.equal(JSON.stringify((await f.node.files.detail(id)).artifacts),artifacts);
 if(completed){assert.equal((await f.details(id)).job.state,'succeeded');return;}
 assert.equal((await f.details(id)).job.state,'blocked');assert.equal((await f.details(id)).job.error,'file_processor_version_unavailable');assert.equal((await f.details(id)).job.attempts,0);
 const partial=await f.node.app.inject({method:'POST',url:'/api/files/'+id+'/retry',headers:f.headers,payload:{stage:'diarize'}});assert.equal(partial.statusCode,409);
 await f.retry(id);await f.node.processing.tick();const current=await f.details(id);assert.equal(current.job.state,'succeeded',JSON.stringify(current.job));assert.equal(f.counts().recognize,1);assert.equal(current.artifacts.find((a:any)=>a.kind==='transcript').processorVersion,FUNASR_PINS.extract.version);
 assert.deepEqual((await db.get("SELECT metadata_json AS receipt FROM file_control_state WHERE kind='file_config_snapshot' AND item_id=$1 AND revision=$2", [id,oldRevision]))!.receipt,receipt,'old receipt stays available for review');
});

for(const code of ['resource_busy','component_missing','response_unknown'] as const)test(`native ${code} retains the checkpoint and its existing execution semantics`,async t=>{
 const f=await nativeFunasrFixture(t),id=await f.upload();f.failure(code);await f.node.processing.tick();const detail=await f.details(id);
 assert.equal(f.counts().recognize,1);assert.equal(f.counts().diarize,1);assert.equal(detail.artifacts.filter((a:any)=>a.kind==='transcript').length,1);assert.ok(!detail.artifacts.some((a:any)=>a.kind==='dialogue'));
 if(code==='resource_busy'){assert.equal(detail.job.state,'waiting');assert.equal(detail.job.attempts,0);assert.equal(detail.steps.find((s:any)=>s.step==='diarize').attempts,0);assert.equal((await f.node.processing.cancellation(id)).wait,null);}
 if(code==='component_missing'){assert.equal(detail.job.state,'blocked');assert.equal(detail.job.error,code);assert.equal((await f.node.processing.cancellation(id)).wait,null);}
 if(code==='response_unknown'){assert.equal(detail.job.state,'blocked');assert.equal((await f.node.processing.cancellation(id)).wait,'unknown');const retried=await f.node.app.inject({method:'POST',url:'/api/files/'+id+'/retry',headers:f.headers,payload:{stage:'diarize'}});assert.equal(retried.statusCode,409);}
});

test('an unrelated or retired worker health identity is rejected before transmitting original audio',async t=>{
 const f=await nativeFunasrFixture(t),id=await f.upload();f.identity.models.asr.revision=sha256('different loaded model');await f.node.processing.tick();
 assert.equal(f.requests.length,0);assert.equal((await f.details(id)).job.state,'blocked');assert.equal((await f.node.files.chunks(id)).length,0);assert.equal(f.modelCalls.length,0);
});

test('public audio uploads retain their retry budget through managed ASR preparation and resume automatically while cancelled files stay cancelled',async t=>{
 const f=await nativeFunasrFixture(t,{managed:true,deferModels:true});await f.startPreparation();
 const id=await f.upload(),cancelled=await f.upload('cancel-during-preparation.wav');
 const assertWaiting=async()=>{
  const before=Date.now();await f.node.processing.tick();const detail=await f.details(id);
  assert.equal(detail.job.state,'waiting',JSON.stringify(detail.job));assert.equal(detail.job.error,'worker_not_ready');assert.equal(detail.job.attempts,0);
  assert.ok(detail.job.availableAt>=before+5000,'preparation waits use a bounded recheck interval');
  assert.equal(detail.hasOriginal,true);assert.equal(f.requests.length,0,'no original audio is transmitted during preparation');assert.equal((await f.node.processing.cancellation(id)).wait,null);
  assert.ok((await f.node.executor.list({operationId:'file:'+id})).items.every(step=>step.attempts===0),'preparation never consumes an inference attempt');
 };
 // Advance only generated scheduling deadlines, past the ordinary three-call
 // failure budget. Keep the real lifecycle state held instead of shortening
 // any production timeout or requiring a slow dependency/model installation.
 for(const stage of ['dependencies','verifying_dependencies'] as const){
  f.preparationStage(stage);assert.equal((await f.preparation()).state,stage);
  for(let cycle=0;cycle<5;cycle++){await f.wake(id);await assertWaiting();}
 }
 const response=await f.node.app.inject({method:'POST',url:'/api/files/'+cancelled+'/cancel',headers:f.headers,payload:{}});assert.equal(response.statusCode,200,response.body);
 f.releasePreparation();await f.waitPreparation('models');assert.equal(f.node.featureServices.mediaAssets.ready('dialogue'),false);
 for(let cycle=0;cycle<5;cycle++){await f.wake(id);await assertWaiting();}
 f.health({protocol:FUNASR_PROTOCOL,execution:'local',asr:false,diarization:false,loading:true});f.releaseModels();await f.waitPreparation('starting');
 for(let cycle=0;cycle<5;cycle++){await f.wake(id);await assertWaiting();}
 f.health();assert.equal((await f.waitPreparation('ready')).runtimeReady,true);await f.wake(id);await f.settle(id);
 assert.equal((await f.details(id)).job.state,'succeeded');assert.deepEqual(f.counts(),{recognize:1,diarize:1,cleanup:0});
 assert.equal((await f.details(cancelled)).job.state,'cancelled');assert.equal((await f.details(cancelled)).hasOriginal,true);
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM item_outputs WHERE kind='file_artifact' AND item_id=$1", [cancelled]))!.n,0);
});

for(const mode of ['failed-preparation','external-endpoint'] as const)test(`audio ${mode} retains finite connection-failure retries`,async t=>{
 const f=await nativeFunasrFixture(t,{managed:true});await f.startPreparation();
 if(mode==='external-endpoint'){
  await f.disconnectWorker();await f.save(policy=>{policy.services.find((service:any)=>service.id==='asr-local').endpoint=f.externalEndpoint;});
 }
 const id=await f.upload();
 if(mode==='failed-preparation'){
  await f.node.processing.tick();assert.equal((await f.details(id)).job.error,'worker_not_ready');f.failPreparation();await f.waitPreparation('failed');
 }
 for(let cycle=0;cycle<3;cycle++){await f.wake(id);await f.node.processing.tick();}
 const detail=await f.details(id);assert.equal(detail.job.state,'failed',JSON.stringify(detail.job));assert.equal(detail.job.error,'provider_unavailable');
 assert.equal(detail.steps.find((step:any)=>step.step==='extract').attempts,3);assert.equal(detail.hasOriginal,true);assert.equal(f.requests.length,0);assert.equal((await f.node.processing.cancellation(id)).wait,null);
 if(mode==='external-endpoint')assert.equal((await f.preparation()).state,'dependencies','an unrelated managed preparation must not hide a custom endpoint failure');
});

test('managed ASR readiness never bypasses the loaded model identity check before uploading audio',async t=>{
 const f=await nativeFunasrFixture(t,{managed:true});await f.startPreparation();const id=await f.upload();await f.settle(id);
 assert.equal((await f.details(id)).job.error,'worker_not_ready');f.identity.models.asr.revision=sha256('generated unexpected managed revision');f.releasePreparation();await f.waitPreparation('ready');
 await f.wake(id);await f.settle(id);const detail=await f.details(id);
 assert.equal(detail.job.state,'blocked');assert.equal(detail.job.error,'processor_not_configured');assert.equal(detail.hasOriginal,true);assert.equal(f.requests.length,0);assert.equal((await f.node.files.chunks(id)).length,0);
});

test('managed preparation cannot clear an unknown inference outcome or replay its audio',async t=>{
 const f=await nativeFunasrFixture(t,{managed:true});await f.startPreparation();f.releasePreparation();await f.waitPreparation('ready');
 const unknown=await f.upload();f.failure('response_unknown');await f.node.processing.tick();assert.equal((await f.node.processing.cancellation(unknown)).wait,'unknown');
 const before=f.counts();await f.node.featureServices.mediaPreparation.stop('dialogue');f.holdPreparation();await f.startPreparation();
 const next=await f.upload('waiting-behind-unknown.wav');await f.node.processing.tick();
 assert.equal((await f.details(next)).job.state,'blocked');assert.equal((await f.details(next)).job.error,'processor_response_unknown');
 const retried=await f.node.app.inject({method:'POST',url:'/api/files/'+unknown+'/retry',headers:f.headers,payload:{stage:'diarize'}});assert.equal(retried.statusCode,409);
 f.releasePreparation();await f.waitPreparation('ready');await f.node.processing.tick();
 assert.deepEqual(f.counts(),before);assert.equal((await f.node.processing.cancellation(unknown)).wait,'unknown');assert.equal((await f.details(unknown)).job.state,'blocked');
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM item_outputs WHERE kind='file_artifact' AND item_id=$1", [next]))!.n,0);assert.equal((await f.details(next)).hasOriginal,true);
});

for(const unavailable of ['loading','disconnect'] as const)test(`a local audio job waits through worker ${unavailable} and resumes without an owner retry`,async t=>{
 const f=await nativeFunasrFixture(t),id=await f.upload();
 f.health(unavailable==='loading'?{protocol:FUNASR_PROTOCOL,execution:'local',asr:false,diarization:false,loading:true,busy:false}:unavailable);
 await f.node.processing.tick();
 const detail=await f.details(id),extract=detail.steps.find((step:any)=>step.step==='extract');
 assert.equal(detail.job.state,'waiting',JSON.stringify(detail.job));
 assert.equal(detail.job.error,unavailable==='loading'?'worker_not_ready':'provider_unavailable');
 assert.equal(extract.attempts,unavailable==='loading'?0:1);
 assert.equal(f.requests.length,0,'health failure must not transmit original audio');
 assert.equal((await f.node.files.chunks(id)).length,0);
 assert.equal((await f.node.processing.cancellation(id)).wait,null,'no inference was issued');
 f.health();
 // Advance the persisted retry deadline explicitly, without sleeping or
 // issuing an owner retry that could hide a terminal classification.
 await f.node.store.db.run("UPDATE jobs SET available_at=0 WHERE operation_id=$1 AND state='waiting'", ['file:'+id]);
 await f.node.store.db.run("UPDATE pipeline_work_queue SET metadata_json=metadata_json||jsonb_build_object('available_at',0) WHERE kind='file_job' AND item_id=$1 AND revision='waiting'",[id]);
 await f.settle(id);
 assert.equal((await f.details(id)).job.state,'succeeded');
 assert.deepEqual(f.counts(),{recognize:1,diarize:1,cleanup:0});
});

for(const reason of ['model_missing','component_missing','worker_not_ready','identity_unavailable'] as const)test(`rechecking unstarted audio ${reason} preserves prior real failures and resumes after restart`,async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.now()});
 const f=await nativeFunasrFixture(t),id=await f.upload();
 // A genuine failed connection keeps its finite retry cost. Later admission
 // blocks must neither add to that cost nor erase the existing failure.
 f.health('disconnect');await f.node.processing.tick();
 assert.equal((await f.details(id)).steps.find((step:any)=>step.step==='extract').attempts,1);
 f.health(reason==='identity_unavailable'?{protocol:FUNASR_PROTOCOL,execution:'local',asr:true,identity:{}}:
  {protocol:FUNASR_PROTOCOL,execution:'local',asr:false,loading:false,reason});
 const recheck=async ()=>{for(const step of (await f.node.executor.list({operationId:'file:'+id})).items)if(step.kind==='files.pipeline'&&step.state==='blocked')await f.node.executor.retry(step.id,false);await f.wake(id);};
 for(let cycle=0;cycle<6;cycle++){
  if(cycle===3)await f.restart();
  const before=f.healthChecks();await recheck();await f.node.processing.tick();
  await f.node.executor.drain((await f.node.executor.list({operationId:'file:'+id})).items.map(step=>step.id));
  const detail=await f.details(id),extract=detail.steps.find((step:any)=>step.step==='extract');
  assert.ok(f.healthChecks()>before,'each controlled replay reaches the actual health transport');
  assert.equal(detail.job.state,'blocked',JSON.stringify(detail.job));
  assert.equal(detail.job.error,reason==='identity_unavailable'?'processor_not_configured':reason);
  assert.equal(extract.attempts,1,'an explicit unstarted admission block cannot spend an inference retry');
  assert.equal(detail.job.attempts,0,'the coordinator does not spend its own budget while a child prerequisite is blocked');
  assert.equal(f.requests.length,0,'no original audio was sent');assert.equal((await f.node.files.chunks(id)).length,0);
  assert.equal((await f.node.processing.cancellation(id)).wait,null,'an unstarted block has no unknown physical call');assert.equal(detail.hasOriginal,true);
 }
 f.health();await recheck();await f.node.processing.tick();
 await f.node.executor.drain((await f.node.executor.list({operationId:'file:'+id})).items.map(step=>step.id));const detail=await f.details(id);
 assert.equal(detail.job.state,'succeeded',JSON.stringify(detail.job));assert.deepEqual(f.counts(),{recognize:1,diarize:1,cleanup:0});
 assert.equal(detail.steps.find((step:any)=>step.step==='extract').attempts,2,'one real connection failure and one successful recognition are retained');
});

test('native grouping and summary keep the chosen file model while Memory and Ask retain their own selections',async t=>{
 const f=await nativeFunasrFixture(t,{cleanup:true}),models=f.node.modelSettings.view();
 await f.node.modelSettings.update({revision:models.revision,settings:{...f.node.modelSettings.current(),provider:'custom',protocol:'openai-completions',baseUrl:'https://generated-model.example.invalid/v1',apiKey:'generated-analysis-key',model:'generated-file-model'}});
 const selected=f.node.modelSettings.view();await f.node.modelSettings.updateDefaults({revision:selected.revision,defaults:selected.defaults,defaultModels:{file:'generated-file-model',memory:'generated-memory-model',chat:'generated-chat-model'}});
 await f.save(policy=>{const profile=policy.profiles.find((p:any)=>p.processorId==='audio.local-dialogue');profile.parameters.semanticTurns=true;profile.summarize=true;});const before=f.node.modelSettings.view();
 const id=await f.upload();await f.node.processing.tick();const detail=await f.details(id);
 assert.equal(detail.job.state,'succeeded',JSON.stringify(detail.job));assert.equal(detail.job.summary_state,'succeeded',JSON.stringify(detail.job));
 assert.deepEqual(f.modelCalls.map(call=>call.model),['generated-file-model','generated-file-model']);assert.equal(f.modelCalls[0].question,importedTurnPrompt);
 assert.deepEqual(f.node.modelSettings.view(),before);assert.equal(f.node.modelSettings.select('memory').settings.model,'generated-memory-model');assert.equal(f.node.modelSettings.select('chat').settings.model,'generated-chat-model');assert.deepEqual(f.counts(),{recognize:1,diarize:1,cleanup:1});
});

test('cancelling a delayed cleanup retains the uncleaned dialogue and rejects the late derived artifact',async t=>{
 const f=await nativeFunasrFixture(t,{cleanup:true});let entered!:()=>void,release!:()=>void;const started=new Promise<void>(resolve=>entered=resolve),gate=new Promise<void>(resolve=>release=resolve),process=f.cleanup.process;
 f.cleanup.process=async input=>{entered();await gate;return process(input);};t.after(release);
 const id=await f.upload(),running=f.node.processing.tick();await Promise.race([started,running.then(()=>assert.fail('Cleanup did not reach its dependency'))]);
 const before=(await f.node.files.chunks(id)).map(chunk=>({id:chunk.id,evidence:chunk.fileEvidence,text:chunk.ocrText}));assert.equal(before.length,5);
 const response=await f.node.app.inject({method:'POST',url:'/api/files/'+id+'/cancel',headers:f.headers,payload:{}});assert.equal(response.statusCode,200,response.body);release();await running;await new Promise<void>(resolve=>setImmediate(resolve));
 assert.equal((await f.details(id)).job.state,'cancelled');assert.deepEqual((await f.node.files.chunks(id)).map(chunk=>({id:chunk.id,evidence:chunk.fileEvidence,text:chunk.ocrText})),before);
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM item_outputs WHERE kind='file_artifact' AND item_id=$1 AND (metadata_json#>>'{output,type,id}')='mote.generated-cleanup-output'", [id]))!.n,0);
});
