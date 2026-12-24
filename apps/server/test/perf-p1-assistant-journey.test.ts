import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import type {EvidenceDependencies,FeedFollowupStatus,FeedPage,QueryScope,WorkspaceView} from '@mote/shared';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import type {AssistantCardPublication} from '../src/assistant-cards.js';
import type {Matter} from '../src/assistant-matters.js';
import {TaskRecords} from '../src/task-records.js';
import {ASSISTANT_REVISION,IDEAS_CONTENT_REVISION,readProjectionRevision} from '../src/projection-revisions.js';

const all:QueryScope={kind:'all'};
const dependencies=(ids:string[]):EvidenceDependencies=>({version:1,complete:true,ids});

test('assistant HTTP journey reuses snapshots and invalidates every read after owner writes',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-perf-assistant-journey-'));
 const config:ConfigurationPlatformOptions={path:directory+'/mote.yaml',privateCredential:{token:'generated-perf-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'}}};
 const node=await buildApp(config,{backgroundWorker:false,deferBackgroundStart:true,agent:{configured:false,query:async()=>{throw Error('Unexpected model call');},close:async()=>{}}});
 t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 const headers={authorization:'Bearer '+config.privateCredential!.token};
 const scope=new URLSearchParams({scope:JSON.stringify(all)});
 const captures:string[]=[];
 for(let index=0;index<4;index++){
  const id=randomUUID(),text=`Generated assistant journey original ${index}`;
  await node.store.ingest({id,deviceId:'generated-device',deviceName:'Generated',platform:'import',source:'note',capturedAt:new Date().toISOString(),durationMs:0,ocrText:text});
  captures.push(id);
 }
 const cards=node.featureServices.assistantCards;
 const published=[];
 for(let index=0;index<captures.length;index++){
  const evidenceId=captures[index]!;
  const input:AssistantCardPublication={id:randomUUID(),kind:['activity','suggestion','question','artifact'][index] as AssistantCardPublication['kind'],matterId:null,version:'v1',state:'open',
   title:`Generated journey card ${index}`,body:`Generated assistant body ${index}`,category:index%2?'工作':'回顾',gist:`Generated gist ${index}`,
   evidence:[{id:evidenceId,quote:`Generated assistant journey original ${index}`,offset:0}],evidenceDependencies:dependencies([evidenceId])};
  published.push(await cards.publish(input,undefined,all,()=>{}));
 }
 const tasks=new TaskRecords(node.store);
 for(let index=0;index<2;index++){
  const task=await tasks.create({operationId:`generated-followup-${index}`,kind:'assistant.change',requestId:`generated-request-${index}`,
   input:{question:'Generated follow-up work'},evidenceDependencies:dependencies([captures[index]!])},()=>{});
  await tasks.setState(task.id,task.revision,'blocked');
  const materialId=randomUUID(),now=new Date().toISOString();
  await node.store.db.run(`INSERT INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
   VALUES($1,$2,'material_head','1','',$3,true,$4,$5)`, ['mh:'+materialId,materialId,JSON.stringify({sequence:1,min_visible_sequence:1,last_at:now}),now,now]);
  await node.store.db.run(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
   VALUES($1,$2,'assistant_change_work','','generated-source',$3,true,$4,$5)`, ['aw:'+randomUUID(),task.id,JSON.stringify({capture_id:captures[index],material_id:materialId}),now,now]);
 }
 const questions=node.featureServices.ownerQuestions,provider={id:'generated.perf.questions',version:'1'};
 await questions.register({...provider,installationEpoch:'generated-installation',validate:()=>true,answer:()=>({kind:'closed',outcome:'Generated answer'})});
 for(let index=0;index<2;index++)await questions.create(provider,{key:`generated-question-${index}`,operationId:`generated-operation-${index}`,workId:`generated-work-${index}`,
  title:`Generated owner question ${index}`,prompt:'Confirm this generated assistant context?',choices:[{id:'yes',label:'Yes',answer:'Generated confirmation'}],evidence:[],dependencyIds:[],context:{index}});
 const matterResponse=await node.app.inject({method:'POST',url:'/api/assistant/matter-commands',headers,payload:{type:'create',requestId:randomUUID(),goal:'Generated assistant workbench goal',template:'project',scope:all,taskIds:[],evidenceIds:[captures[0]],correction:null}});
 assert.equal(matterResponse.statusCode,200,matterResponse.body);
 const matter=matterResponse.json() as Matter;
 await node.featureServices.assistantCommitments.publish({commitmentId:randomUUID(),eventId:randomUUID(),kind:'commitment',occurredAt:null,summary:'Generated commitment setup',
  evidence:[{id:captures[0]!,quote:'Generated assistant journey original 0',offset:0}],evidenceDependencies:dependencies([captures[0]!]),
  changes:{title:'Generated linked commitment',status:'pending_confirmation',matterId:matter.id}},undefined,all,()=>{});
 assert.equal((await questions.page({state:'open',limit:10})).items.length,2);

 const feedUrl='/api/assistant-cards?'+new URLSearchParams({scope:JSON.stringify(all),limit:'50'});
 const inline=t.mock.method(cards,'feed');
 const worker=node.interactiveWorker&&t.mock.method(node.interactiveWorker,'run');
 const assemblies=()=>worker?worker.mock.calls.filter(call=>call.arguments[0].type==='assistant.feed').length:inline.mock.callCount();
 const coldFeed=await node.app.inject({url:feedUrl,headers});
 assert.equal(coldFeed.statusCode,200,coldFeed.body);
 const coldBody=coldFeed.json() as FeedPage&{followupStatus?:FeedFollowupStatus};
 assert.equal(coldBody.items.length,4);
 assert.equal(coldBody.followupStatus?.blockedCount,2);
 const etag=coldFeed.headers.etag;
 assert.ok(etag);
 assert.equal(assemblies(),1);

 const hotFeed=await node.app.inject({url:feedUrl,headers});
 assert.equal(hotFeed.statusCode,200,hotFeed.body);
 assert.equal(hotFeed.body,coldFeed.body);
 assert.equal(assemblies(),1,'hot 200 reuses the serialized response');
 const started304=performance.now();
 const notModified=await node.app.inject({url:feedUrl,headers:{...headers,'if-none-match':etag!}});
 const duration304=performance.now()-started304;
 assert.equal(notModified.statusCode,304,notModified.body);
 assert.equal(notModified.body,'');
 assert.equal(notModified.headers.etag,etag);
 assert.ok(duration304<20,`304 took ${duration304.toFixed(2)}ms`);
 assert.equal(assemblies(),1,'304 did not rerun feed SQL assembly');

 const workbenchRequest={template:'project',scope:all,matterId:matter.id};
 const workbenchUrl='/api/assistant/workbench?'+new URLSearchParams({request:JSON.stringify(workbenchRequest)});
 const matters=node.featureServices.assistantMatters,originalMatterPage=matters.page;let workbenchCompositions=0;
 t.mock.method(matters,'page',async (...args:Parameters<typeof originalMatterPage>)=>{workbenchCompositions++;return await originalMatterPage.apply(matters,args);});
 const coldWorkbench=await node.app.inject({url:workbenchUrl,headers});
 assert.equal(coldWorkbench.statusCode,200,coldWorkbench.body);
 const coldView=coldWorkbench.json() as WorkspaceView;
 assert.equal(coldView.data.goal,matter.goal);
 assert.equal((coldView.data.commitments as {title:string}[])[0]?.title,'Generated linked commitment');
 assert.equal(workbenchCompositions,1);
 const startedWorkbench=performance.now();
 const hotWorkbench=await node.app.inject({url:workbenchUrl,headers});
 const durationWorkbench=performance.now()-startedWorkbench;
 assert.equal(hotWorkbench.statusCode,200,hotWorkbench.body);
 assert.equal(hotWorkbench.body,coldWorkbench.body);
 assert.ok(durationWorkbench<20,`cached workbench took ${durationWorkbench.toFixed(2)}ms`);
 assert.equal(workbenchCompositions,1,'cached workbench did not enumerate matters again');

 const assistantBeforeWrite=await readProjectionRevision(node.store.db,ASSISTANT_REVISION);
 const feedback=await node.app.inject({method:'POST',url:`/api/assistant-cards/${published[0]!.id}/feedback?${scope}`,headers,
  payload:{expectedRevision:published[0]!.revision,action:'read'}});
 assert.equal(feedback.statusCode,200,feedback.body);
 assert.ok(feedback.json().readAt);
 const assistantAfterWrite=await readProjectionRevision(node.store.db,ASSISTANT_REVISION);
 assert.ok(assistantAfterWrite>assistantBeforeWrite,'owner feedback advances the assistant projection immediately');
 const changedFeed=await node.app.inject({url:feedUrl,headers:{...headers,'if-none-match':etag!}});
 assert.equal(changedFeed.statusCode,200,changedFeed.body);
 const changedBody=changedFeed.json() as FeedPage;
 assert.notEqual(changedFeed.headers.etag,etag);
 assert.ok(changedBody.items.find(item=>item.id===published[0]!.id)?.readAt);
 assert.equal(assemblies(),2,'owner feedback rebuilds the feed exactly once');
 const changedWorkbench=await node.app.inject({url:workbenchUrl,headers});
 assert.equal(changedWorkbench.statusCode,200,changedWorkbench.body);
 assert.equal(workbenchCompositions,2,'assistant revision also invalidates workbench');

 const contentBefore=await readProjectionRevision(node.store.db,IDEAS_CONTENT_REVISION);
 await node.store.invalidation.onContentChanged({occurredAt:[new Date().toISOString()]});
 assert.equal(await readProjectionRevision(node.store.db,IDEAS_CONTENT_REVISION),contentBefore,'ingest owns the content revision exactly once');
 assert.equal(await readProjectionRevision(node.store.db,ASSISTANT_REVISION),assistantAfterWrite+1);
 const invalidated=await node.app.inject({url:feedUrl,headers:{...headers,'if-none-match':changedFeed.headers.etag!}});
 assert.equal(invalidated.statusCode,304,invalidated.body);
 assert.equal(assemblies(),3,'domain invalidation bypasses the snapshot even when the unchanged body keeps its ETag');

 const command=await node.app.inject({method:'POST',url:'/api/assistant/workbench/commands',headers,payload:{request:workbenchRequest,
  command:{id:'matter.pause',apiVersion:'1',matterId:matter.id,expectedRevision:matter.revision},input:{}}});
 assert.equal(command.statusCode,200,command.body);
 assert.equal((command.json() as WorkspaceView).data.state,'paused');
 assert.equal(await readProjectionRevision(node.store.db,ASSISTANT_REVISION),assistantAfterWrite+2);
 t.diagnostic(`304 ${duration304.toFixed(2)}ms; cached workbench ${durationWorkbench.toFixed(2)}ms; feed assemblies ${assemblies()}`);
});
