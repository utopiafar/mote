import {asyncFlatMap} from './async-collections.js';
import {formatEvidenceRef,queryScopeSchema,type QueryScope} from '@mote/shared';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AssistantMatters,matterCommandSchema,matterScopeContains,type MatterAuthority} from './assistant-matters.js';
import type {AssistantRoutines} from './assistant-routines.js';
import type {AssistantCommitments} from './assistant-commitments.js';
import {registerAssistantCommitmentList} from './assistant-commitment-routes.js';
import type {AssistantTasks} from './assistant-tasks.js';
import type {EvidenceReader} from './evidence-reader.js';
import {EvidenceExposurePolicy} from './evidence-exposure.js';
import {StoreError,type EvidenceStore as Store} from './evidence-store.js';
import {TaskRecords} from './task-records.js';
import type {AssistantCards} from './assistant-cards.js';
import {sendConditionalJson} from './http-etag.js';

const empty=(scope:QueryScope)=>scope.kind==='selection'&&scope.sourceIds?.length===0||scope.evidenceIds?.length===0;
/** Saved intent with a wider scope must not leak into a narrowed detail read. */
function contains(outer:QueryScope,inner:QueryScope){
 if(empty(outer))return false;
 if(outer.deviceId!==undefined&&outer.deviceId!==inner.deviceId)return false;
 if(outer.after!==undefined&&(!inner.after||Date.parse(inner.after)<Date.parse(outer.after)))return false;
 if(outer.before!==undefined&&(!inner.before||Date.parse(inner.before)>Date.parse(outer.before)))return false;
 if(outer.evidenceIds!==undefined&&(!inner.evidenceIds||inner.evidenceIds.some(id=>!outer.evidenceIds!.includes(id))))return false;
 if(outer.kind==='selection'&&outer.sourceIds!==undefined&&(inner.kind!=='selection'||inner.sourceIds===undefined||inner.sourceIds.some(id=>!outer.sourceIds!.includes(id))))return false;
 return true;
}
type PageOptions={limit?:number;cursor?:string};
/** Select visible rows before choosing a public cursor. Domain cursors remain
 * unchanged, but must never identify an object filtered out of this request. */
async function visiblePage<T>(args:PageOptions,read:(args:PageOptions)=>Promise<{items:T[];nextCursor:string|null}>|{items:T[];nextCursor:string|null},visible:(item:T)=>boolean){
 const limit=args.limit??30,items:T[]=[];let cursor=args.cursor,boundary:PageOptions|undefined;
 for(;;){
  const page=await read({limit:100,cursor});
  for(let index=0;index<page.items.length;index++){
   const item=page.items[index];if(!visible(item))continue;
   if(items.length===limit)return {items,nextCursor:(await read(boundary!)).nextCursor};
   items.push(item);boundary={limit:index+1,cursor};
  }
  if(!page.nextCursor)return {items,nextCursor:null};cursor=page.nextCursor;
 }
}
const scopeValue=(value:string)=>{let parsed:unknown;try{parsed=JSON.parse(value);}catch{throw new StoreError('Invalid assistant detail scope');}return queryScopeSchema.parse(parsed);};
const querySchema=z.object({scope:z.string().max(16000),limit:z.coerce.number().int().min(1).max(100).optional(),cursor:z.string().max(1000).optional(),matterId:z.string().uuid().optional(),personMemoryId:z.string().uuid().optional()}).strict();
const idOf=(request:FastifyRequest)=>z.object({id:z.string().uuid()}).parse(request.params).id;
const followActivity=z.object({type:z.literal('follow-activity'),cardId:z.string().uuid(),expectedRevision:z.number().int().positive().safe()}).strict();

/** Only the owner HTTP surface can mutate a matter. All derived links resolve
 * through current evidence/task readers; captured text never reaches commands. */
export function registerAssistantMatterRoutes(app:FastifyInstance,deps:{store:Store;matters:AssistantMatters;routines:AssistantRoutines;
 commitments:AssistantCommitments;tasks:AssistantTasks;reader:EvidenceReader;cards:AssistantCards;owner:(request:FastifyRequest)=>void}){
 const {matters,routines,commitments,tasks,reader,owner}=deps,records=new TaskRecords(deps.store);
 const authority=(scope:QueryScope):MatterAuthority=>({
  currentEvidence:async ids=>await asyncFlatMap((await reader.evidence(ids.map(id=>formatEvidenceRef('capture',id)),scope)),async record=>{
   const item={id:record.id,title:record.windowTitle||record.appName||'',sourceId:record.provenance?.sourceId,deviceId:record.deviceId,at:record.capturedAt};
   return !record.privacy?.excluded&&await reader.memories.isCurrentEvidence(record.id)&&matterScopeContains(scope,item)&&await reader.contextDependenciesAllowed([record.id],new EvidenceExposurePolicy())?[item]:[];
  }),
  currentTask:async id=>{try{await tasks.get(id,scope);const task=await records.get(id);return {id:task.id,state:task.state,revision:task.revision,updatedAt:task.updatedAt};}
   catch(error){if(error instanceof StoreError&&[403,404,409].includes(error.statusCode))return;throw error;}},
 });
 app.get('/api/assistant/matters',async(request,reply)=>{
  owner(request);const {scope:raw,...args}=querySchema.omit({matterId:true}).parse(request.query),scope=scopeValue(raw);
  const value=empty(scope)?{items:[],nextCursor:null}:await visiblePage(args,async options=>await matters.page(options),item=>contains(scope,item.scope));
  return sendConditionalJson(request,reply,value);
 });
 app.get('/api/assistant/matters/:id',async request=>{
  owner(request);const {scope:raw}=querySchema.pick({scope:true}).parse(request.query),scope=scopeValue(raw),id=idOf(request);
  const saved=await matters.get(id);
  if(!contains(scope,saved.scope))throw new StoreError('Matter not found',404);
  const detail=await matters.detail(id,authority(saved.scope));
  if(detail.matter.revision!==saved.revision)throw new StoreError('Matter changed',409);
  return detail;
 });
 app.post('/api/assistant/matter-commands',{bodyLimit:65536},async request=>{
  owner(request);
  const follow=followActivity.safeParse(request.body);
  if(follow.success){
   const {cardId,expectedRevision}=follow.data,scope:QueryScope={kind:'all'};
   return deps.cards.followActivity(cardId,expectedRevision,async id=>await matters.get(id),async card=>await matters.command({
    type:'create',requestId:cardId,goal:card.title,scope,evidenceIds:[...new Set(card.evidence.map(quote=>quote.id))],
   },authority(scope)));
  }
  const command=matterCommandSchema.parse(request.body);
  const scope=command.type==='create'?command.scope:command.type==='edit'&&command.scope?command.scope:(await matters.get(command.matterId)).scope;
  return await matters.command(command,authority(scope));
 });
 registerAssistantCommitmentList(app,commitments,owner);
 app.get('/api/assistant/commitments/:id',async request=>{
  owner(request);const {scope}=querySchema.pick({scope:true}).parse(request.query);return commitments.get(idOf(request),scopeValue(scope));
 });
 app.get('/api/assistant/routines',async(request,reply)=>{
  owner(request);const {scope:raw,matterId,...args}=querySchema.parse(request.query),scope=scopeValue(raw);
  const value=empty(scope)?{items:[],nextCursor:null}:await visiblePage(args,options=>routines.page(options),item=>contains(scope,item.scope)&&(!matterId||item.matterId===matterId));
  return sendConditionalJson(request,reply,value);
 });
 app.get('/api/assistant/routines/:id',async request=>{
  owner(request);const {scope:raw}=querySchema.pick({scope:true}).parse(request.query),scope=scopeValue(raw),rule=await routines.get(idOf(request));
  if(!contains(scope,rule.scope))throw new StoreError('Routine not found',404);return rule;
 });
}
