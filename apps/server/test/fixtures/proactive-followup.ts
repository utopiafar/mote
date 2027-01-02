import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import type {TestContext} from 'node:test';
import {feedPageSchema,goalsViewSchema,ideasViewSchema,type QueryResult,type QueryScope} from '@mote/shared';
import {gmailItems} from '../../src/connectors/gmail.js';
import {TaskRecords} from '../../src/task-records.js';
import {currentInstructionFixture,type ModelRequest,until} from './current-owner-instruction.js';
import {fixtureMemoryResult} from './memory-result.js';

export const all:QueryScope={kind:'all'};
export const scoped=(scope:QueryScope=all)=>new URLSearchParams({scope:JSON.stringify(scope)});
export const mailbox='generated-studio-mail';
type Span={id:string;offset:number;quote:string};
type Context={originals:Span[];materials:unknown[];memories:{id:string;statement:string}[];
 cards:{id:string;revision:number;feedback:{action:string}[]}[]};
type Interpretation={cards?:unknown[];activities?:unknown[];commitments?:unknown[]};
type Note={id:string;capturedAt:string;text:string};

export function proof(context:Context,quote:string):Span{
 const original=context.originals.find(span=>span.quote.includes(quote));
 assert.ok(original,'expected the actual provider grant to contain '+quote);
 return {id:original.id,offset:original.offset+original.quote.indexOf(quote),quote};
}
export const offer=(span:Span,extra:Record<string,unknown>={})=>({
 action:'new',cardId:null,relatedCardIds:[],matterId:null,evidence:[span],
 title:'我可以整理工坊报名清单',body:'我可以把课程、材料和待确认的问题整理成一页，供你决定是否报名。',
 reason:'原文提到了报名计划。',...extra,
});
export const activity=(title:string,body:string,...evidence:Span[])=>({
 cardId:null,title,body,update:'milestone',evidence,matterId:null,
});
export const obligation=(span:Span,title:string,changes:Record<string,unknown>={})=>({
 kind:'commitment',commitmentId:null,occurredAt:null,direction:'mine',summary:title,
 changes:{title,status:'pending_confirmation',deadline:null,...changes},evidence:[span],
});

// The provider is the existing local streaming double. Keep the real Agent,
// automatic ChangeFeed consumer, original grants, validation and commit path.
export async function followupFixture(t:TestContext,interpret:(context:Context,round:number)=>Interpretation|Promise<Interpretation>,
 prepare?:(input:ModelRequest)=>unknown|Promise<unknown>,settlementTimeoutMs?:number){
 const contexts:Context[]=[],preparations:ModelRequest[]=[],errors:unknown[]=[];
 const f=await currentInstructionFixture(t,async input=>{
  try{
   const context=input.envelope.untrustedTaskContext;
   if(Array.isArray(context?.materials)&&context.mode?.kind==='change'){
    contexts.push(context);
    const response=await interpret(context,contexts.length);
    return {answer:JSON.stringify({reason:'Generated review of the supplied originals',cards:[],commitments:[],...response}),citationIds:[]};
   }
   assert.ok(prepare,'unexpected non-review model request');
   preparations.push(input);
   return await prepare(input);
  }catch(error){
   // A failed fixture assertion in an async HTTP handler must reach the test.
   errors.push(error);
   return {answer:JSON.stringify({reason:'Generated fallback',cards:[],commitments:[]}),citationIds:[]};
  }
 });
 const check=()=>{if(errors.length)throw errors[0];};
 t.after(check);
 const node=f.node,records=new TaskRecords(node.store),changes=node.assistantChanges;
 const service=node.featureServices.assistantFollowup;
 let clock=Date.now();
 t.mock.method(changes as unknown as {now:()=>number},'now',()=>clock);
 const api=async(...args:Parameters<typeof f.api>)=>{
  const response=await f.api(...args);
  assert.equal(response.statusCode,args[0]==='POST'&&args[1]==='/api/notes'?201:200,args[0]+' '+args[1]+' '+response.body);
  return response.json();
 };
 const authorize=async(action:'on'|'stop'|'off'|'exclude',excludedSourceIds?:string[])=>{
  const {authorization}=await api('GET','/api/model-authorization');
  return api('POST','/api/model-authorization/commands',{action,revision:authorization.revision,operationId:randomUUID(),
   ...(excludedSourceIds?{excludedSourceIds}:{})});
 };
 await api('PUT','/api/configuration/notifications',{revision:(await api('GET','/api/configuration')).revision,
  value:{enabled:true,timeZone:'UTC',quietHours:null,minIntervalMinutes:1}});
 await api('POST','/api/sources',{id:mailbox,name:'Generated studio mail',kind:'custom',
  deviceId:'generated-mail-device',platform:'import',retention:'snapshot'});
 await authorize('on');
 const note=async(text:string):Promise<Note>=>{
  const item={id:randomUUID(),capturedAt:new Date().toISOString(),text};
  await api('POST','/api/notes',{...item,deviceId:'generated-notebook',deviceName:'Generated',platform:'import'});
  return item;
 };
 const mail=async(text:string,recordedAt=new Date().toISOString())=>{
  // Exercise MIME decoding without creating a connector or contacting mail.
  const [item]=gmailItems({id:randomUUID(),payload:{mimeType:'text/plain',headers:[
   {name:'From',value:'studio@example.invalid'},{name:'Date',value:recordedAt},{name:'Subject',value:'青铜工坊 · 课程通知'},
  ],body:{data:Buffer.from(text).toString('base64url')}}},new Date().toISOString());
  const put=()=>api('PUT','/api/sources/'+mailbox+'/items',item);
  const saved=await put();
  assert.equal(saved.duplicate,false);
  assert.equal(saved.revision,item.revision);
  return {id:saved.id as string,repeat:put};
 };
 const remember=async(item:Note)=>{
  const {id,capturedAt,text}=item;
  const result:QueryResult={answer:JSON.stringify({memories:[{title:'青铜工坊',statement:text+' ['+id+']',
   uncertainty:'Generated interest only',evidenceIds:[id]}]}),citations:[{id,capturedAt,appName:'Generated',excerpt:text}],trace:[],runId:randomUUID()};
  const draft=(await node.memories.extract(await fixtureMemoryResult(node.memories,result),'generated')).items[0];
  assert.ok(draft);
  return node.memories.publish(draft.id,draft.version);
 };
 const poll=async()=>{
  await node.materialOrganizer.tick(100);
  await service.tick(changes);
  check();
 };
 const ready=async()=>{
  await poll();
  await changes.tick(100);
  clock+=60_001;
  return changes.ready();
 };
 const finished=async(id:string)=>{
  const task=await until(async()=>{
   check();
   const record=await records.get(id);
   return ['succeeded','blocked','failed','stale','cancelled'].includes(record.state)?record:undefined;
  },'task '+id,settlementTimeoutMs).catch(async error=>{
   const page=await records.page({limit:100});
   t.diagnostic(JSON.stringify({providerRequests:f.requests.length,reviews:contexts.length,
    work:page.items.map(({kind,state})=>({kind,state}))}));
   throw error;
  });
  check();
  return task;
 };
 const review=async(...captureIds:string[])=>{
  const before=contexts.length,work=await ready();
  const tasks=captureIds.map(id=>{
   const change=work.find(value=>value.input.captureId===id);
   assert.ok(change?.input.material,'expected a settled material change for '+id);
   return change.task;
  });
  // This poll alone must start the due review through the production hook.
  await node.materialOrganizer.tick(100);
  for(const task of tasks)assert.equal((await finished(task.id)).state,'succeeded','the change itself must commit before checking quiet behavior');
  await service.tick(changes);
  check();
  assert.ok(contexts.length>before,'the Agent must have seen the changes');
 };
 const feed=async(scope:QueryScope=all)=>feedPageSchema.parse(await api('GET',
  '/api/assistant-cards?'+scoped(scope)+'&kinds=activity,briefing,artifact,discovery&window=today&tz=UTC')).items;
 const ideas=async(scope:QueryScope=all)=>ideasViewSchema.parse(await api('GET','/api/assistant/ideas?'+scoped(scope)+'&refresh=1'));
 const goals=async(scope:QueryScope=all)=>goalsViewSchema.parse(await api('GET','/api/assistant/goals?group=matter&'+scoped(scope))).groups;
 const commitments=async(scope:QueryScope=all)=>(await api('GET','/api/assistant/commitments?'+scoped(scope))).items;
 const detail=(id:string,scope:QueryScope=all)=>api('GET','/api/assistant-cards/'+id+'?'+scoped(scope));
 const notices=async(scope:QueryScope=all)=>(await api('GET','/api/assistant-notifications?'+scoped(scope))).items;
 const todos=async()=>(await api('GET','/api/todos')).items;
 const noEffects=async()=>{
  assert.deepEqual(await node.actions.list(),[]);
  assert.deepEqual(await todos(),[]);
  assert.equal(preparations.length,0);
  const page=await records.page({limit:100});
  assert.equal(page.nextCursor,null);
  assert.deepEqual(page.items.filter(task=>task.kind==='assistant.task'),[]);
 };
 return {node,api,request:f.api,requests:f.requests,authorize,contexts,preparations,note,mail,remember,poll,ready,finished,review,
  feed,ideas,goals,commitments,detail,notices,todos,noEffects};
}
