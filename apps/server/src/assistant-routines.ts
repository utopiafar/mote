import type {AssistantCards} from './assistant-cards.js';
import {reviseReminderOccurrence} from './assistant-routine-storage.js';
import {ASSISTANT_REVISION,bumpProjectionRevision} from './projection-revisions.js';
import {randomUUID} from 'node:crypto';
import {queryScopeSchema,sourceIdSchema,type QueryScope,type Routine} from '@mote/shared';
import {z} from 'zod';
import {BackgroundModelAuthorization,routineModelIdentity} from './background-model-authorization.js';
import {lockEvidence} from './pg-evidence.js';
import {scopeContainsSaved} from './query-scope.js';
import {moteText} from './i18n.js';
import {nextRoutineOccurrence,routineScheduleSchema,type RoutineCalendarEvent,type RoutineSchedule} from './routines-time.js';
import {sha256,StoreError,type EvidenceStore as Store} from './evidence-store.js';

const eventRefSchema=z.object({sourceId:sourceIdSchema,externalId:z.string().min(1).max(1000)}).strict();
const payloadSchema=z.object({delivery:z.literal('reminder').optional(),goal:z.string().min(1).max(7600).refine(value=>Boolean(value.trim())),scope:queryScopeSchema,
 schedule:routineScheduleSchema,matterId:z.string().uuid().nullable(),event:eventRefSchema.nullable(),
 // Private clock lifecycle metadata. Owner commands cannot supply this.
 sourceEnabledAt:z.string().datetime().optional(),rescheduledAt:z.string().datetime().optional(),
 pausedAt:z.string().datetime().optional()}).strict().superRefine((value,ctx)=>{
 if(value.delivery&&!value.event&&(value.scope.kind!=='all'||value.scope.evidenceIds||value.scope.deviceId||value.scope.before||value.scope.after))
  ctx.addIssue({code:z.ZodIssueCode.custom,message:'A clock-only reminder has no evidence selection'});
 if((value.schedule.trigger.kind==='before-event')!==(value.event!==null))ctx.addIssue({code:z.ZodIssueCode.custom,message:'A before-event rule requires one current calendar source'});
});
type Payload=z.infer<typeof payloadSchema>;
export type RoutineRef={ruleId:string;revision:number;scheduledAt:string};
export type RoutineInput={requestId:string;goal:string;scope:QueryScope;routine:RoutineRef;coverage:{from:string;through:string};receipt:string};
type Row={id:string;revision:number;enabled:boolean;next_due:Date|null;event_revision:string|null;json:unknown;request_hash:string};
type OccurrenceRow={rule_id:string;revision:number;scheduled_at:Date;first_due:Date;event_revision:string|null;request_id:string;receipt:string;task_id:string|null};
type EventSnapshot=RoutineCalendarEvent & {captureId?:string;title?:string};
type EventResolver=(ref:z.infer<typeof eventRefSchema>,scope:QueryScope,lock:boolean,delivery:Payload['delivery'])=>EventSnapshot|undefined|Promise<EventSnapshot|undefined>;

/** Owner-configured routine state and occurrence admission. This is a domain
 * consumer of the existing poll and batch executor, not a scheduler or grant. */
export class AssistantRoutines {
 private readonly preparationRetry=new Map<string,{revision:number;scheduledAt:string;after:number}>();
 constructor(private readonly store:Store,private readonly control:BackgroundModelAuthorization,
  private readonly startTask:(ref:RoutineRef)=>{id:string}|Promise<{id:string}>,private readonly event:EventResolver,
  private readonly matterActive:(id:string,scope:QueryScope)=>boolean|Promise<boolean>,private readonly now=Date.now,
  private readonly cards?:Pick<AssistantCards,'publish'>){
 }
 private async transaction<T>(write:()=>Promise<T>):Promise<T>{
  return await this.store.db.transaction(async tx=>{
   await lockEvidence(tx,['assistant:matters','assistant:routines']);
   return await write();
  });
 }
 private findRow(id:string){return this.store.db.get<Row>('SELECT * FROM assistant_routines WHERE id=$1',[id]);}
 private async row(id:string):Promise<Row>{
  const row=await this.findRow(id);
  if(!row)throw new StoreError('Routine not found',404);return row;
 }
 private payload(row:Row):Payload{return payloadSchema.parse(row.json);}
 private async calendar(payload:Payload,lock=false){return payload.event?await this.event(payload.event,payload.scope,lock,payload.delivery):undefined;}
 private next(payload:Payload,at:number,event?:RoutineCalendarEvent){
  if(payload.event&&!event)return null;
  const after=payload.sourceEnabledAt?Math.max(at,Date.parse(payload.sourceEnabledAt)):at;
  return nextRoutineOccurrence(payload.schedule,new Date(after),event&&{revision:event.revision,calendar:event.calendar});
 }
 private async view(row:Row):Promise<Routine>{
  const {sourceEnabledAt:_,rescheduledAt:__,pausedAt:___,...payload}=this.payload(row),event=payload.delivery&&payload.event?await this.calendar(payload):undefined;
  const changed=payload.delivery&&payload.event&&(!event||event.revision!==row.event_revision||event.calendar.status==='cancelled'||Date.parse(event.calendar.start)<=this.now());
  // Keep the owner switch and selection available while the original or
  // another selected source is inaccessible. Never copy the goal out then.
  if(payload.delivery&&payload.event&&!event)payload.goal=moteText('原文暂不可用');
  return {id:row.id,revision:row.revision,enabled:Boolean(row.enabled),nextDue:changed?null:row.next_due?.toISOString()??null,...payload,
   ...(event?.title?{eventTitle:event.title}:{})};
 }
 async get(id:string){return this.view(await this.row(id));}
 /** Stable owner browsing; changing or pausing a rule does not reorder it. */
 async page(args:{limit?:number;cursor?:string}={}){
  const input=z.object({limit:z.number().int().min(1).max(100).default(30),cursor:z.string().uuid().optional()}).strict().parse(args);
  const rows=await this.store.db.all('SELECT * FROM assistant_routines WHERE id>$1 ORDER BY id LIMIT $2',[input.cursor??'',input.limit+1]) as Row[];
  const items=await Promise.all(rows.slice(0,input.limit).map(row=>this.view(row)));
  return {items,nextCursor:rows.length>input.limit?items.at(-1)!.id:null};
 }
 private async checkReminder(payload:Payload,next:ReturnType<typeof nextRoutineOccurrence>,event?:EventSnapshot,exceptId?:string){
  if(!payload.delivery||!payload.event)return;
  if(!next||!event?.captureId)throw new StoreError('Event changed or reminder time passed',409);
  const existing=await this.store.db.get(`SELECT id FROM assistant_routines WHERE enabled AND event_rule AND json->>'delivery'='reminder'
   AND json->'event'=$1::jsonb AND json->'schedule'->'trigger'=$2::jsonb AND id<>$3`,[JSON.stringify(payload.event),JSON.stringify(payload.schedule.trigger),exceptId??'']);
  if(existing)throw new StoreError('Event reminder already exists',409);
 }
 /** Called only from an owner product command, never from a query tool. */
 async create(raw:unknown,delivery?:'reminder'){
  const input=z.object({delivery:z.literal('reminder').optional(),expectedCaptureId:z.string().uuid().optional(),requestId:z.string().uuid(),goal:payloadSchema.innerType().shape.goal,scope:queryScopeSchema,
   timeZone:routineScheduleSchema.shape.timeZone,trigger:routineScheduleSchema.shape.trigger,
   matterId:z.string().uuid().nullable().default(null),event:eventRefSchema.nullable().default(null)}).strict().parse(raw);
  if(input.delivery&&delivery!==input.delivery)throw new StoreError('Delivery intent mismatch',409);
  if(input.expectedCaptureId&&(!delivery||!input.event))throw new StoreError('An event reminder is required');
  const payload=payloadSchema.parse({...(delivery?{delivery}:{}),goal:input.goal.trim(),scope:input.scope,schedule:{revision:1,timeZone:input.timeZone,trigger:input.trigger},matterId:input.matterId,event:input.event});
  const hash=sha256(JSON.stringify({...payload,expectedCaptureId:input.expectedCaptureId}));
  return await this.transaction(async ()=>{
   const prior=await this.store.db.get('SELECT * FROM assistant_routines WHERE request_id=$1',[input.requestId]) as Row|undefined;
   if(prior){if(prior.request_hash!==hash)throw new StoreError('Routine request ID was reused',409);return this.view(prior);}
   if(payload.matterId&&!await this.matterActive(payload.matterId,payload.scope))throw new StoreError('Routine matter is unavailable or paused',409);
   const event=await this.calendar(payload,true);if(payload.event&&!event)throw new StoreError('Routine calendar event is unavailable',409);
   const next=this.next(payload,this.now(),event),id=randomUUID();
   if(input.expectedCaptureId&&event?.captureId!==input.expectedCaptureId)throw new StoreError('Event changed',409);
   await this.checkReminder(payload,next,event);
   await this.store.db.run('INSERT INTO assistant_routines VALUES($1,$2,$3,1,true,$4,$5,$6,$7)',[id,input.requestId,hash,next?.scheduledAt??null,event?.revision??null,JSON.stringify(payload),Boolean(payload.event)]);
   return await this.get(id);
  });
 }
 /** Changing or pausing a rule revokes all of its older occurrences. Resume
  * begins at the next future time rather than replaying the paused interval. */
 async update(raw:unknown){
  const input=z.object({ruleId:z.string().uuid(),expectedRevision:z.number().int().positive().safe(),enabled:z.boolean().optional(),
   goal:z.string().min(1).max(7600).optional(),scope:queryScopeSchema.optional(),timeZone:routineScheduleSchema.shape.timeZone.optional(),
   trigger:routineScheduleSchema.shape.trigger.optional(),matterId:z.string().uuid().nullable().optional(),event:eventRefSchema.nullable().optional()}).strict().parse(raw);
  return await this.transaction(async ()=>{
   const row=await this.row(input.ruleId);if(row.revision!==input.expectedRevision)throw new StoreError('Routine changed; reload before continuing',409);
   const old=this.payload(row),revision=row.revision+1,enabled=input.enabled??Boolean(row.enabled);
   // Carry a saved goal only with the same authorization bounds. Even
   // switching to "all" would drop the checks on explicitly selected sources.
   if(input.goal===undefined&&input.scope&&
    (!scopeContainsSaved(input.scope,old.scope)||!scopeContainsSaved(old.scope,input.scope)))
    throw new StoreError('Set a goal for the new routine scope',409);
   const payload=payloadSchema.parse({delivery:old.delivery,goal:input.goal?.trim()??old.goal,scope:input.scope??old.scope,
    schedule:{revision,timeZone:input.timeZone??old.schedule.timeZone,trigger:input.trigger??old.schedule.trigger},
    matterId:input.matterId===undefined?old.matterId:input.matterId,event:input.event===undefined?old.event:input.event});
   // Only a plain pause preserves the preceding clock's authority for spacing.
   // An edit must never reinterpret old occurrences under a different scope.
   const {ruleId:_,expectedRevision:__,enabled:___,...edits}=input;
   if(old.delivery&&row.enabled&&!enabled&&!Object.keys(edits).length){
    payload.pausedAt=new Date(this.now()).toISOString();
    payload.sourceEnabledAt=old.sourceEnabledAt;
   }
   if(enabled&&payload.matterId&&!await this.matterActive(payload.matterId,payload.scope))throw new StoreError('Routine matter is unavailable or paused',409);
   const needsEvent=enabled||Boolean(payload.delivery&&input.goal!==undefined);
   const event=needsEvent?await this.calendar(payload,true):undefined;
   if(needsEvent&&payload.event&&!event)throw new StoreError('Routine calendar event is unavailable',409);
   const next=enabled?this.next(payload,this.now(),event):null;
   if(enabled)await this.checkReminder(payload,next,event,row.id);
   await this.store.db.run('UPDATE assistant_routines SET revision=$1,enabled=$2,next_due=$3,event_revision=$4,json=$5,event_rule=$6 WHERE id=$7 AND revision=$8',[revision,enabled,next?.scheduledAt??null,event?.revision??null,JSON.stringify(payload),Boolean(payload.event),row.id,row.revision]);
   if(payload.delivery)await bumpProjectionRevision(this.store.db,ASSISTANT_REVISION);
   return await this.get(row.id);
  });
 }
 private async occurrence(ref:RoutineRef):Promise<OccurrenceRow|undefined>{return await this.store.db.get('SELECT * FROM assistant_routine_occurrences WHERE rule_id=$1 AND revision=$2 AND scheduled_at=$3',[ref.ruleId,ref.revision,ref.scheduledAt]) as OccurrenceRow|undefined;}
 /** Checked by the task service before a model send and before publication. */
 async current(ref:RoutineRef){
  const row=await this.findRow(ref.ruleId);
  if(!row||row.revision!==ref.revision||!row.enabled)return false;
  const occ=await this.occurrence(ref);if(!occ)return false;
  const payload=this.payload(row);if(payload.delivery||payload.matterId&&!await this.matterActive(payload.matterId,payload.scope))return false;
  if(payload.event){
   const event=await this.calendar(payload);if(!event||event.revision!==occ.event_revision||Date.parse(event.calendar.start)<=this.now())return false;
   const due=this.next(payload,Date.parse(ref.scheduledAt)-1,event);
   if(due?.scheduledAt!==ref.scheduledAt)return false;
  }
  return true;
 }
 /** Serialize the preparation commit with edits and source intake. Even a
  * calendar with no text remains a dependency of its own preparation. */
 async commitPreparation(ref:RoutineRef,taskId:string,write:(context:{matterId:string|null;captureId?:string})=>Promise<void>){
  await this.transaction(async()=>{
   const payload=this.payload(await this.row(ref.ruleId)),occurrence=await this.occurrence(ref);
   if(!occurrence||occurrence.task_id!==taskId||payload.delivery)throw new StoreError('Unknown preparation',409);
   const event=await this.calendar(payload,true);
   // The executor fences the admitted grant (off drains it, stop revokes it).
   if(!await this.current(ref))throw new StoreError('Preparation is no longer authorized',409);
   await write({matterId:payload.matterId,captureId:event?.captureId});
   if(!await this.current(ref))throw new StoreError('Preparation changed',409);
  });
 }
 /** The task service obtains frozen owner intent and coverage from the occurrence;
  * callers cannot substitute a source, scope, or goal when minting a receipt. */
 async input(ref:RoutineRef):Promise<RoutineInput>{
  if(!this.store.db.inTransaction||!await this.current(ref))throw new StoreError('Routine occurrence is no longer current',409);
  const occ=(await this.occurrence(ref))!,payload=this.payload(await this.row(ref.ruleId));
  return {requestId:occ.request_id,goal:payload.goal,scope:payload.scope,routine:ref,coverage:{from:occ.first_due.toISOString(),through:occ.scheduled_at.toISOString()},receipt:occ.receipt};
 }
 private latest(schedule:RoutineSchedule,first:string,now:number){
  if(schedule.trigger.kind==='before-event')return first;
  // At most a fortnight of candidate instants is enough to find the latest
  // daily/weekly due, irrespective of the length of the outage.
  let latest=first,after=Math.max(Date.parse(first)-1,now-15*86400000);
  for(let i=0;i<20;i++){
   const candidate=nextRoutineOccurrence(schedule,new Date(after));
   if(!candidate||Date.parse(candidate.scheduledAt)>now)break;
   if(Date.parse(candidate.scheduledAt)>=Date.parse(first))latest=candidate.scheduledAt;
   after=Date.parse(candidate.scheduledAt);
  }
  return latest;
 }
 /** The caller supplies the exact observed due value, never a free-form time. */
 async admit(raw:unknown){
  const ref=z.object({ruleId:z.string().uuid(),revision:z.number().int().positive().safe(),scheduledAt:z.string().datetime({offset:true})}).strict().parse(raw);
  return await this.transaction(async ()=>{
   const row=await this.row(ref.ruleId);if(row.revision!==ref.revision||!row.enabled)throw new StoreError('Routine changed or paused',409);
   const prior=await this.store.db.get('SELECT task_id FROM assistant_routine_occurrences WHERE rule_id=$1 AND revision=$2 AND (first_due=$3 OR scheduled_at=$4)',[ref.ruleId,ref.revision,ref.scheduledAt,ref.scheduledAt]);
   if(prior?.task_id)return {taskId:String(prior.task_id)};
   const now=this.now();if((await this.control.view()).state!=='on'||row.next_due?.toISOString()!==ref.scheduledAt||Date.parse(ref.scheduledAt)>now)throw new StoreError('Routine is not due or background processing is off',409);
   const payload=this.payload(row);if(payload.delivery)throw new StoreError('Reminder cannot start a model task',409);
   if(payload.matterId&&!await this.matterActive(payload.matterId,payload.scope))throw new StoreError('Routine matter is unavailable or paused',409);
   const event=await this.calendar(payload,true);
   if(payload.event&&(!event||event.revision!==row.event_revision||Date.parse(event.calendar.start)<=now||
     this.next(payload,Date.parse(ref.scheduledAt)-1,event)?.scheduledAt!==ref.scheduledAt))throw new StoreError('Routine calendar event changed or expired',409);
   const scheduledAt=this.latest(payload.schedule,ref.scheduledAt,now),actual={...ref,scheduledAt};
   const receipt=routineModelIdentity(ref.ruleId,ref.revision,scheduledAt),requestId=randomUUID();
   await this.store.db.run('UPDATE assistant_routines SET next_due=$1 WHERE id=$2 AND revision=$3',[scheduledAt,row.id,row.revision]);
   await this.store.db.run('INSERT INTO assistant_routine_occurrences VALUES($1,$2,$3,$4,$5,$6,$7,NULL)',[row.id,row.revision,scheduledAt,ref.scheduledAt,row.event_revision,requestId,receipt]);
   await this.control.receiveRoutineOccurrence(row.id,row.revision,scheduledAt);
   const task=await this.startTask(actual);
   await this.store.db.run('UPDATE assistant_routine_occurrences SET task_id=$1 WHERE rule_id=$2 AND revision=$3 AND scheduled_at=$4',[task.id,row.id,row.revision,scheduledAt]);
   const next=payload.event?null:this.next(payload,now);
   await this.store.db.run('UPDATE assistant_routines SET next_due=$1,event_revision=$2 WHERE id=$3 AND revision=$4',[next?.scheduledAt??null,payload.event?event?.revision??null:next?.eventRevision??null,row.id,row.revision]);
   return {taskId:task.id};
  });
 }
 private reminderOccurrence(cardId:string){
  return this.store.db.get<OccurrenceRow>(`SELECT o.* FROM assistant_routine_occurrences o
   WHERE o.request_id=$1 AND o.receipt=$2 AND o.task_id IS NULL`,[cardId,'reminder:'+cardId]);
 }
 /** Use the publication lock order for every clock decision, including reads.
  * The card rechecks its version and visibility under these same locks. */
 async withReminderFeedback<T>(id:string,scope:QueryScope,stop:boolean,feedback:()=>Promise<T>){
  const occurrence=await this.reminderOccurrence(id);
  if(!occurrence)return feedback();
  return this.transaction(async()=>{
   const row=await this.row(occurrence.rule_id),payload=this.payload(row);
   if(!payload.delivery||!row.enabled||row.revision!==occurrence.revision||!scopeContainsSaved(scope,payload.scope)||
    payload.event&&!await this.calendar(payload,true))throw new StoreError('Assistant card not found',404);
   const result=await feedback();
   if(stop)await this.update({ruleId:occurrence.rule_id,expectedRevision:occurrence.revision,enabled:false});
   return result;
  });
 }
 /** A pause can be consulted by the interval calculation only. Older explicit
  * refusals already recorded their decision time on the card. */
 async reminderTiming(cardId:string,scope:QueryScope,notification?:{declinedAt?:string}){
  const occurrence=await this.reminderOccurrence(cardId);
  if(!occurrence)return;
  const row=await this.row(occurrence.rule_id),payload=this.payload(row);
  const pausedAt=notification&&!row.enabled&&row.revision===occurrence.revision+1?
   payload.pausedAt??notification.declinedAt:undefined;
  if(!payload.delivery||!scopeContainsSaved(scope,payload.scope)||!pausedAt&&(!row.enabled||row.revision!==occurrence.revision)||
   payload.matterId&&!await this.matterActive(payload.matterId,payload.scope))return;
  const event=await this.calendar(payload),scheduledAt=occurrence.scheduled_at.toISOString();
  if(payload.event&&(!event||event.revision!==occurrence.event_revision||
   this.next(payload,Date.parse(scheduledAt)-1,event)?.scheduledAt!==scheduledAt))return;
  return {scheduledAt,expiresAt:event?.calendar.start,captureId:event?.captureId,pausedAt};
 }
 /** The receipt identifies the clock. A correction adds a card version tied
  * to the new capture without changing that receipt or the owner's feedback. */
 private async publishReminder(payload:Payload,scheduledAt:string,id:string,event?:EventSnapshot,expectedRevision?:number){
  if(!this.cards)throw new StoreError('Reminder publication is unavailable',409);
  const version='reminder:'+id+(expectedRevision!==undefined&&event?.captureId?':'+event.captureId:'');
  const title=(event?.title?.trim()||payload.goal).slice(0,500);
  const time=new Intl.DateTimeFormat('en-GB',{timeZone:payload.schedule.timeZone,hour:'2-digit',minute:'2-digit'}).format(new Date(event?.calendar.start??scheduledAt));
  const evidence=event?.captureId?[{id:event.captureId,ref:'capture:'+event.captureId,quote:(event.title||event.calendar.start).slice(0,2000)}]:[];
  await this.cards.publish({id,version,kind:'briefing',state:'open',matterId:payload.matterId,title,
   body:time+' · '+payload.goal,reminderReason:time+' · '+payload.goal.slice(0,1900),evidence,
   evidenceDependencies:{version:1,complete:true,ids:evidence.map(entry=>entry.id)}},expectedRevision,payload.scope,async()=>{
    const timing=await this.reminderTiming(id,payload.scope);
    if(!timing||timing.scheduledAt!==scheduledAt||timing.captureId!==event?.captureId||
     event&&Date.parse(event.calendar.start)<=this.now())throw new StoreError('Reminder changed',409);
   });
 }
 /** A clock occurrence and its card commit together. No model receipt, task,
  * or synthetic capture is needed, even for an empty calendar description. */
 private async deliver(ref:RoutineRef){
  await this.transaction(async()=>{
   const row=await this.row(ref.ruleId),payload=this.payload(row),now=this.now();
   if(!this.cards||!payload.delivery||!row.enabled||row.revision!==ref.revision||
    row.next_due?.toISOString()!==ref.scheduledAt||Date.parse(ref.scheduledAt)>now||
    payload.matterId&&!await this.matterActive(payload.matterId,payload.scope))throw new StoreError('Reminder is not due',409);
   const event=await this.calendar(payload,true);
   if(payload.event&&(!event?.captureId||event.revision!==row.event_revision||Date.parse(event.calendar.start)<=now||
    this.next(payload,Date.parse(ref.scheduledAt)-1,event)?.scheduledAt!==ref.scheduledAt))throw new StoreError('Event changed',409);
   const scheduledAt=this.latest(payload.schedule,ref.scheduledAt,now),id=randomUUID();
   const next=payload.event?null:this.next(payload,now);
   // A pause can commit between reading the rule and acquiring the source lock.
   const advanced=await this.store.db.run(`UPDATE assistant_routines SET next_due=$1 WHERE id=$2 AND revision=$3
    AND next_due=$4 AND event_revision IS NOT DISTINCT FROM $5`,[next?.scheduledAt??null,row.id,ref.revision,ref.scheduledAt,row.event_revision]);
   if(!advanced.changes)throw new StoreError('Reminder changed',409);
   await this.store.db.run('INSERT INTO assistant_routine_occurrences VALUES($1,$2,$3,$4,$5,$6,$7,NULL)',[row.id,row.revision,scheduledAt,ref.scheduledAt,row.event_revision,id,'reminder:'+id]);
   await this.publishReminder(payload,scheduledAt,id,event);
  });
 }
 private eventDue(row:Row,payload:Payload,event:EventSnapshot|undefined,now:number){
  if(!event||Date.parse(event.calendar.start)<=now||payload.schedule.trigger.kind!=='before-event')return null;
  const at=Date.parse(event.calendar.start)-payload.schedule.trigger.leadMinutes*60000;
  // Only the source writer can establish a past resumption time. Keep the
  // future-only fallback for an unavailable event with no such record.
  const after=payload.delivery&&row.event_revision===null&&!payload.sourceEnabledAt?now:at-1;
  return this.next(payload,after,event)?.scheduledAt??null;
 }
 private async refreshEvent(observed:Row,now:number){
  const selection=this.payload(observed),snapshot=await this.calendar(selection);
  if((snapshot?.revision??null)===observed.event_revision){
   if(observed.next_due){
    if(snapshot&&Date.parse(snapshot.calendar.start)>now)return;
   }else{
    // A previous poll may have updated only the rule and left the occurrence
    // pinned to a superseded capture. Repair it only in its original window.
    if(!selection.delivery||!snapshot)return;
    const due=this.eventDue(observed,selection,snapshot,now);
    if(!due||Date.parse(due)>now)return;
    const prior=await this.occurrence({ruleId:observed.id,revision:observed.revision,scheduledAt:due});
    if(!prior||prior.event_revision===snapshot.revision)return;
   }
  }
  await this.transaction(async()=>{
   // Read the rule again after locking the source. The source writer can
   // replace the authorization interval without changing the owner revision.
   const event=await this.calendar(selection,true),row=await this.row(observed.id);
   if(!row.enabled||row.revision!==observed.revision)return;
   const payload=this.payload(row),revision=event?.revision??null,at=this.now();
   let due=this.eventDue(row,payload,event,at);
   if(due){
    const prior=await this.occurrence({ruleId:row.id,revision:row.revision,scheduledAt:due});
    if(prior&&payload.delivery&&event?.captureId&&prior.event_revision!==revision&&Date.parse(due)<=at){
     if(payload.matterId&&!await this.matterActive(payload.matterId,payload.scope))return;
     const head=await reviseReminderOccurrence(this.store.db,prior.request_id,event.revision);
     if(head)await this.publishReminder(payload,due,prior.request_id,event,head.revision);
    }
    // A move back can refresh an existing reminder, but cannot create a
    // first occurrence at an instant already past when the move arrived.
    const missedMove=payload.rescheduledAt&&Date.parse(due)<=Date.parse(payload.rescheduledAt);
    if(prior||missedMove||revision===row.event_revision&&!row.next_due)due=null;
   }
   if(revision===row.event_revision&&due===(row.next_due?.toISOString()??null))return;
   await this.store.db.run('UPDATE assistant_routines SET next_due=$1,event_revision=$2 WHERE id=$3 AND revision=$4',[due,revision,row.id,row.revision]);
  });
 }
 /** Give clocks a turn before potentially expensive evidence discovery. Each
  * rule owns its transaction. Report failures after the other due rules run. */
 async tick(limit=100){
  if(!Number.isSafeInteger(limit)||limit<1||limit>1000)throw new StoreError('Invalid routine page');
  const now=this.now(),errors:unknown[]=[],failed=new Set<string>();
  for(const [id,retry] of this.preparationRetry)if(retry.after<=now)this.preparationRetry.delete(id);
  const failure=(row:Row,error:unknown)=>{
   failed.add(row.id);
   if(!(error instanceof StoreError&&error.statusCode===409))errors.push(error);
  };
  let admitted=0;
  for(const reminder of [true,false]){
   if(admitted===limit||!reminder&&(await this.control.view()).state!=='on')break;
   const events=await this.store.db.all<Row>(`SELECT * FROM assistant_routines WHERE enabled AND event_rule
    AND coalesce(json->>'delivery'='reminder',false)=$1 ORDER BY id`,[reminder]);
   for(const row of events){
    try{await this.refreshEvent(row,now);}
    catch(error){failure(row,error);}
   }
   let afterDue='-infinity',afterId='';
   while(admitted<limit){
    const rows=await this.store.db.all<Row>(`SELECT * FROM assistant_routines WHERE enabled AND next_due<=$1
     AND coalesce(json->>'delivery'='reminder',false)=$5 AND (next_due,id)>($2,$3)
     ORDER BY next_due,id LIMIT $4`,[new Date(now).toISOString(),afterDue,afterId,limit,reminder]);
    if(!rows.length)break;
    for(const row of rows){
     afterDue=row.next_due!.toISOString();afterId=row.id;
     const retry=this.preparationRetry.get(row.id);
     if(failed.has(row.id)||retry?.revision===row.revision&&retry.scheduledAt===afterDue)continue;
     const ref={ruleId:row.id,revision:row.revision,scheduledAt:afterDue};
     try{
      if(reminder)await this.deliver(ref);
      else await this.admit(ref);
      admitted++;
     }catch(error){
      failure(row,error);
      // Keep the failed due instant intact. An edit or reschedule bypasses
      // this short local backoff, as does explicit admission.
      if(!reminder&&error instanceof StoreError&&[400,413,422].includes(error.statusCode))
       this.preparationRetry.set(row.id,{revision:row.revision,scheduledAt:afterDue,after:this.now()+60_000});
     }
     if(admitted===limit)break;
    }
   }
  }
  if(errors.length===1)throw errors[0];
  if(errors.length)throw new AggregateError(errors,'Routine poll failed');
  return admitted;
 }
}
