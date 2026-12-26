import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import type {CaptureRecord,QueryResult} from '@mote/shared';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {MemoryStore,MemoryOutputValidationError} from '../src/memory.js';
import {locateMemoryQuote} from '../src/memory-validation.js';
import {parseTopicClassification} from '../src/automatic-topics.js';
import {validateConversationClaims} from '../src/conversation-understanding.js';
import {turnGroupingPrompt} from '../src/file-dialogue.js';
import {requestLocale} from '../src/i18n.js';
import {readFileSync} from 'node:fs';
import {FileStore} from '../src/files.js';
import {FileProcessing} from '../src/file-processing.js';
import {FileReviews} from '../src/file-reviews.js';
import {SourceStore} from '../src/sources.js';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {createServer} from 'node:http';
import {once} from 'node:events';
import type {AddressInfo} from 'node:net';
import {agentModelConnection} from '../src/model-authorization-host.js';
import {localImageUnderstanding} from '../src/local-image-understanding.js';
import {LOCAL_IMAGE_MODEL,LOCAL_IMAGE_PROMPT_VERSION,LOCAL_IMAGE_PROTOCOL} from '../src/local-image-contract.js';
import {mediaModelIdentities} from '../src/media-assets.js';
import {sha256} from '../src/evidence-store.js';

test('locateMemoryQuote handles lossless CRLF, curly quotes and NBSP while persisting verbatim original and preserving strict error codes',()=>{
 const original='Line one “quoted”\u00a0text.\r\nLine two ‘single’ end.';
 const range=[{offset:0,length:original.length}];
 const match=locateMemoryQuote(original,'Line one "quoted" text.\nLine two \'single\' end.',undefined,46,range);
 assert.ok(!('code' in match),'lossless canonical fallback should match inside authorized range');
 assert.equal(match.offset,0);
 assert.equal(match.length,original.length);
 assert.equal(match.quote,original,'persisted quote must be the exact verbatim original slice');
 assert.equal(locateMemoryQuote(original,'Line two',0,8,range).code,'quote_offset_mismatch','explicit wrong offset on verbatim quote stays rejected');
 const drift='Line one "quoted" text.';
 assert.deepEqual(locateMemoryQuote(original,drift,0,drift.length,range),{
  offset:0,length:23,quote:original.slice(0,23),
 },'the exact declared offset can recover canonical drift while preserving original punctuation and spaces');
 assert.equal(locateMemoryQuote(original,drift,1,drift.length,range).code,'quote_not_found','a declared offset cannot search for a match elsewhere');
 assert.equal(locateMemoryQuote(original,drift,0,drift.length,[{offset:0,length:22}]).code,'quote_not_found','canonical matches must stay inside the authorized span');
 const repeated='“hi” and "hi"';
 assert.equal(locateMemoryQuote(repeated,'"hi"',undefined,4,[{offset:0,length:repeated.length}]).offset,9,'exact match fast-path wins when unique');
 const ambig='“hi” and “hi”';
 assert.equal(locateMemoryQuote(ambig,'"hi"',undefined,4,[{offset:0,length:ambig.length}]).code,'quote_ambiguous','multiple canonical matches stay ambiguous');
 const mixed='outside "hi" | inside “hi”';
 const authStart=mixed.indexOf('inside');
 const mixedMatch=locateMemoryQuote(mixed,'"hi"',undefined,4,[{offset:authStart,length:mixed.length-authStart}]);
 assert.ok(!('code' in mixedMatch),'unauthorized exact quote must not block a unique authorized canonical match');
 assert.equal(mixedMatch.quote,'“hi”');
 assert.equal(mixedMatch.offset,mixed.indexOf('“hi”'));
});

test('memory extraction uses coding_scope with candidateIndex for unresolved project identity and supports offsets > 100000',async ()=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-memory-cleanup-'));
 const store=await openTestStore(dir);
 try{
  const id=randomUUID();
  const tailQuote='Exact late quote beyond 100k boundary.';
  const ocrText='x'.repeat(100_500)+tailQuote;
  const record:CaptureRecord={
   id,deviceId:'dev',appName:'Code',windowTitle:'Session',source:'note',
   capturedAt:'2026-10-01T10:00:00Z',receivedAt:'2026-10-01T10:00:00Z',ocrText,
   provenance:{sourceId:'coding-src',externalId:'sess-1',revision:'1',document:{
    contentRole:'transcript',timeBasis:'recorded',recordedAt:'2026-10-01T10:00:00Z',
    coding:{provider:'codex',sessionId:'sess-1',projectKey:'a'.repeat(64),projectIdentity:'session_only'},
   }},
  };
  const memories=new MemoryStore(store,async ids=>ids.includes(id)?[record]:[],async candidate=>candidate===id);
  const makeResult=(scope:'project'|'session',offset?:number):QueryResult=>({
   runId:'gen-run',trace:[],citations:[{id,capturedAt:record.capturedAt,appName:'Code',excerpt:tailQuote}],
   answer:JSON.stringify({memories:[{
    domain:'coding',title:'Late quote lesson',statement:`Verified lesson [${id}]`,uncertainty:'Session-only',
    admission:{layer:'memory',reason:'Reusable pitfall',scope:'One coding session',attribution:'observed'},
    coding:{kind:'pitfall',scope,applicability:'One coding session',validation:'observed'},
    evidenceIds:[id],evidence:[{id,quote:tailQuote,...(offset!==undefined?{offset}:{})}],
   }]}),
  });
  await assert.rejects(
   async ()=>await memories.extract(makeResult('project'),'gen-model',{validateOnly:true,evidenceRanges:[{id,offset:100_400,length:ocrText.length-100_400}]}),
   error=>error instanceof MemoryOutputValidationError&&error.code==='coding_scope'&&error.details.candidateIndex===0,
   'unresolved project scope must report coding_scope with candidateIndex',
  );
  const saved=await memories.extract(makeResult('session',100_500),'gen-model',{validateOnly:true,evidenceRanges:[{id,offset:100_400,length:ocrText.length-100_400}]});
  assert.equal(saved.runId,'gen-run');
 }finally{await store.close();rmSync(dir,{recursive:true,force:true});}
});

test('validateConversationClaims uses unambiguous codingMessages recordedAt, canonicalizes omitted fraction, and includes claim paths',()=>{
 const id=randomUUID();
 const body='Keep the monorepo layout unchanged.';
 const text='## user\n'+body+'\n## assistant\nAcknowledged.';
 const bodyStart=text.indexOf(body);
 const exactTime='2026-10-05T10:15:30.482Z';
 const record:CaptureRecord={
  id,deviceId:'dev',appName:'Code',windowTitle:'Session',source:'note',
  capturedAt:'2026-10-05T12:00:00Z',receivedAt:'2026-10-05T12:00:00Z',ocrText:text,
  provenance:{sourceId:'coding-src',externalId:'sess-2',revision:'1',document:{
   contentRole:'transcript',timeBasis:'recorded',
   coding:{provider:'codex',sessionId:'sess-2',projectKey:'b'.repeat(64)},
   codingMessages:[{start:0,end:bodyStart+body.length,speaker:'user',recordedAt:exactTime}],
  }},
 };
 const claim={
  statement:'Keep monorepo layout.',actor:'user' as const,status:'decision' as const,basis:'direct_expression' as const,
  sourceTime:'2026-10-05T10:15:30Z',uncertainty:'',evidence:[{id,offset:bodyStart,quote:body}],
 };
 validateConversationClaims({events:[claim],workRecords:[]},[record]);
 assert.equal(claim.sourceTime,exactTime,'omitted fractional seconds should canonicalize to exact host recordedAt');

 const wrongFraction={...claim,sourceTime:'2026-10-05T10:15:30.100Z'};
 assert.throws(()=>validateConversationClaims({events:[wrongFraction],workRecords:[]},[record]),/unsupported sourceTime/);

 const explicitZeroFraction={...claim,sourceTime:'2026-10-05T10:15:30.000Z'};
 assert.throws(()=>validateConversationClaims({events:[explicitZeroFraction],workRecords:[]},[record]),/unsupported sourceTime/,'explicit .000 fraction must not match .482');

 const badAssistant={
  statement:'Tests passed.',actor:'assistant' as const,status:'confirmed_outcome' as const,basis:'assistant_reported' as const,
  sourceTime:null,uncertainty:'',evidence:[{id,offset:bodyStart,quote:body}],
 };
 assert.throws(
  ()=>validateConversationClaims({events:[],workRecords:[{title:'Work',requirements:[],constraints:[],decisions:[],results:[badAssistant],validation:[],openItems:[],artifactRefs:[]}]},[record]),
  /workRecords\[0\]\.results\[0\]/,
 );
});

test('parseTopicClassification normalizes slugs, accepts parentId:null and parent grouping nodes, and rejects empty leaves or slug collisions',()=>{
 const m1=randomUUID(),m2=randomUUID();
 const parsed=parseTopicClassification({
  trees:[{
   id:'Work_Areas',label:'Work',
   nodes:[
    {id:'Root_Group',label:'Root',parentId:null,memoryIds:[]},
    {id:'Sub_Topic',label:'Sub',parentId:'Root_Group',memoryIds:[m1,m2]},
   ],
  }],
 },[m1,m2]);
 assert.equal(parsed.trees[0].id,'work-areas');
 assert.equal(parsed.trees[0].nodes[0].id,'root-group');
 assert.equal(parsed.trees[0].nodes[0].parentId,undefined);
 assert.equal(parsed.trees[0].nodes[1].parentId,'root-group');

 assert.throws(()=>parseTopicClassification({
  trees:[{id:'dup',label:'Dup',nodes:[{id:'My_Node',label:'A',memoryIds:[m1]},{id:'my-node',label:'B',memoryIds:[m2]}]}],
 },[m1,m2]),/Duplicate model topic node/);

 assert.throws(()=>parseTopicClassification({
  trees:[{id:'empty',label:'Empty',nodes:[{id:'leaf',label:'Leaf',memoryIds:[]}]}],
 },[m1]),/Empty topic node/);
});

test('turnGroupingPrompt evaluates locale lazily and model-prompts.json fixes es/ru reasons and omits start/end from fileTermReview examples',()=>{
 const zh=requestLocale.run('zh-CN',()=>turnGroupingPrompt());
 const en=requestLocale.run('en',()=>turnGroupingPrompt());
 assert.notEqual(zh,en);
 assert.match(en,/Group only these uncorrected records/);
 assert.match(zh,/只对本次未校正记录/);

 const prompts=JSON.parse(readFileSync(new URL('../src/model-prompts.json',import.meta.url),'utf8'));
 assert.match(prompts.fileCalendarReview.es,/en español/);
 assert.doesNotMatch(prompts.fileCalendarReview.es,/en inglés/);
 assert.match(prompts.fileCalendarReview.ru,/на русском/);
 assert.doesNotMatch(prompts.fileCalendarReview.ru,/на английском/);
 assert.match(prompts.fileTermReview.es,/en español/);
 assert.match(prompts.fileTermReview.ru,/на русском/);
 for(const [locale,text] of Object.entries<string>(prompts.fileTermReview)){
  assert.doesNotMatch(text,/"start":0,"end":3/,`fileTermReview.${locale} should omit default start/end in example`);
 }
});

test('file reviews pass responseMode:other and validateOutput for repair and re-anchor unique term offsets',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-file-reviews-cleanup-'));
 const store=await openTestStore(dir);
 const sources=new SourceStore(store);
 await sources.register({id:'rec-src',name:'Rec',kind:'custom',deviceId:'rec-dev',platform:'import'});
 const files=new FileStore(store,sources);
 let seenResponseMode:string|undefined;
 let seenValidateOutput:boolean=false;
 const processing={
  analyze:async(_id:string,records:CaptureRecord[],_prompt:string,options?:{validateOutput?:(candidate:any)=>any;responseMode?:string})=>{
   seenResponseMode=options?.responseMode;
   seenValidateOutput=typeof options?.validateOutput==='function';
   const chunkId=records[0].id;
   // Invalid suggestion fails validateOutput, valid suggestion with shifted start passes via unique re-anchor.
   const badIssue=await options?.validateOutput?.({answer:JSON.stringify({suggestions:[{chunkId,original:'missing',replacement:'x',reason:'r'}]}),citations:[{id:chunkId,capturedAt:'',appName:'',excerpt:''}],trace:[],runId:'r1'});
   assert.equal(badIssue?.code,'file_terms_review_invalid');
   const goodAnswer=JSON.stringify({suggestions:[{chunkId,start:0,end:4,original:'Mote',replacement:'MOTE',reason:'term'}]});
   const goodIssue=await options?.validateOutput?.({answer:goodAnswer,citations:[{id:chunkId,capturedAt:'',appName:'',excerpt:''}],trace:[],runId:'r2'});
   assert.equal(goodIssue,undefined);
   return {answer:goodAnswer,citations:[{id:chunkId}]};
  },
 } as unknown as FileProcessing;
 try{
  const ack=await files.transcriptRevision('rec-src',{externalId:'r1',kind:'file',title:'Rec',observedAt:'2026-10-01T10:00:00Z',document:{contentRole:'transcript',recordedAt:'2026-10-01T10:00:00Z',timeBasis:'recorded'}},'Hello Mote world',{durationMs:1000,coverage:'full',engine:'gen',segments:[{startMs:0,endMs:1000,text:'Hello Mote world',speaker:'S1'}]},()=>{});
  const reviews=new FileReviews(files,processing);
  const proposal=await reviews.propose(ack.id,{kind:'terms'});
  assert.equal(seenResponseMode,'other');
  assert.equal(seenValidateOutput,true);
  assert.equal(proposal.suggestions.length,1);
  assert.equal(proposal.suggestions[0].start,6);
  assert.equal(proposal.suggestions[0].end,10);
 }finally{await store.close();rmSync(dir,{recursive:true,force:true});}
});

test('assistant follow-up handles mixed coding + recording prompt safely and tolerates marking a card read during in-flight analysis',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-followup-cleanup-'));
 const config:ConfigurationPlatformOptions={path:join(dir,'mote.yaml'),privateCredential:{token:'generated-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:dir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'gen',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'}}};
 let capturedQuestion='';
 let seenOverlongProgressRejection:string|undefined;
 let releaseBatch!:()=>void;
 const batchStarted=new Promise<void>(resolve=>{releaseBatch=resolve;});
 let allowFinish!:()=>void;
 const gate=new Promise<void>(resolve=>{allowFinish=resolve;});
 const node=await buildApp(config,{backgroundWorker:false,agent:{configured:true,query:async input=>{
  capturedQuestion=input.question;
  const overlongSummary='Drafted the initial documentation outline and shared a rough checklist with the team for feedback over email '.padEnd(118,' ')+'— unverified, not completed.';
  assert.ok(overlongSummary.length>120);
  const badProgress=await input.validateOutput?.({
   answer:JSON.stringify({reason:'ok',cards:[],commitments:[],activities:[],recordingItems:[{
    action:'new',kind:'plan',matterId:null,title:'Review docs',body:'Body',
    evidence:{evidenceIndex:0,quote:'Plan to review Mote docs.'},
    progress:{summary:overlongSummary,evidence:{evidenceIndex:0,quote:'Plan to review Mote docs.'}},
   }]}),
   citations:[],trace:[],runId:'r-overlong',
  });
  seenOverlongProgressRejection=badProgress?.code;
  releaseBatch();
  await gate;
  return {answer:JSON.stringify({reason:'ok',cards:[],commitments:[],activities:[],recordingItems:[]}),citations:[],trace:[],runId:randomUUID(),evidenceDependencies:input.contextEvidenceDependencies};
 },close:async()=>{}}});
 t.after(async()=>{allowFinish();await node.app.close();rmSync(dir,{recursive:true,force:true});});
 await node.app.ready();
 await node.sources.register({id:'rec-src',name:'Rec',kind:'feishu.recordings',deviceId:'rec-dev',platform:'import',retention:'archive'});
 await node.sources.register({id:'code-src',name:'Code',kind:'coding-agent',deviceId:'code-dev',platform:'macos',retention:'archive'});
 await node.sourcePipelines.configure('code-src',{settleSeconds:0});
 const recAck=await node.files.transcriptRevision('rec-src',{externalId:'r-mix',kind:'file',title:'Rec',observedAt:'2026-10-05T10:00:00Z',document:{contentRole:'transcript',recordedAt:'2026-10-05T10:00:00Z',timeBasis:'recorded'}},'Plan to review Mote docs.',{durationMs:1000,coverage:'full',engine:'gen',segments:[{startMs:0,endMs:1000,text:'Plan to review Mote docs.',speaker:'Owner'}]},()=>{});
 const sessionId=randomUUID();
 await node.sources.upsert('code-src',{externalId:sessionId+':1',revision:'1',observedAt:'2026-10-05T10:05:00Z',kind:'message',layer:'original',text:'Fix prompt overflow bug.',title:'',document:{contentRole:'transcript',timeBasis:'recorded',recordedAt:'2026-10-05T10:05:00Z',coding:{version:1,provider:'codex',sessionId,turnId:randomUUID(),eventId:sessionId+':1',role:'user',attribution:'human',order:{entry:1,event:0},part:0,parts:1,projectKey:'c'.repeat(64)}}});
 await node.materialOrganizer.tick(100);
 await node.sourcePipelines.tick();
 const recMat=(await node.materials.list({sourceId:'rec-src',limit:10})).items[0]!;
 const codeMat=(await node.materials.list({sourceId:'code-src',limit:10})).items[0]!;
 assert.equal(codeMat.kind,'mote.coding-session');
 // Seed an existing open card that the user will mark as read while the follow-up runs.
 const cardId=randomUUID();
 const existingCard=await node.featureServices.assistantCards.publish({
  id:cardId,kind:'activity',matterId:null,version:'seed:1',state:'open',title:'Existing',body:'Body',
  evidence:[{id:recAck.id,offset:0,quote:'Plan to review Mote docs.'}],
  activity:{kind:'milestone',at:'2026-10-05T10:00:00Z'},
  evidenceDependencies:{version:1,complete:true,ids:[recAck.id]},
 },undefined,{kind:'all'},()=>{});
 const profile=node.modelSettings.select('chat');
 const task=await node.featureServices.assistantFollowup.start(
  {operationId:'mix-op',requestId:randomUUID(),scope:{kind:'all'},materialRefs:[recMat.ref,codeMat.ref],mode:{kind:'change'}},
  {identities:[],connections:[agentModelConnection({kind:'profile',id:profile.id},profile.settings)]},
 );
 await batchStarted;
 assert.ok(capturedQuestion.length<=8000,`mixed coding + recording question (${capturedQuestion.length}) must stay well under legacy 8000 cap`);
 assert.match(capturedQuestion,/changes\.title is required/);
 assert.match(capturedQuestion,/For Coding transcripts/);
 assert.match(capturedQuestion,/Return recordingItems/);
 assert.match(capturedQuestion,/Return activities:/);
 // Marking the existing card read is local UI state: it must not bump card revision or abort the in-flight batch.
 const readCard=await node.featureServices.assistantCards.feedback(cardId,{expectedRevision:existingCard.revision,action:'read'},{kind:'all'});
 assert.equal(readCard.revision,existingCard.revision);
 assert.ok(readCard.readAt);
 allowFinish();
 const batchId=(await node.featureServices.assistantFollowup.progress(task.id)).batch!.task.id;
 for(let i=0;i<100;i++){
  if((await node.batchProcessing.progress(batchId)).items[0]?.state==='succeeded')break;
  await new Promise(r=>setTimeout(r,20));
 }
 const finished=await node.featureServices.assistantFollowup.finish(task.id);
 assert.equal(finished.reason,'ok');
 assert.equal(seenOverlongProgressRejection,'assistant_output_schema','overlong progress summary with trailing uncertainty must fail for repair rather than silently truncating');
});

test('localImageUnderstanding forwards requestLocale language to the local VLM worker',async t=>{
 const receivedLanguages:unknown[]=[];
 const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j6akAAAAASUVORK5CYII=','base64');
 const hash=sha256(png);
 const viewId=sha256(JSON.stringify([hash,'encoded-raster-pixels-v1',null,'original-bytes@1']));
 const workerToken='generated-local-image-lang-token-32chars';
 const revision=mediaModelIdentities('local-image').image!.revision;
 const server=createServer(async(req,res)=>{
  const chunks:Buffer[]=[];
  for await(const chunk of req)chunks.push(Buffer.from(chunk));
  const payload=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  receivedLanguages.push(payload.language);
  res.setHeader('Content-Type','application/json');
  res.setHeader('X-Mote-Execution','local');
  res.end(JSON.stringify({
   version:LOCAL_IMAGE_PROTOCOL.version,operationId:payload.operationId,captureId:payload.captureId,
   originalSha256:hash,imageViewId:viewId,status:'ok',execution:'local',
   result:{text:'Generated English observation.',regions:[]},
   model:{id:LOCAL_IMAGE_MODEL.id,quantization:LOCAL_IMAGE_MODEL.quantization,revision,engine:'mlx',engineVersion:'test',promptVersion:LOCAL_IMAGE_PROMPT_VERSION},
   elapsedMs:5,
  }));
 });
 server.listen(0,'127.0.0.1');
 await once(server,'listening');
 t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
 const port=(server.address() as AddressInfo).port;
 const localPort={run:async<T>(fn:(signal:AbortSignal)=>Promise<T>)=>fn(new AbortController().signal)};
 const understanding=localImageUnderstanding({
  selection:()=>localPort,
  media:{localImageEndpoint:`http://127.0.0.1:${port}${LOCAL_IMAGE_PROTOCOL.path}`,workerToken},
  usage:{start:()=>({update(){},finish(){},discard(){}}) as any},
  configured:{selection(){throw Error('unexpected cloud');},async run(){throw Error('unexpected cloud');}},
  timeoutMs:()=>5000,
 });
 const captureId=randomUUID();
 const output=await requestLocale.run('en',()=>understanding.run({
  operationId:'img-lang-op',
  record:{id:captureId,deviceId:'dev',appName:'App',windowTitle:'Img',source:'screen',capturedAt:'2026-10-05T10:00:00Z',receivedAt:'2026-10-05T10:00:00Z',ocrText:''},
  original:{hash,mimeType:'image/png',sizeBytes:png.length},
  signal:new AbortController().signal,
  readImage:async()=>({mimeType:'image/png',data:png.toString('base64'),imageView:{
   original:{sha256:hash,width:1,height:1,mimeType:'image/png',orientation:1,pages:1},
   coordinateSpace:'encoded-raster-pixels-v1',region:null,transform:'original-bytes@1',viewId,
   output:{sha256:hash,width:1,height:1,mimeType:'image/png',sizeBytes:png.length},
  }}),
 }));
 assert.deepEqual(receivedLanguages,['en']);
 assert.equal(output.text,'Generated English observation.');
});

test('memory quotes require whole Unicode scalars for explicit, unique and canonical matches',()=>{
 const text='😀“🌱”😀',ranges=[{offset:0,length:text.length}];
 const locate=(quote:string,offset?:number,allowed=ranges)=>locateMemoryQuote(text,quote,offset,quote.length,allowed);
 const rejected=(match:ReturnType<typeof locate>,code:string)=>{
  assert.ok('code' in match);assert.equal(match.code,code);
 };
 for(const start of [0,1,3,4]){
  const half=text[start];
  rejected(locate(half,start),'quote_range');
  rejected(locate(half),'quote_range');
 }
 assert.deepEqual(locate('🌱'),{offset:3,length:2,quote:'🌱'});
 assert.deepEqual(locate('😀',6),{offset:6,length:2,quote:'😀'});
 assert.deepEqual(locate('"🌱"'),{offset:2,length:4,quote:'“🌱”'});
 assert.deepEqual(locate('"🌱"',2),{offset:2,length:4,quote:'“🌱”'});
 rejected(locate('😀'),'quote_ambiguous');
 for(const offset of [3,undefined])rejected(locate('🌱',offset,[{offset:3,length:1}]),'quote_range');
});
