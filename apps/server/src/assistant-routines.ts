import {randomUUID} from 'node:crypto';
import {queryScopeSchema,sourceIdSchema,type QueryScope,type Routine} from '@mote/shared';
import {z} from 'zod';
import {BackgroundModelAuthorization,routineModelIdentity} from './background-model-authorization.js';
import {lockEvidence} from './pg-evidence.js';
import {nextRoutineOccurrence,routineScheduleSchema,type RoutineCalendarEvent,type RoutineSchedule} from './routines-time.js';
import {sha256,StoreError,type EvidenceStore as Store} from './evidence-store.js';

const eventRefSchema=z.object({sourceId:sourceIdSchema,externalId:z.string().min(1).max(1000)}).strict();
const payloadSchema=z.object({goal:z.string().min(1).max(7600).refine(value=>Boolean(value.trim())),scope:queryScopeSchema,
 schedule:routineScheduleSchema,matterId:z.string().uuid().nullable(),event:eventRefSchema.nullable()}).strict().superRefine((value,ctx)=>{
 if((value.schedule.trigger.kind==='before-event')!==(value.event!==null))ctx.addIssue({code:z.ZodIssueCode.custom,message:'A before-event rule requires one current calendar source'});
});
type Payload=z.infer<typeof payloadSchema>;
export type RoutineRef={ruleId:string;revision:number;scheduledAt:string};
export type RoutineInput={requestId:string;goal:string;scope:QueryScope;routine:RoutineRef;coverage:{from:string;through:string};receipt:string};
type Row={id:string;revision:number;enabled:boolean;next_due:Date|null;event_revision:string|null;json:unknown;request_hash:string};
type OccurrenceRow={rule_id:string;revision:number;scheduled_at:Date;first_due:Date;event_revision:string|null;request_id:string;receipt:string;task_id:string|null};
type EventResolver=(ref:z.infer<typeof eventRefSchema>,scope:QueryScope)=>RoutineCalendarEvent|undefined|Promise<RoutineCalendarEvent|undefined>;

/** Owner-configured routine state and occurrence admission. This is a domain
 * consumer of the existing poll and batch executor, not a scheduler or grant. */
export class AssistantRoutines {
 constructor(private readonly store:Store,private readonly control:BackgroundModelAuthorization,
  private readonly startTask:(ref:RoutineRef)=>{id:string}|Promise<{id:string}>,private readonly event:EventResolver,
  private readonly matterActive:(id:string,scope:QueryScope)=>boolean|Promise<boolean>,private readonly now=Date.now){
 }
 private async transaction<T>(write:()=>Promise<T>):Promise<T>{
  return await this.store.db.transaction(async tx=>{
   await lockEvidence(tx,['assistant:matters','assistant:routines']);
   return await write();
  });
 }
 private async row(id:string):Promise<Row>{
  const row=await this.store.db.get('SELECT * FROM assistant_routines WHERE id=$1',[id]) as Row|undefined;
  if(!row)throw new StoreError('Routine not found',404);return row;
 }
 private payload(row:Row):Payload{return payloadSchema.parse(row.json);}
 private async calendar(payload:Payload){return payload.event?await this.event(payload.event,payload.scope):undefined;}
 private next(payload:Payload,at:number,event?:RoutineCalendarEvent){
  if(payload.event&&!event)return null;
  return nextRoutineOccurrence(payload.schedule,new Date(at),event);
 }
 private view(row:Row):Routine{return {id:row.id,revision:row.revision,enabled:Boolean(row.enabled),nextDue:row.next_due?.toISOString()??null,...this.payload(row)};}
 async get(id:string){return this.view(await this.row(id));}
 /** Stable owner browsing; changing or pausing a rule does not reorder it. */
 async page(args:{limit?:number;cursor?:string}={}){
  const input=z.object({limit:z.number().int().min(1).max(100).default(30),cursor:z.string().uuid().optional()}).strict().parse(args);
  const rows=await this.store.db.all('SELECT * FROM assistant_routines WHERE id>$1 ORDER BY id LIMIT $2',[input.cursor??'',input.limit+1]) as Row[];
  const items=rows.slice(0,input.limit).map(row=>this.view(row));
  return {items,nextCursor:rows.length>input.limit?items.at(-1)!.id:null};
 }
 /** Called only from an owner product command, never from a query tool. */
 async create(raw:unknown){
  const input=z.object({requestId:z.string().uuid(),goal:payloadSchema.innerType().shape.goal,scope:queryScopeSchema,
   timeZone:routineScheduleSchema.shape.timeZone,trigger:routineScheduleSchema.shape.trigger,
   matterId:z.string().uuid().nullable().default(null),event:eventRefSchema.nullable().default(null)}).strict().parse(raw);
  const payload=payloadSchema.parse({goal:input.goal.trim(),scope:input.scope,schedule:{revision:1,timeZone:input.timeZone,trigger:input.trigger},matterId:input.matterId,event:input.event});
  const hash=sha256(JSON.stringify(payload));
  return await this.transaction(async ()=>{
   const prior=await this.store.db.get('SELECT * FROM assistant_routines WHERE request_id=$1',[input.requestId]) as Row|undefined;
   if(prior){if(prior.request_hash!==hash)throw new StoreError('Routine request ID was reused',409);return this.view(prior);}
   if(payload.matterId&&!await this.matterActive(payload.matterId,payload.scope))throw new StoreError('Routine matter is unavailable or paused',409);
   const event=await this.calendar(payload);if(payload.event&&!event)throw new StoreError('Routine calendar event is unavailable',409);
   const next=this.next(payload,this.now(),event),id=randomUUID();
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
   const payload=payloadSchema.parse({goal:input.goal?.trim()??old.goal,scope:input.scope??old.scope,
    schedule:{revision,timeZone:input.timeZone??old.schedule.timeZone,trigger:input.trigger??old.schedule.trigger},
    matterId:input.matterId===undefined?old.matterId:input.matterId,event:input.event===undefined?old.event:input.event});
   if(enabled&&payload.matterId&&!await this.matterActive(payload.matterId,payload.scope))throw new StoreError('Routine matter is unavailable or paused',409);
   const event=enabled?await this.calendar(payload):undefined;
   if(enabled&&payload.event&&!event)throw new StoreError('Routine calendar event is unavailable',409);
   const next=enabled?this.next(payload,this.now(),event):null;
   await this.store.db.run('UPDATE assistant_routines SET revision=$1,enabled=$2,next_due=$3,event_revision=$4,json=$5,event_rule=$6 WHERE id=$7 AND revision=$8',[revision,enabled,next?.scheduledAt??null,event?.revision??null,JSON.stringify(payload),Boolean(payload.event),row.id,row.revision]);
   return await this.get(row.id);
  });
 }
 private async occurrence(ref:RoutineRef):Promise<OccurrenceRow|undefined>{return await this.store.db.get('SELECT * FROM assistant_routine_occurrences WHERE rule_id=$1 AND revision=$2 AND scheduled_at=$3',[ref.ruleId,ref.revision,ref.scheduledAt]) as OccurrenceRow|undefined;}
 /** Checked by the task service before a model send and before publication. */
 async current(ref:RoutineRef){
  try{
   const row=await this.row(ref.ruleId),occ=await this.occurrence(ref);if(!occ||row.revision!==ref.revision||!row.enabled)return false;
   const payload=this.payload(row);if(payload.matterId&&!await this.matterActive(payload.matterId,payload.scope))return false;
   if(payload.event){
    const event=await this.calendar(payload);if(!event||event.revision!==occ.event_revision||Date.parse(event.calendar.start)<=this.now())return false;
    const due=nextRoutineOccurrence(payload.schedule,new Date(Date.parse(ref.scheduledAt)-1),event);
    if(due?.scheduledAt!==ref.scheduledAt)return false;
   }
   return true;
  }catch{return false;}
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
   const payload=this.payload(row);if(payload.matterId&&!await this.matterActive(payload.matterId,payload.scope))throw new StoreError('Routine matter is unavailable or paused',409);
   const event=await this.calendar(payload);
   if(payload.event&&(!event||event.revision!==row.event_revision||Date.parse(event.calendar.start)<=now||
     nextRoutineOccurrence(payload.schedule,new Date(Date.parse(ref.scheduledAt)-1),event)?.scheduledAt!==ref.scheduledAt))throw new StoreError('Routine calendar event changed or expired',409);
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
 /** Called on the existing Central poll, including when there are no changes. */
 async tick(limit=100){
  if(!Number.isSafeInteger(limit)||limit<1||limit>1000)throw new StoreError('Invalid routine page');
  if((await this.control.view()).state!=='on')return 0;
  const now=this.now();
  // Event changes can move a preparation window earlier than its old due time.
  // Refresh every event rule, including already-consumed or unavailable ones.
  for(const row of await this.store.db.all('SELECT * FROM assistant_routines WHERE enabled AND event_rule ORDER BY id') as Row[]){
   const payload=this.payload(row),event=await this.calendar(payload),revision=event?.revision??null;
   if(revision===row.event_revision&&(!row.next_due||event&&Date.parse(event.calendar.start)>now))continue;
   let due:string|null=null;
   if(event&&event.calendar.status!=='cancelled'&&Date.parse(event.calendar.start)>now&&payload.schedule.trigger.kind==='before-event'){
    const at=Date.parse(event.calendar.start)-payload.schedule.trigger.leadMinutes*60000;
    due=nextRoutineOccurrence(payload.schedule,new Date(at-1),event)?.scheduledAt??null;
    if(due&&await this.store.db.get('SELECT 1 FROM assistant_routine_occurrences WHERE rule_id=$1 AND revision=$2 AND scheduled_at=$3',[row.id,row.revision,due]))due=null;
   }
   // Another process may already have refreshed and consumed this revision.
   await this.store.db.run('UPDATE assistant_routines SET next_due=$1,event_revision=$2 WHERE id=$3 AND revision=$4 AND event_revision IS NOT DISTINCT FROM $5 AND next_due IS NOT DISTINCT FROM $6',[due,revision,row.id,row.revision,row.event_revision,row.next_due]);
  }
  let admitted=0,afterDue='-infinity',afterId='';
  while(admitted<limit){
   const rows=await this.store.db.all(`SELECT * FROM assistant_routines WHERE enabled AND next_due<=$1 AND
    (next_due>$2 OR (next_due=$3 AND id>$4)) ORDER BY next_due,id LIMIT $5`,[new Date(now).toISOString(),afterDue,afterDue,afterId,limit]) as Row[];
   if(!rows.length)break;
   for(const row of rows){
    afterDue=row.next_due!.toISOString();afterId=row.id;
    try{await this.admit({ruleId:row.id,revision:row.revision,scheduledAt:afterDue});admitted++;}
    catch(error){if(!(error instanceof StoreError&&error.statusCode===409))throw error;}
    if(admitted===limit)break;
   }
  }
  return admitted;
 }
}
