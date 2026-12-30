import {isAbsentSource} from './sources.js';
import {asyncFlatMap,asyncMap} from './async-collections.js';
import {createHash,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {Temporal} from '@js-temporal/polyfill';
import {z} from 'zod';
import {activityUpdateSchema,codingNextStepSchema,evidenceDependenciesSchema,goalRecordingDetailsSchema,ownerQuestionEvidenceSchema,parseEvidenceId,parseEvidenceRef,queryScopeSchema,sourceContentTime,sourceContextDeclarationSchema,type AssistantEvidenceOrigin,type AutoArchivedItem,type AutoArchivedReasonCode,type CaptureRecord,type FeedCategoryCount,type FeedItem,type FeedPage,type FeedQuery,type GoalRecordingItem,type QueryScope,type SourceContextDeclaration} from '@mote/shared';
import {StoreError,sha256,type EvidenceStore as Store} from './evidence-store.js';
import {type EvidenceReader,withinEvidenceScope} from './evidence-reader.js';
import {effectiveContentTimeMs,isHistoricalContentBackfill} from '@mote/shared';
import {retireTaskRecords,taskEvidenceIds,taskSelectionAllows,validateTaskDependencies} from './task-evidence.js';
import {EVIDENCE_LINK_OWNER,EVIDENCE_LINK_ROLE,EVIDENCE_LINK_TARGET,addEvidenceLinks,cardContextRole,cardEvidenceRole,listEvidenceLinkTargets} from './evidence-links.js';
import {onAssistantCardFeedbackInserted,onAssistantCardHeadUpdated} from './assistant-card-storage.js';
import {FOLLOWUP_REVISION,projectionFence,ASSISTANT_REVISION,IDEAS_BASE_REVISION,IDEAS_CONTENT_REVISION,IDEAS_STARTED_REVISION,LIBRARY_REVISION,bumpProjectionRevision,readProjectionRevision} from './projection-revisions.js';
import {TaskRecords,type AssertTaskCurrent} from './task-records.js';
import {scopeContainsSaved} from './query-scope.js';
import {parseStoredJson} from './private-storage.js';
import {canonicalRecipeJson} from './recipe-contract.js';
import {assertSourceContextDependencies,sourceContextDependenciesCurrent} from './source-context-lineage.js';
import {codingMessageProof} from './coding-session-context.js';
import {activityUpdate} from './assistant-card-output.js';
import {mobileFeedDisposition,type FeedDisposition} from './assistant-mobile-feed.js';
import {admittedSlots,extendWindow,notificationCardIds,notificationWindow,type NotificationWindow} from './assistant-notifications.js';
import {notificationSettingsSchema,type NotificationSettings} from './notification-configuration.js';
import {allocateSequence,type PgTransaction} from './pg-database.js';
import {lockEvidence} from './pg-evidence.js';
import {moteText} from './i18n.js';
import {currentObservation,originalMail,reviewCondition} from './assistant-review-facts.js';
import {DEFAULT_ASSISTANT_SETTINGS} from './assistant-configuration.js';

const utc=(column:string)=>`to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const cardColumns=(a:string)=>`${a}.seq,${a}.id,${a}.cursor_key,${a}.kind,${a}.matter_id,${a}.revision,${a}.current_version,
 ${a}.state,${a}.accepted_task_id,${utc(a+'.read_at')} AS read_at,${utc(a+'.created_at')} AS created_at,${utc(a+'.updated_at')} AS updated_at`;
const versionColumns=`v.seq,v.card_id,v.version,v.request_hash,v.state,v.stale,v.private_json::text,${utc('v.created_at')} AS created_at`;
const feedbackColumns=`seq,version,action,stale,private_json::text,${utc('created_at')} AS created_at`;
const cardKind=z.enum(['activity','suggestion','briefing','artifact','question','topic']);
const cardState=z.enum(['open','resolved']);
const uuid=z.string().uuid();
const version=z.string().min(1).max(200);
const revision=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const text=z.string().min(1).max(32000).refine(value=>value.trim().length>0,'Text cannot be blank');
/** Model-supplied feed annotations are optional display evidence, not identity.
 * An invalid value is dropped instead of rejecting the card around it. */
const feedFieldLimits={category:8,subject:40,action:16,gist:120} as const;
type FeedFields=Pick<FeedItem,'track'|'sourceApp'|'category'|'subject'|'action'|'gist'>;
type FeedPosition={at:string;id:string;cardSeq?:number;insight?:{at:string;id:string}};
type FeedEntry={at:number;position:FeedPosition;item?:FeedItem;card?:{row:CardRow;visible:VisibleVersion;fields:FeedFields}};
const feedControl=/[\u0000-\u001f\u007f]/;
const feedDocumentControl=/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
function feedText(value:unknown,max:number){
 if(typeof value!=='string')return;
 const trimmed=value.trim();
 if(!trimmed||trimmed.length>max||feedControl.test(trimmed))return;
 return trimmed;
}
function feedDocument(value:unknown){
 return typeof value==='string'?value.replace(feedDocumentControl,' ').trim():'';
}
function feedFields(value:{category?:string;subject?:string;action?:string;gist?:string}):FeedFields{
 const fields:FeedFields={};
 for(const key of ['category','subject','action','gist'] as const){
  const field=feedText(value[key],feedFieldLimits[key]);
  if(field!==undefined)fields[key]=field;
 }
 return fields;
}
function feedMatch(query:string,values:readonly (string|undefined)[]){
 const needle=query.toLocaleLowerCase();
 return values.some(value=>value?.toLocaleLowerCase().includes(needle));
}
type FeedWindowBounds={from?:number;to?:number};
function feedWindow(window:FeedQuery['window'],timeZone:string,now:string):FeedWindowBounds{
 const instant=Temporal.Instant.from(now),local=instant.toZonedDateTimeISO(timeZone),today=local.toPlainDate();
 const start=(date:Temporal.PlainDate)=>date.toZonedDateTime({timeZone,plainTime:Temporal.PlainTime.from('00:00')}).epochMilliseconds;
 const week=today.subtract({days:(today.dayOfWeek+6)%7});
 if(window==='earlier')return {to:start(week)};
 const from=window==='today'?today:window==='3d'?today.subtract({days:2}):week;
 return {from:start(from),to:start(today.add({days:1}))};
}
async function assertPublicationCurrent(check:AssertTaskCurrent,ids:readonly string[]){
 if(typeof check!=='function')throw new StoreError('Card publication requires current-state validation',409);
 await check(ids);
}
const publishSchema=z.object({
 id:uuid,kind:cardKind,matterId:uuid.nullable(),version,state:cardState,
 title:z.string().min(1).max(500),body:text,
 reminderReason:z.string().min(1).max(2000).refine(value=>value.trim().length>0).optional(),
 codingNextStep:codingNextStepSchema.optional(),
 recording:goalRecordingDetailsSchema.optional(),
 activity:activityUpdateSchema.optional(),
 category:z.string().max(32000).optional(),subject:z.string().max(32000).optional(),
 action:z.string().max(32000).optional(),gist:z.string().max(32000).optional(),
 evidence:z.array(ownerQuestionEvidenceSchema.extend({id:uuid})).max(100),
 evidenceDependencies:evidenceDependenciesSchema,sourceContextDependencies:z.array(sourceContextDeclarationSchema).optional(),
}).strict();
export type AssistantCardPublication=z.infer<typeof publishSchema>;
export const assistantCardFeedbackSchema=z.object({
 expectedRevision:revision,action:z.enum(['read','later','ignore','correct','never_remind']),
 note:z.string().min(1).max(8000).refine(value=>value.trim().length>0).optional(),
 until:z.string().datetime({offset:true}).optional(),remind:z.literal(true).optional(),
}).strict().superRefine((value,ctx)=>{
 if(value.remind&&!value.until)ctx.addIssue({code:z.ZodIssueCode.custom,message:'Choose a reminder time'});
 if(value.action==='correct'&&!value.note)ctx.addIssue({code:z.ZodIssueCode.custom,message:'A correction needs an explanation'});
 if(value.action==='read'&&(value.note||value.until)||value.until&&value.action!=='later')ctx.addIssue({code:z.ZodIssueCode.custom,message:'Feedback fields do not match the action'});
});
export type AssistantCardFeedback=z.infer<typeof assistantCardFeedbackSchema>;
type CardRow={seq:number;id:string;cursor_key:string;kind:z.infer<typeof cardKind>;matter_id:string|null;revision:number;current_version:string;state:'open'|'resolved'|'stale';accepted_task_id:string|null;read_at:string|null;created_at:string;updated_at:string};
type VersionRow={seq:number;card_id:string;version:string;request_hash:string;state:'open'|'resolved';stale:boolean;private_json:string|null;created_at:string};
type Body=Pick<AssistantCardPublication,'title'|'body'|'evidence'|'sourceContextDependencies'|'reminderReason'|'codingNextStep'|'recording'|'activity'|'category'|'subject'|'action'|'gist'>&Pick<FeedItem,'track'|'sourceApp'>&{historicalEvidenceIds?:string[];preparationScope?:QueryScope};
type ReminderTiming={scheduledAt:string;expiresAt?:string;captureId?:string;pausedAt?:string};
type VisibleVersion={snapshot:VersionRow;body:Body;ids:string[];reminder?:ReminderTiming};
type ReviewEvidence={
 current:Map<string,CaptureRecord[]>;historical:Map<string,CaptureRecord[]>;selection?:Set<string>;
 checks?:{
  groups:Map<string,boolean>;referenceSources:Set<string>;contentSources:Set<string>;
  withdrawnIds:Map<string,boolean>;memoryIds:Map<string,{present:boolean;unpublished:boolean}>;
  allowedDirectCurrent:Map<string,boolean>;allowedDirectHistorical:Map<string,boolean>;
 };
};
type FeedbackDetail={note?:string;until?:string;remind?:true;previousReadAt?:string;stoppedReminder?:ReminderTiming};
type FeedbackRow={seq:number;version:string;action:Exclude<AssistantCardFeedback['action'],'read'>;stale:boolean;private_json:string|null;created_at:string};
type NotificationCandidate={track:FeedItem['track'];id:string;revision:number;title:string;reason:string;state:CardRow['state'];readAt:string|null;
 feedback:{action:FeedbackRow['action'];until?:string;remind?:true;previousReadAt?:string;createdAt:string;replacedAt?:string}[];
 origin?:string;currentVersionAt:string;expiresAt?:string;pausedAt?:string};
type IdeaCard={
 id:string;kind:'suggestion'|'question';seq:number;revision:number;title:string;body:string;
 taskId:string|null;startable:boolean;
};

/** Only the domain caller chooses object identity and semantic updates. This
 * store handles conditional publication and disclosure; it never generates a
 * proposal, task, notification or authorization. */
export class AssistantCardReadConflict extends StoreError {
 constructor(){super('Assistant card evidence changed',409);}
}

export class AssistantCards {
 constructor(private readonly store:Store,private readonly reader:EvidenceReader,private readonly now=()=>new Date().toISOString(),
  private readonly reminders?:{
   timing(id:string,scope:QueryScope,notification?:{declinedAt?:string}):Promise<ReminderTiming|undefined>;
   feedback<T>(id:string,scope:QueryScope,stop:boolean,write:()=>Promise<T>):Promise<T>;
  }){}
 private async transaction<T>(run:(tx:PgTransaction)=>Promise<T>){
  return await this.store.db.transaction(async tx=>{
   await lockEvidence(tx,['assistant:cards']);
   return await run(tx);
  });
 }
 private async readFence(){
  const [assistant,library,removed,policy]=await Promise.all([
   readProjectionRevision(this.store.db,ASSISTANT_REVISION),readProjectionRevision(this.store.db,LIBRARY_REVISION),this.store.deletionRevision(),
   readProjectionRevision(this.store.db,IDEAS_BASE_REVISION),
  ]);
  return JSON.stringify([assistant,library,removed,policy,this.reader.authorityEpoch(),this.store.invalidation.authorityVersion()]);
 }
 private async read<T>(load:()=>Promise<T>){
  // A background publication can move a shared projection during hydration.
  // Discard that read in full and repeat the scoped checks on fresh data.
  // One capture can publish separate library, material and assistant revisions.
  for(let attempt=0;attempt<8;attempt++){
   const before=await this.readFence();
   const value=await load();
   if(before===await this.readFence())return value;
  }
  throw new AssistantCardReadConflict();
 }
 private async row(id:string):Promise<CardRow>{
  const row=await this.store.db.get(`SELECT ${cardColumns('c')} FROM assistant_cards c WHERE id=$1`,[uuid.parse(id)]) as CardRow|undefined;
  if(!row)throw new StoreError('Assistant card not found',404);return row;
 }
 private async versionRow(id:string,selected:string):Promise<VersionRow|undefined>{
  return await this.store.db.get(`SELECT ${versionColumns} FROM assistant_card_versions v WHERE card_id=$1 AND version=$2`,[id,selected]) as VersionRow|undefined;
 }
 private async ids(id:string,selected:string):Promise<string[]>{
  return await listEvidenceLinkTargets(this.store.db,EVIDENCE_LINK_OWNER.assistantCard,id,EVIDENCE_LINK_TARGET.item,cardEvidenceRole(selected));
 }
 private async readEvidence(ids:readonly string[],historical:boolean,review?:ReviewEvidence){
  const read=async (selection:readonly string[])=>historical?await this.reader.memories.readEvidence([...selection],{historical:true}):await this.reader.memories.readEvidenceIfCurrent(selection);
  if(!review)return await read(ids);
  const records=historical?review.historical:review.current,missing=ids.filter(id=>!records.has(id));
  if(missing.length){
   const loaded=await read(missing);
   if(!loaded)return;
   for(const id of missing)records.set(id,[]);
   for(const record of loaded)records.get(record.id)?.push(record);
  }
  return ids.flatMap(id=>records.get(id)??[]);
 }
 private async valid(ids:readonly string[],scope:QueryScope,historical=false,sourceIds:readonly string[]=[],review?:ReviewEvidence):Promise<boolean>{
  // The internal review owns one scope and one PostgreSQL snapshot. Authority
  // can depend on the complete group of originals, including its source pins.
  if(!review?.checks)return await this.validateEvidence(ids,scope,historical,sourceIds,review);
  const key=JSON.stringify([historical,ids,sourceIds]);
  const previous=review.checks.groups.get(key);
  if(previous!==undefined)return previous;
  const allowed=await this.validateEvidence(ids,scope,historical,sourceIds,review);
  review.checks.groups.set(key,allowed);
  return allowed;
 }
 private async validateEvidence(ids:readonly string[],scope:QueryScope,historical:boolean,sourceIds:readonly string[],review?:ReviewEvidence):Promise<boolean>{
  // Empty selections remain empty, including cards with no evidence.
  if(scope.kind==='selection'&&((scope.sourceIds&&scope.sourceIds.length===0)||(scope.evidenceIds&&scope.evidenceIds.length===0)))return false;
  const explicit=scope.evidenceIds;
  const selected=explicit&&(review?.selection??new Set(await taskEvidenceIds(this.store,{version:1,complete:true,ids:explicit})));
  const selectedRecord=async (id:string)=>{
   if(!explicit||!selected||selected.has(id))return true;
   if(!await taskSelectionAllows(this.store,id,explicit))return false;
   selected.add(id);
   return true;
  };
  if(selected){
   if(review)review.selection=selected;
   const outside=ids.filter(id=>!selected.has(id));
   // Large historical cards can hold thousands of dependencies. Probe a small
   // out-of-scope slice first so non-matching cards reject without decoding
   // every record or running policy checks across thousands of IDs.
   if(outside.length>32){
    for(let offset=0;offset<outside.length;offset+=32){
     const probe=await this.readEvidence(outside.slice(offset,offset+32),historical,review);
     if(!probe)return false;
     for(const record of probe)if(!await selectedRecord(record.id))return false;
    }
   }
  }
  if(review?.checks){
   const checks=review.checks;
   const unknownWithdrawn=ids.filter(id=>!checks.withdrawnIds.has(id));
   if(unknownWithdrawn.length){
    if(await this.reader.hasWithdrawnMemory(unknownWithdrawn)){
     if(unknownWithdrawn.length===1)checks.withdrawnIds.set(unknownWithdrawn[0]!,true);
     return false;
    }
    for(const id of unknownWithdrawn)checks.withdrawnIds.set(id,false);
   }else if(ids.some(id=>checks.withdrawnIds.get(id))){return false;}
   const unknownMem=ids.filter(id=>!checks.memoryIds.has(id));
   if(unknownMem.length){
    for(const id of unknownMem)checks.memoryIds.set(id,{present:false,unpublished:false});
    for(const row of await this.store.db.all(`SELECT id,status!='published' OR superseded_by IS NOT NULL AS unpub FROM memories WHERE id=ANY($1)`,[unknownMem]) as {id:string;unpub:boolean}[]){
     checks.memoryIds.set(row.id,{present:true,unpublished:Boolean(row.unpub)});
    }
   }
   let hasMemory=false;
   for(const id of ids){
    const info=checks.memoryIds.get(id);
    if(info?.present){hasMemory=true;if(!historical&&info.unpublished)return false;}
   }
   const allowedMap=historical?checks.allowedDirectHistorical:checks.allowedDirectCurrent;
   if(hasMemory){
    const cardMemoryIds:string[]=[],unknownMemories:string[]=[],unknownDirect:string[]=[];
    for(const id of ids){
     if(checks.memoryIds.get(id)?.present){
      cardMemoryIds.push(id);
      if(allowedMap.get(id)!==true)unknownMemories.push(id);
     }else if(allowedMap.get(id)!==true){
      unknownDirect.push(id);
     }
    }
    if(unknownDirect.length){
     if(await this.reader.contextDependenciesAllowed(unknownDirect,undefined,historical)){
      for(const id of unknownDirect)allowedMap.set(id,true);
      if(unknownMemories.length){
       if(!await this.reader.contextDependenciesAllowed(unknownMemories,undefined,historical))return false;
       for(const id of unknownMemories)allowedMap.set(id,true);
      }
     }else if(!await this.reader.contextDependenciesAllowed([...unknownDirect,...cardMemoryIds],undefined,historical)){
      return false;
     }
    }else if(unknownMemories.length){
     if(!await this.reader.contextDependenciesAllowed(unknownMemories,undefined,historical))return false;
     for(const id of unknownMemories)allowedMap.set(id,true);
    }
   }else{
    const unknownAllowed:string[]=[];
    for(const id of ids){
     const cached=allowedMap.get(id);
     if(cached===false)return false;
     if(cached===undefined)unknownAllowed.push(id);
    }
    if(unknownAllowed.length){
     if(!await this.reader.contextDependenciesAllowed(unknownAllowed,undefined,historical)){
      if(unknownAllowed.length===1)allowedMap.set(unknownAllowed[0]!,false);
      return false;
     }
     for(const id of unknownAllowed)allowedMap.set(id,true);
    }
   }
  }else{
   if(await this.reader.hasWithdrawnMemory(ids))return false;
   if(!await this.reader.contextDependenciesAllowed(ids,undefined,historical))return false;
   if(!historical&&await this.store.db.get(`SELECT 1 FROM memories WHERE id=ANY($1)
    AND (status!='published' OR superseded_by IS NOT NULL) LIMIT 1`,[ids]))return false;
  }
  const records=await this.readEvidence(ids,historical,review);
  if(!records)return false;
  const scoped=scope.kind==='selection'||scope.deviceId!==undefined||scope.after!==undefined||scope.before!==undefined||scope.evidenceIds!==undefined;
  if(ids.length>0&&!records.length)return false;
  if(scoped&&!records.length&&(!sourceIds.length||scope.deviceId!==undefined||scope.after!==undefined||scope.before!==undefined||scope.evidenceIds!==undefined))return false;
  for(const record of records){
   if(record.privacy?.excluded||!withinEvidenceScope(record,scope))return false;
   const sourceId=record.provenance?.sourceId;
   const checked=record.provenance?.layer==='reference'?review?.checks?.referenceSources:review?.checks?.contentSources;
   if(sourceId&&!checked?.has(sourceId)){
    if(await this.store.db.get(`SELECT 1 FROM sources WHERE id=$1 AND config_json->>'id' IS NOT NULL AND
     (NOT enabled OR (config_json->>'retention'='reference' AND $2::text IS DISTINCT FROM 'reference'))`,[sourceId,record.provenance?.layer??null]))return false;
    checked?.add(sourceId);
   }
   if(scope.kind==='selection'&&scope.sourceIds!==undefined&&(!record.provenance?.sourceId||!scope.sourceIds.includes(record.provenance.sourceId)))return false;
   if(selected&&!await selectedRecord(record.id))return false;
  }
  for(const sourceId of sourceIds){
   try{if(!(await this.reader.sources.getSource(sourceId)).enabled)return false;}catch(error){if(!isAbsentSource(error))throw error;return false;}
   if(scope.kind==='selection'&&scope.sourceIds!==undefined&&!scope.sourceIds.includes(sourceId))return false;
   if((scope.deviceId!==undefined||scope.after!==undefined||scope.before!==undefined||scope.evidenceIds!==undefined)&&!records.some(record=>record.provenance?.sourceId===sourceId))return false;
  }
  return true;
 }
 /** A live file comparison can include a retained predecessor. Only the
  * version's declared predecessors may use the historical evidence reader. */
 private async validLineage(ids:readonly string[],scope:QueryScope,sourceIds:readonly string[],historicalIds:readonly string[]=[],stale=false,review?:ReviewEvidence){
  if(!historicalIds.length)return this.valid(ids,scope,stale,sourceIds,review);
  const current=new Set(ids);
  for(const id of historicalIds)if(!current.delete(id))return false;
  return await this.valid([...current],scope,stale,sourceIds,review)&&await this.valid(historicalIds,scope,true,sourceIds,review);
 }
 private async assertValid(ids:readonly string[],scope:QueryScope,sourceIds:readonly string[]=[],historicalIds:readonly string[]=[]){
  if(!await this.validLineage(ids,scope,sourceIds,historicalIds))throw new StoreError('Assistant card evidence or scope changed',409);
 }
 private payload(row:VersionRow):Body{
  if(row.private_json===null)throw new StoreError('Assistant card version is unavailable',409);
  const body=parseStoredJson<Body>(row.private_json);
  // Never display or authorize an old model rationale. Preserve a possible
  // condition only until its original witnesses can be re-read in scope.
  if(row.version.startsWith('followup:')&&body.reminderReason&&(row.stale||row.state!=='open'||!reviewCondition(body.evidence)))delete body.reminderReason;
  return body;
 }
 private async currentReviewCondition(body:Body,ids:readonly string[],review?:ReviewEvidence){
  const condition=reviewCondition(body.evidence);
  if(!condition)return false;
  const records=await this.readEvidence(body.evidence.map(span=>span.id),false,review);
  const witness=(proof:{id:string})=>ids.includes(proof.id)&&!body.historicalEvidenceIds?.includes(proof.id)?
   records?.find(record=>record.id===proof.id):undefined;
  const current=witness(condition.current);
  if(!current||!currentObservation(current.ocrText,condition))return false;
  const file=current.source==='file'||current.appId==='mote.material'&&current.provenance?.uri?.includes('#chunk:');
  if(!condition.requirement)return Boolean(file);
  const rule=witness(condition.requirement);
  const authored=(record:CaptureRecord)=>record.source==='note'&&!record.provenance||
   record.appId==='mote.material'&&record.provenance?.document?.contentRole==='authored';
  if(!rule||!authored(rule)||rule.ocrText.trim()!==condition.requirement.quote.trim())return false;
  if(file)return true;
  // Older reviews can have two native notes and no change snapshot.
  // Recheck both witnesses without promoting an ordinary Later to consent.
  const original=authored(current)&&current.ocrText.trim()===condition.current.quote.trim()?current:
   originalMail(current,await this.readEvidence(ids.filter(id=>!body.historicalEvidenceIds?.includes(id)),false,review)??[]);
  return Boolean(original&&!isHistoricalContentBackfill({contentAt:sourceContentTime(original),
   ingestedAt:original.receivedAt,title:original.windowTitle},DEFAULT_ASSISTANT_SETTINGS.backfillDays*86_400_000));
 }
 private publicBody(body:Body){
  const {historicalEvidenceIds:_,preparationScope:__scope,category:__category,subject:__subject,action:__action,gist:__gist,...visible}=body;
  return {...visible,...feedFields(body)};
 }
 private async evidenceOrigins(evidence:Body['evidence'],historical=false):Promise<AssistantEvidenceOrigin[]>{
  const ids=[...new Set(evidence.map(proof=>proof.id))];
  const originals=historical?await this.readEvidence(ids,true)??[]:await this.reader.memories.readCurrentEvidence(ids);
  const records=new Map(originals.map(record=>[record.id,record])),sources=new Map((await this.reader.sources.listSources()).map(source=>[source.id,source.name]));
  return evidence.flatMap(proof=>{
   const record=records.get(proof.id);
   if(!record)return [];
   const source=record.provenance,provider=source?.document?.coding?.provider,message=codingMessageProof(record,proof);
   const speaker=message?.speaker==='user'&&record.attributionContext?.ownerRelation==='owner'?'owner':message?.speaker;
   const recordedAt=message?.recordedAt??source?.document?.recordedAt;
   const sourceName=source&&sources.get(source.sourceId);
   return [{id:proof.id,offset:proof.offset,...(source?{sourceId:source.sourceId}:{}),...(provider?{provider}:{}),
    ...(speaker?{speaker}:{}),...(recordedAt?{recordedAt}:{}),...(!provider&&(sourceName??record.appName)?{appName:sourceName??record.appName}:{})}];
  });
 }
 /** Leave earlier Coding suggestions accessible as history. A previously
  * accepted card remains visible so a running task keeps its home. */
 private async feedEligible(row:CardRow,body:Body,noCodingOriginals=false){
  if(row.kind==='topic'||row.current_version.startsWith('routine-result:')&&!row.accepted_task_id)return false;
  if(row.kind!=='suggestion'||row.accepted_task_id||body.codingNextStep||!body.evidence.length)return true;
  if(noCodingOriginals)return true;
  return !await this.reader.hasCodingOriginals(body.evidence.map(item=>item.id));
 }
 private async disposition({body,ids}:VisibleVersion):Promise<FeedDisposition>{
  if(body.track==='main'||body.track==='browsing')return {track:body.track,sourceApp:feedText(body.sourceApp,80)};
  return await mobileFeedDisposition(this.store.db,body,ids);
 }
 /** A superseded clock can prove continuity only. Never return its content
  * to a card reader, including the owner's version history. */
 private async authorizedReminderPredecessor(row:VersionRow|undefined,scope:QueryScope,captureId:string,review?:ReviewEvidence){
  if(!row?.stale||!row.private_json||row.state!=='open'||!row.version.startsWith('reminder:'))return false;
  const receipt='reminder:'+row.card_id,ids=await this.ids(row.card_id,row.version);
  if(!ids.length||ids.includes(captureId)||!await this.valid(ids,scope,true,[],review))return false;
  const body=this.payload(row),priorId=body.evidence[0]?.id;
  return Boolean(body.reminderReason&&priorId&&body.evidence.length===1&&ids.includes(priorId)&&
   !body.sourceContextDependencies?.length&&(row.version===receipt||row.version===receipt+':'+priorId));
 }
 private async preparationVisible(row:VersionRow,body:Body,scope:QueryScope){
  // Older publications predate the private scope. Match the immutable task
  // and occurrence, never the editable rule or the mutable accepted-task link.
  const saved=body.preparationScope??(await this.store.db.get(`SELECT t.input_json#>'{request,scope}' AS scope
   FROM assistant_routine_occurrences o JOIN task_records t ON t.id=o.task_id AND t.request_id=o.request_id
   WHERE o.request_id=$1 AND 'routine-result:'||t.id=$2 AND t.kind='assistant.task'`,[row.card_id,row.version]))?.scope;
  const parsed=queryScopeSchema.safeParse(saved);
  return parsed.success&&scopeContainsSaved(scope,parsed.data);
 }
 private async visibleVersion(row:VersionRow,scope:QueryScope,requireReminder=false,review?:ReviewEvidence,preloaded?:{body?:Body;ids?:string[];notification?:{declinedAt?:string}}):Promise<VisibleVersion|undefined>{
  if(!row.private_json||row.stale&&row.version.startsWith('reminder:'))return;
  const body=preloaded?.body??this.payload(row);
  if(requireReminder&&!body.reminderReason)return;
  if(row.version.startsWith('routine-result:')&&!await this.preparationVisible(row,body,scope))return;
  const pins=body.sourceContextDependencies??[],ids=preloaded?.ids??await this.ids(row.card_id,row.version);
  const sources=pins.map(pin=>pin.sourceId);
  if(!await this.validLineage(ids,scope,sources,body.historicalEvidenceIds,row.stale,review)||
   !row.stale&&!await sourceContextDependenciesCurrent(this.reader.sources.contexts,pins))return;
  if(row.version.startsWith('followup:')&&body.reminderReason){
   if(await this.currentReviewCondition(body,ids,review))body.reminderReason=moteText('需要你补充');
   else{
    if(requireReminder)return;
    delete body.reminderReason;
   }
  }
  if(row.version.startsWith('reminder:')){
   const reminder=await this.reminders?.timing(row.card_id,scope,preloaded?.notification);
   if(!reminder||reminder.captureId&&(body.evidence.length!==1||body.evidence[0]?.id!==reminder.captureId||!ids.includes(reminder.captureId)))return;
   return {snapshot:row,body,ids,reminder};
  }
  return {snapshot:row,body,ids};
 }
 private async current(row:CardRow,scope:QueryScope){
  const snapshot=await this.versionRow(row.id,row.current_version),visible=snapshot&&await this.visibleVersion(snapshot,scope);
  if(!visible)throw new StoreError('Assistant card not found',404);
  return visible;
 }
 private async acceptedTask(row:CardRow,scope:QueryScope,review?:ReviewEvidence){
  if(!row.accepted_task_id)return null;
  const task=await this.store.db.get('SELECT state FROM task_records WHERE id=$1',[row.accepted_task_id]);
  if(!task||task.state==='stale')return null;
  const ids=await listEvidenceLinkTargets(this.store.db,EVIDENCE_LINK_OWNER.task,row.accepted_task_id,EVIDENCE_LINK_TARGET.item,EVIDENCE_LINK_ROLE.evidence);
  return await this.valid(ids,scope,false,[],review)?row.accepted_task_id:null;
 }
 /** A suggestion lends only its complete retained lineage to a new task. The
  * feed scope is a disclosure filter, never a request to read the whole feed.
  * Resolve canonical originals/anchors without browsing unrelated Materials. */
 private async taskInput(row:CardRow,snapshot:VersionRow,ids:string[],review?:ReviewEvidence,validatedNonHistorical=false){
  if(row.kind!=='suggestion'||row.state==='stale'||snapshot.stale)return {taskScope:null,taskEvidence:[]};
  let records:CaptureRecord[];
  if(review&&ids.every(id=>review.current.has(id))){
   const seen=new Set<string>();
   records=[];
   for(const id of ids)for(const rec of review.current.get(id)??[]){if(!seen.has(rec.id)){seen.add(rec.id);records.push(rec);}}
   records.sort((a,b)=>a.id.localeCompare(b.id));
  }else{
   records=(await this.reader.memories.readCurrentEvidence(ids)).sort((a,b)=>a.id.localeCompare(b.id));
  }
  if(!records.length)return {taskScope:null,taskEvidence:[]};
  const taskScope:QueryScope={kind:'selection',evidenceIds:records.map(record=>record.id)};
  if(!validatedNonHistorical){
   const taskReview:ReviewEvidence|undefined=review?{current:review.current,historical:review.historical,checks:review.checks}:undefined;
   if(!await this.valid(ids,taskScope,false,[],taskReview))return {taskScope:null,taskEvidence:[]};
  }
  return {taskScope,taskEvidence:records.map(record=>({id:record.id,title:record.windowTitle||record.appName||'',
   ...(record.provenance?.sourceId?{sourceId:record.provenance.sourceId}:{}),deviceId:record.deviceId,at:record.capturedAt}))};
 }
 private async feedbackRows(id:string):Promise<FeedbackRow[]>{
  return await this.store.db.all(`SELECT ${feedbackColumns} FROM assistant_card_feedback WHERE card_id=$1 ORDER BY seq`,[id]) as FeedbackRow[];
 }
 private async visibleFeedback(id:string,scope:QueryScope,review?:ReviewEvidence,preloaded?:{rows?:FeedbackRow[];versions?:ReadonlyMap<string,VersionRow>;evidence?:ReadonlyMap<number,string[]>;context?:ReadonlyMap<number,string[]>}){
  const entries=preloaded?.rows??await this.feedbackRows(id);
  return await asyncFlatMap(entries,async entry=>{
   const prior=preloaded?.versions?preloaded.versions.get(`${id}\0${entry.version}`):await this.versionRow(id,entry.version);
   const ids=preloaded?.evidence?(preloaded.evidence.get(entry.seq)??[]):(await this.store.db.all('SELECT evidence_id FROM assistant_card_feedback_evidence WHERE feedback_seq=$1 ORDER BY evidence_id',[entry.seq])).map(value=>String(value.evidence_id));
   const sources=preloaded?.context?(preloaded.context.get(entry.seq)??[]):(await this.store.db.all('SELECT source_id FROM assistant_card_feedback_context WHERE feedback_seq=$1 ORDER BY source_id',[entry.seq])).map(value=>String(value.source_id));
   // Match the version the owner acted on. Feedback can have additional
   // dependencies from older versions, which must still pass the scope check.
   if(!prior?.private_json)return [];
   // A clock has no file predecessors. Carry the owner's decision without
   // decoding the retired publication or repeating notes about its content.
   const retiredClock=prior.stale&&prior.version.startsWith('reminder:'),stale=entry.stale||retiredClock;
   const body=retiredClock?undefined:this.payload(prior);
   if(body&&prior.version.startsWith('routine-result:')&&!await this.preparationVisible(prior,body,scope))return [];
   if(!await this.validLineage(ids,scope,sources,body?.historicalEvidenceIds,stale,review))return [];
   const {remind,previousReadAt,stoppedReminder,...detail}=parseStoredJson<FeedbackDetail>(entry.private_json??'{}');
   if(retiredClock)delete detail.note;
   // A revised version suffix identifies the old capture. Only expose the receipt.
   const version=retiredClock?'reminder:'+id:entry.version;
   return [{ids,sources,remind,previousReadAt,stoppedReminder,item:{version,action:entry.action,...detail,...(stale?{evidenceStale:true}:{}),createdAt:entry.created_at}}];
  });
 }
 private cardContent(row:CardRow,visible:VisibleVersion,feedback:Awaited<ReturnType<AssistantCards['visibleFeedback']>>){
  return {id:row.id,kind:row.kind,matterId:row.matter_id,version:row.current_version,state:row.state,revision:row.revision,...(visible.snapshot.stale?{evidenceStale:true}:{}),
   ...this.publicBody(visible.body),evidenceDependencies:{version:1 as const,complete:true as const,ids:visible.ids.filter(id=>Boolean(parseEvidenceId(id)))},
   feedback:feedback.map(entry=>entry.item),readAt:row.read_at,createdAt:row.created_at,updatedAt:row.updated_at};
 }
 private async view(row:CardRow,scope:QueryScope,selected?:VisibleVersion){
  const visible=selected??await this.current(row,scope);
  const task=await this.feedEligible(row,visible.body)?await this.taskInput(row,visible.snapshot,visible.ids):{taskScope:null,taskEvidence:[]};
  return {...this.cardContent(row,visible,await this.visibleFeedback(row.id,scope)),...task,
   evidenceOrigins:await this.evidenceOrigins(visible.body.evidence),acceptedTaskId:await this.acceptedTask(row,scope)};
 }
 private expect(row:CardRow,expectedRevision:number){if(row.revision!==revision.parse(expectedRevision))throw new StoreError('Assistant card changed; reload before continuing',409);}
 private async writeHead(id:string,matterId:string|null,version:string,state:CardRow['state'],at:string){
  const previous=await this.store.db.get('SELECT accepted_task_id,state,current_version FROM assistant_cards WHERE id=$1',[id]) as {accepted_task_id:string|null;state:string;current_version:string}|undefined;
  await this.store.db.run('UPDATE assistant_cards SET matter_id=$1,current_version=$2,state=$3,revision=revision+1,updated_at=$4 WHERE id=$5',[matterId,version,state,at,id]);
  if(previous)await onAssistantCardHeadUpdated(this.store.db,previous,{state,current_version:version});
 }
 private async writeReadAt(id:string,readAt:string|null,at:string){
  await this.store.db.run('UPDATE assistant_cards SET read_at=$1,updated_at=$2 WHERE id=$3',[readAt,at,id]);
 }
 private async versionHistory(id:string,before:number,batch:number){
  return await this.store.db.all(`SELECT ${versionColumns} FROM assistant_card_versions v WHERE card_id=$1 AND seq<$2 ORDER BY seq DESC LIMIT $3`,[id,before,batch]) as VersionRow[];
 }
 private async activityProofsRecorded(id:string,quotes:Body['evidence'],scope:QueryScope){
  let before=Number.MAX_SAFE_INTEGER;
  for(;;){
   const versions=await this.versionHistory(id,before,30);
   for(const version of versions){
    if(!version.private_json||version.stale)continue;
    const evidence=this.payload(version).evidence;
    if(quotes.every(quote=>evidence.some(previous=>previous.id===quote.id&&previous.offset===quote.offset&&previous.quote===quote.quote))&&
     await this.visibleVersion(version,scope))return true;
   }
   if(versions.length<30)return false;
   before=versions.at(-1)!.seq;
  }
 }

 /** Replaying the same explicitly assigned id/version and complete payload is
  * idempotent. Hashes detect conflicting retries only; no text similarity is used. */
 async publish(...args:Parameters<AssistantCards['publishProposal']>){
  const saved=await this.publishProposal(...args);
  if(!saved)throw new StoreError('Unsupported mobile card evidence',409);
  return saved;
 }
 /** Model batches may omit a rejected proposal without losing independent work.
  * Use the same evidence and current-state checks as direct domain publications. */
 async publishProposal(raw:AssistantCardPublication,expectedRevision:number|undefined,rawScope:QueryScope,assertCurrent:AssertTaskCurrent,internalDependencies:readonly string[]=[],historicalDependencies:readonly string[]=[]){
  const input=publishSchema.parse(raw),scope=queryScopeSchema.parse(rawScope),publicDependencies=validateTaskDependencies(input.evidenceDependencies),pins=input.sourceContextDependencies??[];
  const extra=[...new Set(internalDependencies)].sort(),dependencies=validateTaskDependencies({...publicDependencies,ids:[...publicDependencies.ids,...extra]});
  if(input.evidence.some(entry=>!dependencies.ids.includes(entry.id)))throw new StoreError('Card evidence is outside its disclosure dependencies',409);
  if(input.recording){
   const roots=input.evidence.map(entry=>entry.ref?parseEvidenceRef(entry.ref):undefined);
   const progress=input.recording.lastProgress;
   if(input.kind!=='topic'||input.reminderReason||!roots.length||roots.some(ref=>ref?.kind!=='capture'||!dependencies.ids.includes(ref.id))||
    progress&&!roots.some(ref=>ref?.id===progress.evidenceId))throw new StoreError('Recording item evidence is invalid',409);
  }
  const historical=[...new Set(historicalDependencies)].sort();
  const hash=sha256(canonicalRecipeJson({...input,evidenceDependencies:publicDependencies,...(extra.length?{internalDependencies:extra}:{}),...(historical.length?{historicalEvidenceIds:historical}:{})}));
  return await this.transaction(async tx=>{
   const prior=await this.versionRow(input.id,input.version);
   if(prior){
    if(prior.request_hash!==hash||!await this.visibleVersion(prior,scope))throw new StoreError('Card version was reused or retired',409);
    const row=await this.row(input.id);return await this.view(row,scope);
   }
   const existing=await this.store.db.get(`SELECT ${cardColumns('c')} FROM assistant_cards c WHERE id=$1`,[input.id]) as CardRow|undefined;
   let current:VisibleVersion|undefined;
   if(existing){
    if(expectedRevision===undefined||existing.kind!==input.kind)throw new StoreError('Assistant card changed; reload before continuing',409);
    if(existing.state==='stale'&&existing.current_version.startsWith('reminder:')&&input.kind==='briefing'){
     const captureId=(await this.reminders?.timing(existing.id,scope))?.captureId;
     if(!captureId||input.version!=='reminder:'+existing.id+':'+captureId||input.state!=='open'||!input.reminderReason||
      input.evidence.length!==1||input.evidence[0]?.id!==captureId||existing.matter_id!==input.matterId||
      dependencies.ids.length!==1||historical.length||pins.length||
      !await this.authorizedReminderPredecessor(await this.versionRow(existing.id,existing.current_version),scope,captureId))
      throw new StoreError('Reminder changed',409);
    }else current=await this.current(existing,scope);
    this.expect(existing,expectedRevision);
   }else if(expectedRevision!==undefined)throw new StoreError('Assistant card not found',404);
   const ids=await taskEvidenceIds(this.store,dependencies),sourceIds=[...new Set(pins.map(pin=>pin.sourceId))];
   await assertPublicationCurrent(assertCurrent,ids);await this.assertValid(ids,scope,sourceIds,historical);await assertSourceContextDependencies(this.reader.sources.contexts,pins);
   if(existing)this.expect(await this.row(input.id),expectedRevision!);
   // Use the same event clock for callers that omitted the activity envelope.
   if(existing&&input.kind==='activity'&&!input.activity){
    const proof=input.evidence[0];
    const record=proof&&(await this.readEvidence([proof.id],historical.includes(proof.id)))?.[0];
    if(!proof||!record)throw new StoreError('Activity progress needs supporting evidence',409);
    input.activity=activityUpdate(record,proof,'detail');
    delete input.reminderReason;
   }
   if(input.activity&&(input.kind!=='activity'||!input.evidence.length||input.reminderReason||input.activity.kind==='detail'&&!existing))
    throw new StoreError('Activity progress needs an existing item or supporting milestone evidence',409);
   const disposition=input.kind==='topic'?{track:'main' as const}:await mobileFeedDisposition(this.store.db,input,ids);
   if(disposition.track==='noise')return;
   const browsing=disposition.track==='browsing';
   if(browsing&&existing&&input.activity)input.activity.kind='detail';
   if(existing&&input.activity&&await this.activityProofsRecorded(input.id,input.evidence,scope))return await this.view(existing,scope,current);
   const advance=input.activity?.kind==='milestone'&&(!current?.body.activity||Date.parse(input.activity.at)>=Date.parse(current.body.activity.at));
   const keepHeadline=Boolean(input.activity&&existing&&!advance);
   const at=this.now(),body=JSON.stringify({title:input.title,body:input.body,evidence:input.evidence,...(input.kind==='topic'?{}:disposition),...(input.reminderReason&&!browsing?{reminderReason:input.reminderReason}:{}),
     // The goal can reflect originals outside the automatic processing grant.
     ...(input.version.startsWith('routine-result:')?{preparationScope:scope}:{}),
     ...(input.codingNextStep?{codingNextStep:input.codingNextStep}:{}),...(input.recording?{recording:input.recording}:{}),...(input.activity?{activity:input.activity}:{}),...feedFields(input),...(pins.length?{sourceContextDependencies:pins}:{}),...(historical.length?{historicalEvidenceIds:historical}:{})});
   if(existing){
    await this.writeHead(input.id,input.activity?(existing.matter_id??input.matterId):input.matterId,keepHeadline?existing.current_version:input.version,keepHeadline?existing.state:input.state,at);
    if(advance&&existing.read_at!==null)await this.writeReadAt(input.id,null,at);
   }else await this.store.db.run('INSERT INTO assistant_cards(seq,id,cursor_key,kind,matter_id,revision,current_version,state,accepted_task_id,read_at,created_at,updated_at) VALUES($9,$1,$2,$3,$4,1,$5,$6,NULL,NULL,$7,$8)',[input.id,randomBytes(32).toString('hex'),input.kind,input.matterId,input.version,input.state,at,at,await allocateSequence(tx,'assistant_cards')]);
   await this.store.db.run('INSERT INTO assistant_card_versions(seq,card_id,version,request_hash,state,private_json,created_at) VALUES($7,$1,$2,$3,$4,$5,$6)',[input.id,input.version,hash,input.state,body,at,await allocateSequence(tx,'assistant_card_versions')]);
   await addEvidenceLinks(this.store.db,EVIDENCE_LINK_OWNER.assistantCard,input.id,EVIDENCE_LINK_TARGET.item,ids,cardEvidenceRole(input.version),{ignore:false,createdAt:at});
   await addEvidenceLinks(this.store.db,EVIDENCE_LINK_OWNER.assistantCard,input.id,EVIDENCE_LINK_TARGET.source,sourceIds,cardContextRole(input.version),{ignore:false,createdAt:at});
   await bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,ASSISTANT_REVISION);
   const published=await this.view(await this.row(input.id),scope);
   await assertPublicationCurrent(assertCurrent,ids);
   await this.assertValid(ids,scope,sourceIds,historical);
   await assertSourceContextDependencies(this.reader.sources.contexts,pins);
   return published;
  });
 }
 async get(id:string,rawScope:QueryScope){return await this.read(async()=>await this.view(await this.row(id),queryScopeSchema.parse(rawScope)));}
 async followActivity<T extends {id:string}>(id:string,expectedRevision:number,readMatter:(id:string)=>T|Promise<T>,create:(card:ReturnType<AssistantCards['cardContent']>)=>T|Promise<T>){
  return await this.transaction(async tx=>{
   const row=await this.row(id),visible=await this.current(row,{kind:'all'});
   if(row.kind!=='activity'||row.state!=='open'||visible.snapshot.stale||!visible.body.activity)
    throw new StoreError('Activity is unavailable',404);
   if(row.matter_id)return await readMatter(row.matter_id);
   this.expect(row,expectedRevision);
   const matter=await create(this.cardContent(row,visible,[]));
   this.expect(await this.row(id),expectedRevision);
   await this.writeHead(row.id,matter.id,row.current_version,row.state,this.now());
   await bumpProjectionRevision(this.store.db,ASSISTANT_REVISION);
   return matter;
  });
 }
 private recordingSourceLabel(record:CaptureRecord|undefined,sources:Map<string,string>):string|undefined{
  if(!record)return;
  const sourceId=record.provenance?.sourceId;
  const raw=(sourceId?sources.get(sourceId):undefined)??record.appName;
  const key=raw?.trim().toLowerCase();
  if(key==='feishu recordings'||sourceId?.startsWith('feishu-recordings-'))return moteText('飞书妙记');
  if(key==='dingtalk recordings'||sourceId?.startsWith('dingtalk-recordings-'))return moteText('钉钉听记');
  const label=raw?.trim();
  return label?label.slice(0,80):undefined;
 }
 private async reviewEvidence(scope:QueryScope):Promise<ReviewEvidence>{
  return {current:new Map(),historical:new Map(),checks:{groups:new Map(),referenceSources:new Set(),contentSources:new Set(),withdrawnIds:new Map(),memoryIds:new Map(),allowedDirectCurrent:new Map(),allowedDirectHistorical:new Map()},
   selection:scope.evidenceIds&&new Set(await taskEvidenceIds(this.store,{version:1,complete:true,ids:scope.evidenceIds}))};
 }
 async openRecordingItems(scope:QueryScope,limit:number):Promise<Array<GoalRecordingItem&{matterId:string|null}>>{
  return await this.read(async()=>{
   const items:Array<GoalRecordingItem&{matterId:string|null}>=[];
   const sources=new Map((await this.reader.sources.listSources()).map(source=>[source.id,source.name]));
   const evidence=await this.reviewEvidence(scope);
   for await(const row of this.feedRows(Number.MAX_SAFE_INTEGER,100,scope,evidence.selection)){
    if(row.kind!=='topic'||row.state!=='open')continue;
    const snapshot=await this.versionRow(row.id,row.current_version),visible=snapshot&&await this.visibleVersion(snapshot,scope,false,evidence);
    if(!visible)continue;
    const target=visible.body.evidence[0]?.ref,original=target&&parseEvidenceRef(target);
    if(!original||original.kind!=='capture'||!visible.ids.includes(original.id))continue;
    const originalRecord=(await this.store.evidenceMetadata([original.id]))[0];
    const recording=visible.body.recording??(originalRecord?{kind:'topic' as const,recordedAt:sourceContentTime(originalRecord)}:undefined);
    if(!recording||recording.lastProgress&&!visible.ids.includes(recording.lastProgress.evidenceId))continue;
    const sourceLabel=this.recordingSourceLabel(originalRecord,sources);
    items.push({id:row.id,matterId:row.matter_id,title:visible.body.title,body:visible.body.body,...(sourceLabel?{sourceLabel}:{}),evidenceId:original.id,revision:row.revision,...recording});
    if(items.length===limit)break;
   }
   return items;
  });
 }
 private notificationSettings=()=>notificationSettingsSchema.parse({});
 bindNotificationSettings(settings:()=>NotificationSettings){this.notificationSettings=settings;}
 /** Find when the current run of reminder proposals began. An inaccessible
  * previous version cannot be used to infer a new reminder. */
 private async notificationOrigin(id:string,scope:QueryScope,current:VersionRow,review?:ReviewEvidence,captureId?:string){
  let origin=current.created_at,before=current.seq;
  for(;;){
   const versions=await this.store.db.all(`SELECT ${versionColumns} FROM assistant_card_versions v WHERE card_id=$1 AND seq<$2 ORDER BY seq DESC LIMIT 100`,[id,before]) as VersionRow[];
   if(!versions.length)break;
   for(const previous of versions){
    if(captureId&&previous.stale){
     if(!await this.authorizedReminderPredecessor(previous,scope,captureId,review))return null;
    }else{
     const visible=await this.visibleVersion(previous,scope,false,review);if(!visible)return null;
     if(!visible.body.reminderReason)return origin;
    }
    origin=previous.created_at;before=previous.seq;
   }
  }
  return origin;
 }
 /** Read only possible proposal times before hydrating evidence. A delayed
  * clock uses its occurrence, a new reason can start on any version, and a
  * timed Later can put a very old card back in the current window. */
 private async notificationTimes(from:number,before:number){
  // Allow one day either side for ISO offsets before comparing exact instants.
  const day=new Date(from-86_400_000).toISOString().slice(0,10);
  const endDay=new Date(before+2*86_400_000).toISOString().slice(0,10);
  // The old reader applied Later across versions. Look for the first open
  // reason on the acted-on version or a successor, excluding new clocks.
  const rows=await this.store.db.all<{id:string;at:Date;until:string|null;legacy_since:Date|null}>(`
   SELECT v.card_id AS id,coalesce(o.scheduled_at,v.created_at) AS at,NULL::text AS until,
    CASE WHEN v.version NOT LIKE 'reminder:%' AND v.state='open' THEN v.created_at END AS legacy_since
   FROM assistant_card_versions v LEFT JOIN assistant_routine_occurrences o
    ON o.request_id=v.card_id AND o.receipt='reminder:'||v.card_id AND o.task_id IS NULL
   WHERE v.created_at>=$1 AND coalesce(o.scheduled_at,v.created_at)<$3 AND v.private_json ? 'reminderReason'
   UNION ALL
   SELECT f.card_id,f.created_at,f.private_json->>'until',
    CASE WHEN NOT (f.private_json ? 'remind') THEN (
     SELECT v.created_at FROM assistant_card_versions v
     WHERE v.card_id=f.card_id AND v.seq>=acted.seq AND v.created_at<$3 AND v.state='open'
      AND v.version NOT LIKE 'reminder:%' AND v.private_json ? 'reminderReason'
     ORDER BY v.seq LIMIT 1) END
   FROM assistant_card_feedback f
   JOIN assistant_card_versions acted ON acted.card_id=f.card_id AND acted.version=f.version
   WHERE f.action='later' AND f.private_json ? 'until' AND f.created_at<$3
    AND (f.private_json->>'until') COLLATE "C"<$4
    AND (f.created_at>=$1 OR (f.private_json->>'until') COLLATE "C">=$2)`,
   [new Date(from).toISOString(),day,new Date(before).toISOString(),endDay]);
  return rows.map(({id,at,until,legacy_since})=>{
   const time=until?Math.max(at.getTime(),Date.parse(until)):at.getTime();
   // A reason added after Later falls due is already covered by its own row.
   return {id,at:time,legacy:legacy_since!==null&&legacy_since.getTime()<=time};
  }).filter(proposal=>proposal.at>=from&&proposal.at<before);
 }
 /** Keep possible pre-upgrade displays separate from the longest window
  * actually offered by this server. Both survive withdrawal of the card. */
 async legacyNotificationWindow(scope:QueryScope,{offer,legacy,interval,now,discardBefore}:{
  offer?:NotificationWindow;legacy?:NotificationWindow;interval:number;now:number;discardBefore:number;
 }){
  if(!offer&&!legacy)return false;
  const sources=scope.kind==='selection'?scope.sourceIds:undefined;
  const key='assistant-notification-window:'+sha256(JSON.stringify([scope.deviceId,scope.after&&Date.parse(scope.after),scope.before&&Date.parse(scope.before),
   sources&&[...new Set(sources)].sort(),scope.evidenceIds&&[...new Set(scope.evidenceIds)].sort()]));
  return this.store.db.transaction(async tx=>{
   await lockEvidence(tx,[key]);
   const row=await tx.get<{value:string}>('SELECT value FROM runtime_state WHERE key=$1',[key]);
   const prior:{at?:number;expires?:number;history?:NotificationWindow}=row?parseStoredJson(row.value):{};
   const cutoff=now-interval;
   const history=legacy?extendWindow(prior.history&&prior.history.expires>cutoff?prior.history:undefined,legacy):prior.history;
   const safe=!!offer&&(offer.expires-offer.at===interval||(
    (prior.at===offer.at||prior.expires===undefined||prior.expires<=cutoff)&&
    (!history||history.at>=offer.at||history.expires<=cutoff)));
   const next=safe&&offer&&(prior.expires===undefined||prior.expires<offer.expires)?offer:prior;
   if(next===prior&&history===prior.history)return safe;
   await tx.run(`INSERT INTO runtime_state(key,value,updated_at) VALUES($1,$2,$3)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`,
    [key,JSON.stringify({at:next.at,expires:next.expires,history}),new Date(now).toISOString()]);
   await tx.run("DELETE FROM runtime_state WHERE key LIKE 'assistant-notification-window:%' AND updated_at<$1",
    [new Date(discardBefore).toISOString()]);
   return safe;
  });
 }
 /** Use the first successor, even if the card has since changed again. Look
  * up only versions with an authorized, explicitly timed decision. */
 private async replacedAlarms(id:string,versions:string[]){
  const times=new Map<string,string>();
  if(versions.length)for(const row of await this.store.db.all<{version:string;at:string}>(`
   SELECT v.version,${utc('successor.created_at')} AS at FROM assistant_card_versions v
   CROSS JOIN LATERAL (SELECT created_at FROM assistant_card_versions
    WHERE card_id=v.card_id AND seq>v.seq ORDER BY seq LIMIT 1) successor
   WHERE v.card_id=$1 AND v.version=ANY($2) AND NOT v.stale AND v.private_json->>'track'='main'`,[id,versions]))
   times.set(row.version,row.at);
  return times;
 }
 async notificationCandidates(rawScope:QueryScope,now=Date.parse(this.now()),settings=this.notificationSettings()):Promise<NotificationCandidate[]>{
  return this.withNotificationCandidates(rawScope,now,settings,async candidates=>candidates);
 }
 /** Keep the final authority check after the window lookup as well. A
  * concurrent withdrawal invalidates the entire notification projection. */
 async withNotificationCandidates<T>(rawScope:QueryScope,now:number,settings:NotificationSettings,
  project:(cards:NotificationCandidate[],history?:NotificationWindow)=>Promise<T>,historyOnly=false){
  const scope=queryScopeSchema.parse(rawScope);
  return await this.read(async()=>{
   const candidates:NotificationCandidate[]=[];
   const legacy=new Map<string,NotificationWindow>();
   let history:NotificationWindow|undefined;
   const pending=await notificationCardIds((from,before)=>this.notificationTimes(from,before),settings,now,legacy,historyOnly);
   if(!pending.size)return project(candidates);
   const evidence=await this.reviewEvidence(scope);
   for await(const row of this.feedRows(Number.MAX_SAFE_INTEGER,100,scope,evidence.selection,[...pending])){
    const snapshot=await this.versionRow(row.id,row.current_version);
    if(!snapshot?.private_json||snapshot.stale)continue;
    const rows=await this.feedbackRows(row.id),decisions=await this.visibleFeedback(row.id,scope,evidence,{rows});
    // A hidden decision cannot authorize another reminder.
    if(rows.length!==decisions.length)continue;
    // Feedback inherits all prior evidence, even when written after a clock
    // revision. Replay its read/reset times only for the same occurrence.
    const revisionPrefix='reminder:'+row.id+':';
    const revisedClock=row.kind==='briefing'&&row.current_version.startsWith(revisionPrefix);
    const replaced=await this.replacedAlarms(row.id,decisions.flatMap(({item,remind})=>
     !revisedClock&&remind&&!item.evidenceStale&&item.version!==row.current_version?[item.version]:[]));
    const feedback=decisions.map(({item,remind,previousReadAt})=>({action:item.action,until:item.until,createdAt:item.createdAt,
     previousReadAt:revisedClock||!item.evidenceStale?previousReadAt:undefined,
     replacedAt:remind&&!item.evidenceStale?replaced.get(item.version):undefined,
     remind:revisedClock||item.version===row.current_version&&!item.evidenceStale?remind:undefined}));
    const base={id:row.id,revision:row.revision,state:row.state,readAt:row.read_at,feedback,
     currentVersionAt:row.state==='resolved'&&snapshot.state==='open'?row.updated_at:snapshot.created_at};
    const declinedAt=decisions.find(({item,stoppedReminder})=>stoppedReminder&&item.action==='never_remind'&&
     item.version===row.current_version&&(revisedClock||!item.evidenceStale))?.item.createdAt;
    // An old alarm cannot supply the current publication's reminder reason.
    const timed=!revisedClock&&feedback.some(entry=>entry.remind);
    const prior=legacy.get(row.id),requireReminder=!timed&&!replaced.size;
    const visible=await this.visibleVersion(snapshot,scope,requireReminder&&prior===undefined,evidence,{notification:{declinedAt}});
    if(!visible||!await this.feedEligible(row,visible.body))continue;
    if(revisedClock&&(!visible.reminder?.captureId||row.current_version!==revisionPrefix+visible.reminder.captureId))continue;
    const {track}=await this.disposition(visible);
    if(track==='noise')continue;
    // Servers predating clock reminders could offer a follow-up that is
    // quiet today. Only its time can constrain the first short window.
    if(track==='main'&&prior)history=extendWindow(history,prior);
    if(historyOnly||requireReminder&&!visible.body.reminderReason)continue;
    const origin=await this.notificationOrigin(row.id,scope,visible.snapshot,evidence,visible.reminder?.captureId);
    if(!origin)continue;
    const pausedAt=visible.reminder?.pausedAt;
    const reason=pausedAt?undefined:visible.body.reminderReason??(timed?moteText('你设置的提醒时间到了。'):undefined);
    if(!reason&&!pausedAt&&!replaced.size)continue;
    candidates.push({...base,track,pausedAt,title:reason?visible.body.title:'',reason:reason??'',
     origin:visible.reminder?.scheduledAt??(visible.body.reminderReason?origin:undefined),
     expiresAt:visible.reminder?.expiresAt});
   }
   return project(candidates,history);
  });
 }
 /** Use the current publication's sequence so a new version is outside the
  * watermark of a page that only saw its predecessor. */
 async ideaCandidates(scope:QueryScope,now:number,{upToSeq=Number.MAX_SAFE_INTEGER,includeStarted=false,includeStartable=true,onSnoozedUntil,onBatch}:{onBatch?:(items:IdeaCard[])=>void;upToSeq?:number;includeStarted?:boolean;includeStartable?:boolean;onSnoozedUntil?:(at:number)=>void}={}):Promise<IdeaCard[]>{
  if(scope.evidenceIds?.length===0||scope.kind==='selection'&&scope.sourceIds?.length===0)return [];
  const db=this.store.db,result:IdeaCard[]=[];
  const columns=`${cardColumns('c')},v.seq AS v_seq,v.request_hash AS v_request_hash,v.state AS v_state,
    v.stale AS v_stale,v.private_json::text AS v_private_json,${utc('v.created_at')} AS v_created_at`;
  // Counts need no chronological ordering. Seek open heads directly so an
  // idle badge never traverses the full history of versions or activities.
  const countOnly=Boolean(onBatch&&!includeStarted);
  const statement=countOnly?`SELECT ${columns}
    FROM assistant_cards c JOIN assistant_card_versions v
    ON c.id=v.card_id AND c.current_version=v.version
    WHERE c.kind IN ('suggestion','question') AND c.state='open' AND c.accepted_task_id IS NULL
     AND c.id>$1 AND v.seq<=$2 AND v.stale=false AND v.private_json IS NOT NULL
    ORDER BY c.id LIMIT 100`:`SELECT ${columns}
    FROM assistant_card_versions v
    JOIN assistant_cards c ON c.id=v.card_id AND c.current_version=v.version
    WHERE v.seq<=$1 AND v.stale=false AND v.private_json IS NOT NULL AND c.kind IN ('suggestion','question')
     AND ((c.state='open' AND c.accepted_task_id IS NULL)
       OR ($2::boolean AND c.state!='stale' AND c.accepted_task_id IS NOT NULL))
    ORDER BY v.seq DESC LIMIT 100`;
  for(let before=upToSeq,afterId='';;){
   const rows=(await db.all(statement,countOnly?[afterId,upToSeq]:[before,includeStarted])) as (CardRow&{kind:IdeaCard['kind'];v_seq:number;v_request_hash:string;v_state:'open'|'resolved';v_stale:boolean;v_private_json:string|null;v_created_at:string})[];
   if(!rows.length)break;
   before=rows.at(-1)!.v_seq-1;
   afterId=rows.at(-1)!.id;
   const items:IdeaCard[]=[];
   await this.reader.withReadMetadata(async()=>{
   const evidence=await this.reviewEvidence(scope);
   // Batch-load current-version evidence IDs for all candidates in one query.
   const evidenceByVersion=new Map<string,string[]>();
   const versionPairs=rows.map(row=>({card_id:row.id,version:row.current_version}));
   for(const ev of await db.all(`SELECT e.owner_id AS card_id,req.version AS version,e.target_id AS evidence_id FROM jsonb_to_recordset($1) req(card_id text,version text)
    JOIN evidence_links e ON e.owner_type='assistant_card' AND e.owner_id=req.card_id AND e.role='evidence:'||req.version AND e.target_type IN ('item','capture')
    ORDER BY e.owner_id,version,e.target_id`,[JSON.stringify(versionPairs)]) as {card_id:string;version:string;evidence_id:string}[]){
    const k=`${ev.card_id}\0${ev.version}`;
    let list=evidenceByVersion.get(k);
    if(!list){list=[];evidenceByVersion.set(k,list);}
    list.push(ev.evidence_id);
   }
   // Batch-load feedback rows and decision counts for unaccepted candidates.
   const unacceptedIds=rows.filter(row=>!row.accepted_task_id).map(row=>row.id);
   const feedbackByCard=new Map<string,FeedbackRow[]>();
   const decisionCountByCard=new Map<string,number>();
   const allFeedbackSeqs:number[]=[];
   const feedbackVersionPairs:Array<{card_id:string;version:string}>=[];
   if(unacceptedIds.length){
    const seenFeedbackVersion=new Set<string>();
    for(const fb of await db.all(`SELECT card_id,${feedbackColumns} FROM assistant_card_feedback
     WHERE card_id=ANY($1) AND action IN ('later','ignore','never_remind') ORDER BY card_id,seq`,[unacceptedIds]) as (FeedbackRow&{card_id:string})[]){
     let list=feedbackByCard.get(fb.card_id);
     if(!list){list=[];feedbackByCard.set(fb.card_id,list);}
     list.push(fb);
     if(fb.action==='later'||fb.action==='ignore'||fb.action==='never_remind'){
      decisionCountByCard.set(fb.card_id,(decisionCountByCard.get(fb.card_id)??0)+1);
     }
     allFeedbackSeqs.push(fb.seq);
     const vk=`${fb.card_id}\0${fb.version}`;
     if(!seenFeedbackVersion.has(vk)){seenFeedbackVersion.add(vk);feedbackVersionPairs.push({card_id:fb.card_id,version:fb.version});}
    }
   }
   const feedbackVersions=new Map<string,VersionRow>();
   const feedbackEvidenceBySeq=new Map<number,string[]>();
   const feedbackContextBySeq=new Map<number,string[]>();
   if(allFeedbackSeqs.length){
    for(const v of await db.all(`SELECT ${versionColumns} FROM jsonb_to_recordset($1) req(card_id text,version text)
     JOIN assistant_card_versions v ON v.card_id=req.card_id AND v.version=req.version`,[JSON.stringify(feedbackVersionPairs)]) as VersionRow[]){
     feedbackVersions.set(`${v.card_id}\0${v.version}`,v);
    }
    for(const row of await db.all(`SELECT feedback_seq,evidence_id FROM assistant_card_feedback_evidence
     WHERE feedback_seq=ANY($1) ORDER BY feedback_seq,evidence_id`,[allFeedbackSeqs]) as {feedback_seq:number;evidence_id:string}[]){
     let list=feedbackEvidenceBySeq.get(row.feedback_seq);
     if(!list){list=[];feedbackEvidenceBySeq.set(row.feedback_seq,list);}
     list.push(row.evidence_id);
    }
    for(const row of await db.all(`SELECT feedback_seq,source_id FROM assistant_card_feedback_context
     WHERE feedback_seq=ANY($1) ORDER BY feedback_seq,source_id`,[allFeedbackSeqs]) as {feedback_seq:number;source_id:string}[]){
     let list=feedbackContextBySeq.get(row.feedback_seq);
     if(!list){list=[];feedbackContextBySeq.set(row.feedback_seq,list);}
     list.push(row.source_id);
    }
   }
   // Decode snapshots once and pre-warm shared checks/evidence across all candidates.
   const prepared=rows.map(row=>{
    const snapshot:VersionRow={seq:row.v_seq,card_id:row.id,version:row.current_version,request_hash:row.v_request_hash,state:row.v_state,stale:row.v_stale,private_json:row.v_private_json,created_at:row.v_created_at};
    const body=snapshot.private_json?this.payload(snapshot):undefined;
    const ids=evidenceByVersion.get(`${row.id}\0${row.current_version}`)??[];
    return {row,snapshot,body,ids};
   });
   const allCurrentIdSet=new Set<string>();
   const codingProofIds=new Set<string>();
   for(const {row,body,ids} of prepared){
    if(!body)continue;
    const historical=new Set(body.historicalEvidenceIds??[]);
    for(const id of ids)if(!historical.has(id))allCurrentIdSet.add(id);
    if(row.kind==='suggestion'&&!row.accepted_task_id&&!body.codingNextStep){
     for(const proof of body.evidence)codingProofIds.add(proof.id);
    }
   }
   const allCurrentIds=[...allCurrentIdSet];
   const checks=evidence.checks!;
   if(allCurrentIds.length){
    // Pre-warm withdrawn, memory status, direct dependency disclosure, and current evidence in batch.
    if(!await this.reader.hasWithdrawnMemory(allCurrentIds)){
     for(const id of allCurrentIds)checks.withdrawnIds.set(id,false);
    }
    for(const id of allCurrentIds)checks.memoryIds.set(id,{present:false,unpublished:false});
    const allMemoryIds:string[]=[];
    for(const row of await db.all(`SELECT id,status!='published' OR superseded_by IS NOT NULL AS unpub FROM memories WHERE id=ANY($1)`,[allCurrentIds]) as {id:string;unpub:boolean}[]){
     checks.memoryIds.set(row.id,{present:true,unpublished:Boolean(row.unpub)});
     if(!row.unpub)allMemoryIds.push(row.id);
    }
    const allDirectIds=allCurrentIds.filter(id=>!checks.memoryIds.get(id)?.present);
    if(allDirectIds.length&&await this.reader.contextDependenciesAllowed(allDirectIds,undefined,false)){
     for(const id of allDirectIds)checks.allowedDirectCurrent.set(id,true);
    }
    if(allMemoryIds.length&&await this.reader.contextDependenciesAllowed(allMemoryIds,undefined,false)){
     for(const id of allMemoryIds)checks.allowedDirectCurrent.set(id,true);
    }
    const preloadedCurrent=await this.reader.memories.readEvidenceIfCurrent(allCurrentIds);
    if(preloadedCurrent){
     for(const id of allCurrentIds)evidence.current.set(id,[]);
     for(const rec of preloadedCurrent)evidence.current.get(rec.id)?.push(rec);
    }
   }
   const noCodingOriginals=codingProofIds.size>0?!await this.reader.hasCodingOriginals([...codingProofIds]):true;
   for(const {row,snapshot,body,ids} of prepared){
    const visible=await this.visibleVersion(snapshot,scope,false,evidence,{body,ids});
    if(!visible||!await this.feedEligible(row,visible.body,noCodingOriginals)||!row.accepted_task_id&&(await this.disposition(visible)).track==='noise')continue;
    const taskId=await this.acceptedTask(row,scope,evidence);
    if(row.accepted_task_id){
     if(!taskId)continue;
    }else{
     const cardFeedback=feedbackByCard.get(row.id)??[];
     const feedback=cardFeedback.length?(await this.visibleFeedback(row.id,scope,evidence,{rows:cardFeedback,versions:feedbackVersions,evidence:feedbackEvidenceBySeq,context:feedbackContextBySeq})).map(({item})=>item)
      .filter(({action})=>action==='later'||action==='ignore'||action==='never_remind'):[];
     // A hidden decision cannot make a handled card actionable again.
     if((decisionCountByCard.get(row.id)??0)!==feedback.length||feedback.some(({action})=>action!=='later'))continue;
     const later=feedback.at(-1);
     if(later){
      const until=later.until?Date.parse(later.until):NaN;
      if(!later.until||now<until){
       if(Number.isFinite(until)&&until>now)onSnoozedUntil?.(until);
       continue;
      }
     }
    }
    const validatedNonHistorical=!(visible.body.historicalEvidenceIds?.length)&&!visible.snapshot.stale&&row.state!=='stale';
    items.push({id:row.id,kind:row.kind,seq:visible.snapshot.seq,revision:row.revision,title:visible.body.title,
     body:visible.body.body,taskId,startable:includeStartable&&!taskId&&(await this.taskInput(row,visible.snapshot,visible.ids,evidence,validatedNonHistorical)).taskScope!==null});
   }
   });
   if(onBatch)onBatch(items);else result.push(...items);
   if(rows.length<100)break;
  }
  return result;
 }
 /** Accepted suggestion/question cards only; lets started-task updates refresh
  * without re-validating unaccepted cards or owner questions. */
 async startedIdeaCandidates(scope:QueryScope,now:number):Promise<IdeaCard[]>{
  if(scope.evidenceIds?.length===0||scope.kind==='selection'&&scope.sourceIds?.length===0)return [];
  return await this.read(async()=>await this.reader.withReadMetadata(async()=>{
   const db=this.store.db,items:IdeaCard[]=[];
   const rows=await db.all(`SELECT ${cardColumns('c')},
     v.seq AS v_seq,v.request_hash AS v_request_hash,v.state AS v_state,v.stale AS v_stale,v.private_json::text AS v_private_json,${utc('v.created_at')} AS v_created_at
    FROM assistant_card_versions v
    JOIN assistant_cards c ON c.id=v.card_id AND c.current_version=v.version
    WHERE v.stale=false AND v.private_json IS NOT NULL AND c.kind IN ('suggestion','question')
     AND c.state!='stale' AND c.accepted_task_id IS NOT NULL
    ORDER BY v.seq DESC`) as (CardRow&{kind:IdeaCard['kind'];v_seq:number;v_request_hash:string;v_state:'open'|'resolved';v_stale:boolean;v_private_json:string|null;v_created_at:string})[];
   if(!rows.length)return items;
   const evidence=await this.reviewEvidence(scope);
   for(const row of rows){
    const snapshot:VersionRow={seq:row.v_seq,card_id:row.id,version:row.current_version,request_hash:row.v_request_hash,state:row.v_state,stale:row.v_stale,private_json:row.v_private_json,created_at:row.v_created_at};
    const visible=await this.visibleVersion(snapshot,scope,false,evidence);
    if(!visible||!await this.feedEligible(row,visible.body))continue;
    const taskId=await this.acceptedTask(row,scope,evidence);
    if(!taskId)continue;
    items.push({id:row.id,kind:row.kind,seq:visible.snapshot.seq,revision:row.revision,title:visible.body.title,
     body:visible.body.body,taskId,startable:false});
   }
   void now;
   return items;
  }));
 }
 async feedback(id:string,raw:AssistantCardFeedback,rawScope:QueryScope){
  const input=assistantCardFeedbackSchema.parse(raw),scope=queryScopeSchema.parse(rawScope);
  const write=()=>this.transaction(async tx=>{
   const row=await this.row(id),visible=await this.current(row,scope);this.expect(row,input.expectedRevision);
   if(row.state==='stale')throw new StoreError('Assistant card evidence changed',409);
   if(input.action==='read'&&row.read_at!==null)return await this.view(row,scope);
   const at=this.now();
   if(input.action==='read'){
    await this.writeReadAt(id,at,at);
    await bumpProjectionRevision(this.store.db,ASSISTANT_REVISION);
   }else {
    if(input.remind&&(row.state!=='open'||!(Date.parse(input.until!)>Date.parse(at))))
     throw new StoreError('Choose a future time for an open card',409);
    if(input.remind&&row.read_at)await this.writeReadAt(id,null,at);
    const value=JSON.stringify({...(input.remind?{remind:true,previousReadAt:row.read_at??undefined}:{}),
     ...(input.action==='never_remind'&&visible.reminder?{stoppedReminder:{scheduledAt:visible.reminder.scheduledAt,expiresAt:visible.reminder.expiresAt}}:{}),
     ...(input.note?{note:input.note}:{}),...(input.until?{until:input.until}:{})});
    const stale=Boolean(await this.store.db.get('SELECT 1 FROM assistant_card_versions WHERE card_id=$1 AND private_json IS NOT NULL AND stale=true LIMIT 1',[id]));
    const feedbackSeq=await allocateSequence(tx,'assistant_card_feedback');
    await this.store.db.run('INSERT INTO assistant_card_feedback(seq,card_id,version,action,private_json,stale,created_at) VALUES($7,$1,$2,$3,$4,$5,$6)',[id,row.current_version,input.action,value,stale,at,feedbackSeq]);
    await onAssistantCardFeedbackInserted(this.store.db,id,input.action);
    // A correction can refer to any version the owner has seen. Conservatively
    // retain the lineage of all available versions rather than guessing which
    // part of an explanation was influenced by which prior evidence.
    await this.store.db.run(`INSERT INTO assistant_card_feedback_evidence(feedback_seq,evidence_id)
     SELECT $1,target_id FROM evidence_links WHERE owner_type='assistant_card' AND owner_id=$2 AND target_type IN ('item','capture') AND role IN
     (SELECT 'evidence:'||version FROM assistant_card_versions WHERE card_id=$3 AND private_json IS NOT NULL) GROUP BY target_id`,[feedbackSeq,id,id]);
    await this.store.db.run(`INSERT INTO assistant_card_feedback_context(feedback_seq,source_id)
     SELECT $1,target_id FROM evidence_links WHERE owner_type='assistant_card' AND owner_id=$2 AND target_type='source' AND role IN
     (SELECT 'context:'||version FROM assistant_card_versions WHERE card_id=$3 AND private_json IS NOT NULL) GROUP BY target_id`,[feedbackSeq,id,id]);
    if(input.remind){
     // Check the actual scoped projection with this pending write. A conflict
     // rolls back the feedback and unread reset together, before retiring work.
     const settings=this.notificationSettings(),until=Date.parse(input.until!);
     const due=notificationWindow(until,settings).at;
     const {latest}=admittedSlots(await this.notificationCandidates(scope,due,settings),settings,due);
     // The projection above rechecks every predecessor of a revised event.
     const revisedClock=visible.reminder?.captureId&&row.current_version==='reminder:'+id+':'+visible.reminder.captureId;
     if((stale&&!revisedClock)||!settings.enabled||!latest?.card||latest.card.id!==id||latest.proposedAt!==until)
      throw new StoreError('Reminder conflicts with card availability or notification settings',409);
    }
    // Follow-up snapshots include the visible card and its feedback. Retire
    // their private inputs and batch results when an owner changes that context;
    // shared original evidence may conservatively retire an unrelated review.
    await retireTaskRecords(this.store.db,`SELECT id FROM task_records WHERE operation_id IN (
     SELECT DISTINCT t.operation_id FROM task_records t JOIN evidence_links e ON e.owner_type='task' AND e.owner_id=t.id AND e.target_type IN ('item','capture') AND e.role='evidence'
     WHERE t.kind='assistant.followup' AND t.operation_id LIKE 'assistant-followup:%'
      AND e.target_id IN (SELECT target_id FROM evidence_links WHERE owner_type='assistant_card' AND owner_id=$1 AND target_type IN ('item','capture') AND role LIKE 'evidence:%'))
     AND kind IN ('assistant.followup','batch','batch.item')`,[id]);
    await this.store.db.run('UPDATE assistant_cards SET revision=revision+1,updated_at=$1 WHERE id=$2',[at,id]);
    await bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,ASSISTANT_REVISION);
   }
   return await this.view(await this.row(id),scope);
  });
  return this.reminders?this.reminders.feedback(id,scope,input.action==='never_remind',write):write();
 }
 /** The accepting service wraps this link and task creation in its transaction. */
 async associateTask(id:string,expectedRevision:number,taskId:string,rawScope:QueryScope){
  const scope=queryScopeSchema.parse(rawScope);uuid.parse(taskId);
  return await this.transaction(async tx=>{
   const row=await this.row(id);await this.current(row,scope);this.expect(row,expectedRevision);
   if(row.state==='stale')throw new StoreError('Assistant card evidence changed',409);
   if(row.accepted_task_id&&row.accepted_task_id!==taskId)throw new StoreError('Card already has an accepted task',409);
   const tasks=new TaskRecords(this.store),task=await tasks.get(taskId);
   await tasks.evidenceDependencies(taskId,task.revision,async ids=>await this.assertValid(ids,scope));
   if(row.accepted_task_id===taskId)return await this.view(row,scope);
   await this.store.db.run('UPDATE assistant_cards SET accepted_task_id=$1,revision=revision+1,updated_at=$2 WHERE id=$3',[taskId,this.now(),id]);
   await bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,IDEAS_STARTED_REVISION,ASSISTANT_REVISION);
   return await this.view(await this.row(id),scope);
  });
 }
 private sign(row:CardRow,value:unknown){return createHmac('sha256',Buffer.from(row.cursor_key,'hex')).update(canonicalRecipeJson(value)).digest('hex');}
 private async cursor(scope:QueryScope,id:string){
  const row=await this.row(id),value={id,scope:sha256(canonicalRecipeJson(scope))};
  return Buffer.from(JSON.stringify({...value,signature:this.sign(row,value)})).toString('base64url');
 }
 private async cursorRow(value:string,scope:QueryScope){
  try{
   const {signature,...cursor}=z.object({id:uuid,scope:z.string().length(64),signature:z.string().regex(/^[a-f0-9]{64}$/)}).strict().parse(JSON.parse(Buffer.from(value,'base64url').toString()));
   if(cursor.scope!==sha256(canonicalRecipeJson(scope)))throw Error();
   const row=await this.row(cursor.id),expected=Buffer.from(this.sign(row,cursor),'hex');
   if(!timingSafeEqual(expected,Buffer.from(signature,'hex')))throw Error();return row;
  }catch{throw new StoreError('Invalid assistant card cursor');}
 }
 private historyCursor(row:CardRow,scope:QueryScope,selectedVersion:string){
  const value={id:row.id,version:selectedVersion,scope:sha256(canonicalRecipeJson(scope))};
  return Buffer.from(JSON.stringify({...value,signature:this.sign(row,value)})).toString('base64url');
 }
 private historyCursorVersion(value:string,row:CardRow,scope:QueryScope){
  try{
   const {signature,...cursor}=z.object({id:uuid,version,scope:z.string().length(64),signature:z.string().regex(/^[a-f0-9]{64}$/)}).strict().parse(JSON.parse(Buffer.from(value,'base64url').toString()));
   if(cursor.id!==row.id||cursor.scope!==sha256(canonicalRecipeJson(scope))||!timingSafeEqual(Buffer.from(this.sign(row,cursor),'hex'),Buffer.from(signature,'hex')))throw Error();
   return cursor.version;
  }catch{throw new StoreError('Invalid assistant card history cursor');}
 }
 private async hasVisibleHistory(id:string,scope:QueryScope){
  let before=Number.MAX_SAFE_INTEGER;
  for(;;){
   const rows=await this.store.db.all(`SELECT ${versionColumns} FROM assistant_card_versions v WHERE card_id=$1 AND seq<$2 ORDER BY seq DESC LIMIT 100`,[id,before]) as VersionRow[];
   if(!rows.length)return false;
   for(const row of rows){if(await this.visibleVersion(row,scope))return true;before=row.seq;}
  }
 }
 private async *feedRows(before:number,batch:number,scope?:QueryScope,selection?:ReadonlySet<string>,notificationIds?:string[]){
  const selectedSources=scope?.kind==='selection'?scope.sourceIds:undefined;
  for(;;){
   const rows=await this.store.db.all<CardRow>(`SELECT ${cardColumns('a')} FROM assistant_cards a
    WHERE a.seq<$1 AND a.state!='stale' AND EXISTS(
      SELECT 1 FROM assistant_card_versions v WHERE v.card_id=a.id AND v.version=a.current_version AND NOT v.stale AND v.private_json IS NOT NULL)
    AND NOT EXISTS(SELECT 1 FROM evidence_links e JOIN items c ON c.id=e.target_id AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL
     WHERE e.owner_type='assistant_card' AND e.owner_id=a.id AND e.role='evidence:'||a.current_version AND e.target_type IN ('item','capture')
      AND (($2::text[] IS NOT NULL AND coalesce(c.source_id,'')<>ALL($2)) OR ($3::text[] IS NOT NULL AND c.id<>ALL($3))
        OR ($4::text IS NOT NULL AND c.device_id<>$4)))
    ${notificationIds?'AND a.id=ANY($6::text[])':''}
    ORDER BY a.seq DESC LIMIT $5`,[before,selectedSources??null,selection?[...selection]:null,scope?.deviceId??null,batch,...(notificationIds?[notificationIds]:[])]);
   for(const row of rows)yield row;
   if(rows.length<batch)return;
   before=rows.at(-1)!.seq;
  }
 }
 async page(args:{scope:QueryScope;limit?:number;cursor?:string}){
  const selected=z.object({scope:queryScopeSchema,limit:z.number().int().min(1).max(100).default(30),cursor:z.string().max(1000).optional()}).strict().parse(args);
  return await this.read(async()=>{
   let before=Number.MAX_SAFE_INTEGER;
   if(selected.cursor)before=(await this.cursorRow(selected.cursor,selected.scope)).seq;
   const scope=selected.scope;
   if(scope.evidenceIds?.length===0||scope.kind==='selection'&&scope.sourceIds?.length===0)return {items:[],nextCursor:null};
   const evidence=await this.reviewEvidence(scope);
   const found:{row:CardRow;visible:VisibleVersion}[]=[];
   for await(const row of this.feedRows(before,selected.limit+1,scope,evidence.selection)){
    const snapshot=await this.versionRow(row.id,row.current_version),visible=snapshot&&await this.visibleVersion(snapshot,scope,false,evidence);
    if(visible&&await this.feedEligible(row,visible.body)&&(await this.disposition(visible)).track!=='noise')found.push({row,visible});
    if(found.length>selected.limit)break;
   }
   const items=await asyncMap(found.slice(0,selected.limit),async ({row,visible})=>await this.view(row,scope,visible)),last=items.at(-1);
   return {items,nextCursor:found.length>selected.limit&&last?await this.cursor(selected.scope,last.id):null};
  });
 }
 private feedSign(value:unknown){
  return createHmac('sha256',Buffer.from('mote.feed.cursor')).update(canonicalRecipeJson(value)).digest('hex');
 }
 private feedFilter(query:FeedQuery,timeZone:string){
  return sha256(canonicalRecipeJson({scope:query.scope,kinds:query.kinds??null,window:query.window,timeZone,
   unread:query.unread??null,category:query.category??null,q:query.q??null}));
 }
 private feedCursor(raw:string,filter:string){
  try{
   const parsed=z.object({at:z.string().datetime({offset:true}),id:z.string().min(1).max(200),
    cardSeq:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    insightAt:z.string().datetime({offset:true}).nullable(),insightId:z.string().min(1).max(128).nullable(),
    filter:z.string().length(64),signature:z.string().regex(/^[a-f0-9]{64}$/)}).strict().parse(JSON.parse(Buffer.from(raw,'base64url').toString()));
   const {signature,...value}=parsed,expected=Buffer.from(this.feedSign(value),'hex'),actual=Buffer.from(signature,'hex');
   if(value.filter!==filter||expected.length!==actual.length||!timingSafeEqual(expected,actual))throw Error();
   const at=Date.parse(value.at);if(!Number.isFinite(at))throw Error();
   return {at,id:value.id};
  }catch{throw new StoreError('Invalid assistant feed cursor');}
 }
 /** Lightweight projection revisions key both conditional requests and hot snapshots. */
 async feedCacheKey(query:FeedQuery,extra?:unknown):Promise<string>{
  const timeZone=query.tz??query.scope.timeZone??'UTC';
  const bounds=feedWindow(query.window,timeZone,this.now());
  // Legacy track and app labels also depend on original capture metadata.
  const revision=await asyncMap(([ASSISTANT_REVISION,FOLLOWUP_REVISION,IDEAS_BASE_REVISION,IDEAS_CONTENT_REVISION,LIBRARY_REVISION] as const),async key=>await readProjectionRevision(this.store.db,key));
  const authority=[this.store.invalidation.authorityVersion(),this.reader.authorityEpoch()];
  return sha256(canonicalRecipeJson({revision,authority,fence:await projectionFence(this.store.db),bounds,query,extra:extra??null}));
 }
 async readExposure(){return await this.reader.readExposureSnapshot();}
 private async *feedCandidates(query:FeedQuery,{from,to}:FeedWindowBounds){
  const kinds=query.kinds?.filter(kind=>kind!=='discovery');
  if(kinds&&!kinds.length)return;
  let clock:number|null=null,id='';
  for(;;){
   const rows=await this.store.db.all<CardRow&{private_json:string;version_seq:number;version_state:VersionRow['state'];request_hash:string;version_at:string;clock:number}>(`
    WITH candidates AS (
     SELECT ${cardColumns('c')},v.private_json::text,v.seq AS version_seq,v.state AS version_state,
       v.request_hash,${utc('v.created_at')} AS version_at,
       (extract(epoch FROM coalesce((v.private_json#>>'{activity,at}')::timestamptz,c.created_at))*1000)::bigint AS clock
      FROM assistant_cards c JOIN assistant_card_versions v ON c.id=v.card_id AND c.current_version=v.version
      WHERE c.state!='stale' AND c.kind!='topic' AND NOT v.stale AND v.private_json IS NOT NULL
       AND (NOT $1::boolean OR c.read_at IS NULL) AND ($2::text[] IS NULL OR c.kind=ANY($2)))
    SELECT * FROM candidates WHERE ($3::bigint IS NULL OR clock>=$3) AND ($4::bigint IS NULL OR clock<$4)
     AND ($5::bigint IS NULL OR (clock,id)<($5,$6)) ORDER BY clock DESC,id DESC LIMIT 64`,
    [Boolean(query.unread),kinds??null,from??null,to??null,clock,id]);
   if(!rows.length)return;
   yield rows;
   if(rows.length<64)return;
   const last:{clock:number;id:string}=rows.at(-1)!;
   clock=last.clock;id=last.id;
  }
 }
 /** Discoveries are saved owner reports, not evidence-bearing cards. They are
  * projected into the same list shape and filtered only by the same time window
  * and search text; their own report remains the authoritative detail view. */
 private async *feedDiscoveries(from:number|undefined,to:number|undefined,query:string|undefined):AsyncGenerator<FeedEntry>{
  let clock:number|null=null,id='';
  for(;;){
   const rows=await this.store.db.all<{id:string;created_at:string;json:string;clock:number}>(`
     SELECT id,${utc('created_at')} AS created_at,json::text,(extract(epoch FROM created_at)*1000)::bigint AS clock FROM insights i
      WHERE ($1::bigint IS NULL OR i.created_at>=to_timestamp($1/1000.0)) AND ($2::bigint IS NULL OR i.created_at<to_timestamp($2/1000.0))
       AND ($3::bigint IS NULL OR (i.created_at,id)<(to_timestamp($3/1000.0),$4))
      ORDER BY i.created_at DESC,id DESC LIMIT 64`,[from??null,to??null,clock,id]);
   for(const row of rows){
    const at=Date.parse(row.created_at);if(!Number.isFinite(at)||!uuid.safeParse(row.id).success)continue;
    let value:{answer?:unknown;artifact?:{title?:unknown}};try{value=JSON.parse(row.json);}catch{continue;}
    const answer=typeof value?.answer==='string'?value.answer:'';
    const line=answer.split(/\r?\n/).map(item=>item.replace(/^#{1,6}\s+/,'').trim()).find(Boolean);
    const title=feedText(value?.artifact?.title,500)??feedText(line?.slice(0,500),500);
    const body=feedDocument(answer).slice(0,32000);
    if(!title||!body||query&&!feedMatch(query,[title,body]))continue;
    yield {at,position:{at:row.created_at,id:row.id,insight:{at:row.created_at,id:row.id}},item:{
     id:row.id,kind:'discovery',track:'main',matterId:null,version:row.id,state:'open',revision:0,title,body,evidence:[],
     evidenceDependencies:{version:1,complete:true,ids:[]},feedback:[],readAt:null,acceptedTaskId:null,taskScope:null,taskEvidence:[],
     evidenceOrigins:[],createdAt:row.created_at,updatedAt:row.created_at}};
   }
   if(rows.length<64)return;
   const last:{clock:number;id:string}=rows.at(-1)!;clock=last.clock;id=last.id;
  }
 }
 private async feedCardItem(card:{row:CardRow;visible:VisibleVersion;fields:FeedFields},scope:QueryScope){
  const item=await this.view(card.row,scope,card.visible) as FeedItem,title=feedText(item.title,500)??item.title.slice(0,500),body=feedDocument(item.body)||item.body;
  return {...item,title,body,...card.fields};
 }
 private feedNextCursor(page:FeedEntry[],filter:string){
  const last=page.at(-1)!,card=[...page].reverse().find(entry=>entry.position.cardSeq!==undefined),
   insight=[...page].reverse().find(entry=>entry.position.insight!==undefined);
  const value={at:last.position.at,id:last.position.id,cardSeq:card?.position.cardSeq??Number.MAX_SAFE_INTEGER,
   insightAt:insight?.position.insight?.at??null,insightId:insight?.position.insight?.id??null,filter};
  return Buffer.from(JSON.stringify({...value,signature:this.feedSign(value)})).toString('base64url');
 }
 /** The owner feed is a read projection. Visibility, feedback and accepted-task
  * links still come from one card snapshot; discoveries add a second ordered
  * stream whose position is carried in the same signed cursor. */
 feed(query:FeedQuery){return this.read(()=>this.loadFeed(query));}
 private async loadFeed(query:FeedQuery):Promise<FeedPage>{
  const scope=query.scope,timeZone=query.tz??scope.timeZone??'UTC',bounds=feedWindow(query.window,timeZone,this.now());
  const filter=this.feedFilter(query,timeZone),after=query.cursor?this.feedCursor(query.cursor,filter):undefined;
  const counts=new Map<string,number>(),page:FeedEntry[]=[];
  const digest=createHash('sha256').update(String(await this.store.deletionRevision()));
  const consume=(entry:FeedEntry)=>{
   const {position,card}=entry;
   digest.update(JSON.stringify(card?[position.id,position.at,card.row.revision,card.row.read_at,card.fields.track,card.fields.sourceApp]:[position.id,position.at]));
   if(after&&(entry.at>after.at||entry.at===after.at&&position.id>=after.id))return;
   const last=page.at(-1);
   if(page.length>query.limit&&last&&(entry.at<last.at||entry.at===last.at&&position.id<=last.position.id))return;
   page.push(entry);
   page.sort((a,b)=>b.at-a.at||(a.position.id<b.position.id?1:a.position.id>b.position.id?-1:0));
   if(page.length>query.limit+1)page.pop();
  };
  if(scope.evidenceIds?.length!==0&&!(scope.kind==='selection'&&scope.sourceIds?.length===0)){
   // Counts and the revision describe the complete *visible* window. Bound
   // decoded evidence to one batch and retain only the page plus lookahead.
   for await(const rows of this.feedCandidates(query,bounds))await this.reader.withReadMetadata(async()=>{
    const evidence=await this.reviewEvidence(scope);
    for(const row of rows){
     const snapshot:VersionRow={seq:row.version_seq,card_id:row.id,version:row.current_version,stale:false,
      state:row.version_state,private_json:row.private_json,request_hash:row.request_hash,created_at:row.version_at};
     const body=this.payload(snapshot),at=body.activity?.at??row.created_at;
     const visible=await this.visibleVersion(snapshot,scope,false,evidence,{body});
     if(!visible||!await this.feedEligible(row,body))continue;
     const {track,sourceApp}=await this.disposition(visible);
     if(track==='noise'||query.unread&&track==='browsing')continue;
     const fields={...feedFields(body),track,...(sourceApp?{sourceApp}:{})};
     if(query.q&&!feedMatch(query.q,[body.title,fields.gist,fields.subject,sourceApp]))continue;
     if(fields.category)counts.set(fields.category,(counts.get(fields.category)??0)+1);
     if(query.category&&fields.category!==query.category)continue;
     consume({at:Date.parse(at),position:{at,id:row.id,cardSeq:row.seq},card:{row,visible,fields}});
    }
   });
   if(query.kinds?.includes('discovery')&&!query.category&&!query.unread)
    for await(const entry of this.feedDiscoveries(bounds.from,bounds.to,query.q))consume(entry);
  }
  const categories:FeedCategoryCount[]=[...counts].map(([name,count])=>({name,count}))
   .sort((a,b)=>b.count-a.count||(a.name<b.name?-1:a.name>b.name?1:0));
  const more=page.length>query.limit;
  if(more)page.pop();
  return {items:await asyncMap(page,async entry=>entry.item??await this.feedCardItem(entry.card!,scope)),
    nextCursor:more?this.feedNextCursor(page,filter):null,categories,revision:'feed:'+digest.digest('hex')};
 }
 /** Internal analysis input. Read all visible cards and feedback in one
  * scoped snapshot unless the caller asks for a bounded preview. Historical
  * versions remain explicitly marked stale. */
 async review(scope:QueryScope,limit?:number,options?:{staleMode?:'all'|'suppression_only'}){
  const selected=queryScopeSchema.parse(scope);
  if(limit!==undefined&&(!Number.isSafeInteger(limit)||limit<1||limit>100))throw new StoreError('Invalid assistant review limit');
  const suppressionOnlyStale=options?.staleMode==='suppression_only';
  return await this.read(async()=>{
   // Cards and earlier feedback often share originals. Keep their canonical
   // reads within this transaction and scope, with separate historical reads.
   const evidence:ReviewEvidence={current:new Map(),historical:new Map(),checks:{groups:new Map(),referenceSources:new Set(),contentSources:new Set(),withdrawnIds:new Map(),memoryIds:new Map(),allowedDirectCurrent:new Map(),allowedDirectHistorical:new Map()}};
   const items:(ReturnType<AssistantCards['cardContent']>&{disclosureDependencies:{version:1;complete:true;ids:string[]};sourceContextDependencies:SourceContextDeclaration[]})[]=[];let before=Number.MAX_SAFE_INTEGER;
   const result=(hasMore:boolean)=>({items:limit===undefined?items:items.slice(0,limit),hasMore,
    disclosureDependencies:{version:1 as const,complete:true as const,ids:[...new Set(items.flatMap(card=>card.disclosureDependencies.ids))].sort()},
    sourceContextDependencies:items.flatMap(card=>card.sourceContextDependencies)});
   for(;;){
    const rows=await this.store.db.all(`SELECT ${cardColumns('c')} FROM assistant_cards c WHERE seq<$1 ORDER BY seq DESC LIMIT 100`,[before]) as CardRow[];
    if(!rows.length)break;
    for(const row of rows){
     before=row.seq;
     if(row.current_version.startsWith('reminder:')||row.current_version.startsWith('routine-result:'))continue;
     // Automatic consumers without a historical grant only need suppression
     // constraints from stale cards. Skipping unsuppressed stale rows avoids
     // decoding and validating thousands of retired evidence links.
     if(suppressionOnlyStale&&row.state==='stale'&&!(await this.feedbackRows(row.id)).some(entry=>entry.action==='never_remind'))continue;
     const snapshot=await this.versionRow(row.id,row.current_version),visible=snapshot&&await this.visibleVersion(snapshot,selected,false,evidence);
     if(visible){
      // Retain each card's complete lineage, including feedback about earlier
      // versions, so consumers can distinguish evidence from owner constraints.
      const dependencies=new Set(visible.ids),pins=[...(visible.body.sourceContextDependencies??[])],feedback=await this.visibleFeedback(row.id,selected,evidence);
      for(const {ids,sources} of feedback){
       for(const id of ids)dependencies.add(id);
       if(sources.length){
        const versions=await this.store.db.all(`SELECT ${versionColumns} FROM assistant_card_versions v WHERE card_id=$1 AND private_json IS NOT NULL`,[row.id]) as VersionRow[];
        for(const version of versions)for(const pin of this.payload(version).sourceContextDependencies??[])if(sources.includes(pin.sourceId))pins.push(pin);
       }
      }
      items.push({...this.cardContent(row,visible,feedback),disclosureDependencies:{version:1,complete:true,ids:[...dependencies].sort()},sourceContextDependencies:pins});
     }
     if(limit!==undefined&&items.length>limit)return result(true);
    }
    if(rows.length<100)break;
   }
   return result(false);
  });
 }
 async history(id:string,args:{scope:QueryScope;limit?:number;cursor?:string}){
  const selected=z.object({scope:queryScopeSchema,limit:z.number().int().min(1).max(100).default(30),cursor:z.string().max(1000).optional()}).strict().parse(args);
  return await this.read(async()=>{
   const card=await this.row(id);if(!await this.hasVisibleHistory(id,selected.scope))throw new StoreError('Assistant card not found',404);
   let before=Number.MAX_SAFE_INTEGER;
   if(selected.cursor){
    const selectedVersion=this.historyCursorVersion(selected.cursor,card,selected.scope);
    const row=await this.versionRow(id,selectedVersion);if(!row)throw new StoreError('Invalid assistant card history cursor');before=row.seq;
   }
   const found:(ReturnType<AssistantCards['publicBody']>&{version:string;state:'open'|'resolved';evidenceOrigins:AssistantEvidenceOrigin[];evidenceDependencies:{version:1;complete:true;ids:string[]};evidenceStale?:true;createdAt:string})[]=[],batch=Math.max(30,selected.limit+1);
   while(found.length<=selected.limit){
    const rows=await this.versionHistory(id,before,batch);
    if(!rows.length)break;
    for(const row of rows){
     before=row.seq;const visible=await this.visibleVersion(row,selected.scope);
     if(visible)found.push({version:row.version,state:row.state,...this.publicBody(visible.body),evidenceOrigins:await this.evidenceOrigins(visible.body.evidence,Boolean(row.stale)),
      evidenceDependencies:{version:1,complete:true,ids:visible.ids.filter(value=>Boolean(parseEvidenceId(value)))},...(row.stale?{evidenceStale:true as const}:{}),createdAt:row.created_at});
     if(found.length>selected.limit)break;
    }
    if(found.length>selected.limit||rows.length<batch)break;
   }
   const items=found.slice(0,selected.limit),last=items.at(-1);
   return {items,nextCursor:found.length>selected.limit&&last?this.historyCursor(card,selected.scope,last.version):null};
  });
 }
 private hasFutureDueText(dueText:string|undefined,nowMs:number):boolean{
  if(!dueText)return false;
  const iso=/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(dueText);
  if(iso){
   const ms=Date.UTC(Number(iso[1]),Number(iso[2])-1,Number(iso[3]),23,59,59);
   if(Number.isFinite(ms)&&ms>nowMs)return true;
  }
  const zh=/(\d{4})年(\d{1,2})月(\d{1,2})日?/.exec(dueText);
  if(zh){
   const ms=Date.UTC(Number(zh[1]),Number(zh[2])-1,Number(zh[3]),23,59,59);
   if(Number.isFinite(ms)&&ms>nowMs)return true;
  }
  return false;
 }
 private async cardPrimaryCapture(body:Body):Promise<CaptureRecord|undefined>{
  const first=body.evidence[0];
  if(!first)return undefined;
  const ref=first.ref?parseEvidenceRef(first.ref):undefined;
  const candidateId=ref?.kind==='capture'?ref.id:first.id;
  const direct=(await this.store.evidenceMetadata([candidateId]))[0];
  if(direct)return direct;
  const db=this.store.db;
  {
   const chunkRow=await db.get('SELECT item_id AS capture_id FROM item_chunks WHERE id=$1',[candidateId]) as {capture_id:string}|undefined;
   if(chunkRow?.capture_id){
    const meta=(await this.store.evidenceMetadata([chunkRow.capture_id]))[0];
    if(meta)return meta;
   }
  }
  {
   const matRow=await db.get(`SELECT SUBSTR(m.target_id,9) AS capture_id
    FROM material_state e
    JOIN evidence_links m ON m.owner_type='material_rev' AND m.owner_id=e.item_id||'@'||e.revision
    WHERE e.id='me:'||$1 AND e.kind='material_evidence' AND m.target_type='capture' AND SUBSTR(m.target_id,1,8)='capture:'
    LIMIT 1`,[candidateId]) as {capture_id:string}|undefined;
   if(matRow?.capture_id){
    const meta=(await this.store.evidenceMetadata([matRow.capture_id]))[0];
    if(meta)return meta;
   }
  }
  return undefined;
 }
 /** Soft-archive an open unaccepted card with a transparent reason stored in
  * assistant_control_state so the owner can review and restore it in one click. */
 async autoArchiveCard(id:string,reasonCode:AutoArchivedReasonCode,reason:string,options:{nowIso?:string}={}):Promise<boolean>{
  uuid.parse(id);
  return await this.transaction(async tx=>{
   const row=await this.store.db.get(`SELECT ${cardColumns('c')} FROM assistant_cards c WHERE id=$1`,[id]) as CardRow|undefined;
   if(!row||row.state!=='open'||row.accepted_task_id!==null||!['suggestion','question','topic'].includes(row.kind))return false;
   const versionRow=await this.versionRow(row.id,row.current_version);
   if(!versionRow?.private_json)return false;
   const body=this.payload(versionRow);
   const at=options.nowIso??this.now();
   // Recheck the latest decision under the same card lock as feedback. A
   // sweep can have selected this row before the owner armed or withdrew it.
   if(!row.read_at){
    const last=await this.store.db.get<FeedbackRow>(`SELECT ${feedbackColumns} FROM assistant_card_feedback WHERE card_id=$1 ORDER BY seq DESC LIMIT 1`,[id]);
    if(last?.action==='later'&&last.version===row.current_version&&!last.stale&&last.private_json){
     const {remind,until}=parseStoredJson<FeedbackDetail>(last.private_json);
     if(remind&&until&&notificationWindow(Date.parse(until),this.notificationSettings()).expires>Date.parse(at))return false;
    }
   }
   const nextRevision=row.revision+1;
   await this.store.db.run("UPDATE assistant_cards SET state='resolved',revision=$1,updated_at=$2 WHERE id=$3",[nextRevision,at,row.id]);
   await bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,ASSISTANT_REVISION);
   const title=body.title.replace(/[\u0000-\u001f\u007f]+/g,' ').trim().slice(0,200)||row.id;
   const cleanReason=reason.replace(/[\u0000-\u001f\u007f]+/g,' ').trim().slice(0,240);
   const metadata=JSON.stringify({
    entityKind:'card',
    cardKind:row.kind,
    title,
    reason:cleanReason,
    archivedAt:at,
    previousState:row.state,
   });
   await this.store.db.run(`INSERT INTO assistant_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
    VALUES($1,$2,'assistant_auto_archive',$3,$4,$5,true,$6,$7)
    ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,content_text=excluded.content_text,metadata_json=excluded.metadata_json,current=true,updated_at=excluded.updated_at`,[`auto-archive:card:${row.id}`,row.id,String(nextRevision),reasonCode,metadata,at,at]);
   return true;
  });
 }
 /** Daily age-based soft-archive sweep for open unaccepted suggestion/question/topic
  * cards without a future deadline or recent progress/restore. */
 async autoArchiveExpired(options:{maxAgeDays:number;timeZone?:string;nowIso?:string}):Promise<{archivedCardIds:string[]}>{
  const nowIso=options.nowIso??this.now();
  const nowMs=Date.parse(nowIso);
  if(!Number.isFinite(nowMs))return {archivedCardIds:[]};
  const maxAgeDays=Math.max(1,Math.floor(options.maxAgeDays));
  const maxAgeMs=maxAgeDays*86_400_000;
  const db=this.store.db;
  const rows=await db.all(`SELECT ${cardColumns('c')} FROM assistant_cards c
   WHERE c.state='open' AND c.accepted_task_id IS NULL AND c.kind IN ('suggestion','question','topic')
    AND NOT EXISTS(SELECT 1 FROM assistant_card_feedback f WHERE f.card_id=c.id AND f.action IN ('ignore','never_remind'))
   ORDER BY c.seq ASC`) as CardRow[];
  const restoredStmt="SELECT current,metadata_json->>'restoredAt' AS restored_at FROM assistant_control_state WHERE id=$1 AND kind='assistant_auto_archive'";
  const archivedCardIds:string[]=[];
  for(const row of rows){
   const prev=await db.get(restoredStmt,[`auto-archive:card:${row.id}`]) as {current:boolean;restored_at:string|null}|undefined;
   if(prev&&!prev.current&&prev.restored_at){
    const restoredMs=Date.parse(prev.restored_at);
    if(Number.isFinite(restoredMs)&&nowMs-restoredMs<maxAgeMs)continue;
   }
   const snapshot=await this.versionRow(row.id,row.current_version);
   if(!snapshot?.private_json||snapshot.stale)continue;
   let body:Body;
   try{body=this.payload(snapshot);}catch{continue;}
   if(this.hasFutureDueText(body.recording?.dueText,nowMs))continue;
   const progressAt=body.recording?.lastProgress?.at?Date.parse(body.recording.lastProgress.at):NaN;
   if(Number.isFinite(progressAt)&&nowMs-progressAt<maxAgeMs)continue;
   const capture=await this.cardPrimaryCapture(body);
   const contentAt=capture?sourceContentTime(capture):(body.recording?.recordedAt??row.created_at);
   const ingestedAt=capture?.capturedAt??row.created_at;
   const backfill=capture?isHistoricalContentBackfill({
    contentAt,ingestedAt,title:capture.windowTitle,modifiedAt:capture.provenance?.modifiedAt,timeZone:options.timeZone,
   },maxAgeMs):false;
   const contentMs=effectiveContentTimeMs({
    contentAt,ingestedAt,title:capture?.windowTitle,modifiedAt:capture?.provenance?.modifiedAt,timeZone:options.timeZone,
   });
   const updatedMs=Date.parse(row.updated_at);
   const effectiveMs=Number.isFinite(progressAt)
    ?progressAt
    :(contentMs!==undefined&&Number.isFinite(updatedMs)?Math.min(updatedMs,contentMs):(contentMs??updatedMs));
   if(!backfill&&(!Number.isFinite(effectiveMs)||nowMs-effectiveMs<=maxAgeMs))continue;
   const reasonCode:AutoArchivedReasonCode=backfill?'historical_backfill':'age_expired';
   const reason=backfill
    ?moteText('历史回溯资料（超过 {0} 天）',maxAgeDays)
    :moteText('超过 {0} 天无新进展且无未来截止日期',maxAgeDays);
   if(await this.autoArchiveCard(row.id,reasonCode,reason,{nowIso}))archivedCardIds.push(row.id);
  }
  return {archivedCardIds};
 }
 /** Read-only list of recoverable auto-archived items stored in assistant_control_state. */
 async listAutoArchived(options:{entityKind?:'card'|'commitment';cardKinds?:readonly ('suggestion'|'question'|'topic')[];limit?:number}={}):Promise<AutoArchivedItem[]>{
  const db=this.store.db;

  const limit=Math.max(1,Math.min(options.limit??50,200));
  const rows=await db.all(`SELECT item_id,content_text,metadata_json::text,${utc('updated_at')} AS updated_at FROM assistant_control_state
   WHERE kind='assistant_auto_archive' AND current=true
   ORDER BY assistant_control_state.updated_at DESC LIMIT $1`,[limit*4]) as {item_id:string;content_text:string;metadata_json:string;updated_at:string}[];
  const items:AutoArchivedItem[]=[];
  for(const row of rows){
   if(items.length>=limit)break;
   let meta:{entityKind?:string;cardKind?:string;title?:string;reason?:string;archivedAt?:string};
   try{meta=JSON.parse(row.metadata_json);}catch{continue;}
   if(meta.entityKind!=='card'&&meta.entityKind!=='commitment')continue;
   if(options.entityKind&&meta.entityKind!==options.entityKind)continue;
   if(meta.entityKind==='card'){
    if(options.cardKinds&&(!meta.cardKind||!options.cardKinds.includes(meta.cardKind as 'suggestion'|'question'|'topic')))continue;
    const card=await db.get('SELECT state FROM assistant_cards WHERE id=$1',[row.item_id]) as {state:string}|undefined;
    if(!card||card.state!=='resolved')continue;
   }
   const reasonCode=(['age_expired','coding_git_resolved','historical_backfill','duplicate_source'] as const).includes(row.content_text as AutoArchivedReasonCode)
    ?(row.content_text as AutoArchivedReasonCode):'age_expired';
   const title=(meta.title??'').trim().slice(0,200);
   const reason=(meta.reason??'').trim().slice(0,240);
   const archivedAt=meta.archivedAt??row.updated_at;
   if(!title||!reason||!uuid.safeParse(row.item_id).success)continue;
   items.push({
    id:row.item_id,
    entityKind:meta.entityKind,
    ...(meta.entityKind==='card'&&meta.cardKind?{cardKind:meta.cardKind as 'suggestion'|'question'|'topic'}:{}),
    title,
    reasonCode,
    reason,
    archivedAt,
   });
  }
  return items;
 }
 /** Restore an auto-archived card back to open and record restoredAt so the
  * periodic sweep does not immediately archive it again. */
 async restoreAutoArchivedCard(id:string):Promise<{id:string;entityKind:'card';restored:true;revision:number}>{
  uuid.parse(id);
  return await this.transaction(async tx=>{
   const artifactId=`auto-archive:card:${id}`;
   const existing=await this.store.db.get("SELECT metadata_json::text FROM assistant_control_state WHERE id=$1 AND kind='assistant_auto_archive' AND current=true",[artifactId]) as {metadata_json:string}|undefined;
   if(!existing)throw new StoreError('Auto-archived card not found',404);
   const row=await this.row(id);
   if(row.state==='stale')throw new StoreError('Assistant card evidence changed',409);
   const at=this.now();
   const nextRevision=row.revision+1;
   await this.store.db.run("UPDATE assistant_cards SET state='open',revision=$1,updated_at=$2 WHERE id=$3",[nextRevision,at,id]);
   await bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,ASSISTANT_REVISION);
   await this.store.db.run("UPDATE assistant_control_state SET current=false,metadata_json=metadata_json||jsonb_build_object('restoredAt',$1::text),updated_at=$2 WHERE id=$3",[at,at,artifactId]);
   return {id,entityKind:'card' as const,restored:true as const,revision:nextRevision};
  });
 }
 /** Count currently open, unaccepted, non-ignored Coding suggestion/question cards
  * for a given repo/subject key (or total if subject is omitted). Used to enforce
  * codingMaxOpenPerRepo. */
 async openCodingCardCount(scope:QueryScope,subject?:string):Promise<number>{
  const needle=subject?.trim().toLocaleLowerCase();
  return await this.read(async()=>{
   const rows=await this.store.db.all(`SELECT ${cardColumns('c')},v.seq AS v_seq,v.request_hash AS v_request_hash,v.state AS v_state,v.stale AS v_stale,v.private_json::text AS v_private_json,${utc('v.created_at')} AS v_created_at
    FROM assistant_card_versions v JOIN assistant_cards c ON c.id=v.card_id AND c.current_version=v.version
    WHERE v.stale=false AND v.private_json IS NOT NULL AND c.kind IN ('suggestion','question') AND c.state='open' AND c.accepted_task_id IS NULL`) as (CardRow&{v_seq:number;v_request_hash:string;v_state:'open'|'resolved';v_stale:boolean;v_private_json:string|null;v_created_at:string})[];
   let count=0;
   const ignoredStmt="SELECT 1 FROM assistant_card_feedback WHERE card_id=$1 AND action IN ('ignore','never_remind') LIMIT 1";
   for(const row of rows){
    if(await this.store.db.get(ignoredStmt,[row.id]))continue;
    const snapshot:VersionRow={seq:row.v_seq,card_id:row.id,version:row.current_version,request_hash:row.v_request_hash,state:row.v_state,stale:row.v_stale,private_json:row.v_private_json,created_at:row.v_created_at};
    let body:Body;
    try{body=this.payload(snapshot);}catch{continue;}
    const isCoding=Boolean(body.codingNextStep)||await this.reader.hasCodingOriginals(body.evidence.map(e=>e.id));
    if(!isCoding)continue;
    if(!await this.visibleVersion(snapshot,scope))continue;
    if(needle){
     const cardSubject=(body.subject??'').trim().toLocaleLowerCase();
     if(cardSubject&&cardSubject!==needle&&!cardSubject.includes(needle)&&!needle.includes(cardSubject))continue;
    }
    count++;
   }
   return count;
  });
 }
}
