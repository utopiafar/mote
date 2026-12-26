import {openTestStore} from './helpers/pg-test-harness.js';
import {testScope} from './fixtures/plugin-scope.js';
import {randomUUID} from 'node:crypto';
import {authorizeFixtureModels} from './fixtures/model-authorization.js';
import {fixtureFilePolicy} from './fixtures/file-policy.js';
import {readAgentCredential} from './login-fixture.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {type Plugin} from '@deepseek-ai/cordis';
import {type FilePolicy,type FileRevision} from '@mote/shared';
import {EvidenceStore as Store,sha256} from '../src/evidence-store.js';
import {removeContentFile} from '../src/private-storage.js';
import {SourceStore} from '../src/sources.js';
import {FileStore} from '../src/files.js';
import {fileJobId} from '../src/unified-storage.js';
import {FileProcessing} from '../src/file-processing.js';
import {FileProcessorRuntime,type ProcessorInput} from '../src/file-processors.js';
import {createDefaultFilePolicy,parseFilePolicy} from '../src/file-policy.js';
import {TURN_GROUP_PROMPT} from '../src/file-dialogue.js';
import {installFileRecipes} from '../src/file-recipes.js';
import {buildApp} from '../src/app.js';
import {} from '../src/config.js';

function fixtureConfig(directory:string){return {path:join(directory,'mote.yaml'),initialDocument:{version:1,revision:0,storage:{dataDir:directory}}};}
async function fixture(t:any){
 const dir=mkdtempSync(join(tmpdir(),'mote-policy-')),store=await openTestStore(dir),sources=new SourceStore(store),files=new FileStore(store,sources),calls:ProcessorInput[]=[];
 for(const id of ['phone','nas'])await sources.register({id,name:id,kind:'local-files',deviceId:id,platform:'android',retention:'archive'});
 const plugin:Plugin={name:'policy-fixture',inject:['moteFileProcessors'],apply(ctx){ctx.effect(()=>ctx.moteFileProcessors.register({id:'fixture.audio',name:'Parameterized ASR',version:'1',stage:'extract',mediaTypes:['audio/'],serviceKind:'asr',parameters:[{key:'speakerCount',label:'人数',type:'number',min:1,max:16,integer:true,default:2}],async process(input){calls.push(input);return {durationMs:1000,segments:[{startMs:0,endMs:1000,text:`Generated speakers ${input.parameters?.speakerCount}`} ]};}}));ctx.effect(()=>ctx.moteFileProcessors.register({id:'fixture.diarize',name:'Generated speakers',version:'1',stage:'diarize',mediaTypes:['audio/'],localOnly:true,async process(input){return {durationMs:1000,engine:'fixture',expectedSpeakers:input.settings.speakerCount,observedSpeakers:2,overlapDetection:'unknown',segments:[{startMs:0,endMs:1000,speaker:'SPEAKER_0'}],samples:[],warnings:[]};}}));}};
 const aliasPlugin:Plugin={name:'replacement-dialogue',inject:['moteFileProcessors'],apply(ctx){
  const native=ctx.moteFileProcessors.get('audio.local-dialogue');
  ctx.effect(()=>ctx.moteFileProcessors.register({...native,id:'fixture.dialogue',name:'Replacement dialogue',output:undefined,recipe:undefined,process:input=>provider.transcribe({body:input.readOriginal(),sizeBytes:input.file.sizeBytes,mimeType:input.file.mimeType,settings:input.settings,localOnly:true,maxAudioMs:input.maxAudioMs,signal:input.signal,request:input.request,authorizeModel:input.authorizeModel})}));
 }};
 const analyses:any[]=[];let waitAnalysis:(()=>Promise<void>)|undefined;const provider={transcribe:async(input:any)=>{calls.push(input);return {durationMs:1000,segments:[{startMs:0,endMs:1000,text:'Synthetic offline dialogue'}]};}};
 const options={plugins:[plugin,aliasPlugin],analyze:async(records:any[],prompt:string,settings:any)=>{analyses.push({settings,prompt});if(waitAnalysis)await waitAnalysis();return {answer:prompt===TURN_GROUP_PROMPT?JSON.stringify({groups:[[0]]}):'Synthetic summary',citations:[{id:records[0].id}]};}};
 let processing=new FileProcessing(testScope(t),files,provider,undefined,options);await processing.runtime.ready;
 const initial=processing.view();for(const profile of initial.policy.profiles)if(profile.processorId==='audio.local-dialogue')profile.processorId='fixture.dialogue';await processing.update({revision:initial.revision,settings:initial.settings,policy:initial.policy});
 const save=async (policy:any=processing.view().policy,settings:any={})=>await processing.update({revision:processing.view().revision,settings:{...processing.view().settings,enabled:true,...settings},policy});
 async function upload(name:string,mime='audio/wav',sourceId='phone',layer:'original'|'reference'='original',revision='1',previousRevision:string|null=null,processingProfileId?:string){const bytes=Buffer.from('Generated fixture '+name),manifest:FileRevision={sourceId,previousRevision,processingProfileId,item:{externalId:name,revision,observedAt:new Date().toISOString(),title:name,kind:'file',layer,text:'',mimeType:mime,deleted:false},relativePath:name,sizeBytes:bytes.length,...(layer==='original'?{sha256:sha256(bytes)}:{})};if(layer==='reference')return (await files.revision(manifest,()=>{})).id;const session=await files.begin(manifest,()=>{});await files.part(session.uploadId,0,bytes,()=>{});return (await files.commit(session.uploadId,()=>{})).id;}
 t.after(async()=>{await processing.close();await store.close();rmSync(dir,{force:true,recursive:true});});
 return {dir,store,files,calls,analyses,save,upload,holdAnalysis(wait:()=>Promise<void>){waitAnalysis=wait;},get processing(){return processing;},async restart(){const configuration=processing.configurationSnapshot();await processing.close();processing=new FileProcessing(testScope(t),files,provider,undefined,{...options,configuration});await processing.runtime.ready;}};
}
function customPolicy(f:Awaited<ReturnType<typeof fixture>>):FilePolicy{
 const policy=f.processing.view().policy as FilePolicy;
 policy.profiles.push({id:'two',name:'Two speakers',processorId:'fixture.audio',serviceId:'asr-local',parameters:{speakerCount:2},diarizationProcessor:'audio.diarize',summarize:false},{id:'four',name:'Four speakers',processorId:'fixture.audio',serviceId:'asr-local',parameters:{speakerCount:4},diarizationProcessor:'audio.diarize',summarize:false});
 policy.rules.find(r=>r.type==='audio/*')!.profileId='two';policy.rules.push({sourceId:'phone',type:'audio/*',profileId:'four'});return policy;
}

test('current local policy accepts CAM++ count ranges and the cleanup switch while rejecting newly selected retired speaker processors',async(t)=>{
 const runtime=new FileProcessorRuntime(undefined,undefined,undefined,undefined,testScope(t));await runtime.ready;try{
  const policy=createDefaultFilePolicy(runtime.registry,'http://127.0.0.1:9009/transcribe'),profile=policy.profiles.find(p=>p.processorId==='audio.local-dialogue')!;
  assert.equal(profile.parameters.deduplicate,true);profile.parameters={speakerCount:null,speakerMin:2,speakerMax:4,deduplicate:false,semanticTurns:false};
  const parsed=parseFilePolicy(policy,policy,runtime.registry);assert.deepEqual(parsed.profiles.find(p=>p.id===profile.id)!.parameters,profile.parameters);
  const retired=structuredClone(policy);retired.profiles.find(p=>p.id===profile.id)!.diarizationProcessor='audio.diarize-wespeaker';assert.throws(()=>parseFilePolicy(retired,policy,runtime.registry),{statusCode:400});
  const invalid=structuredClone(policy);invalid.profiles.find(p=>p.id===profile.id)!.parameters.speakerCount=3;assert.throws(()=>parseFilePolicy(invalid,policy,runtime.registry));
 }finally{await runtime.close();}
});

test('explicit policy preserves private domain snapshots and rejects flat settings writes',async t=>{
 const f=await fixture(t),v=f.processing.view();await f.processing.update({revision:v.revision,settings:{...v.settings,enabled:true,imageEndpoint:'http://127.0.0.1:9912/image',apiKey:'generated-cloud-secret',localWorkerApiKey:'generated-worker-secret',sourceProfiles:{phone:'audio.local-dialogue'},speakerCount:4},policy:fixtureFilePolicy({...v.settings,enabled:true,imageEndpoint:'http://127.0.0.1:9912/image',apiKey:'generated-cloud-secret',localWorkerApiKey:'generated-worker-secret',sourceProfiles:{phone:'audio.local-dialogue'},speakerCount:4},f.processing.runtime.registry)});
 const migrated=f.processing.view();assert.equal(migrated.policyConfigured,true);assert.equal(migrated.policy.rules.find(r=>r.sourceId==='phone')?.type,'audio/*');assert.ok(!JSON.stringify(migrated).includes('generated-'));
 await f.save();await f.restart();assert.equal(f.processing.view().policyConfigured,true);assert.equal(f.processing.match({sourceId:'phone',mimeType:'audio/wav'}).profile.parameters.speakerCount,4);
 assert.equal(existsSync(join(f.dir,'file-processing.json')),false);
 const persisted=f.processing.configurationSnapshot();assert.equal(persisted.policy.services.find((s:any)=>s.id==='image-api').apiKey,'generated-cloud-secret');
 const current=f.processing.view();await assert.rejects(async ()=>await f.processing.update({revision:current.revision,settings:{...current.settings,speakerCount:8}}));
 await f.processing.update({revision:current.revision,settings:{...current.settings,maxAudioMinutes:300},policy:fixtureFilePolicy({...current.settings,maxAudioMinutes:300},f.processing.runtime.registry)});assert.equal(f.processing.view().settings.maxAudioMinutes,300);
});

test('mixed-source routing respects exact MIME, source overrides, global families and archive fallback',async t=>{
 const f=await fixture(t),policy=customPolicy(f);policy.rules.push({sourceId:'phone',type:'audio/mpeg',profileId:'two'},{type:'audio/flac',profileId:'four'});await f.save(policy);
 for(const [sourceId,mimeType,expected] of [['phone','audio/wav','four'],['phone','audio/mpeg','two'],['nas','audio/wav','two'],['nas','audio/flac','four'],['phone','text/plain','profile.text.utf8'],['phone','application/pdf','profile.document.generic'],['phone','application/zip','archive']])assert.equal(f.processing.match({sourceId,mimeType}).profile.id,expected);
 const audio=await f.upload('phone.wav'),text=await f.upload('notes.txt','text/plain'),pdf=await f.upload('scan.pdf','application/pdf');await f.processing.tick();await f.processing.tick();
 assert.equal((await f.files.detail(audio)).job.state,'succeeded');assert.equal((await f.files.detail(text)).job.state,'succeeded');const malformed=await f.files.detail(pdf);assert.equal(malformed.job.state,'failed','Malformed PDF is attempted by the deterministic document decoder and fails extraction');assert.equal(malformed.job.error,'step_failed');assert.equal((await f.files.fileView(pdf)).coverage.extraction.status,'failed');assert.equal(malformed.item.mimeType,'application/pdf');assert.equal(malformed.hasOriginal,true);assert.equal(f.calls.length,1);
});

test('shared services keep profile parameters and keys isolated through actual Cordis execution',async t=>{
 const f=await fixture(t),policy=customPolicy(f);policy.services.find(s=>s.id==='asr-local')!.apiKey='generated-shared-key';policy.services.find(s=>s.id==='asr-api')!.apiKey='generated-unrelated-key';await f.save(policy);
 const phone=await f.upload('four.wav'),nas=await f.upload('two.wav','audio/wav','nas');await f.processing.tick();
 assert.deepEqual(f.calls.map(c=>c.parameters?.speakerCount),[4,2]);assert.deepEqual(f.calls.map(c=>c.settings.speakerCount),[4,2]);assert.ok(f.calls.every(c=>c.settings.apiKey==='generated-shared-key'));assert.ok(!JSON.stringify(f.calls).includes('generated-unrelated-key'));
 assert.equal((await f.processing.explain(phone)).applied?.profile.id,'four');assert.equal((await f.processing.explain(nas)).applied?.profile.id,'two');assert.ok(!JSON.stringify(await f.processing.explain(phone)).includes('generated-shared-key'));
});

test('policy save rejects incompatible MIME, unknown parameters, bad values, dangling references and duplicate rules',async t=>{
 const f=await fixture(t);await f.save(customPolicy(f));
 const attempts=[(p:any)=>p.rules.push({type:'image/png',profileId:'four'}),(p:any)=>p.profiles.find((v:any)=>v.id==='four').parameters.speakerCount=0,(p:any)=>p.profiles.find((v:any)=>v.id==='four').parameters.secret='bad',(p:any)=>p.rules.push({...p.rules[0]}),(p:any)=>p.services.splice(p.services.findIndex((s:any)=>s.id==='asr-local'),1),(p:any)=>p.profiles.find((v:any)=>v.id==='four').processorId='missing.plugin'];
 for(const change of attempts){const p=structuredClone(f.processing.view().policy);change(p);await assert.rejects(async ()=>await f.save(p));}
 assert.equal(f.processing.match({sourceId:'phone',mimeType:'audio/wav'}).profile.id,'four');
});

test('service credentials are never transferred to changed destinations; local profiles reject cloud bindings',async t=>{
 const f=await fixture(t),policy=customPolicy(f);policy.services.find(s=>s.id==='asr-local')!.apiKey='generated-key';await f.save(policy);
 const altered=f.processing.view().policy;altered.services.find(s=>s.id==='asr-local')!.endpoint='http://127.0.0.1:9999/transcribe';await assert.rejects(async ()=>await f.save(altered),{statusCode:409});(altered.services.find(s=>s.id==='asr-local') as any).apiKey=null;await f.save(altered);
 const local=f.processing.view().policy;local.services.push({id:'cloud',name:'Cloud',kind:'asr',endpoint:'https://example.test/transcribe',model:'',execution:'remote',apiKeyConfigured:false});local.profiles.find(p=>p.processorId==='fixture.dialogue')!.serviceId='cloud';await assert.rejects(async ()=>await f.save(local),{statusCode:400});
});

test('completed results retain their policy until previewed reprocessing, and stale previews cannot execute',async t=>{
 const f=await fixture(t);await f.save(customPolicy(f));const id=await f.upload('sample.wav');await f.processing.tick();const original=(await f.files.chunks(id))[0].id,revision=(await f.processing.explain(id)).applied!.revision;
 const policy=f.processing.view().policy;policy.profiles.find(p=>p.id==='four')!.parameters.speakerCount=3;await f.save(policy);await f.processing.tick();assert.equal(f.calls.length,1);assert.equal((await f.files.chunks(id))[0].id,original);assert.equal((await f.processing.explain(id)).applied!.revision,revision);assert.equal((await f.processing.explain(id)).current.profile.parameters.speakerCount,3);
 const stale=await f.processing.preview({revision:f.processing.view().revision,scope:{kind:'all'}});await f.save(undefined,{maxAudioMinutes:f.processing.view().settings.maxAudioMinutes+1});await assert.rejects(async ()=>await f.processing.reprocess({token:stale.token}),{statusCode:409});
 const preview=await f.processing.preview({revision:f.processing.view().revision,scope:{kind:'selection',sourceIds:['phone']},type:'audio/*'});assert.equal(preview.count,1);assert.equal((await f.processing.reprocess({token:preview.token})).queued,1);assert.equal((await f.processing.reprocess({token:preview.token})).queued,1);await f.processing.tick();assert.equal(f.calls.length,2);assert.equal(f.calls[1].parameters?.speakerCount,3);assert.notEqual((await f.files.chunks(id))[0].id,original);
});

test('batch preview excludes Shadow, archive-only, superseded and active files and rejects changed file states',async t=>{
 const f=await fixture(t),policy=customPolicy(f);policy.rules.find(r=>r.type==='application/pdf')!.profileId='archive';await f.save(policy);await f.upload('ref.wav','audio/wav','phone','reference');await f.upload('archive.pdf','application/pdf');const old=await f.upload('version.wav');const current=await f.upload('version.wav','audio/wav','phone','original','2','1');const running=await f.upload('running.wav');await f.store.db.run("UPDATE pipeline_work_queue SET revision='running' WHERE id=$1 AND kind='file_job'", [fileJobId(running)]);
 const p=await f.processing.preview({revision:f.processing.view().revision,scope:{kind:'all'}});assert.deepEqual(p.items.map(x=>x.id),[current]);assert.equal(p.skipped,2);assert.ok(!p.items.some(x=>x.id===old));
 await f.processing.retry(current);await f.store.db.run("UPDATE pipeline_work_queue SET metadata_json=jsonb_set(metadata_json,'{attempts}',to_jsonb(1)) WHERE id=$1 AND kind='file_job'", [fileJobId(current)]);await assert.rejects(async ()=>await f.processing.reprocess({token:p.token}),{statusCode:409});
});

test('maintenance refuses a selected archived file whose retained original is no longer readable',async t=>{
 const f=await fixture(t);await f.save(customPolicy(f));const id=await f.upload('missing-generated.wav');
 const hash=(await f.files.version(id)).object_hash!;removeContentFile(join(f.files.store.assets.directory,hash,'0'));
 await assert.rejects(async ()=>await f.processing.preview({revision:f.processing.view().revision,scope:{kind:'selection',evidenceIds:[id]}}),{statusCode:409});
 assert.equal(f.calls.length,0);assert.equal((await f.store.db.get("SELECT COUNT(*) n FROM task_records WHERE kind='file-reprocess'"))!.n,0);
});

test('a cancelled summary remains cancelled when previewing completed files for maintenance',async t=>{
 const f=await fixture(t),policy=customPolicy(f);policy.profiles.find(profile=>profile.id==='four')!.summarize=true;await f.save(policy);
 let entered!:()=>void,release!:()=>void;const started=new Promise<void>(resolve=>entered=resolve),gate=new Promise<void>(resolve=>release=resolve);
 t.after(()=>release());f.holdAnalysis(async()=>{entered();await gate;});
 const id=await f.upload('generated-cancelled-summary.wav'),running=f.processing.tick();await started;
 await f.processing.cancel(id);release();await running;assert.equal((await f.files.detail(id)).job.summary_state,'cancelled');
 const preview=await f.processing.preview({revision:f.processing.view().revision,scope:{kind:'selection',sourceIds:['phone']}});
 assert.equal(preview.count,0);assert.equal(preview.skipped,1);assert.equal(f.calls.length,1);assert.equal(f.analyses.length,1);
});

test('local completed files use their original model service for reviews after routing edits and restart',async t=>{
 const f=await fixture(t),p=f.processing.view().policy;const local=p.profiles.find(p=>p.processorId==='fixture.dialogue')!;local.diarizationProcessor='fixture.diarize';local.parameters.speakerCount=2;local.modelServiceId='llm';p.services.push({id:'llm',name:'Local language model',kind:'model',endpoint:'http://127.0.0.1:8800/v1',execution:'local',model:'generated-model',apiKeyConfigured:false});p.rules.find(r=>r.type==='audio/*')!.profileId=local.id;await f.save(p);
 const id=await f.upload('private.wav');await f.processing.tick();assert.equal((await f.files.detail(id)).job.state,'succeeded');assert.ok((await f.files.pendingIndex('cloud')).length>0);
 const changed=f.processing.view().policy;changed.rules.find(r=>r.type==='audio/*')!.profileId='profile.audio.http';await f.save(changed);await f.restart();await f.processing.analyze(id,await f.files.chunks(id),'generated review');assert.equal(f.analyses[0].settings.analysisModel.model,'generated-model');assert.ok((await f.files.pendingIndex('cloud')).length>0);
 const serviceChanged=f.processing.view().policy;serviceChanged.services.find(s=>s.id==='llm')!.endpoint='http://127.0.0.1:8801/v1';await f.save(serviceChanged);await assert.rejects(f.processing.analyze(id,await f.files.chunks(id),'review'),{statusCode:409});
});

test('owner file reviews deliver only the selected evidence and reject excluded or revoked inputs',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-owner-review-')),token='generated-owner-'+randomUUID(),headers={authorization:'Bearer '+token};
 const calls:string[][]=[];let beforeReturn:(()=>void)|undefined;
 const node=await buildApp({...fixtureConfig(dir),privateCredential:{token,tokenPath:'fixture'},model:'generated'},{
  backgroundWorker:false,createModelAgent:async(_settings,reader,host)=>({configured:true,async close(){},query:input=>host!.runModel!(async()=>{
   assert.equal(node.modelAuthorization.currentKind,'manual');
   assert.ok(input.evidenceIds?.length);
   const records=await reader.evidence({ids:input.evidenceIds!});
   calls.push(records.map(record=>record.id));
   assert.ok(records.some(record=>record.ocrText.includes('synthetic term')));
   beforeReturn?.();
   return {answer:JSON.stringify(records.length===1?{suggestions:[]}:{calendarId:null,confidence:'low',reason:'Uncertain',alternatives:[]}),citations:[],trace:[],runId:randomUUID()};
  },input.signal)}),
 });
 t.after(async()=>{await node.app.close();rmSync(dir,{recursive:true,force:true});});
 const sourceId='generated-file',calendarId='generated-calendar',observedAt=new Date().toISOString();
 await node.sources.register({id:sourceId,name:'Files',kind:'upload',platform:'import',deviceId:'fixture',retention:'archive'});
 await node.sources.register({id:calendarId,name:'Calendar',kind:'custom',platform:'import',deviceId:'fixture',retention:'snapshot'});
 const event=await node.sources.upsert(calendarId,{externalId:'event',revision:'1',observedAt,title:'Synthetic interview',kind:'calendar',layer:'snapshot',text:'Synthetic event',calendar:{start:observedAt,end:new Date(Date.now()+60000).toISOString(),allDay:false,timeZone:'UTC',status:'confirmed'}});
 const bytes=Buffer.from('A synthetic term'),{uploadId}=await node.files.begin({sourceId,previousRevision:null,item:{externalId:'notes',revision:'1',observedAt,title:'notes.md',kind:'file',layer:'original',text:'',mimeType:'text/markdown',deleted:false},sizeBytes:bytes.length,sha256:sha256(bytes)},()=>{});
 await node.files.part(uploadId,0,bytes,()=>{});const {id}=await node.files.commit(uploadId,()=>{});
 await authorizeFixtureModels(node);await node.processing.tick();
 const chunks=await node.files.chunks(id),url='/api/files/'+id+'/reviews';
 assert.equal(chunks.length,1);
 const propose=(kind:string)=>node.app.inject({method:'POST',url,headers,payload:{kind}});
 const terms=await propose('terms');assert.equal(terms.statusCode,200,terms.body);assert.equal(terms.json().status,'proposed');assert.deepEqual(terms.json().suggestions,[]);
 const calendar=await propose('calendar');assert.equal(calendar.statusCode,200,calendar.body);assert.equal(calendar.json().calendarId,null);
 assert.deepEqual(calls,[[chunks[0].id],[chunks[0].id,event.id,id]]);
 const exclude=async (excludedSourceIds:string[])=>await node.modelAuthorization.command({action:'exclude',revision:(await node.modelAuthorization.view()).revision,operationId:randomUUID(),excludedSourceIds});
 await exclude([calendarId]);assert.equal((await propose('calendar')).statusCode,403);
 await exclude([sourceId]);assert.equal((await propose('terms')).statusCode,403);assert.equal(calls.length,2);
 await exclude([]);beforeReturn=async ()=>{await exclude([calendarId]);};
 assert.equal((await propose('calendar')).statusCode,403);assert.equal(calls.length,3);
 assert.equal((await node.app.inject({url,headers})).json().items.length,2,'no proposal committed after revocation');
});

test('profile-specific summary uses its chosen model and no unrelated credentials',async t=>{
 const f=await fixture(t),p=customPolicy(f);p.services.push({id:'model-api',kind:'model',name:'Profile cloud model',endpoint:'https://example.test/v1',execution:'remote',model:'generated-cloud-model',apiKey:'generated-model-key'});const profile=p.profiles.find(p=>p.id==='four')!;profile.modelServiceId='model-api';profile.summarize=true;await f.save(p);
 const id=await f.upload('summary.wav');await f.processing.tick();assert.equal((await f.files.detail(id)).job.summary_state,'succeeded');assert.equal(f.analyses[0].settings.analysisModel.model,'generated-cloud-model');assert.equal(f.analyses[0].settings.analysisModel.apiKey,'generated-model-key');
});

test('owner policy routes support explicit policy and preview while query agent mutation is denied',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-policy-http-')),config={...fixtureConfig(dir),privateCredential:{token:'generated-owner-policy-token',tokenPath:'fixture'},initialDocument:{...fixtureConfig(dir).initialDocument,models:{deployment:{model:'',apiKey:'',protocol:'deepseek',reasoningEffort:'high'}},diagnostics:{level:'silent'}}};const node=await buildApp(config);t.after(async()=>{await node.app.close();rmSync(dir,{force:true,recursive:true});});
 const owner={authorization:'Bearer '+config.privateCredential.token},get=await node.app.inject({method:'GET',url:'/api/file-processing',headers:owner});assert.equal(get.statusCode,200);const body=get.json();const saved=await node.app.inject({method:'PUT',url:'/api/file-processing',headers:owner,payload:{revision:body.revision,settings:body.settings,policy:body.policy}});assert.equal(saved.statusCode,200);
 const match=await node.app.inject({method:'POST',url:'/api/file-processing/match',headers:owner,payload:{sourceId:'fixture',mimeType:'text/plain'}});assert.equal(match.statusCode,200);assert.equal(match.json().profile.processorId,'text.utf8');
 const {invitation}=node.connections.invite({serverUrl:'http://127.0.0.1:57569',label:'Generated',deviceId:'fixture'});const collector=await readAgentCredential(node.connections);
 for(const path of ['match','preview','reprocess']){const response=await node.app.inject({method:'POST',url:'/api/file-processing/'+path,headers:{authorization:'Bearer '+collector.token},payload:{}});assert.equal(response.statusCode,403);}
});

test('image and PDF Cordis extensions execute alongside audio with compatible service references',async t=>{
 const f=await fixture(t),seen:string[]=[];
 for(const [id,mime,kind] of [['fixture.image','image/jpeg','image'],['fixture.pdf','application/pdf','file']] as const)f.processing.runtime.registry.register({id,name:id,version:'1',stage:'extract',mediaTypes:[mime],serviceKind:kind,parameters:[{key:'maxPages',label:'页数',type:'number',integer:true,min:1,max:10,default:2}],async process(input){seen.push(input.file.mimeType);assert.equal(input.parameters?.maxPages,2);assert.equal(input.settings.endpoint,'http://127.0.0.1:9900/extract');return {durationMs:0,segments:[{startMs:0,endMs:0,text:'Generated extraction '+input.file.mimeType}]};}});
 const p=customPolicy(f);for(const [id,kind] of [['fixture.image','image'],['fixture.pdf','file']] as const){p.services.push({id,name:id,kind,execution:'local',endpoint:'http://127.0.0.1:9900/extract',model:''});p.profiles.push({id,name:id,processorId:id,serviceId:id,parameters:{},diarizationProcessor:'audio.diarize',summarize:false});}
 p.rules.push({sourceId:'phone',type:'image/jpeg',profileId:'fixture.image'});p.rules.find(r=>r.type==='application/pdf')!.profileId='fixture.pdf';await f.save(p);
 const image=await f.upload('photo.jpg','image/jpeg'),pdf=await f.upload('document.pdf','application/pdf'),audio=await f.upload('recording.wav');await f.processing.tick();await f.processing.tick();
 assert.deepEqual(seen,['image/jpeg','application/pdf']);for(const id of [image,pdf,audio])assert.equal((await f.files.detail(id)).job.state,'succeeded');assert.equal((await f.files.chunks(pdf))[0].fileEvidence?.startMs,undefined);
});

test('temporarily missing Cordis plugins retain configured profiles and block until restored',async t=>{
 const f=await fixture(t);await f.save(customPolicy(f));const processor=f.processing.runtime.registry.get('fixture.audio');
 // Simulate a deployment unloading its plugin without deleting user configuration.
 await f.processing.runtime.context.fiber.dispose();await f.processing.runtime.ready;
 f.processing.runtime.registry.register({...processor,id:'fixture.replacement'});
 const p=f.processing.view().policy;await assert.doesNotReject(async ()=>await f.save(p));const id=await f.upload('unavailable.wav');await f.processing.tick();assert.equal((await f.files.detail(id)).job.state,'blocked');assert.equal((await f.files.detail(id)).job.error,'processor_not_configured');
 f.processing.runtime.registry.register(processor);await f.save();await f.processing.tick();assert.equal((await f.files.detail(id)).job.error,'file_capability_unavailable');
 const restore=installFileRecipes(f.processing.runtime.recipes,f.processing.runtime.outputs);t.after(restore);
 await f.save();await f.processing.tick();assert.equal((await f.files.detail(id)).job.state,'succeeded');
});

test('changing dialogue speaker count reuses transcription while rebuilding downstream artifacts',async t=>{
 const f=await fixture(t),policy=f.processing.view().policy,profile=policy.profiles.find(p=>p.processorId==='fixture.dialogue')!;
 profile.diarizationProcessor='fixture.diarize';profile.parameters.speakerCount=2;policy.rules.find(r=>r.type==='audio/*')!.profileId=profile.id;await f.save(policy);
 const id=await f.upload('generated-cache.wav');await f.processing.tick();assert.equal((await f.files.detail(id)).job.state,'succeeded');assert.equal(f.calls.length,1);
 const oldDiarization=(await f.files.detail(id)).artifacts.find((a:any)=>a.kind==='diarization')!.id,next=f.processing.view().policy;next.profiles.find(p=>p.id===profile.id)!.parameters.speakerCount=3;await f.save(next);
 const preview=await f.processing.preview({revision:f.processing.view().revision,scope:{kind:'all'}});await f.processing.reprocess({token:preview.token});await f.processing.tick();
 assert.equal((await f.files.detail(id)).job.state,'succeeded');assert.equal(f.calls.length,1,'downstream-only settings do not spend ASR again');assert.notEqual((await f.files.detail(id)).artifacts.find((a:any)=>a.kind==='diarization')!.id,oldDiarization);
});

test('a replacement dialogue plugin composes stages and keeps derived text available through restart',async t=>{
 const f=await fixture(t),policy=f.processing.view().policy;
 policy.profiles.push({id:'replacement',name:'Replacement',processorId:'fixture.dialogue',serviceId:'asr-local',parameters:{speakerCount:2,semanticTurns:false},diarizationProcessor:'fixture.diarize',summarize:false});
 policy.rules.find(rule=>rule.type==='audio/*')!.profileId='replacement';await f.save(policy);
 const id=await f.upload('replacement.wav');await f.processing.tick();
 assert.equal((await f.files.detail(id)).job.state,'succeeded');assert.equal(f.calls.length,1);
 assert.equal((f.calls[0] as any).localOnly,true,'offline transport is explicit, independent of processor ID');
 assert.deepEqual((await f.files.detail(id)).artifacts.map((artifact:any)=>artifact.kind).sort(),['dialogue','diarization','transcript']);
 assert.ok((await f.files.pendingIndex('cloud')).length>0);
 const updated=f.processing.view().policy;updated.profiles.find(p=>p.id==='replacement')!.parameters.speakerCount=3;await f.save(updated);
 const preview=await f.processing.preview({revision:f.processing.view().revision,scope:{kind:'all'}});await f.processing.reprocess({token:preview.token});await f.processing.tick();
 assert.equal(f.calls.length,1,'declared extraction dependencies exclude downstream speaker count');
 await f.restart();assert.ok((await f.files.pendingIndex('cloud')).length>0);
 const invalid=f.processing.view().policy;invalid.services.push({id:'remote',name:'Remote',kind:'asr',execution:'remote',endpoint:'https://example.test/transcribe',model:''});invalid.profiles.find(p=>p.id==='replacement')!.serviceId='remote';
 await assert.rejects(async ()=>await f.save(invalid),{statusCode:400});
});

test('a local dialogue extension supports central-model grouping and summaries',async t=>{
 const f=await fixture(t),policy=f.processing.view().policy;
 policy.profiles.push({id:'analysis',name:'Composed analysis',processorId:'fixture.dialogue',serviceId:'asr-local',parameters:{speakerCount:2,semanticTurns:true},diarizationProcessor:'fixture.diarize',summarize:true});
 policy.rules.find(rule=>rule.type==='audio/*')!.profileId='analysis';await f.save(policy);
 const id=await f.upload('analysis.wav');await f.processing.tick();
 assert.equal((await f.files.detail(id)).job.state,'succeeded');assert.equal((await f.files.detail(id)).job.summary_state,'succeeded');
 assert.equal((f.calls[0] as any).localOnly,true);
 assert.equal(f.analyses.length,2);assert.equal(f.analyses[0].prompt,TURN_GROUP_PROMPT);
 assert.ok((await f.files.detail(id)).artifacts.some((artifact:any)=>artifact.kind==='dialogue'&&artifact.semanticGrouping===true));
 assert.ok((await f.files.pendingIndex('cloud')).length>0,'local ASR text enters the configured embedding pipeline');
});

test('local text extraction supports either model service without entering the dialogue pipeline',async t=>{
 const f=await fixture(t),policy=f.processing.view().policy;
 policy.services.push({id:'local-analysis',name:'Local model',kind:'model',execution:'local',endpoint:'http://127.0.0.1:8800/v1',model:'generated-local'});
 policy.profiles.push({id:'text-analysis',name:'Text analysis',processorId:'text.utf8',modelServiceId:'local-analysis',parameters:{},diarizationProcessor:'fixture.diarize',summarize:true});
 policy.rules.find(rule=>rule.type==='text/*')!.profileId='text-analysis';await f.save(policy);
 const id=await f.upload('local.txt','text/plain');await f.processing.tick();
 assert.equal((await f.files.detail(id)).job.state,'succeeded');assert.equal((await f.files.detail(id)).job.summary_state,'succeeded');
 assert.equal(f.calls.length,0);assert.equal(f.analyses.length,1);
 assert.equal(f.analyses[0].settings.analysisModel.model,'generated-local');assert.ok((await f.files.pendingIndex('cloud')).length>0);
 assert.ok((await f.files.detail(id)).artifacts.every((artifact:any)=>!['dialogue','diarization','transcript'].includes(artifact.kind)));
 const invalid=f.processing.view().policy;invalid.services.push({id:'remote-model',name:'Remote',kind:'model',execution:'remote',endpoint:'https://example.test/v1',model:'generated-remote'});invalid.profiles.find(p=>p.id==='text-analysis')!.modelServiceId='remote-model';
 await f.save(invalid);const remote=await f.upload('remote.txt','text/plain');await f.processing.tick();assert.equal((await f.files.detail(remote)).job.summary_state,'succeeded');assert.equal(f.analyses.at(-1).settings.analysisModel.model,'generated-remote');
});

test('item profile wins over MIME and source on admission, preview, processing and retry',async t=>{
 const f=await fixture(t);
 await f.save(customPolicy(f));
 const explicit=(name:string,mime:string,profile:string)=>f.upload(name,mime,'phone','original','1',null,profile);
 await assert.rejects(explicit('missing.txt','text/plain','missing'),{statusCode:409});
 await assert.rejects(explicit('wrong.txt','text/plain','four'),{statusCode:400});
 const archived=await explicit('private.txt','text/plain','archive'),plain=await f.upload('normal.txt','text/plain'),audio=await explicit('two.wav','audio/wav','two');
 await f.processing.tick();
 assert.equal((await f.files.detail(archived)).job.state,'skipped');
 assert.equal((await f.files.detail(archived)).job.error,'archive_only');
 assert.deepEqual(await f.files.chunks(archived),[]);
 assert.equal(Buffer.concat(await Array.fromAsync(f.files.bytes(archived))).toString(),'Generated fixture private.txt');
 assert.ok((await f.files.chunks(plain))[0].ocrText.includes('normal.txt'));
 assert.equal((await f.processing.explain(archived)).applied?.profile.id,'archive');
 const snapshots=(await f.processing.explain(archived)).snapshots;
 assert.ok(snapshots.length>0&&snapshots.every((s:any)=>s.processorId==='archive'&&s.profileId==='archive'));
 assert.deepEqual(f.calls.map(call=>call.parameters?.speakerCount),[2]);
 const preview=await f.processing.preview({revision:f.processing.view().revision,scope:{kind:'selection',sourceIds:['phone']}});
 assert.equal(preview.skipped,1);
 assert.equal(preview.items.find(item=>item.id===audio)?.rule.profileId,'two');
 await f.restart();
 await f.processing.retry(archived);await f.processing.tick();
 assert.deepEqual(await f.files.chunks(archived),[]);
 assert.equal((await f.processing.explain(archived)).current.profile.id,'archive');
 assert.equal(f.calls.length,1);
});

test('removing an explicit profile blocks just that queued file until the profile is restored',async t=>{
 const f=await fixture(t),policy=customPolicy(f);
 await f.save(policy);
 const id=await f.upload('pinned.wav','audio/wav','phone','original','1',null,'two');
 const changed=structuredClone(policy);
 changed.profiles=changed.profiles.filter(profile=>profile.id!=='two');
 changed.rules.find(rule=>rule.type==='audio/*')!.profileId='four';
 await f.save(changed);
 const text=await f.upload('independent.txt','text/plain');
 await f.processing.tick();
 assert.equal((await f.files.detail(id)).job.error,'processor_not_configured');
 assert.equal(f.calls.length,0);
 assert.equal((await f.files.detail(text)).job.state,'succeeded');
 await f.save(policy);await f.processing.tick();
 assert.deepEqual(f.calls.map(call=>call.parameters?.speakerCount),[2]);
});
