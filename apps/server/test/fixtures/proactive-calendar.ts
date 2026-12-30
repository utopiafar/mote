import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {TestContext} from 'node:test';
import type {InjectOptions} from 'fastify';
import {feedPageSchema,type QueryScope,type Routine} from '@mote/shared';
import {buildApp} from '../../src/app.js';
import type {ConfigurationPlatformOptions} from '../../src/config.js';
import {TaskRecords} from '../../src/task-records.js';
import {testDatabaseUrl} from '../helpers/pg-test-harness.js';

export const all:QueryScope={kind:'all'};
export const scoped=(scope:QueryScope=all)=>new URLSearchParams({scope:JSON.stringify(scope)});
export const calendarSource='generated-studio-calendar';
export const selection:QueryScope={kind:'selection',sourceIds:[calendarSource]};
export const instant=(time:string)=>new Date('2032-04-09T'+time+'+08:00').toISOString();
export const eventName='玻璃工坊试课';
export const eventKey='studio/lesson-4';
export const routinePath='/api/assistant/routines';
// A new owner command on the existing route. The baseline ignores this
// selector, so it still reaches real rule creation, scheduling and reads.
export const reminderPath=routinePath+'?delivery=reminder';
export const scheduledRule=(externalId=eventKey,leadMinutes=15)=>({
 requestId:randomUUID(),goal:'出发前提醒我带上护目镜',scope:selection,timeZone:'Asia/Shanghai',
 trigger:{kind:'before-event' as const,leadMinutes},event:{sourceId:calendarSource,externalId},
});
type Notice={id:string;revision:number;title:string;reason:string;eligibleAt:string;expiresAt:string};

/** No deployment, no background model grant, no seeded cards, and no text
 * companion to the event. Only the wall clock is controlled. A poll goes
 * through the same Material completion hook as an idle, online Central. */
export async function calendarFixture(t:TestContext){
 const directory=mkdtempSync(join(tmpdir(),'mote-proactive-calendar-'));
 const databaseUrl=await testDatabaseUrl(directory);
 const token='generated-calendar-reminders',headers={authorization:'Bearer '+token};
 const config:ConfigurationPlatformOptions={
  path:join(directory,'mote.yaml'),privateCredential:{token,tokenPath:'fixture'},
  initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},
   server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},
   models:{deployment:{model:'',apiKey:'',protocol:'deepseek',reasoningEffort:'high',allowUnauthenticatedLocal:false},
    embedding:{model:'',apiKey:'',baseUrl:''}},diagnostics:{level:'silent'}},
 };
 t.mock.timers.enable({apis:['Date'],now:new Date(instant('07:00:00'))});
 const at=(time:string)=>t.mock.timers.setTime(Date.parse(instant(time)));
 let calls=0;
 const open=async()=>{
  const host=await buildApp(config,{databaseUrl,backgroundWorker:false,deferBackgroundStart:true,
   agent:{configured:false,close:async()=>{},query:async()=>{calls++;throw Error('A clock reminder cannot ask a model');}}});
  await host.app.ready();
  return host;
 };
 let node=await open();
 t.after(async()=>{
  t.mock.timers.reset();
  await node.app.close();
  rmSync(directory,{recursive:true,force:true});
  assert.equal(calls,0,'even a rejected model attempt is an error');
 });
 const request=(method:'GET'|'POST'|'PUT'|'PATCH'|'DELETE',url:string,payload?:InjectOptions['payload'])=>
  node.app.inject({method,url,headers,payload});
 const api=async(...args:Parameters<typeof request>)=>{
  const response=await request(...args);
  assert.equal(response.statusCode,200,args[0]+' '+args[1]+' '+response.body);
  return response.json();
 };
 const preferences=async(value:object)=>api('PUT','/api/configuration/notifications',{
  revision:(await api('GET','/api/configuration')).revision,value,
 });
 await node.modelAuthorization.command({action:'off',revision:(await node.modelAuthorization.view()).revision,operationId:randomUUID()});
 await preferences({enabled:true,timeZone:'Asia/Shanghai',quietHours:null,minIntervalMinutes:60});
 await api('POST','/api/sources',{id:calendarSource,name:'Generated workshop calendar',kind:'custom',
  deviceId:'generated-calendar-device',platform:'import',retention:'snapshot'});
 const sync=async (revision:string,start='09:00:00',options:{
  title?:string;externalId?:string;status?:'confirmed'|'cancelled';deleted?:boolean;observedAt?:string;
 }={})=>{
  const externalId=options.externalId??eventKey;
  const result=await api('PUT','/api/sources/'+calendarSource+'/items',{
   externalId,revision,observedAt:options.observedAt??new Date().toISOString(),
   kind:'calendar',layer:'snapshot',title:options.title??eventName,text:'',deleted:options.deleted??false,
   ...(!options.deleted?{calendar:{start:instant(start),end:new Date(Date.parse(instant(start))+3600000).toISOString(),
    timeZone:'Asia/Shanghai',allDay:false,status:options.status??'confirmed'}}:{}),
  });
  assert.equal(result.externalId,externalId);
  assert.equal(result.revision,revision);
  return result as {id:string;duplicate:boolean};
 };
 const notices=async(scope:QueryScope=all):Promise<Notice[]>=>{
  const response=await request('GET','/api/assistant-notifications?'+scoped(scope));
  assert.equal(response.statusCode,200,response.body);
  assert.match(String(response.headers['cache-control']),/no-store/);
  return response.json().items;
 };
 const feed=async(scope:QueryScope=all)=>feedPageSchema.parse(await api('GET',
  '/api/assistant-cards?'+scoped(scope)+'&kinds=activity,briefing,artifact,discovery&window=today&tz=Asia%2FShanghai')).items;
 const rule=async(id:string):Promise<Routine>=>api('GET',routinePath+'/'+id+'?'+scoped());
 const schedule=async(command=scheduledRule()):Promise<Routine>=>api('POST',reminderPath,command);
 const feedback=(notice:Notice,action:'read'|'never_remind'|'later'|'ignore',until?:string)=>
  api('POST','/api/assistant-cards/'+notice.id+'/feedback?'+scoped(),{expectedRevision:notice.revision,action,until});
 const poll=async()=>{
  await node.materialOrganizer.tick(100);
  await node.featureServices.assistantFollowup.tick(node.assistantChanges);
 };
 const noPreparation=async()=>{
  const tasks=await new TaskRecords(node.store).page({limit:100});
  assert.equal(tasks.nextCursor,null);
  assert.deepEqual(tasks.items.filter(task=>['assistant.task','batch','batch.item'].includes(task.kind)),[],
   'a due reminder must not become blocked model work');
  assert.deepEqual(await node.actions.list(),[]);
  assert.equal(calls,0);
 };
 return {get node(){return node;},request,api,at,preferences,sync,notices,feed,rule,schedule,feedback,poll,noPreparation,
  async restart(){await node.app.close();node=await open();}};
}
