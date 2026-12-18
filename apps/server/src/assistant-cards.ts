import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {Temporal} from '@js-temporal/polyfill';
import {z} from 'zod';
import {activityUpdateSchema,codingNextStepSchema,evidenceDependenciesSchema,goalRecordingDetailsSchema,ownerQuestionEvidenceSchema,parseEvidenceId,parseEvidenceRef,queryScopeSchema,sourceContentTime,sourceContextDeclarationSchema,type AssistantEvidenceOrigin,type AutoArchivedItem,type AutoArchivedReasonCode,type CaptureRecord,type FeedCategoryCount,type FeedItem,type FeedPage,type FeedQuery,type GoalRecordingItem,type QueryScope,type SourceContextDeclaration} from '@mote/shared';
import {StoreError,sha256,type EvidenceStore as Store} from './evidence-store.js';
import {type EvidenceReader,withinEvidenceScope} from './evidence-reader.js';
import {effectiveContentTimeMs,isHistoricalContentBackfill} from '@mote/shared';
import {retireTaskRecords,taskEvidenceIds,validateTaskDependencies} from './task-evidence.js';
import {EVIDENCE_LINK_OWNER,EVIDENCE_LINK_ROLE,EVIDENCE_LINK_TARGET,addEvidenceLinks,cardContextRole,cardEvidenceRole,listEvidenceLinkTargets} from './evidence-links.js';
import {onAssistantCardFeedbackInserted,onAssistantCardHeadUpdated} from './assistant-card-storage.js';
import {ASSISTANT_REVISION,IDEAS_BASE_REVISION,IDEAS_STARTED_REVISION,bumpProjectionRevision} from './projection-revisions.js';
import {TaskRecords,type AssertTaskCurrent} from './task-records.js';
import {parseStoredJson} from './private-storage.js';
import {canonicalRecipeJson} from './recipe-contract.js';
import {assertSourceContextDependencies,sourceContextDependenciesCurrent} from './source-context-lineage.js';
import {codingMessageProof} from './coding-session-context.js';
import {moteText} from './i18n.js';

const cardKind=z.enum(['activity','suggestion','briefing','artifact','question','topic']);
const cardState=z.enum(['open','resolved']);
const uuid=z.string().uuid();
const version=z.string().min(1).max(200);
const revision=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const text=z.string().min(1).max(32000).refine(value=>value.trim().length>0,'Text cannot be blank');
/** Model-supplied feed annotations are optional display evidence, not identity.
 * An invalid value is dropped instead of rejecting the card around it. */
const feedFieldLimits={category:8,subject:40,action:16,gist:120} as const;
type FeedFields=Pick<FeedItem,'category'|'subject'|'action'|'gist'>;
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
function assertPublicationCurrent(check:AssertTaskCurrent,ids:readonly string[]){
 if(typeof check!=='function')throw new StoreError('Card publication requires current-state validation',409);
 const result:unknown=check(ids);
 if(result!==undefined){void Promise.resolve(result).catch(()=>{});throw new StoreError('Card current-state validation must complete synchronously',409);}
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
 until:z.string().datetime({offset:true}).optional(),
}).strict().superRefine((value,ctx)=>{
 if(value.action==='correct'&&!value.note)ctx.addIssue({code:z.ZodIssueCode.custom,message:'A correction needs an explanation'});
 if(value.action==='read'&&(value.note||value.until)||value.until&&value.action!=='later')ctx.addIssue({code:z.ZodIssueCode.custom,message:'Feedback fields do not match the action'});
});
export type AssistantCardFeedback=z.infer<typeof assistantCardFeedbackSchema>;
type CardRow={seq:number;id:string;cursor_key:string;kind:z.infer<typeof cardKind>;matter_id:string|null;revision:number;current_version:string;state:'open'|'resolved'|'stale';accepted_task_id:string|null;read_at:string|null;created_at:string;updated_at:string};
type VersionRow={seq:number;card_id:string;version:string;request_hash:string;state:'open'|'resolved';stale:number;private_json:string|null;created_at:string};
type Body=Pick<AssistantCardPublication,'title'|'body'|'evidence'|'sourceContextDependencies'|'reminderReason'|'codingNextStep'|'recording'|'activity'|'category'|'subject'|'action'|'gist'>&{historicalEvidenceIds?:string[]};
type VisibleVersion={snapshot:VersionRow;body:Body;ids:string[]};
type ReviewEvidence={
 current:Map<string,CaptureRecord[]>;historical:Map<string,CaptureRecord[]>;selection?:Set<string>;
 checks?:{
  groups:Map<string,boolean>;referenceSources:Set<string>;contentSources:Set<string>;
  withdrawnIds:Map<string,boolean>;memoryIds:Map<string,{present:boolean;unpublished:boolean}>;
  allowedDirectCurrent:Map<string,boolean>;allowedDirectHistorical:Map<string,boolean>;
 };
};
type FeedbackRow={seq:number;version:string;action:Exclude<AssistantCardFeedback['action'],'read'>;stale:number;private_json:string|null;created_at:string};
type NotificationCandidate={id:string;revision:number;title:string;reason:string;state:CardRow['state'];readAt:string|null;
 feedback:{action:FeedbackRow['action'];until?:string;createdAt:string}[];origin:string;currentVersionAt:string};
type IdeaCard={
 id:string;kind:'suggestion'|'question';seq:number;revision:number;title:string;body:string;
 taskId:string|null;startable:boolean;
};

/** Only the domain caller chooses object identity and semantic updates. This
 * store handles conditional publication and disclosure; it never generates a
 * proposal, task, notification or authorization. */
export class AssistantCards {
 constructor(private readonly store:Store,private readonly reader:EvidenceReader,private readonly now=()=>new Date().toISOString()){}
 private transaction<T>(run:()=>T):T{
  this.store.db.exec('SAVEPOINT assistant_cards_write');
  try{const result=run();this.store.db.exec('RELEASE assistant_cards_write');return result;}
  catch(error){if(this.store.db.isTransaction){this.store.db.exec('ROLLBACK TO assistant_cards_write; RELEASE assistant_cards_write');}throw error;}
 }
 private row(id:string):CardRow{
  const row=this.store.db.prepare('SELECT * FROM assistant_cards WHERE id=?').get(uuid.parse(id)) as CardRow|undefined;
  if(!row)throw new StoreError('Assistant card not found',404);return row;
 }
 private versionRow(id:string,selected:string):VersionRow|undefined{
  return this.store.db.prepare('SELECT * FROM assistant_card_versions WHERE card_id=? AND version=?').get(id,selected) as VersionRow|undefined;
 }
 private ids(id:string,selected:string):string[]{
  return listEvidenceLinkTargets(this.store.db,EVIDENCE_LINK_OWNER.assistantCard,id,EVIDENCE_LINK_TARGET.item,cardEvidenceRole(selected));
 }
 private readEvidence(ids:readonly string[],historical:boolean,review?:ReviewEvidence){
  const read=(selection:readonly string[])=>historical?this.reader.memories.readEvidence([...selection]):this.reader.memories.readEvidenceIfCurrent(selection);
  if(!review)return read(ids);
  const records=historical?review.historical:review.current,missing=ids.filter(id=>!records.has(id));
  if(missing.length){
   const loaded=read(missing);
   if(!loaded)return;
   for(const id of missing)records.set(id,[]);
   for(const record of loaded)records.get(record.id)?.push(record);
  }
  return ids.flatMap(id=>records.get(id)??[]);
 }
 private valid(ids:readonly string[],scope:QueryScope,historical=false,sourceIds:readonly string[]=[],review?:ReviewEvidence):boolean{
  // The internal review owns one scope and one SQLite snapshot. Authority
  // can depend on the complete group of originals, including its source pins.
  if(!review?.checks)return this.validateEvidence(ids,scope,historical,sourceIds,review);
  const key=JSON.stringify([historical,ids,sourceIds]);
  const previous=review.checks.groups.get(key);
  if(previous!==undefined)return previous;
  const allowed=this.validateEvidence(ids,scope,historical,sourceIds,review);
  review.checks.groups.set(key,allowed);
  return allowed;
 }
 private validateEvidence(ids:readonly string[],scope:QueryScope,historical:boolean,sourceIds:readonly string[],review?:ReviewEvidence):boolean{
  // Empty selections remain empty, including cards with no evidence.
  if(scope.kind==='selection'&&((scope.sourceIds&&scope.sourceIds.length===0)||(scope.evidenceIds&&scope.evidenceIds.length===0)))return false;
  let selected:Set<string>|undefined;
  if(scope.evidenceIds!==undefined){
   selected=review?.selection??new Set(taskEvidenceIds(this.store,{version:1,complete:true,ids:scope.evidenceIds}));
   if(review)review.selection=selected;
   const outside=ids.filter(id=>!selected!.has(id));
   // Large historical cards can hold thousands of dependencies. Probe a small
   // out-of-scope slice first so non-matching cards reject without decoding
   // every record or running policy checks across thousands of IDs.
   if(outside.length>32){
    for(let offset=0;offset<outside.length;offset+=32){
     const probe=this.readEvidence(outside.slice(offset,offset+32),historical,review);
     if(!probe||probe.length>0)return false;
    }
   }
  }
  if(review?.checks){
   const checks=review.checks;
   const unknownWithdrawn=ids.filter(id=>!checks.withdrawnIds.has(id));
   if(unknownWithdrawn.length){
    if(this.reader.hasWithdrawnMemory(unknownWithdrawn)){
     if(unknownWithdrawn.length===1)checks.withdrawnIds.set(unknownWithdrawn[0]!,true);
     return false;
    }
    for(const id of unknownWithdrawn)checks.withdrawnIds.set(id,false);
   }else if(ids.some(id=>checks.withdrawnIds.get(id))){return false;}
   const unknownMem=ids.filter(id=>!checks.memoryIds.has(id));
   if(unknownMem.length){
    for(const id of unknownMem)checks.memoryIds.set(id,{present:false,unpublished:false});
    for(const row of this.store.db.prepare(`SELECT id,coalesce(json_extract(json,'$.status'),'')!='published' OR json_extract(json,'$.supersededBy') IS NOT NULL AS unpub FROM memories WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(unknownMem)) as {id:string;unpub:number}[]){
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
     if(this.reader.contextDependenciesAllowed(unknownDirect,undefined,historical)){
      for(const id of unknownDirect)allowedMap.set(id,true);
      if(unknownMemories.length){
       if(!this.reader.contextDependenciesAllowed(unknownMemories,undefined,historical))return false;
       for(const id of unknownMemories)allowedMap.set(id,true);
      }
     }else if(!this.reader.contextDependenciesAllowed([...unknownDirect,...cardMemoryIds],undefined,historical)){
      return false;
     }
    }else if(unknownMemories.length){
     if(!this.reader.contextDependenciesAllowed(unknownMemories,undefined,historical))return false;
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
     if(!this.reader.contextDependenciesAllowed(unknownAllowed,undefined,historical)){
      if(unknownAllowed.length===1)allowedMap.set(unknownAllowed[0]!,false);
      return false;
     }
     for(const id of unknownAllowed)allowedMap.set(id,true);
    }
   }
  }else{
   if(this.reader.hasWithdrawnMemory(ids))return false;
   if(!this.reader.contextDependenciesAllowed(ids,undefined,historical))return false;
   if(!historical&&this.store.db.prepare(`SELECT 1 FROM memories WHERE id IN (SELECT value FROM json_each(?))
    AND (coalesce(json_extract(json,'$.status'),'')!='published' OR json_extract(json,'$.supersededBy') IS NOT NULL) LIMIT 1`).get(JSON.stringify(ids)))return false;
  }
  const records=this.readEvidence(ids,historical,review);
  if(!records)return false;
  const scoped=scope.kind==='selection'||scope.deviceId!==undefined||scope.after!==undefined||scope.before!==undefined||scope.evidenceIds!==undefined;
  if(ids.length>0&&!records.length)return false;
  if(scoped&&!records.length&&(!sourceIds.length||scope.deviceId!==undefined||scope.after!==undefined||scope.before!==undefined||scope.evidenceIds!==undefined))return false;
  for(const record of records){
   if(record.privacy?.excluded||!withinEvidenceScope(record,scope))return false;
   const sourceId=record.provenance?.sourceId;
   const checked=record.provenance?.layer==='reference'?review?.checks?.referenceSources:review?.checks?.contentSources;
   if(sourceId&&!checked?.has(sourceId)){
    if(this.store.db.prepare(`SELECT 1 FROM sources WHERE id=? AND json_extract(config_json,'$.id') IS NOT NULL AND
     (json_extract(config_json,'$.enabled')=0 OR (json_extract(config_json,'$.retention')='reference' AND ? IS NOT 'reference'))`)
     .get(sourceId,record.provenance?.layer??null))return false;
    checked?.add(sourceId);
   }
   if(scope.kind==='selection'&&scope.sourceIds!==undefined&&(!record.provenance?.sourceId||!scope.sourceIds.includes(record.provenance.sourceId)))return false;
   if(selected&&!selected.has(record.id))return false;
  }
  for(const sourceId of sourceIds){
   try{if(!this.reader.sources.getSource(sourceId).enabled)return false;}catch{return false;}
   if(scope.kind==='selection'&&scope.sourceIds!==undefined&&!scope.sourceIds.includes(sourceId))return false;
   if((scope.deviceId!==undefined||scope.after!==undefined||scope.before!==undefined||scope.evidenceIds!==undefined)&&!records.some(record=>record.provenance?.sourceId===sourceId))return false;
  }
  return true;
 }
 private assertValid(ids:readonly string[],scope:QueryScope,sourceIds:readonly string[]=[],historicalIds:readonly string[]=[]){
  const historical=new Set(historicalIds);
  if(historicalIds.some(id=>!ids.includes(id))||!this.valid(ids.filter(id=>!historical.has(id)),scope,false,sourceIds)||
   historicalIds.length>0&&!this.valid(historicalIds,scope,true,sourceIds))throw new StoreError('Assistant card evidence or scope changed',409);
 }
 private payload(row:VersionRow):Body{
  if(row.private_json===null)throw new StoreError('Assistant card version is unavailable',409);
  return parseStoredJson<Body>(row.private_json);
 }
 private publicBody(body:Body){
  const {historicalEvidenceIds:_,category:__category,subject:__subject,action:__action,gist:__gist,...visible}=body;
  return {...visible,...feedFields(body)};
 }
 private evidenceOrigins(evidence:Body['evidence'],historical=false):AssistantEvidenceOrigin[]{
  const ids=[...new Set(evidence.map(proof=>proof.id))];
  const originals=historical?this.readEvidence(ids,true)??[]:this.reader.memories.readCurrentEvidence(ids);
  const records=new Map(originals.map(record=>[record.id,record])),sources=new Map(this.reader.sources.listSources().map(source=>[source.id,source.name]));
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
 private feedEligible(row:CardRow,body:Body,noCodingOriginals=false){
  if(row.kind==='topic')return false;
  if(row.kind!=='suggestion'||row.accepted_task_id||body.codingNextStep||!body.evidence.length)return true;
  if(noCodingOriginals)return true;
  return !this.reader.hasCodingOriginals(body.evidence.map(item=>item.id));
 }
 private visibleVersion(row:VersionRow,scope:QueryScope,requireReminder=false,review?:ReviewEvidence,preloaded?:{body?:Body;ids?:string[]}):VisibleVersion|undefined{
  if(!row.private_json)return;
  const body=preloaded?.body??this.payload(row);
  if(requireReminder&&!body.reminderReason)return;
  const pins=body.sourceContextDependencies??[],historical=new Set(body.historicalEvidenceIds??[]),ids=preloaded?.ids??this.ids(row.card_id,row.version);
  const sources=pins.map(pin=>pin.sourceId);
  if(!this.valid(ids.filter(id=>!historical.has(id)),scope,Boolean(row.stale),sources,review)||
   historical.size&&!this.valid([...historical],scope,true,sources,review)||
   !row.stale&&!sourceContextDependenciesCurrent(this.reader.sources.contexts,pins))return;
  return {snapshot:row,body,ids};
 }
 private current(row:CardRow,scope:QueryScope){
  const snapshot=this.versionRow(row.id,row.current_version),visible=snapshot&&this.visibleVersion(snapshot,scope);
  if(!visible)throw new StoreError('Assistant card not found',404);
  return visible;
 }
 private acceptedTask(row:CardRow,scope:QueryScope,review?:ReviewEvidence){
  if(!row.accepted_task_id)return null;
  const task=this.store.db.prepare('SELECT state FROM task_records WHERE id=?').get(row.accepted_task_id);
  if(!task||task.state==='stale')return null;
  const ids=listEvidenceLinkTargets(this.store.db,EVIDENCE_LINK_OWNER.task,row.accepted_task_id,EVIDENCE_LINK_TARGET.item,EVIDENCE_LINK_ROLE.evidence);
  return this.valid(ids,scope,false,[],review)?row.accepted_task_id:null;
 }
 /** A suggestion lends only its complete retained lineage to a new task. The
  * feed scope is a disclosure filter, never a request to read the whole feed.
  * Resolve canonical originals/anchors without browsing unrelated Materials. */
 private taskInput(row:CardRow,snapshot:VersionRow,ids:string[],review?:ReviewEvidence,validatedNonHistorical=false){
  if(row.kind!=='suggestion'||row.state==='stale'||snapshot.stale)return {taskScope:null,taskEvidence:[]};
  let records:CaptureRecord[];
  if(review&&ids.every(id=>review.current.has(id))){
   const seen=new Set<string>();
   records=[];
   for(const id of ids)for(const rec of review.current.get(id)??[]){if(!seen.has(rec.id)){seen.add(rec.id);records.push(rec);}}
   records.sort((a,b)=>a.id.localeCompare(b.id));
  }else{
   records=this.reader.memories.readCurrentEvidence(ids).sort((a,b)=>a.id.localeCompare(b.id));
  }
  if(!records.length)return {taskScope:null,taskEvidence:[]};
  const taskScope:QueryScope={kind:'selection',evidenceIds:records.map(record=>record.id)};
  if(!validatedNonHistorical){
   const taskReview:ReviewEvidence|undefined=review?{current:review.current,historical:review.historical,checks:review.checks}:undefined;
   if(!this.valid(ids,taskScope,false,[],taskReview))return {taskScope:null,taskEvidence:[]};
  }
  return {taskScope,taskEvidence:records.map(record=>({id:record.id,title:record.windowTitle||record.appName||'',
   ...(record.provenance?.sourceId?{sourceId:record.provenance.sourceId}:{}),deviceId:record.deviceId,at:record.capturedAt}))};
 }
 private feedbackRows(id:string):FeedbackRow[]{
  return this.store.db.prepare('SELECT seq,version,action,stale,private_json,created_at FROM assistant_card_feedback WHERE card_id=? ORDER BY seq').all(id) as FeedbackRow[];
 }
 private visibleFeedback(id:string,scope:QueryScope,review?:ReviewEvidence,preloaded?:{rows?:FeedbackRow[];versions?:ReadonlyMap<string,VersionRow>;evidence?:ReadonlyMap<number,string[]>;context?:ReadonlyMap<number,string[]>}){
  const entries=preloaded?.rows??this.feedbackRows(id);
  return entries.flatMap(entry=>{
   const prior=preloaded?.versions?preloaded.versions.get(`${id}\0${entry.version}`):this.versionRow(id,entry.version);
   const ids=preloaded?.evidence?(preloaded.evidence.get(entry.seq)??[]):this.store.db.prepare('SELECT evidence_id FROM assistant_card_feedback_evidence WHERE feedback_seq=? ORDER BY evidence_id').all(entry.seq).map(value=>String(value.evidence_id));
   const sources=preloaded?.context?(preloaded.context.get(entry.seq)??[]):this.store.db.prepare('SELECT source_id FROM assistant_card_feedback_context WHERE feedback_seq=? ORDER BY source_id').all(entry.seq).map(value=>String(value.source_id));
   if(!prior?.private_json||!this.valid(ids,scope,Boolean(entry.stale),sources,review))return [];
   const detail=entry.private_json?parseStoredJson<{note?:string;until?:string}>(entry.private_json):{};
   return [{ids,sources,item:{version:entry.version,action:entry.action,...detail,...(entry.stale?{evidenceStale:true}:{}),createdAt:entry.created_at}}];
  });
 }
 private cardContent(row:CardRow,visible:VisibleVersion,feedback:ReturnType<AssistantCards['visibleFeedback']>){
  return {id:row.id,kind:row.kind,matterId:row.matter_id,version:row.current_version,state:row.state,revision:row.revision,...(visible.snapshot.stale?{evidenceStale:true}:{}),
   ...this.publicBody(visible.body),evidenceDependencies:{version:1 as const,complete:true as const,ids:visible.ids.filter(id=>Boolean(parseEvidenceId(id)))},
   feedback:feedback.map(entry=>entry.item),readAt:row.read_at,createdAt:row.created_at,updatedAt:row.updated_at};
 }
 private view(row:CardRow,scope:QueryScope,visible=this.current(row,scope)){
  const task=this.feedEligible(row,visible.body)?this.taskInput(row,visible.snapshot,visible.ids):{taskScope:null,taskEvidence:[]};
  return {...this.cardContent(row,visible,this.visibleFeedback(row.id,scope)),...task,
   evidenceOrigins:this.evidenceOrigins(visible.body.evidence),acceptedTaskId:this.acceptedTask(row,scope)};
 }
 private expect(row:CardRow,expectedRevision:number){if(row.revision!==revision.parse(expectedRevision))throw new StoreError('Assistant card changed; reload before continuing',409);}
 private writeHead(id:string,matterId:string|null,version:string,state:CardRow['state'],at:string){
  const previous=this.store.db.prepare('SELECT accepted_task_id,state,current_version FROM assistant_cards WHERE id=?').get(id) as {accepted_task_id:string|null;state:string;current_version:string}|undefined;
  this.store.db.prepare('UPDATE assistant_cards SET matter_id=?,current_version=?,state=?,revision=revision+1,updated_at=? WHERE id=?').run(matterId,version,state,at,id);
  if(previous)onAssistantCardHeadUpdated(this.store.db,previous,{state,current_version:version});
 }
 private writeReadAt(id:string,readAt:string|null,at:string){
  this.store.db.prepare('UPDATE assistant_cards SET read_at=?,updated_at=? WHERE id=?').run(readAt,at,id);
 }
 private versionHistory(id:string,before:number,batch:number){
  return this.store.db.prepare('SELECT * FROM assistant_card_versions WHERE card_id=? AND seq<? ORDER BY seq DESC LIMIT ?').all(id,before,batch) as VersionRow[];
 }
 private activityProofsRecorded(id:string,quotes:Body['evidence'],scope:QueryScope){
  let before=Number.MAX_SAFE_INTEGER;
  for(;;){
   const versions=this.versionHistory(id,before,30);
   for(const version of versions){
    if(!version.private_json||version.stale)continue;
    const evidence=this.payload(version).evidence;
    if(quotes.every(quote=>evidence.some(previous=>previous.id===quote.id&&previous.offset===quote.offset&&previous.quote===quote.quote))&&
     this.visibleVersion(version,scope))return true;
   }
   if(versions.length<30)return false;
   before=versions.at(-1)!.seq;
  }
 }

 /** Replaying the same explicitly assigned id/version and complete payload is
  * idempotent. Hashes detect conflicting retries only; no text similarity is used. */
 publish(raw:AssistantCardPublication,expectedRevision:number|undefined,rawScope:QueryScope,assertCurrent:AssertTaskCurrent,internalDependencies:readonly string[]=[],historicalDependencies:readonly string[]=[]){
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
  return this.transaction(()=>{
   const prior=this.versionRow(input.id,input.version);
   if(prior){
    if(prior.request_hash!==hash||!this.visibleVersion(prior,scope))throw new StoreError('Card version was reused or retired',409);
    const row=this.row(input.id);return this.view(row,scope);
   }
   const existing=this.store.db.prepare('SELECT * FROM assistant_cards WHERE id=?').get(input.id) as CardRow|undefined;
   let current:VisibleVersion|undefined;
   if(existing){
    if(expectedRevision===undefined||existing.kind!==input.kind)throw new StoreError('Assistant card changed; reload before continuing',409);
    current=this.current(existing,scope);
    this.expect(existing,expectedRevision);
   }else if(expectedRevision!==undefined)throw new StoreError('Assistant card not found',404);
   if(input.activity&&(input.kind!=='activity'||!input.evidence.length||input.reminderReason||input.activity.kind==='detail'&&!existing))
    throw new StoreError('Activity progress needs an existing item or supporting milestone evidence',409);
   const ids=taskEvidenceIds(this.store,dependencies),sourceIds=[...new Set(pins.map(pin=>pin.sourceId))];
   assertPublicationCurrent(assertCurrent,ids);this.assertValid(ids,scope,sourceIds,historical);assertSourceContextDependencies(this.reader.sources.contexts,pins);
   if(existing)this.expect(this.row(input.id),expectedRevision!);
   if(existing&&input.activity&&this.activityProofsRecorded(input.id,input.evidence,scope))return this.view(existing,scope,current);
   const advance=input.activity?.kind==='milestone'&&(!current?.body.activity||Date.parse(input.activity.at)>=Date.parse(current.body.activity.at));
   const keepHeadline=Boolean(input.activity&&existing&&!advance);
   const at=this.now(),body=JSON.stringify({title:input.title,body:input.body,evidence:input.evidence,...(input.reminderReason?{reminderReason:input.reminderReason}:{}),
     ...(input.codingNextStep?{codingNextStep:input.codingNextStep}:{}),...(input.recording?{recording:input.recording}:{}),...(input.activity?{activity:input.activity}:{}),...feedFields(input),...(pins.length?{sourceContextDependencies:pins}:{}),...(historical.length?{historicalEvidenceIds:historical}:{})});
   if(existing){
    this.writeHead(input.id,input.activity?(existing.matter_id??input.matterId):input.matterId,keepHeadline?existing.current_version:input.version,keepHeadline?existing.state:input.state,at);
    if(advance&&existing.read_at!==null)this.writeReadAt(input.id,null,at);
   }else this.store.db.prepare('INSERT INTO assistant_cards(id,cursor_key,kind,matter_id,revision,current_version,state,accepted_task_id,read_at,created_at,updated_at) VALUES(?,?,?,?,1,?,?,NULL,NULL,?,?)').run(input.id,randomBytes(32).toString('hex'),input.kind,input.matterId,input.version,input.state,at,at);
   this.store.db.prepare('INSERT INTO assistant_card_versions(card_id,version,request_hash,state,private_json,created_at) VALUES(?,?,?,?,?,?)').run(input.id,input.version,hash,input.state,body,at);
   addEvidenceLinks(this.store.db,EVIDENCE_LINK_OWNER.assistantCard,input.id,EVIDENCE_LINK_TARGET.item,ids,cardEvidenceRole(input.version),{ignore:false,createdAt:at});
   addEvidenceLinks(this.store.db,EVIDENCE_LINK_OWNER.assistantCard,input.id,EVIDENCE_LINK_TARGET.source,sourceIds,cardContextRole(input.version),{ignore:false,createdAt:at});
   bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,ASSISTANT_REVISION);
   return this.view(this.row(input.id),scope);
  });
 }
 get(id:string,rawScope:QueryScope){return this.transaction(()=>this.view(this.row(id),queryScopeSchema.parse(rawScope)));}
 followActivity<T extends {id:string}>(id:string,expectedRevision:number,readMatter:(id:string)=>T,create:(card:ReturnType<AssistantCards['cardContent']>)=>T){
  return this.transaction(()=>{
   const row=this.row(id),visible=this.current(row,{kind:'all'});
   if(row.kind!=='activity'||row.state!=='open'||visible.snapshot.stale||!visible.body.activity)
    throw new StoreError('Activity is unavailable',404);
   if(row.matter_id)return readMatter(row.matter_id);
   this.expect(row,expectedRevision);
   const matter=create(this.cardContent(row,visible,[]));
   this.expect(this.row(id),expectedRevision);
   this.writeHead(row.id,matter.id,row.current_version,row.state,this.now());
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
 private reviewEvidence(scope:QueryScope):ReviewEvidence{
  return {current:new Map(),historical:new Map(),checks:{groups:new Map(),referenceSources:new Set(),contentSources:new Set(),withdrawnIds:new Map(),memoryIds:new Map(),allowedDirectCurrent:new Map(),allowedDirectHistorical:new Map()},
   selection:scope.evidenceIds&&new Set(taskEvidenceIds(this.store,{version:1,complete:true,ids:scope.evidenceIds}))};
 }
 openRecordingItems(scope:QueryScope,limit:number):Array<GoalRecordingItem&{matterId:string|null}>{
  return this.transaction(()=>{
   const items:Array<GoalRecordingItem&{matterId:string|null}>=[];
   const sources=new Map(this.reader.sources.listSources().map(source=>[source.id,source.name]));
   const evidence=this.reviewEvidence(scope);
   for(const row of this.feedRows(Number.MAX_SAFE_INTEGER,100,scope,evidence.selection)){
    if(row.kind!=='topic'||row.state!=='open')continue;
    const snapshot=this.versionRow(row.id,row.current_version),visible=snapshot&&this.visibleVersion(snapshot,scope,false,evidence);
    if(!visible)continue;
    const target=visible.body.evidence[0]?.ref,original=target&&parseEvidenceRef(target);
    if(!original||original.kind!=='capture'||!visible.ids.includes(original.id))continue;
    const originalRecord=this.store.evidenceMetadata([original.id])[0];
    const recording=visible.body.recording??(originalRecord?{kind:'topic' as const,recordedAt:sourceContentTime(originalRecord)}:undefined);
    if(!recording||recording.lastProgress&&!visible.ids.includes(recording.lastProgress.evidenceId))continue;
    const sourceLabel=this.recordingSourceLabel(originalRecord,sources);
    items.push({id:row.id,matterId:row.matter_id,title:visible.body.title,body:visible.body.body,...(sourceLabel?{sourceLabel}:{}),evidenceId:original.id,revision:row.revision,...recording});
    if(items.length===limit)break;
   }
   return items;
  });
 }
 /** Find when the current run of reminder proposals began. An inaccessible
  * previous version cannot be used to infer a new reminder. */
 private notificationTiming(id:string,scope:QueryScope,current:VersionRow,review?:ReviewEvidence){
  let origin=current.created_at,before=current.seq;
  for(;;){
   const versions=this.store.db.prepare('SELECT * FROM assistant_card_versions WHERE card_id=? AND seq<? ORDER BY seq DESC LIMIT 100').all(id,before) as VersionRow[];
   if(!versions.length)break;
   for(const previous of versions){
    const visible=this.visibleVersion(previous,scope,false,review);if(!visible)return null;
    if(!visible.body.reminderReason)return {origin,currentVersionAt:current.created_at};
    origin=previous.created_at;before=previous.seq;
   }
  }
  return {origin,currentVersionAt:current.created_at};
 }
 /** Freeze reminder eligibility and its feedback on one read snapshot. The
  * read never needs a suggestion's separate task-input authorization. */
 notificationCandidates(rawScope:QueryScope):NotificationCandidate[]{
  const scope=queryScopeSchema.parse(rawScope);
  return this.transaction(()=>{
   const candidates:NotificationCandidate[]=[];
   const evidence=this.reviewEvidence(scope);
   const decisionCount=this.store.db.prepare("SELECT count(*) AS n FROM assistant_card_feedback WHERE card_id=? AND action IN ('later','ignore','never_remind')");
   for(const row of this.feedRows(Number.MAX_SAFE_INTEGER,100,scope,evidence.selection)){
    const snapshot=this.versionRow(row.id,row.current_version);
    const visible=snapshot&&this.visibleVersion(snapshot,scope,true,evidence),reason=visible?.body.reminderReason;
    if(!visible||!reason||!this.feedEligible(row,visible.body))continue;
    const timing=this.notificationTiming(row.id,scope,visible.snapshot,evidence);
    if(!timing)continue;
    const feedback=this.visibleFeedback(row.id,scope,evidence).map(({item})=>item).filter(({action})=>action==='later'||action==='ignore'||action==='never_remind');
    // A hidden decision cannot authorize another reminder.
    if(decisionCount.get(row.id)?.n!==feedback.length)continue;
    candidates.push({id:row.id,revision:row.revision,title:visible.body.title,reason,state:row.state,readAt:row.read_at,feedback,...timing});
   }
   return candidates;
  });
 }
 /** Use the current publication's sequence so a new version is outside the
  * watermark of a page that only saw its predecessor. */
 ideaCandidates(scope:QueryScope,now:number,{upToSeq=Number.MAX_SAFE_INTEGER,includeStarted=false,includeStartable=true,onSnoozedUntil}:{upToSeq?:number;includeStarted?:boolean;includeStartable?:boolean;onSnoozedUntil?:(at:number)=>void}={}):IdeaCard[]{
  if(scope.evidenceIds?.length===0||scope.kind==='selection'&&scope.sourceIds?.length===0)return [];
  return this.transaction(()=>this.reader.withReadMetadata(()=>{
   const db=this.store.db,items:IdeaCard[]=[];
   const rows=db.prepare(`SELECT c.*,
     v.seq AS v_seq,v.request_hash AS v_request_hash,v.state AS v_state,v.stale AS v_stale,v.private_json AS v_private_json,v.created_at AS v_created_at
    FROM assistant_card_versions v
    JOIN assistant_cards c ON c.id=v.card_id AND c.current_version=v.version
    WHERE v.seq<=? AND v.stale=0 AND v.private_json IS NOT NULL AND c.kind IN ('suggestion','question')
     AND ((c.state='open' AND c.accepted_task_id IS NULL)
       OR (?=1 AND c.state!='stale' AND c.accepted_task_id IS NOT NULL))
    ORDER BY v.seq DESC`).all(upToSeq,Number(includeStarted)) as (CardRow&{kind:IdeaCard['kind'];v_seq:number;v_request_hash:string;v_state:'open'|'resolved';v_stale:number;v_private_json:string|null;v_created_at:string})[];
   if(!rows.length)return items;
   const evidence=this.reviewEvidence(scope);
   // Batch-load current-version evidence IDs for all candidates in one query.
   const evidenceByVersion=new Map<string,string[]>();
   const versionPairs=rows.map(row=>({card_id:row.id,version:row.current_version}));
   for(const ev of db.prepare(`SELECT e.owner_id AS card_id,json_extract(req.value,'$.version') AS version,e.target_id AS evidence_id FROM json_each(?) req
    CROSS JOIN evidence_links e ON e.owner_type='assistant_card' AND e.owner_id=json_extract(req.value,'$.card_id') AND e.role='evidence:'||json_extract(req.value,'$.version') AND e.target_type IN ('item','capture')
    ORDER BY e.owner_id,version,e.target_id`).all(JSON.stringify(versionPairs)) as {card_id:string;version:string;evidence_id:string}[]){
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
    for(const fb of db.prepare(`SELECT card_id,seq,version,action,stale,private_json,created_at FROM assistant_card_feedback
     WHERE card_id IN (SELECT value FROM json_each(?)) ORDER BY card_id,seq`).all(JSON.stringify(unacceptedIds)) as (FeedbackRow&{card_id:string})[]){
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
    for(const v of db.prepare(`SELECT v.* FROM json_each(?) req
     JOIN assistant_card_versions v ON v.card_id=json_extract(req.value,'$.card_id') AND v.version=json_extract(req.value,'$.version')`)
     .all(JSON.stringify(feedbackVersionPairs)) as VersionRow[]){
     feedbackVersions.set(`${v.card_id}\0${v.version}`,v);
    }
    for(const row of db.prepare(`SELECT feedback_seq,evidence_id FROM assistant_card_feedback_evidence
     WHERE feedback_seq IN (SELECT value FROM json_each(?)) ORDER BY feedback_seq,evidence_id`).all(JSON.stringify(allFeedbackSeqs)) as {feedback_seq:number;evidence_id:string}[]){
     let list=feedbackEvidenceBySeq.get(row.feedback_seq);
     if(!list){list=[];feedbackEvidenceBySeq.set(row.feedback_seq,list);}
     list.push(row.evidence_id);
    }
    for(const row of db.prepare(`SELECT feedback_seq,source_id FROM assistant_card_feedback_context
     WHERE feedback_seq IN (SELECT value FROM json_each(?)) ORDER BY feedback_seq,source_id`).all(JSON.stringify(allFeedbackSeqs)) as {feedback_seq:number;source_id:string}[]){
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
    if(!this.reader.hasWithdrawnMemory(allCurrentIds)){
     for(const id of allCurrentIds)checks.withdrawnIds.set(id,false);
    }
    for(const id of allCurrentIds)checks.memoryIds.set(id,{present:false,unpublished:false});
    const allMemoryIds:string[]=[];
    for(const row of db.prepare(`SELECT id,coalesce(json_extract(json,'$.status'),'')!='published' OR json_extract(json,'$.supersededBy') IS NOT NULL AS unpub FROM memories WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(allCurrentIds)) as {id:string;unpub:number}[]){
     checks.memoryIds.set(row.id,{present:true,unpublished:Boolean(row.unpub)});
     if(!row.unpub)allMemoryIds.push(row.id);
    }
    const allDirectIds=allCurrentIds.filter(id=>!checks.memoryIds.get(id)?.present);
    if(allDirectIds.length&&this.reader.contextDependenciesAllowed(allDirectIds,undefined,false)){
     for(const id of allDirectIds)checks.allowedDirectCurrent.set(id,true);
    }
    if(allMemoryIds.length&&this.reader.contextDependenciesAllowed(allMemoryIds,undefined,false)){
     for(const id of allMemoryIds)checks.allowedDirectCurrent.set(id,true);
    }
    const preloadedCurrent=this.reader.memories.readEvidenceIfCurrent(allCurrentIds);
    if(preloadedCurrent){
     for(const id of allCurrentIds)evidence.current.set(id,[]);
     for(const rec of preloadedCurrent)evidence.current.get(rec.id)?.push(rec);
    }
   }
   const noCodingOriginals=codingProofIds.size>0?!this.reader.hasCodingOriginals([...codingProofIds]):true;
   for(const {row,snapshot,body,ids} of prepared){
    const visible=this.visibleVersion(snapshot,scope,false,evidence,{body,ids});
    if(!visible||!this.feedEligible(row,visible.body,noCodingOriginals))continue;
    const taskId=this.acceptedTask(row,scope,evidence);
    if(row.accepted_task_id){
     if(!taskId)continue;
    }else{
     const cardFeedback=feedbackByCard.get(row.id)??[];
     const feedback=cardFeedback.length?this.visibleFeedback(row.id,scope,evidence,{rows:cardFeedback,versions:feedbackVersions,evidence:feedbackEvidenceBySeq,context:feedbackContextBySeq}).map(({item})=>item)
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
     body:visible.body.body,taskId,startable:includeStartable&&!taskId&&this.taskInput(row,visible.snapshot,visible.ids,evidence,validatedNonHistorical).taskScope!==null});
   }
   return items;
  }));
 }
 /** Accepted suggestion/question cards only; lets started-task updates refresh
  * without re-validating unaccepted cards or owner questions. */
 startedIdeaCandidates(scope:QueryScope,now:number):IdeaCard[]{
  if(scope.evidenceIds?.length===0||scope.kind==='selection'&&scope.sourceIds?.length===0)return [];
  return this.transaction(()=>this.reader.withReadMetadata(()=>{
   const db=this.store.db,items:IdeaCard[]=[];
   const rows=db.prepare(`SELECT c.*,
     v.seq AS v_seq,v.request_hash AS v_request_hash,v.state AS v_state,v.stale AS v_stale,v.private_json AS v_private_json,v.created_at AS v_created_at
    FROM assistant_card_versions v
    JOIN assistant_cards c ON c.id=v.card_id AND c.current_version=v.version
    WHERE v.stale=0 AND v.private_json IS NOT NULL AND c.kind IN ('suggestion','question')
     AND c.state!='stale' AND c.accepted_task_id IS NOT NULL
    ORDER BY v.seq DESC`).all() as (CardRow&{kind:IdeaCard['kind'];v_seq:number;v_request_hash:string;v_state:'open'|'resolved';v_stale:number;v_private_json:string|null;v_created_at:string})[];
   if(!rows.length)return items;
   const evidence=this.reviewEvidence(scope);
   for(const row of rows){
    const snapshot:VersionRow={seq:row.v_seq,card_id:row.id,version:row.current_version,request_hash:row.v_request_hash,state:row.v_state,stale:row.v_stale,private_json:row.v_private_json,created_at:row.v_created_at};
    const visible=this.visibleVersion(snapshot,scope,false,evidence);
    if(!visible||!this.feedEligible(row,visible.body))continue;
    const taskId=this.acceptedTask(row,scope,evidence);
    if(!taskId)continue;
    items.push({id:row.id,kind:row.kind,seq:visible.snapshot.seq,revision:row.revision,title:visible.body.title,
     body:visible.body.body,taskId,startable:false});
   }
   void now;
   return items;
  }));
 }
 feedback(id:string,raw:AssistantCardFeedback,rawScope:QueryScope){
  const input=assistantCardFeedbackSchema.parse(raw),scope=queryScopeSchema.parse(rawScope);
  return this.transaction(()=>{
   const row=this.row(id);this.current(row,scope);this.expect(row,input.expectedRevision);
   if(row.state==='stale')throw new StoreError('Assistant card evidence changed',409);
   if(input.action==='read'&&row.read_at!==null)return this.view(row,scope);
   const at=this.now();
   if(input.action==='read')this.writeReadAt(id,at,at);
   else {
    const value=JSON.stringify({...(input.note?{note:input.note}:{}),...(input.until?{until:input.until}:{})});
    const stale=this.store.db.prepare('SELECT 1 FROM assistant_card_versions WHERE card_id=? AND private_json IS NOT NULL AND stale=1 LIMIT 1').get(id)?1:0;
    const saved=this.store.db.prepare('INSERT INTO assistant_card_feedback(card_id,version,action,private_json,stale,created_at) VALUES(?,?,?,?,?,?)').run(id,row.current_version,input.action,value,stale,at);
    onAssistantCardFeedbackInserted(this.store.db,id,input.action);
    // A correction can refer to any version the owner has seen. Conservatively
    // retain the lineage of all available versions rather than guessing which
    // part of an explanation was influenced by which prior evidence.
    this.store.db.prepare(`INSERT INTO assistant_card_feedback_evidence(feedback_seq,evidence_id)
     SELECT ?,target_id FROM evidence_links WHERE owner_type='assistant_card' AND owner_id=? AND target_type IN ('item','capture') AND role IN
     (SELECT 'evidence:'||version FROM assistant_card_versions WHERE card_id=? AND private_json IS NOT NULL) GROUP BY target_id`).run(saved.lastInsertRowid,id,id);
    this.store.db.prepare(`INSERT INTO assistant_card_feedback_context(feedback_seq,source_id)
     SELECT ?,target_id FROM evidence_links WHERE owner_type='assistant_card' AND owner_id=? AND target_type='source' AND role IN
     (SELECT 'context:'||version FROM assistant_card_versions WHERE card_id=? AND private_json IS NOT NULL) GROUP BY target_id`).run(saved.lastInsertRowid,id,id);
    // Follow-up snapshots include the visible card and its feedback. Retire
    // their private inputs and batch results when an owner changes that context;
    // shared original evidence may conservatively retire an unrelated review.
    retireTaskRecords(this.store.db,`SELECT id FROM task_records WHERE operation_id IN (
     SELECT DISTINCT t.operation_id FROM task_records t JOIN evidence_links e ON e.owner_type='task' AND e.owner_id=t.id AND e.target_type IN ('item','capture') AND e.role='evidence'
     WHERE t.kind='assistant.followup' AND t.operation_id LIKE 'assistant-followup:%'
      AND e.target_id IN (SELECT target_id FROM evidence_links WHERE owner_type='assistant_card' AND owner_id=? AND target_type IN ('item','capture') AND role GLOB 'evidence:*'))
     AND kind IN ('assistant.followup','batch','batch.item')`,[id]);
    this.store.db.prepare('UPDATE assistant_cards SET revision=revision+1,updated_at=? WHERE id=?').run(at,id);
    bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,ASSISTANT_REVISION);
   }
   return this.view(this.row(id),scope);
  });
 }
 /** The accepting service wraps this link and task creation in its transaction. */
 associateTask(id:string,expectedRevision:number,taskId:string,rawScope:QueryScope){
  const scope=queryScopeSchema.parse(rawScope);uuid.parse(taskId);
  return this.transaction(()=>{
   const row=this.row(id);this.current(row,scope);this.expect(row,expectedRevision);
   if(row.state==='stale')throw new StoreError('Assistant card evidence changed',409);
   if(row.accepted_task_id&&row.accepted_task_id!==taskId)throw new StoreError('Card already has an accepted task',409);
   const tasks=new TaskRecords(this.store),task=tasks.get(taskId);
   tasks.evidenceDependencies(taskId,task.revision,ids=>this.assertValid(ids,scope));
   if(row.accepted_task_id===taskId)return this.view(row,scope);
   this.store.db.prepare('UPDATE assistant_cards SET accepted_task_id=?,revision=revision+1,updated_at=? WHERE id=?').run(taskId,this.now(),id);
   bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,IDEAS_STARTED_REVISION,ASSISTANT_REVISION);
   return this.view(this.row(id),scope);
  });
 }
 private sign(row:CardRow,value:unknown){return createHmac('sha256',Buffer.from(row.cursor_key,'hex')).update(canonicalRecipeJson(value)).digest('hex');}
 private cursor(scope:QueryScope,id:string){
  const row=this.row(id),value={id,scope:sha256(canonicalRecipeJson(scope))};
  return Buffer.from(JSON.stringify({...value,signature:this.sign(row,value)})).toString('base64url');
 }
 private cursorRow(value:string,scope:QueryScope){
  try{
   const {signature,...cursor}=z.object({id:uuid,scope:z.string().length(64),signature:z.string().regex(/^[a-f0-9]{64}$/)}).strict().parse(JSON.parse(Buffer.from(value,'base64url').toString()));
   if(cursor.scope!==sha256(canonicalRecipeJson(scope)))throw Error();
   const row=this.row(cursor.id),expected=Buffer.from(this.sign(row,cursor),'hex');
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
 private hasVisibleHistory(id:string,scope:QueryScope){
  let before=Number.MAX_SAFE_INTEGER;
  for(;;){
   const rows=this.store.db.prepare('SELECT * FROM assistant_card_versions WHERE card_id=? AND seq<? ORDER BY seq DESC LIMIT 100').all(id,before) as VersionRow[];
   if(!rows.length)return false;
   for(const row of rows){if(this.visibleVersion(row,scope))return true;before=row.seq;}
  }
 }
 private *feedRows(before:number,batch:number,scope?:QueryScope,selection?:ReadonlySet<string>){
  const filters:string[]=[],values:string[]=[];
  if(scope?.kind==='selection'&&scope.sourceIds){
   filters.push("coalesce(json_extract(c.payload_json,'$.provenance.sourceId'),'') NOT IN (SELECT value FROM json_each(?))");
   values.push(JSON.stringify(scope.sourceIds));
  }
  if(selection){filters.push('c.id NOT IN (SELECT value FROM json_each(?))');values.push(JSON.stringify([...selection]));}
  if(scope?.deviceId){filters.push('c.device_id!=?');values.push(scope.deviceId);}
  // These predicates only reject known mismatches. Derived records, source pins
  // and request-time disclosure still go through the shared visibility check.
  const rowsBefore=this.store.db.prepare(`SELECT a.* FROM assistant_cards a WHERE a.seq<? AND a.state!='stale'
   AND EXISTS(SELECT 1 FROM assistant_card_versions v WHERE v.card_id=a.id AND v.version=a.current_version AND v.stale=0 AND v.private_json IS NOT NULL)
   ${filters.length?`AND NOT EXISTS(SELECT 1 FROM evidence_links e JOIN items c ON c.id=e.target_id AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL
    WHERE e.owner_type='assistant_card' AND e.owner_id=a.id AND e.role='evidence:'||a.current_version AND e.target_type IN ('item','capture') AND (${filters.join(' OR ')}))`:''}
   ORDER BY a.seq DESC LIMIT ?`);
  for(;;){
   const rows=rowsBefore.all(before,...values,batch) as CardRow[];
   for(const row of rows)yield row;
   if(rows.length<batch)return;
   before=rows.at(-1)!.seq;
  }
 }
 page(args:{scope:QueryScope;limit?:number;cursor?:string}){
  const selected=z.object({scope:queryScopeSchema,limit:z.number().int().min(1).max(100).default(30),cursor:z.string().max(1000).optional()}).strict().parse(args);
  return this.transaction(()=>{
   let before=Number.MAX_SAFE_INTEGER;
   if(selected.cursor)before=this.cursorRow(selected.cursor,selected.scope).seq;
   const scope=selected.scope;
   if(scope.evidenceIds?.length===0||scope.kind==='selection'&&scope.sourceIds?.length===0)return {items:[],nextCursor:null};
   const evidence=this.reviewEvidence(scope);
   const found:{row:CardRow;visible:VisibleVersion}[]=[];
   for(const row of this.feedRows(before,selected.limit+1,scope,evidence.selection)){
    const snapshot=this.versionRow(row.id,row.current_version),visible=snapshot&&this.visibleVersion(snapshot,scope,false,evidence);
    if(visible&&this.feedEligible(row,visible.body))found.push({row,visible});
    if(found.length>selected.limit)break;
   }
   const items=found.slice(0,selected.limit).map(({row,visible})=>this.view(row,scope,visible)),last=items.at(-1);
   return {items,nextCursor:found.length>selected.limit&&last?this.cursor(selected.scope,last.id):null};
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
 private feedRevision(){
  const cards=this.store.db.prepare('SELECT coalesce(max(seq),0) AS seq,coalesce(max(revision),0) AS revision FROM assistant_cards').get() as {seq:number;revision:number};
  const feedback=Number((this.store.db.prepare('SELECT coalesce(max(seq),0) AS n FROM assistant_card_feedback').get() as {n:number}).n);
  let insights=0;
  if(this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='insights'").get())
   insights=Number((this.store.db.prepare('SELECT coalesce(max(rowid),0) AS n FROM insights').get() as {n:number}).n);
  return `feed:${this.store.deletionRevision()}:${cards.seq}:${cards.revision}:${feedback}:${insights}`;
 }
 /** Fast domain-scoped cache key for pre-computation 304 ETag checks on GET /api/assistant-cards. */
 feedCacheKey(query:FeedQuery,extra?:unknown):string{
  const db=this.store.db;
  const hasTable=(name:string)=>Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  const schema=Number((db.prepare('PRAGMA schema_version').get() as {schema_version:number}).schema_version);
  const data=Number((db.prepare('PRAGMA data_version').get() as {data_version:number}).data_version);
  const cards=db.prepare("SELECT COUNT(*) AS c,COALESCE(SUM(revision),0) AS r,COALESCE(MAX(seq),0) AS s,COALESCE(MAX(updated_at),'') AS u,COALESCE(SUM(CASE WHEN read_at IS NOT NULL THEN 1 ELSE 0 END),0) AS rd FROM assistant_cards").get() as {c:number;r:number;s:number;u:string;rd:number};
  const feedback=db.prepare('SELECT COUNT(*) AS c,COALESCE(MAX(seq),0) AS s FROM assistant_card_feedback').get() as {c:number;s:number};
  const insights=hasTable('insights')?db.prepare('SELECT COUNT(*) AS c,COALESCE(MAX(rowid),0) AS r FROM insights').get() as {c:number;r:number}:{c:0,r:0};
  const sources=hasTable('sources')?db.prepare("SELECT COUNT(*) AS c,COALESCE(MAX(json_extract(config_json,'$.updatedAt')),'') AS u FROM sources WHERE json_extract(config_json,'$.id') IS NOT NULL").get() as {c:number;u:string}:{c:0,u:''};
  const sourceHeads=hasTable('connector_sync_state')?db.prepare("SELECT COUNT(*) AS c,COALESCE(SUM(CASE WHEN current=0 THEN 1 ELSE 0 END),0) AS d FROM connector_sync_state WHERE kind='source_head'").get() as {c:number;d:number}:{c:0,d:0};
  const memories=hasTable('memories')?db.prepare("SELECT COUNT(*) AS c,COALESCE(SUM(json_extract(json,'$.version')),0) AS v FROM memories").get() as {c:number;v:number}:{c:0,v:0};
  const contexts=hasTable('context_annotations')?db.prepare("SELECT COUNT(*) AS c,COALESCE(MAX(updated_at),'') AS u FROM context_annotations").get() as {c:number;u:string}:{c:0,u:''};
  const excluded=db.prepare("SELECT COUNT(*) AS c,COALESCE(MAX(id),'') AS m FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL AND json_extract(payload_json,'$.privacy.excluded')=1").get() as {c:number;m:string};
  const materials=hasTable('material_state')?db.prepare("SELECT COUNT(*) AS c,COALESCE(SUM(CASE WHEN current=0 THEN 1 ELSE 0 END),0) AS r,COALESCE(MAX(updated_at),'') AS u FROM material_state WHERE kind='material_head'").get() as {c:number;r:number;u:string}:{c:0,r:0,u:''};
  const files=hasTable('file_control_state')?db.prepare("SELECT COUNT(*) AS c,COALESCE(MAX(rowid),0) AS r FROM file_control_state WHERE kind='file_version'").get() as {c:number;r:number}:{c:0,r:0};
  const accepted=hasTable('task_records')?db.prepare('SELECT COUNT(*) AS c,COALESCE(SUM(revision),0) AS r FROM task_records WHERE id IN (SELECT accepted_task_id FROM assistant_cards WHERE accepted_task_id IS NOT NULL)').get() as {c:number;r:number}:{c:0,r:0};
  const revocations=hasTable('memory_provider_evidence_revocations')?Number((db.prepare('SELECT COUNT(*) AS c FROM memory_provider_evidence_revocations').get() as {c:number}).c):0;
  const settings=hasTable('runtime_state')?db.prepare(`SELECT key,
   CASE WHEN key='background-model-authorization' THEN json_object('revision',json_extract(value,'$.revision'),'state',json_extract(value,'$.state'),'excludedSourceIds',json_extract(value,'$.excludedSourceIds')) ELSE value END AS value
   FROM runtime_state WHERE key NOT IN ('material-organizer-cursor','physical-storage-snapshot','usage-tool-coverage') AND key NOT LIKE 'wm:%' AND key NOT LIKE 'import_job:%' ORDER BY key`).all() as {key:string;value:string}[]:[];
  const timeZone=query.tz??query.scope.timeZone??'UTC';
  const bounds=feedWindow(query.window,timeZone,this.now());
  return sha256(canonicalRecipeJson({
   schema,data,del:this.store.deletionRevision(),cards,feedback,insights,sources,sourceHeads,
   memories,contexts,excluded,materials,files,accepted,revocations,settings,bounds,query,extra:extra??null,
  }));
 }
 /** Discoveries are saved owner reports, not evidence-bearing cards. They are
  * projected into the same list shape and filtered only by the same time window
  * and search text; their own report remains the authoritative detail view. */
 private feedDiscoveries(from:number|undefined,to:number|undefined,query:string|undefined){
  if(!this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='insights'").get())return [];
  const where:string[]=[],values:string[]=[];
  if(from!==undefined){where.push('julianday(created_at)>=julianday(?)');values.push(new Date(from).toISOString());}
  if(to!==undefined){where.push('julianday(created_at)<julianday(?)');values.push(new Date(to).toISOString());}
  const rows=this.store.db.prepare(`SELECT id,created_at,json FROM insights ${where.length?`WHERE ${where.join(' AND ')}`:''} ORDER BY created_at DESC,id DESC`).all(...values) as {id:string;created_at:string;json:string}[];
  const entries:FeedEntry[]=[];
  for(const row of rows){
   const at=Date.parse(row.created_at);if(!Number.isFinite(at)||!uuid.safeParse(row.id).success)continue;
   let value:{answer?:unknown;artifact?:{title?:unknown}};try{value=JSON.parse(row.json);}catch{continue;}
   const answer=typeof value?.answer==='string'?value.answer:'';
   const line=answer.split(/\r?\n/).map(item=>item.replace(/^#{1,6}\s+/,'').trim()).find(Boolean);
   const title=feedText(value?.artifact?.title,500)??feedText(line?.slice(0,500),500);
   const body=feedDocument(answer).slice(0,32000);
   if(!title||!body||query&&!feedMatch(query,[title,body]))continue;
   entries.push({at,position:{at:row.created_at,id:row.id,insight:{at:row.created_at,id:row.id}},item:{
    id:row.id,kind:'discovery',matterId:null,version:row.id,state:'open',revision:0,title,body,evidence:[],
    evidenceDependencies:{version:1,complete:true,ids:[]},feedback:[],readAt:null,acceptedTaskId:null,taskScope:null,taskEvidence:[],
    evidenceOrigins:[],createdAt:row.created_at,updatedAt:row.created_at}});
  }
  return entries;
 }
 private feedCardItem(card:{row:CardRow;visible:VisibleVersion;fields:FeedFields},scope:QueryScope){
  const item=this.view(card.row,scope,card.visible) as FeedItem,title=feedText(item.title,500)??item.title.slice(0,500),body=feedDocument(item.body)||item.body;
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
 feed(query:FeedQuery):FeedPage{
  return this.transaction(()=>this.reader.withReadMetadata(()=>{
   const scope=query.scope,timeZone=query.tz??scope.timeZone??'UTC',{from,to}=feedWindow(query.window,timeZone,this.now());
   const revision=this.feedRevision(),empty:FeedPage={items:[],nextCursor:null,categories:[],revision};
   if(scope.evidenceIds?.length===0||scope.kind==='selection'&&scope.sourceIds?.length===0)return empty;
   const kinds=query.kinds?new Set(query.kinds):undefined,includeDiscovery=Boolean(kinds?.has('discovery')),
    cardKinds=kinds&&new Set<string>([...kinds].filter(kind=>kind!=='discovery'));
   const evidence=this.reviewEvidence(scope);
   const candidates:{row:CardRow;visible:VisibleVersion;fields:FeedFields}[]=[];
   if(cardKinds===undefined||cardKinds.size>0){
    for(const row of this.feedRows(Number.MAX_SAFE_INTEGER,100,scope,evidence.selection)){
     if(cardKinds&&!cardKinds.has(row.kind)||query.unread&&row.read_at!==null)continue;
     const snapshot=this.versionRow(row.id,row.current_version),visible=snapshot&&this.visibleVersion(snapshot,scope,false,evidence);
     if(!visible||!this.feedEligible(row,visible.body))continue;
     const at=Date.parse(visible.body.activity?.at??row.created_at);
     if(!Number.isFinite(at)||from!==undefined&&at<from||to!==undefined&&at>=to)continue;
     const fields=feedFields(visible.body);
     if(query.q&&!feedMatch(query.q,[visible.body.title,fields.gist]))continue;
     candidates.push({row,visible,fields});
    }
   }
   const counts=new Map<string,number>();
   for(const {fields} of candidates)if(fields.category)counts.set(fields.category,(counts.get(fields.category)??0)+1);
   const categories:FeedCategoryCount[]=[...counts].map(([name,count])=>({name,count}))
    .sort((a,b)=>b.count-a.count||(a.name<b.name?-1:a.name>b.name?1:0));
   const selected=query.category?candidates.filter(candidate=>candidate.fields.category===query.category):candidates;
   const entries:FeedEntry[]=selected.map(({row,visible,fields})=>{
    const at=visible.body.activity?.at??row.created_at;
    return {at:Date.parse(at),position:{at,id:row.id,cardSeq:row.seq},card:{row,visible,fields}};
   });
   if(includeDiscovery&&!query.category)entries.push(...this.feedDiscoveries(from,to,query.q));
   entries.sort((a,b)=>b.at-a.at||(a.position.id<b.position.id?1:a.position.id>b.position.id?-1:0));
   const filter=this.feedFilter(query,timeZone),after=query.cursor?this.feedCursor(query.cursor,filter):undefined,
    remaining=after?entries.filter(entry=>entry.at<after.at||entry.at===after.at&&entry.position.id<after.id):entries,
    page=remaining.slice(0,query.limit);
   return {items:page.map(entry=>entry.item??this.feedCardItem(entry.card!,scope)),nextCursor:remaining.length>query.limit&&page.length?this.feedNextCursor(page,filter):null,categories,revision};
  }));
 }
 /** Internal analysis input. Read all visible cards and feedback in one
  * scoped snapshot unless the caller asks for a bounded preview. Historical
  * versions remain explicitly marked stale. */
 review(scope:QueryScope,limit?:number,options?:{staleMode?:'all'|'suppression_only'}){
  const selected=queryScopeSchema.parse(scope);
  if(limit!==undefined&&(!Number.isSafeInteger(limit)||limit<1||limit>100))throw new StoreError('Invalid assistant review limit');
  const suppressionOnlyStale=options?.staleMode==='suppression_only';
  return this.transaction(()=>{
   // Cards and earlier feedback often share originals. Keep their canonical
   // reads within this transaction and scope, with separate historical reads.
   const evidence:ReviewEvidence={current:new Map(),historical:new Map(),checks:{groups:new Map(),referenceSources:new Set(),contentSources:new Set(),withdrawnIds:new Map(),memoryIds:new Map(),allowedDirectCurrent:new Map(),allowedDirectHistorical:new Map()}};
   const items:(ReturnType<AssistantCards['cardContent']>&{disclosureDependencies:{version:1;complete:true;ids:string[]};sourceContextDependencies:SourceContextDeclaration[]})[]=[];let before=Number.MAX_SAFE_INTEGER;
   const result=(hasMore:boolean)=>({items:limit===undefined?items:items.slice(0,limit),hasMore,
    disclosureDependencies:{version:1 as const,complete:true as const,ids:[...new Set(items.flatMap(card=>card.disclosureDependencies.ids))].sort()},
    sourceContextDependencies:items.flatMap(card=>card.sourceContextDependencies)});
   for(;;){
    const rows=this.store.db.prepare('SELECT * FROM assistant_cards WHERE seq<? ORDER BY seq DESC LIMIT 100').all(before) as CardRow[];
    if(!rows.length)break;
    for(const row of rows){
     before=row.seq;
     // Automatic consumers without a historical grant only need suppression
     // constraints from stale cards. Skipping unsuppressed stale rows avoids
     // decoding and validating thousands of retired evidence links.
     if(suppressionOnlyStale&&row.state==='stale'&&!this.feedbackRows(row.id).some(entry=>entry.action==='never_remind'))continue;
     const snapshot=this.versionRow(row.id,row.current_version),visible=snapshot&&this.visibleVersion(snapshot,selected,false,evidence);
     if(visible){
      // Retain each card's complete lineage, including feedback about earlier
      // versions, so consumers can distinguish evidence from owner constraints.
      const dependencies=new Set(visible.ids),pins=[...(visible.body.sourceContextDependencies??[])],feedback=this.visibleFeedback(row.id,selected,evidence);
      for(const {ids,sources} of feedback){
       for(const id of ids)dependencies.add(id);
       if(sources.length){
        const versions=this.store.db.prepare('SELECT * FROM assistant_card_versions WHERE card_id=? AND private_json IS NOT NULL').all(row.id) as VersionRow[];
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
 history(id:string,args:{scope:QueryScope;limit?:number;cursor?:string}){
  const selected=z.object({scope:queryScopeSchema,limit:z.number().int().min(1).max(100).default(30),cursor:z.string().max(1000).optional()}).strict().parse(args);
  return this.transaction(()=>{
   const card=this.row(id);if(!this.hasVisibleHistory(id,selected.scope))throw new StoreError('Assistant card not found',404);
   let before=Number.MAX_SAFE_INTEGER;
   if(selected.cursor){
    const selectedVersion=this.historyCursorVersion(selected.cursor,card,selected.scope);
    const row=this.versionRow(id,selectedVersion);if(!row)throw new StoreError('Invalid assistant card history cursor');before=row.seq;
   }
   const found:(ReturnType<AssistantCards['publicBody']>&{version:string;state:'open'|'resolved';evidenceOrigins:AssistantEvidenceOrigin[];evidenceDependencies:{version:1;complete:true;ids:string[]};evidenceStale?:true;createdAt:string})[]=[],batch=Math.max(30,selected.limit+1);
   while(found.length<=selected.limit){
    const rows=this.versionHistory(id,before,batch);
    if(!rows.length)break;
    for(const row of rows){
     before=row.seq;const visible=this.visibleVersion(row,selected.scope);
     if(visible)found.push({version:row.version,state:row.state,...this.publicBody(visible.body),evidenceOrigins:this.evidenceOrigins(visible.body.evidence,Boolean(row.stale)),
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
 private cardPrimaryCapture(body:Body):CaptureRecord|undefined{
  const first=body.evidence[0];
  if(!first)return undefined;
  const ref=first.ref?parseEvidenceRef(first.ref):undefined;
  const candidateId=ref?.kind==='capture'?ref.id:first.id;
  const direct=this.store.evidenceMetadata([candidateId])[0];
  if(direct)return direct;
  const db=this.store.db;
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='item_chunks'").get()){
   const chunkRow=db.prepare('SELECT item_id AS capture_id FROM item_chunks WHERE id=?').get(candidateId) as {capture_id:string}|undefined;
   if(chunkRow?.capture_id){
    const meta=this.store.evidenceMetadata([chunkRow.capture_id])[0];
    if(meta)return meta;
   }
  }
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='material_state'").get()&&db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='evidence_links'").get()){
   const matRow=db.prepare(`SELECT SUBSTR(m.target_id,9) AS capture_id
    FROM material_state e
    JOIN evidence_links m ON m.owner_type='material_rev' AND m.owner_id=e.item_id||'@'||e.revision
    WHERE e.id='me:'||? AND e.kind='material_evidence' AND m.target_type='capture' AND SUBSTR(m.target_id,1,8)='capture:'
    LIMIT 1`).get(candidateId) as {capture_id:string}|undefined;
   if(matRow?.capture_id){
    const meta=this.store.evidenceMetadata([matRow.capture_id])[0];
    if(meta)return meta;
   }
  }
  return undefined;
 }
 /** Soft-archive an open unaccepted card with a transparent reason stored in
  * assistant_control_state so the owner can review and restore it in one click. */
 autoArchiveCard(id:string,reasonCode:AutoArchivedReasonCode,reason:string,options:{nowIso?:string}={}):boolean{
  uuid.parse(id);
  return this.transaction(()=>{
   const row=this.store.db.prepare('SELECT * FROM assistant_cards WHERE id=?').get(id) as CardRow|undefined;
   if(!row||row.state!=='open'||row.accepted_task_id!==null||!['suggestion','question','topic'].includes(row.kind))return false;
   const versionRow=this.versionRow(row.id,row.current_version);
   if(!versionRow?.private_json)return false;
   const body=this.payload(versionRow);
   const at=options.nowIso??this.now();
   const nextRevision=row.revision+1;
   this.store.db.prepare("UPDATE assistant_cards SET state='resolved',revision=?,updated_at=? WHERE id=?").run(nextRevision,at,row.id);
   bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,ASSISTANT_REVISION);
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
   this.store.db.prepare(`INSERT INTO assistant_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
    VALUES(?,?,'assistant_auto_archive',?,?,?,1,?,?)
    ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,content_text=excluded.content_text,metadata_json=excluded.metadata_json,current=1,updated_at=excluded.updated_at`)
    .run(`auto-archive:card:${row.id}`,row.id,String(nextRevision),reasonCode,metadata,at,at);
   return true;
  });
 }
 /** Daily age-based soft-archive sweep for open unaccepted suggestion/question/topic
  * cards without a future deadline or recent progress/restore. */
 autoArchiveExpired(options:{maxAgeDays:number;timeZone?:string;nowIso?:string}):{archivedCardIds:string[]}{
  const nowIso=options.nowIso??this.now();
  const nowMs=Date.parse(nowIso);
  if(!Number.isFinite(nowMs))return {archivedCardIds:[]};
  const maxAgeDays=Math.max(1,Math.floor(options.maxAgeDays));
  const maxAgeMs=maxAgeDays*86_400_000;
  const db=this.store.db;
  const rows=db.prepare(`SELECT * FROM assistant_cards c
   WHERE c.state='open' AND c.accepted_task_id IS NULL AND c.kind IN ('suggestion','question','topic')
    AND NOT EXISTS(SELECT 1 FROM assistant_card_feedback f WHERE f.card_id=c.id AND f.action IN ('ignore','never_remind'))
   ORDER BY c.seq ASC`).all() as CardRow[];
  const restoredStmt=db.prepare("SELECT current,json_extract(metadata_json,'$.restoredAt') AS restored_at FROM assistant_control_state WHERE id=? AND kind='assistant_auto_archive'");
  const archivedCardIds:string[]=[];
  for(const row of rows){
   const prev=restoredStmt.get(`auto-archive:card:${row.id}`) as {current:number;restored_at:string|null}|undefined;
   if(prev&&prev.current===0&&prev.restored_at){
    const restoredMs=Date.parse(prev.restored_at);
    if(Number.isFinite(restoredMs)&&nowMs-restoredMs<maxAgeMs)continue;
   }
   const snapshot=this.versionRow(row.id,row.current_version);
   if(!snapshot?.private_json||snapshot.stale)continue;
   let body:Body;
   try{body=this.payload(snapshot);}catch{continue;}
   if(this.hasFutureDueText(body.recording?.dueText,nowMs))continue;
   const progressAt=body.recording?.lastProgress?.at?Date.parse(body.recording.lastProgress.at):NaN;
   if(Number.isFinite(progressAt)&&nowMs-progressAt<maxAgeMs)continue;
   const capture=this.cardPrimaryCapture(body);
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
   if(this.autoArchiveCard(row.id,reasonCode,reason,{nowIso}))archivedCardIds.push(row.id);
  }
  return {archivedCardIds};
 }
 /** Read-only list of recoverable auto-archived items stored in assistant_control_state. */
 listAutoArchived(options:{entityKind?:'card'|'commitment';cardKinds?:readonly ('suggestion'|'question'|'topic')[];limit?:number}={}):AutoArchivedItem[]{
  const db=this.store.db;
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assistant_control_state'").get())return [];
  const limit=Math.max(1,Math.min(options.limit??50,200));
  const rows=db.prepare(`SELECT item_id,content_text,metadata_json,updated_at FROM assistant_control_state
   WHERE kind='assistant_auto_archive' AND current=1
   ORDER BY updated_at DESC LIMIT ?`).all(limit*4) as {item_id:string;content_text:string;metadata_json:string;updated_at:string}[];
  const items:AutoArchivedItem[]=[];
  for(const row of rows){
   if(items.length>=limit)break;
   let meta:{entityKind?:string;cardKind?:string;title?:string;reason?:string;archivedAt?:string};
   try{meta=JSON.parse(row.metadata_json);}catch{continue;}
   if(meta.entityKind!=='card'&&meta.entityKind!=='commitment')continue;
   if(options.entityKind&&meta.entityKind!==options.entityKind)continue;
   if(meta.entityKind==='card'){
    if(options.cardKinds&&(!meta.cardKind||!options.cardKinds.includes(meta.cardKind as 'suggestion'|'question'|'topic')))continue;
    const card=db.prepare('SELECT state FROM assistant_cards WHERE id=?').get(row.item_id) as {state:string}|undefined;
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
 restoreAutoArchivedCard(id:string):{id:string;entityKind:'card';restored:true;revision:number}{
  uuid.parse(id);
  return this.transaction(()=>{
   const artifactId=`auto-archive:card:${id}`;
   const existing=this.store.db.prepare("SELECT metadata_json FROM assistant_control_state WHERE id=? AND kind='assistant_auto_archive' AND current=1").get(artifactId) as {metadata_json:string}|undefined;
   if(!existing)throw new StoreError('Auto-archived card not found',404);
   const row=this.row(id);
   if(row.state==='stale')throw new StoreError('Assistant card evidence changed',409);
   const at=this.now();
   const nextRevision=row.revision+1;
   this.store.db.prepare("UPDATE assistant_cards SET state='open',revision=?,updated_at=? WHERE id=?").run(nextRevision,at,id);
   bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,ASSISTANT_REVISION);
   this.store.db.prepare("UPDATE assistant_control_state SET current=0,metadata_json=json_set(metadata_json,'$.restoredAt',?),updated_at=? WHERE id=?").run(at,at,artifactId);
   return {id,entityKind:'card' as const,restored:true as const,revision:nextRevision};
  });
 }
 /** Count currently open, unaccepted, non-ignored Coding suggestion/question cards
  * for a given repo/subject key (or total if subject is omitted). Used to enforce
  * codingMaxOpenPerRepo. */
 openCodingCardCount(scope:QueryScope,subject?:string):number{
  const needle=subject?.trim().toLocaleLowerCase();
  return this.transaction(()=>{
   const rows=this.store.db.prepare(`SELECT c.*,v.seq AS v_seq,v.request_hash AS v_request_hash,v.state AS v_state,v.stale AS v_stale,v.private_json AS v_private_json,v.created_at AS v_created_at
    FROM assistant_card_versions v JOIN assistant_cards c ON c.id=v.card_id AND c.current_version=v.version
    WHERE v.stale=0 AND v.private_json IS NOT NULL AND c.kind IN ('suggestion','question') AND c.state='open' AND c.accepted_task_id IS NULL`).all() as (CardRow&{v_seq:number;v_request_hash:string;v_state:'open'|'resolved';v_stale:number;v_private_json:string|null;v_created_at:string})[];
   let count=0;
   const ignoredStmt=this.store.db.prepare("SELECT 1 FROM assistant_card_feedback WHERE card_id=? AND action IN ('ignore','never_remind') LIMIT 1");
   for(const row of rows){
    if(ignoredStmt.get(row.id))continue;
    const snapshot:VersionRow={seq:row.v_seq,card_id:row.id,version:row.current_version,request_hash:row.v_request_hash,state:row.v_state,stale:row.v_stale,private_json:row.v_private_json,created_at:row.v_created_at};
    let body:Body;
    try{body=this.payload(snapshot);}catch{continue;}
    const isCoding=Boolean(body.codingNextStep)||this.reader.hasCodingOriginals(body.evidence.map(e=>e.id));
    if(!isCoding)continue;
    if(!this.visibleVersion(snapshot,scope))continue;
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
