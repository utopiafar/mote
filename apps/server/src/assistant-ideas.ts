import type {PluginResourceScope} from './runtime-scope.js';
import {
 ideasIgnoreAllInputSchema,ideasQuerySchema,ideasViewSchema,sourceContentTime,
 type AutoArchivedItem,type IdeaAction,type IdeaItem,type IdeasIgnoreAllInput,type IdeasIgnoreAllResult,type IdeasView,type OperationState,type OwnerIdentityNotice,type QueryScope,type StartedIdea,
} from '@mote/shared';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import type {AssistantCards} from './assistant-cards.js';
import {DEFAULT_ASSISTANT_SETTINGS,type AssistantSettings} from './assistant-configuration.js';
import type {AssistantTasks} from './assistant-tasks.js';
import {isHistoricalContentBackfill} from '@mote/shared';
import {listShadowedCaptureIds} from './cross-source-dedup.js';
import {withinEvidenceScope,type EvidenceReader} from './evidence-reader.js';
import {sha256,StoreError,type EvidenceStore} from './evidence-store.js';
import {yieldTurn} from './event-loop-yield.js';
import {etagMatches} from './file-thumbnails.js';
import {computeJsonEtag} from './http-etag.js';
import {moteText,requestLocale} from './i18n.js';
import {registerNavIdeas} from './nav-state.js';
import {readOperationProgress} from './operation-projection.js';
import type {OwnerIdentityService} from './owner-identity.js';
import type {OwnerQuestions} from './owner-questions.js';
import {IdeasProjectionRevisions,projectionFence} from './projection-revisions.js';
import type {InvalidationCoordinator} from './invalidation-coordinator.js';
import {canonicalRecipeJson} from './recipe-contract.js';
import {taskEvidenceIds,taskSelectionAllows} from './task-evidence.js';
import {hiddenPreparationOutputs} from './assistant-routine-storage.js';
import {TaskRecords} from './task-records.js';

type IdeaCard=Awaited<ReturnType<AssistantCards['ideaCandidates']>>[number];
type QuestionSeen={watermark:number;items:Array<{id:string;revision:number}>;operationIds:Set<string>};
type BaseCacheEntry={
 visibilityFence:string;
 baseKey:string;
 contentRevision:number;
 mine:IdeaItem[];
 yoursCards:IdeaItem[];
 clarifications:IdeaItem[];
 watermark:number;
 questionWatermark:number;
 questionSeen:QuestionSeen;
 hasStartable:boolean;
 nextSnoozeAt:number;
};
type ViewCacheEntry={
 baseKey:string;
 contentRevision:number;
 startedRevision:number;
 view:IdeasView;
 body:string;
 etag:string;
 questionWatermark:number;
 questionSeen:Array<{id:string;revision:number}>;
 nextSnoozeAt:number;
 bytes:number;
};

const MAX_VIEW_CACHE_ENTRIES=32;
const MAX_VIEW_CACHE_BYTES=4*1024*1024;
const all:QueryScope={kind:'all'};
const unfiltered=(scope:QueryScope)=>scope.kind==='all'&&scope.deviceId===undefined&&
 scope.after===undefined&&scope.before===undefined&&scope.evidenceIds===undefined;

function displayText(value:string,limit:number){
 return value.replace(/[\u0000-\u001f\u007f]+/g,' ').trim().slice(0,limit).replace(/[\uD800-\uDBFF]$/u,'').trimEnd();
}

function cardIdea(card:IdeaCard):IdeaItem|undefined{
 const detail=displayText(card.body,200),title=displayText(card.title,80)||displayText(detail,80);
 if(!title)return;
 const actions:IdeaAction[]=['later','ignore'];
 if(card.kind==='question')actions.unshift('answer');
 if(card.startable)actions.unshift('start');
 return {id:card.id,source:'card',kind:card.kind,title,detail:detail||undefined,revision:card.revision,seq:card.seq,actions};
}

const taskStatus={
 waiting:()=>moteText('排队中'),
 running:()=>moteText('正在进行'),
 blocked:()=>moteText('需要你补充'),
 succeeded:()=>moteText('已完成'),
 failed:()=>moteText('失败'),
 cancelled:()=>moteText('已取消'),
 skipped:()=>moteText('已跳过'),
 superseded:()=>moteText('已更新至新版本'),
} satisfies Record<Exclude<OperationState,'stale'>,()=>string>;

export type QuestionFilter={
 active:{id:string;materialId?:string;evidenceIds:string[]}[];
 maxBackfillMs:number;
 timeZone?:string;
 deduplicate:boolean;
};
/** Apply exactly the same evidence and visibility rules to Ideas and the
 * navigation count. No prompts or raw originals are needed by this RPC. */
export async function visibleQuestionIndexes(store:EvidenceStore,reader:EvidenceReader,
 {active,maxBackfillMs,timeZone,deduplicate}:QuestionFilter,scope:QueryScope=all){
 const visible:number[]=[];
 const db=store.db;
 const scoped=!unfiltered(scope);
 const hidden=await hiddenPreparationOutputs(db,scope,'question',active.map(question=>question.id));
 const selected=scope.evidenceIds&&new Set(await taskEvidenceIds(store,{version:1,complete:true,ids:scope.evidenceIds}));
 const depsByQuestion=new Map<string,string[]>();
 for(const row of await db.all<{question_id:string;evidence_id:string}>(`SELECT owner_id AS question_id,target_id AS evidence_id FROM evidence_links
  WHERE owner_type='owner_question' AND target_type IN ('item','capture') AND role='evidence' AND owner_id=ANY($1::text[])`,[active.map(question=>question.id)])){
  let list=depsByQuestion.get(row.question_id);
  if(!list){list=[];depsByQuestion.set(row.question_id,list);}
  list.push(row.evidence_id);
 }
 const idsByQuestion=active.map(question=>[...new Set([...(depsByQuestion.get(question.id)??[]),...question.evidenceIds])]);
 const allIds=[...new Set(idsByQuestion.flat())];
 // Batch-resolve backing capture IDs & metadata once per page for O(1) dedup/backfill checks.
 const capturesByMaterial=new Map<string,string[]>();
 const materialIds=[...new Set(active.map(q=>q.materialId).filter((id):id is string=>Boolean(id)))];
 if(materialIds.length){
  for(const row of await db.all<{material_id:string;capture_id:string}>(`SELECT h.item_id AS material_id,SUBSTR(m.target_id,9) AS capture_id FROM material_state h
  JOIN evidence_links m ON m.owner_type='material_rev' AND m.owner_id=h.item_id||'@'||h.revision
  WHERE h.kind='material_head' AND h.current AND h.item_id=ANY($1::text[]) AND m.target_type='capture' AND SUBSTR(m.target_id,1,8)='capture:'`,[materialIds])){
   if(!row.capture_id)continue;
   let list=capturesByMaterial.get(row.material_id);
   if(!list){list=[];capturesByMaterial.set(row.material_id,list);}
   list.push(row.capture_id);
  }
 }
 const candidateCaptureIds=[...new Set([...allIds,...[...capturesByMaterial.values()].flat()])];
 const shadowedCaptureIds=deduplicate&&candidateCaptureIds.length?await listShadowedCaptureIds(store,candidateCaptureIds):new Set<string>();
 const metaByCaptureId=new Map(
  candidateCaptureIds.length?(await store.evidenceMetadata(candidateCaptureIds)).map(rec=>[rec.id,rec]):[],
 );
 // When no dependency is a Memory ID, contextDependenciesAllowed has no cross-ID
 // retainedClaims/pausedClaims coupling, so a passing union proves every subset passes.
 const allAllowed=allIds.length===0
  ||(Boolean(!await db.get('SELECT 1 FROM memories WHERE id=ANY($1::text[]) LIMIT 1',[allIds]))&&await reader.contextDependenciesAllowed(allIds));
 for(let i=0;i<active.length;i++){
  const question=active[i]!,ids=idsByQuestion[i]!;
  if(hidden.has(question.id))continue;
  if(!allAllowed&&!await reader.contextDependenciesAllowed(ids))continue;
  if(scoped){
   if(!ids.length)continue;
   if(selected&&scope.evidenceIds){
    for(const id of ids)if(!selected.has(id)&&await taskSelectionAllows(store,id,scope.evidenceIds))selected.add(id);
    if(ids.some(id=>!selected.has(id)))continue;
   }
   const records=await reader.memories.readEvidenceIfCurrent(ids);
   if(!records||records.length!==ids.length||records.some(record=>record.privacy.excluded||!withinEvidenceScope(record,scope)))continue;
  }
  const captureIds=(question.materialId?capturesByMaterial.get(question.materialId):undefined)
   ??ids.filter(id=>metaByCaptureId.has(id));
  if(captureIds.length){
   if(shadowedCaptureIds.size>0&&captureIds.every(id=>shadowedCaptureIds.has(id)))continue;
   const metas=captureIds.map(id=>metaByCaptureId.get(id)).filter((rec):rec is NonNullable<typeof rec>=>Boolean(rec));
   if(metas.length>0&&metas.every(rec=>isHistoricalContentBackfill({
    contentAt:sourceContentTime(rec),
    ingestedAt:rec.capturedAt,
    title:rec.windowTitle,
    modifiedAt:rec.provenance?.modifiedAt,
    timeZone,
   },maxBackfillMs)))continue;
  }
  visible.push(i);
 }
 return visible;
}

type QuestionPage=Awaited<ReturnType<OwnerQuestions['page']>>['items'];
function questionLabel(question:QuestionPage[number]){
 const detail=displayText(question.prompt,200);
 return {detail,title:displayText(question.title,80)||displayText(detail,80)};
}

/** The owner projection reads existing card, question and task state. Card
 * feedback is also the sole writer for a bulk dismissal. */
export class AssistantIdeas{
 private readonly records:TaskRecords;
 private readonly revisions:IdeasProjectionRevisions;
 private baseCache?:BaseCacheEntry;
 private readonly viewCache=new Map<string,ViewCacheEntry>();
 private readonly refreshes=new Map<string,Promise<void>>();
 private viewCacheBytes=0;

 constructor(
  private readonly store:EvidenceStore,
  private readonly cards:Pick<AssistantCards,'ideaCandidates'|'feedback'>&Partial<Pick<AssistantCards,'startedIdeaCandidates'|'listAutoArchived'|'restoreAutoArchivedCard'>>,
  private readonly questions:Pick<OwnerQuestions,'page'|'ignoreAll'|'ignoreView'|'markSurfaced'>&Partial<Pick<OwnerQuestions,'invalidation'>>,
  private readonly tasks:Pick<AssistantTasks,'get'>,
  private readonly reader:EvidenceReader,
  private readonly invalidation?:InvalidationCoordinator,
  private readonly extras?:{
   getSettings?:()=>AssistantSettings;
   ownerIdentity?:Pick<OwnerIdentityService,'get'|'view'|'epoch'>;
   defaultTimeZone?:()=>string|Promise<string>;
  },
 ){
  this.records=new TaskRecords(store);
  this.revisions=new IdeasProjectionRevisions(store.db);
 }

 private async authorityEpoch():Promise<string>{
  const coordVersion=this.invalidation?.authorityVersion()??0;
  const qCoord=this.questions.invalidation&&this.questions.invalidation!==this.invalidation?this.questions.invalidation.authorityVersion():0;
  return `${await this.store.deletionRevision()}:${coordVersion}:${qCoord}:${this.reader.authorityEpoch()}`;
 }

 private async revisionState(){
  const {rev,excluded}=await this.revisions.readWithVisibility();
  const auth=await this.authorityEpoch();
  const baseKey=JSON.stringify([rev.baseRevision,auth,excluded]);
  return {rev,auth,baseKey};
 }

 private async snapshot<T>(read:()=>Promise<T>){
  return await this.store.db.transaction(read,{isolation:'repeatable read'});
 }

 private rememberView(key:string,entry:ViewCacheEntry){
  const prior=this.viewCache.get(key);
  if(prior){
   this.viewCacheBytes-=prior.bytes;
   this.viewCache.delete(key);
  }
  if(entry.bytes>MAX_VIEW_CACHE_BYTES)return;
  this.viewCache.set(key,entry);
  this.viewCacheBytes+=entry.bytes;
  while(this.viewCache.size>MAX_VIEW_CACHE_ENTRIES||this.viewCacheBytes>MAX_VIEW_CACHE_BYTES){
   const oldest=this.viewCache.entries().next().value as [string,ViewCacheEntry]|undefined;
   if(!oldest)break;
   this.viewCache.delete(oldest[0]);
   this.viewCacheBytes-=oldest[1].bytes;
  }
 }

 private async questionFilter(questions:QuestionPage):Promise<QuestionFilter>{
  const settings=this.extras?.getSettings?.()??DEFAULT_ASSISTANT_SETTINGS;
  return {active:questions.map(q=>({id:q.id,materialId:q.materialId??undefined,evidenceIds:q.evidence.map(span=>span.id)})),
    deduplicate:settings.dedupCrossSourceContent,maxBackfillMs:settings.backfillDays*86_400_000,timeZone:await this.extras?.defaultTimeZone?.()};
 }

 private async countNavQuestions(){
  const seen=new Set<string>();
  let count=0,cursor:string|undefined;
  do{
   const page=await this.questions.page({state:['open','deferred'],limit:64,cursor});
   if(!page.items.length)break;
   const visible=await visibleQuestionIndexes(this.store,this.reader,await this.questionFilter(page.items));
   for(const index of visible){
    const question=page.items[index]!;
    if(!questionLabel(question).title||question.materialId&&seen.has(question.materialId))continue;
    if(question.materialId)seen.add(question.materialId);
    count++;
   }
   cursor=page.nextCursor??undefined;
  }while(cursor);
  return count;
 }

 private async questionIdeas(scope:QueryScope,seen:QuestionSeen):Promise<IdeaItem[]>{
  const items:IdeaItem[]=[];
  if(scope.evidenceIds?.length===0||scope.kind==='selection'&&scope.sourceIds?.length===0)return items;
  return this.reader.withReadMetadata(async ()=>{
   const seenMaterialIds=new Set<string>();
   let cursor:string|undefined;
   do{
    const page=await this.questions.page({state:['open','deferred'],limit:100,cursor});
    const active=page.items;
    if(!active.length)break;
    for(const index of await visibleQuestionIndexes(this.store,this.reader,await this.questionFilter(active),scope)){
     const question=active[index]!,{detail,title}=questionLabel(question);
     if(!title)continue;
     const updated=Date.parse(question.updatedAt);
     if(Number.isFinite(updated))seen.watermark=Math.max(seen.watermark,updated);
     seen.items.push({id:question.id,revision:question.revision});
     seen.operationIds.add(question.operationId);
     // Collapse legacy multi-chunk questions down to at most 1 displayed entry per Material.
     if(question.materialId){
      if(seenMaterialIds.has(question.materialId))continue;
      seenMaterialIds.add(question.materialId);
     }
     items.push({id:question.id,source:'owner-question',kind:'needs-info',title,detail:detail||undefined,
      revision:question.revision,seq:0,actions:['answer']});
    }
    cursor=page.nextCursor??undefined;
   }while(cursor);
   return items;
  });
 }

 private async startedIdea(card:IdeaCard,scope:QueryScope,activeQuestionOperations:ReadonlySet<string>):Promise<StartedIdea|undefined>{
  if(!card.taskId)return;
  try{
   const {task}=await this.tasks.get(card.taskId,scope);
   if(task.state==='stale')return;
   const record=await this.records.get(card.taskId);
   if(record.state==='stale'||activeQuestionOperations.has(record.operationId))return;
   const title=displayText('goal' in task?task.goal:card.title,80)||displayText(card.body,80);
   if(!title)return;
   const steps=await readOperationProgress(this.store,record.operationId);
   const showStepCount=record.state==='waiting'||record.state==='running'||record.state==='succeeded';
   const progress=showStepCount&&steps?moteText('已完成 {0}/{1}',steps.succeeded,steps.total):taskStatus[record.state]();
   const updatedAt=steps&&Number(steps.updated_at)>Date.parse(record.updatedAt)
    ?new Date(Number(steps.updated_at)).toISOString():record.updatedAt;
   return {taskId:record.id,title,state:record.state,progress,updatedAt};
  }catch(error){
   if(error instanceof StoreError&&[403,404,409,410].includes(error.statusCode))return;
   throw error;
  }
 }

 private async read(
  scope:QueryScope,
  now:number,
  includeStarted=false,
  onSnoozedUntil?:(at:number)=>void,
  includeStartable=includeStarted,
  reusableBase?:BaseCacheEntry,
 ){
  const canIgnoreAll=unfiltered(scope);
  if(canIgnoreAll&&reusableBase&&reusableBase.hasStartable&&includeStartable&&includeStarted){
   const started:StartedIdea[]=[];
   const acceptedCards=this.cards.startedIdeaCandidates
    ?await this.cards.startedIdeaCandidates(scope,now)
    :(await this.cards.ideaCandidates(scope,now,{includeStarted:true,includeStartable:false})).filter(card=>Boolean(card.taskId));
   for(const card of acceptedCards){
    const item=await this.startedIdea(card,scope,reusableBase.questionSeen.operationIds);
    if(item)started.push(item);
   }
   if(reusableBase.nextSnoozeAt<Infinity)onSnoozedUntil?.(reusableBase.nextSnoozeAt);
   return {
    watermark:reusableBase.watermark,
    questionWatermark:reusableBase.questionWatermark,
    mine:[...reusableBase.mine],
    yoursCards:[...reusableBase.yoursCards],
    clarifications:[...reusableBase.clarifications],
    yours:[...reusableBase.yoursCards,...reusableBase.clarifications],
    started,
    questionSeen:reusableBase.questionSeen,
   };
  }
  const mine:IdeaItem[]=[],yoursCards:IdeaItem[]=[],started:StartedIdea[]=[];
  const reuseQuestions=canIgnoreAll&&reusableBase;
  const questionSeen:QuestionSeen=reuseQuestions
   ?reusableBase.questionSeen
   :{watermark:0,items:[],operationIds:new Set<string>()};
  const clarifications=reuseQuestions
   ?[...reusableBase.clarifications]
   :await this.questionIdeas(scope,questionSeen);
  let watermark=0;
  for(const card of await this.cards.ideaCandidates(scope,now,{includeStarted,includeStartable,onSnoozedUntil})){
   if(card.taskId){
    const item=await this.startedIdea(card,scope,questionSeen.operationIds);
    if(item)started.push(item);
    continue;
   }
   const item=cardIdea(card);
   if(!item)continue;
   (item.kind==='suggestion'?mine:yoursCards).push(item);
   // The command has no scope parameter. Only an unfiltered read can
   // supply a watermark for ignoring cards across the owner's scope.
   if(canIgnoreAll)watermark=Math.max(watermark,item.seq);
  }
  return {
   watermark,
   questionWatermark:canIgnoreAll?questionSeen.watermark:0,
   mine,
   yoursCards,
   clarifications,
   yours:[...yoursCards,...clarifications],
   started,
   questionSeen,
  };
 }

 private async viewAt(scope:QueryScope,now:number,recordSurface=false,onSnoozedUntil?:(at:number)=>void,reusableBase?:BaseCacheEntry){
  const {questionSeen,yoursCards,clarifications,...items}=await this.read(scope,now,true,onSnoozedUntil,true,reusableBase);
  const canAnnotate=unfiltered(scope);
  const autoArchived:AutoArchivedItem[]=canAnnotate
   ?(await this.cards.listAutoArchived?.({entityKind:'card',cardKinds:['suggestion','question'],limit:50})??[])
   :[];
  let ownerIdentityNotice:OwnerIdentityNotice|undefined;
  if(canAnnotate&&this.extras?.ownerIdentity&&!this.extras.ownerIdentity.get().confirmed){
   const identity=await this.extras.ownerIdentity.view();
   const hasSignal=clarifications.length>0
    ||identity.inference.pendingOwnerQuestionsCount>0
    ||Boolean(identity.inference.pendingVoiceprintAnchor)
    ||Boolean(identity.inference.canonicalName)
    ||identity.inference.knownPeople.length>0;
   if(hasSignal){
    ownerIdentityNotice={
     confirmed:false,
     canonicalName:identity.inference.canonicalName,
     pendingQuestionsCount:clarifications.length||identity.inference.pendingOwnerQuestionsCount,
     hasVoiceprintCandidate:Boolean(identity.inference.pendingVoiceprintAnchor),
    };
   }
  }
  const payload={
   ...items,
   ...(autoArchived.length?{autoArchived}:{}),
   ...(ownerIdentityNotice?{ownerIdentityNotice}:{}),
  };
  const view=ideasViewSchema.parse({...payload,revision:sha256(JSON.stringify(payload))});
  if(recordSurface&&unfiltered(scope)&&questionSeen.items.length)this.questions.markSurfaced(view.questionWatermark,view.revision,questionSeen.items);
  return {view,questionSeen,yoursCards,clarifications};
 }

 async restoreAutoArchived(id:string){
  if(!this.cards.restoreAutoArchivedCard)throw new StoreError('Auto-archived card restore is unavailable',503);
  return await this.cards.restoreAutoArchivedCard(id);
 }

 private async computeCachedView(scope:QueryScope,locale:string,recordSurface=true):Promise<{view:IdeasView;body:string;etag:string}>{
  const db=this.store.db,now=Date.now(),isUnfiltered=unfiltered(scope);
  const canCache=!db.inTransaction;
  const scopeKey=canonicalRecipeJson(scope);
  if(canCache){
   const state=await this.revisionState();
   const viewKey=JSON.stringify([scopeKey,locale,state.baseKey,state.rev.startedRevision]);
   const hit=this.viewCache.get(viewKey);
   if(hit&&hit.contentRevision===state.rev.contentRevision&&now<hit.nextSnoozeAt){
    this.viewCache.delete(viewKey);
    this.viewCache.set(viewKey,hit);
    if(recordSurface&&isUnfiltered&&hit.questionSeen.length)this.questions.markSurfaced(hit.questionWatermark,hit.view.revision,hit.questionSeen);
    const fence=await this.revisionState();
    if(fence.baseKey===hit.baseKey&&fence.rev.contentRevision===hit.contentRevision&&fence.rev.startedRevision===hit.startedRevision){
     return {view:hit.view,body:hit.body,etag:hit.etag};
    }
   }
  }
  for(let attempt=0;attempt<8;attempt++){
   const attemptNow=attempt===0?now:Date.now();
   const before=canCache?await this.revisionState():undefined;
   const reusableBase=canCache&&isUnfiltered&&before&&this.baseCache&&this.baseCache.baseKey===before.baseKey&&this.baseCache.contentRevision===before.rev.contentRevision&&attemptNow<this.baseCache.nextSnoozeAt
    ?this.baseCache
    :undefined;
   let nextSnoozeAt=Infinity;
   const computed=await this.snapshot(async()=>await this.viewAt(scope,attemptNow,recordSurface,at=>{if(at<nextSnoozeAt)nextSnoozeAt=at;},reusableBase));
   const {body,etag}=computeJsonEtag(computed.view);
   if(!canCache)return {view:computed.view,body,etag};
   const after=await this.revisionState();
   if(before&&(after.baseKey!==before.baseKey||after.rev.contentRevision!==before.rev.contentRevision||after.rev.startedRevision!==before.rev.startedRevision)){
    continue;
   }
   if(isUnfiltered){
    this.baseCache={
     visibilityFence:JSON.stringify(await projectionFence(db)),
     baseKey:after.baseKey,
     contentRevision:after.rev.contentRevision,
     mine:computed.view.mine,
     yoursCards:computed.yoursCards,
     clarifications:computed.clarifications,
     watermark:computed.view.watermark,
     questionWatermark:computed.view.questionWatermark,
     questionSeen:computed.questionSeen,
     hasStartable:true,
     nextSnoozeAt,
    };
   }
   const viewKey=JSON.stringify([scopeKey,locale,after.baseKey,after.rev.startedRevision]);
   this.rememberView(viewKey,{
    baseKey:after.baseKey,
    contentRevision:after.rev.contentRevision,
    startedRevision:after.rev.startedRevision,
    view:computed.view,
    body,
    etag,
    questionWatermark:computed.view.questionWatermark,
    questionSeen:computed.questionSeen.items,
    nextSnoozeAt,
    bytes:Buffer.byteLength(body),
   });
   return {view:computed.view,body,etag};
  }
  throw new StoreError('Ideas changed during read',409);
 }

 async view(scope:QueryScope):Promise<IdeasView>{
  return structuredClone((await this.computeCachedView(scope,requestLocale.getStore()??'')).view);
 }

 async viewResponse(scope:QueryScope,locale=requestLocale.getStore()??''):Promise<{body:string;etag:string}>{
  const {body,etag}=await this.computeCachedView(scope,locale);
  return {body,etag};
 }

 private revalidate(viewKey:string,scope:QueryScope,locale:string):void{
  if(this.refreshes.has(viewKey))return;
  const work=(async()=>{
   await yieldTurn();
   await this.computeCachedView(scope,locale,false);
  })().catch(()=>{});
  this.refreshes.set(viewKey,work);
  void work.finally(()=>{if(this.refreshes.get(viewKey)===work)this.refreshes.delete(viewKey);});
 }

 async viewResponseSwr(scope:QueryScope,locale=requestLocale.getStore()??'',force=false):Promise<{body:string;etag:string;stale:boolean}>{
  const now=Date.now(),scopeKey=canonicalRecipeJson(scope),isUnfiltered=unfiltered(scope);
  if(!force&&!this.store.db.inTransaction){
   const state=await this.revisionState();
   const viewKey=JSON.stringify([scopeKey,locale,state.baseKey,state.rev.startedRevision]);
   const hit=this.viewCache.get(viewKey);
   if(hit&&hit.contentRevision!==state.rev.contentRevision&&now<hit.nextSnoozeAt){
    this.viewCache.delete(viewKey);this.viewCache.set(viewKey,hit);
    if(isUnfiltered&&hit.questionSeen.length)this.questions.markSurfaced(hit.questionWatermark,hit.view.revision,hit.questionSeen);
    const fence=await this.revisionState();
    if(fence.baseKey===hit.baseKey&&fence.rev.startedRevision===hit.startedRevision&&fence.rev.contentRevision!==hit.contentRevision){
     this.revalidate(viewKey,scope,locale);
     return {body:hit.body,etag:hit.etag,stale:true};
    }
   }
  }
  return {...await this.computeCachedView(scope,locale),stale:false};
 }

 registerBadge(){
  return registerNavIdeas(this.store.db,{
   authority:()=>[this.reader.authorityEpoch(),this.invalidation?.authorityVersion(),this.questions.invalidation?.authorityVersion()],
   cards:async now=>await countIdeaCards(this.cards,now),
   cached:async now=>{
    const cached=this.baseCache;
    if(!cached||now>=cached.nextSnoozeAt||cached.visibilityFence!==JSON.stringify(await projectionFence(this.store.db))||
       cached.baseKey!==(await this.revisionState()).baseKey)return;
    return {count:cached.mine.length+cached.yoursCards.length+cached.clarifications.length,nextSnoozeAt:cached.nextSnoozeAt};
   },
   questions:async ()=>await this.countNavQuestions(),
  });
 }
 async count():Promise<number>{
  const db=this.store.db,now=Date.now(),canCache=!db.inTransaction;
  if(canCache){
   const state=await this.revisionState();
   if(this.baseCache&&this.baseCache.baseKey===state.baseKey&&this.baseCache.contentRevision===state.rev.contentRevision&&now<this.baseCache.nextSnoozeAt){
    return this.baseCache.mine.length+this.baseCache.yoursCards.length+this.baseCache.clarifications.length;
   }
  }
  for(let attempt=0;attempt<8;attempt++){
   const attemptNow=attempt===0?now:Date.now();
   const before=canCache?await this.revisionState():undefined;
   let nextSnoozeAt=Infinity;
   const data=await this.snapshot(async()=>await this.read(all,attemptNow,false,at=>{if(at<nextSnoozeAt)nextSnoozeAt=at;},false));
   const total=data.mine.length+data.yours.length;
   if(!canCache)return total;
   const after=await this.revisionState();
   if(before&&(after.baseKey!==before.baseKey||after.rev.contentRevision!==before.rev.contentRevision||after.rev.startedRevision!==before.rev.startedRevision)){
    continue;
   }
   this.baseCache={
    visibilityFence:JSON.stringify(await projectionFence(db)),
    baseKey:after.baseKey,
    contentRevision:after.rev.contentRevision,
    mine:data.mine,
    yoursCards:data.yoursCards,
    clarifications:data.clarifications,
    watermark:data.watermark,
    questionWatermark:data.questionWatermark,
    questionSeen:data.questionSeen,
    hasStartable:false,
    nextSnoozeAt,
   };
   return total;
  }
  throw new StoreError('Ideas changed during read',409);
 }

 async ignoreAll({upToSeq,upToQuestionAt,viewRevision}:IdeasIgnoreAllInput):Promise<IdeasIgnoreAllResult>{
  return await this.store.db.transaction(async()=>{
   const now=Date.now();
   let ignored=0;
   for(const card of await this.cards.ideaCandidates(all,now,{upToSeq,includeStartable:false})){
    if(!cardIdea(card))continue;
    await this.cards.feedback(card.id,{action:'ignore',expectedRevision:card.revision},all);
    ignored++;
   }
   if(upToQuestionAt!==undefined)ignored+=viewRevision?await this.questions.ignoreView(viewRevision):await this.questions.ignoreAll(upToQuestionAt);
   return {ignored,revision:(await this.viewAt(all,now)).view.revision};
  });
 }
}

export async function countIdeaCards(cards:Pick<AssistantCards,'ideaCandidates'>,now:number){
 let count=0,nextSnoozeAt=Infinity;
 await cards.ideaCandidates(all,now,{includeStartable:false,
  onSnoozedUntil:at=>{nextSnoozeAt=Math.min(nextSnoozeAt,at);},
  onBatch:items=>{for(const item of items)if(cardIdea(item))count++;}});
 return {count,nextSnoozeAt};
}

export function registerAssistantIdeaRoutes(app:FastifyInstance,ideas:AssistantIdeas,owner:(request:FastifyRequest)=>void,scope?:PluginResourceScope){
 scope?.defer(ideas.registerBadge());
 app.get('/api/assistant/ideas',async(request,reply)=>{
  owner(request);
  const {scope:queryScope,refresh}=ideasQuerySchema.parse(request.query);
  const {body,etag,stale}=await ideas.viewResponseSwr(queryScope,requestLocale.getStore()??'',refresh==='1');
  reply.header('Cache-Control','no-store').header('ETag',etag).header('X-Ideas-Stale',stale?'1':'0');
  if(etagMatches(request.headers['if-none-match'],etag))return reply.code(304).send();
  return reply.type('application/json; charset=utf-8').send(body);
 });
 app.post('/api/assistant/ideas/ignore-all',{bodyLimit:16384},async request=>{
  owner(request);
  return await ideas.ignoreAll(ideasIgnoreAllInputSchema.parse(request.body));
 });
 app.post('/api/assistant/ideas/auto-archived/:id/restore',{bodyLimit:1024},async(request,reply)=>{
  owner(request);
  const id=z.object({id:z.string().uuid()}).parse(request.params).id;
  return reply.header('Cache-Control','no-store').send(await ideas.restoreAutoArchived(id));
 });
}
