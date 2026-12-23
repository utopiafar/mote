import {randomUUID} from 'node:crypto';
import {
  calendarInstant,calendarWallTime,goalCreateInputSchema,queryScopeSchema,sourceContentTime,
  type ActionProposal,type AutoArchivedItem,type AutoArchivedReasonCode,type GoalAction,type GoalGroup,type GoalItem,type GoalsView,type QueryScope,
} from '@mote/shared';
import {z} from 'zod';
import type {Actions} from './actions.js';
import type {AssistantCards} from './assistant-cards.js';
import type {AssistantCommitments} from './assistant-commitments.js';
import type {AssistantMatters} from './assistant-matters.js';
import type {AssistantRoutines} from './assistant-routines.js';
import {effectiveContentTimeMs,isHistoricalContentBackfill} from '@mote/shared';
import {withinEvidenceScope,type EvidenceReader} from './evidence-reader.js';
import {moteText} from './i18n.js';
import {canonicalRecipeJson} from './recipe-contract.js';
import {sha256,StoreError,type EvidenceStore as Store} from './evidence-store.js';
import {TodoStore,type Todo} from './todos.js';

const CAP=1000,MAX_SAFE=Number.MAX_SAFE_INTEGER,WEEK=7*86400000;
const uuid=z.string().uuid();
const revision=z.number().int().nonnegative().max(MAX_SAFE);
const action=z.enum(['complete','dismiss','reject']);
type Grouping='matter'|'person';
type Section='theirs'|'mine'|'unconfirmed';
type GoalActionResult={id:string;kind:'commitment'|'todo'|'event';revision:number;status:string};
type GoalFollowResult={followed:boolean;routineId:string};
type GoalsActions=Pick<Actions,'page'|'get'|'dismiss'|'settings'>;

const trimmed=(value:string,max:number)=>value.trim().slice(0,max);
const empty=(scope:QueryScope)=>scope.kind==='selection'&&scope.sourceIds?.length===0||scope.evidenceIds?.length===0;
const all=((scope:QueryScope)=>scope.kind==='all'&&scope.deviceId===undefined&&scope.after===undefined&&scope.before===undefined&&scope.evidenceIds===undefined);
const keyOf=(group:GoalGroup['key'])=>group.kind==='matter'?`matter:${group.id}`:group.kind==='person'?`person:${group.name}`:'none';

/** Deterministic saved-scope containment. A saved matter may narrow a request,
 * never widen it. */
function contains(outer:QueryScope,inner:QueryScope){
 if(empty(outer))return false;
 if(outer.deviceId!==undefined&&outer.deviceId!==inner.deviceId)return false;
 if(outer.after!==undefined&&(inner.after===undefined||Date.parse(inner.after)<Date.parse(outer.after)))return false;
 if(outer.before!==undefined&&(inner.before===undefined||Date.parse(inner.before)>Date.parse(outer.before)))return false;
 if(outer.evidenceIds!==undefined&&(inner.evidenceIds===undefined||inner.evidenceIds.some(id=>!outer.evidenceIds!.includes(id))))return false;
 if(outer.kind==='selection'&&outer.sourceIds!==undefined&&
   (inner.kind!=='selection'||inner.sourceIds===undefined||inner.sourceIds.some(id=>!outer.sourceIds!.includes(id))))return false;
 return true;
}

const day=(at:number,timeZone:string)=>new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(at));
const wall=(at:number,timeZone:string)=>{
 const value=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit',
  hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(at)).map(part=>[part.type,part.value]));
 return `${value.year}-${value.month}-${value.day} ${value.hour}:${value.minute}`;
};
const zone=(value:string)=>{
 try{new Intl.DateTimeFormat('en',{timeZone:value});return value;}catch{throw new StoreError('Invalid goal time zone');}
};

/** One read projection over existing commitments, matters, todos, calendar
 * Actions and routines. It stores no goal copy: every read applies the current
 * scope and the current evidence/lineage checks of those domains. */
export class AssistantGoals {
 private readonly todos:TodoStore;
 constructor(private readonly store:Store,private readonly commitments:AssistantCommitments,
  private readonly matters:AssistantMatters,private readonly routines:AssistantRoutines,
  private readonly reader:EvidenceReader,private readonly goalsActions:()=>GoalsActions|undefined,
  private readonly now=()=>Date.now(),private readonly cards?:Pick<AssistantCards,'openRecordingItems'>&Partial<Pick<AssistantCards,'listAutoArchived'|'restoreAutoArchivedCard'>>){this.todos=new TodoStore(store);}

 private actions(){try{return this.goalsActions();}catch{return undefined;}}
 private timeZone(explicit?:string){if(explicit)return zone(explicit);try{return this.actions()?.settings().timeZone??'UTC';}catch{return 'UTC';}}

 private evidenceVisible(ids:readonly string[],scope:QueryScope){
  // A hand-entered Todo has no originals; every other item must still point at
  // current evidence even when the owner selected all sources.
  if(!ids.length)return all(scope);
  try{
   const records=this.reader.memories.readEvidence([...ids]);
   if(records.length!==ids.length)return false;
   return records.every(record=>!record.privacy?.excluded&&this.reader.memories.isCurrentEvidence(record.id)&&
     (all(scope)||withinEvidenceScope(record,scope))&&this.reader.contextDependenciesAllowed([record.id]));
  }catch{return false;}
 }

 private matterPage(scope:QueryScope){
  const items=[];let cursor:string|undefined;
  do{
   const page=this.matters.page({state:'active',limit:100,...(cursor?{cursor}:{})});
   items.push(...page.items.filter(matter=>contains(scope,matter.scope)));
   cursor=page.nextCursor??undefined;
  }while(cursor&&items.length<CAP);
  return items.slice(0,CAP);
 }

 private autoArchivedCommitmentIds():Set<string>{
  const db=this.store.db;
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assistant_control_state'").get())return new Set();
  const rows=db.prepare(`SELECT item_id FROM assistant_control_state
   WHERE kind='assistant_auto_archive' AND current=1 AND json_extract(metadata_json,'$.entityKind')='commitment'`).all() as {item_id:string}[];
  return new Set(rows.map(row=>row.item_id));
 }

 private commitmentPage(scope:QueryScope){
  const archived=this.autoArchivedCommitmentIds();
  const items=[];let cursor:string|undefined;
  do{
   const page=this.commitments.page({scope,limit:100,...(cursor?{cursor}:{})});
   items.push(...page.items.filter(item=>item.status!=='completed'&&item.status!=='cancelled'&&!archived.has(item.id)));
   cursor=page.nextCursor??undefined;
  }while(cursor&&items.length<CAP);
  return items.slice(0,CAP);
 }

 private todoPage(scope:QueryScope){
  const items=[];let cursor:string|undefined;
  do{
   const page=this.todos.page({status:'open',limit:100,...(cursor?{cursor}:{})});
   items.push(...page.items.filter(todo=>this.evidenceVisible(todo.evidenceIds,scope)));
   cursor=page.nextCursor??undefined;
  }while(cursor&&items.length<CAP);
  return items.slice(0,CAP);
 }

 private eventPage(scope:QueryScope){
  const actions=this.actions();if(!actions)return [];
  const items:ActionProposal[]=[];let cursor=0;
  for(;;){
   const page=actions.page(cursor);
   for(const value of page.items){
    if(value.kind!=='calendar.create'||['dismissed','stale'].includes(value.status))continue;
    if(!this.evidenceVisible(value.evidence.map(proof=>proof.id),scope))continue;
    const end=Date.parse(value.event.end??value.event.start??'');
    if(Number.isFinite(end)&&end<=this.now())continue;
    items.push(value);
    if(items.length>=CAP)break;
   }
   if(items.length>=CAP||page.nextCursor===null||page.nextCursor<=cursor)break;
   cursor=page.nextCursor;
  }
  return items;
 }

 private personName(id:string){
  try{
   let current=this.reader.memories.get(id);
   const seen=new Set<string>([current.id]);
   while(current.supersededBy&&!seen.has(current.supersededBy)){
    seen.add(current.supersededBy);
    current=this.reader.memories.get(current.supersededBy);
   }
   if(current.status!=='published'||current.supersededBy)return;
   const name=trimmed(current.title,80);return name||undefined;
  }catch{return undefined;}
 }

 private followed(commitmentId:string){
  const row=this.store.db.prepare('SELECT id FROM assistant_routines WHERE request_id=?').get(commitmentId) as {id:string}|undefined;
  return row?String(row.id):undefined;
 }

 private dueState(at:number,timeZone:string){
  const now=this.now();
  if(at<=now)return 'overdue' as const;
  if(day(at,timeZone)===day(now,timeZone))return 'today' as const;
  return at-now<=WEEK?'soon' as const:undefined;
 }

 private commitmentItem(value:ReturnType<AssistantCommitments['page']>['items'][number],timeZone:string):GoalItem{
  const followed=Boolean(this.followed(value.id)),inferred=value.status==='pending_confirmation';
  const direction=value.direction??'mine';
  const actions:GoalAction[]=inferred?['reject']:['complete','dismiss'];
  if(!followed)actions.push('follow');
  const progress=[...value.timeline].reverse().find(event=>event.kind==='progress');
  const latestProof=progress?.evidence.find(proof=>uuid.safeParse(proof.id).success);
  const at=value.deadline?.at?Date.parse(value.deadline.at):NaN;
  const dueState=Number.isFinite(at)?this.dueState(at,timeZone):undefined;
  return {id:value.id,kind:'commitment',title:trimmed(value.title,80),direction,
   ...(value.deadline?{due:{text:trimmed(value.deadline.text,500),at:value.deadline.at}}:{}),
   ...(dueState?{dueState}:{}),
   ...(progress?{lastProgress:{summary:trimmed(progress.summary,120),at:progress.occurredAt??progress.createdAt,...(latestProof?{evidenceId:latestProof.id}:{})}}:{}),
   followup:{followed},inferred,revision:value.revision,actions};
 }

 private todoItem(value:Todo,timeZone:string):GoalItem{
  const at=value.dueAt?Date.parse(value.dueAt):NaN,dueState=Number.isFinite(at)?this.dueState(at,timeZone):undefined;
  return {id:value.id,kind:'todo',title:trimmed(value.title,80),direction:'mine',
   ...(Number.isFinite(at)?{due:{text:wall(at,timeZone),at:value.dueAt}}:{}),
   ...(dueState?{dueState}:{}),inferred:false,revision:value.version,actions:['complete','dismiss']};
 }

 private eventItem(value:ActionProposal,timeZone:string):GoalItem{
  const start=value.event.start,allDay=value.event.allDay;
  let at=NaN;
  if(start){
   if(allDay)try{at=Date.parse(calendarInstant(start+'T00:00',value.event.timeZone??timeZone));}catch{at=NaN;}
   else at=Date.parse(start);
  }
  const dueState=Number.isFinite(at)?this.dueState(at,timeZone):undefined;
  const inferred=value.status==='proposed';
  const actions:GoalAction[]=inferred?['dismiss']:['complete'];
  return {id:value.id,kind:'event',title:trimmed(value.event.title,80),direction:'mine',
   ...(start?{due:{text:allDay?start:Number.isFinite(at)?wall(at,timeZone):start,at:Number.isFinite(at)?new Date(at).toISOString():null}}:{}),
   ...(dueState?{dueState}:{}),inferred,revision:value.version,actions};
 }

 private revision(grouping:Grouping,scope:QueryScope,groups:GoalGroup[],autoArchived?:AutoArchivedItem[]){
  return sha256(canonicalRecipeJson({grouping,scope,groups:groups.map(group=>[group.key,
   group.theirs.map(item=>[item.kind,item.id,item.revision]),
   group.mine.map(item=>[item.kind,item.id,item.revision]),
   group.unconfirmed.map(item=>[item.kind,item.id,item.revision]),
   group.recordingItems?.map(item=>[item.id,item.revision])??[]]),
   ...(autoArchived?.length?{autoArchived:autoArchived.map(item=>[item.id,item.archivedAt])}:{})}));
 }

 /** Owner page read. `matter` groups by saved active matter; `person` uses only
  * person identities already linked to a visible commitment. Anything without
  * such a group keeps the explicit `none` key rather than a guessed relation. */
 view(raw:{group:Grouping;scope:QueryScope;timeZone?:string}):GoalsView{
  const input=z.object({group:z.enum(['matter','person']),scope:queryScopeSchema,timeZone:z.string().max(100).optional()}).strict().parse(raw);
  const scope=input.scope,timeZone=this.timeZone(input.timeZone);
  if(empty(scope))return {revision:this.revision(input.group,scope,[]),groups:[]};
  const groups=new Map<string,GoalGroup>();
  const ensure=(key:GoalGroup['key'])=>{
   const id=keyOf(key),current=groups.get(id);
   if(current)return current;
   const created:GoalGroup={key,theirs:[],mine:[],unconfirmed:[]};groups.set(id,created);return created;
  };
  const matters=input.group==='matter'?this.matterPage(scope):[];
  for(const matter of matters)ensure({kind:'matter',id:matter.id,title:trimmed(matter.goal,500)});
  const matterById=new Map(matters.map(matter=>[matter.id,matter]));
  for(const {matterId,...item} of this.cards?.openRecordingItems(scope,CAP)??[]){
   const matter=matterId?matterById.get(matterId):undefined;
   const group=ensure(matter?{kind:'matter',id:matter.id,title:trimmed(matter.goal,500)}:{kind:'none'});
   (group.recordingItems??=[]).push(item);
  }
  const add=(key:GoalGroup['key'],section:Section,item:GoalItem)=>{ensure(key)[section].push(item);if(ensure(key)[section].length>CAP)ensure(key)[section].pop();};
  const commitments=this.commitmentPage(scope);
  for(const value of commitments){
   const item=this.commitmentItem(value,timeZone);
   let key:GoalGroup['key']={kind:'none'};
   if(input.group==='matter'){
    const matter=value.matterId?matterById.get(value.matterId):undefined;
    if(matter)key={kind:'matter',id:matter.id,title:trimmed(matter.goal,500)};
   }else if(value.personMemoryId){
    const name=this.personName(value.personMemoryId);
    if(name)key={kind:'person',name};
   }
   add(key,item.inferred?'unconfirmed':item.direction==='theirs'?'theirs':'mine',item);
  }
  for(const value of this.todoPage(scope))add({kind:'none'},'mine',this.todoItem(value,timeZone));
  for(const value of this.eventPage(scope)){
   const item=this.eventItem(value,timeZone);
   add({kind:'none'},item.inferred?'unconfirmed':'mine',item);
  }
  const ordered=[...groups.values()].filter(group=>group.recordingItems?.length||group.theirs.length||group.mine.length||group.unconfirmed.length||group.key.kind==='matter');
  ordered.sort((left,right)=>{
   const rank=(group:GoalGroup)=>(group.key.kind==='matter'?0:group.key.kind==='person'?1:2);
   const difference=rank(left)-rank(right);if(difference)return difference;
   return keyOf(left.key).localeCompare(keyOf(right.key));
  });
  const autoArchived=all(scope)?this.listAutoArchived(50):[];
  return {revision:this.revision(input.group,scope,ordered,autoArchived),groups:ordered,...(autoArchived.length?{autoArchived}:{})};
 }

 /** Soft-archive stale unconfirmed commitments older than maxAgeDays without
  * an explicit future deadline or active follow-up rule. Stores reversible
  * state in assistant_control_state without fabricating commitment timeline events. */
 autoArchiveExpiredCommitments(options:{maxAgeDays:number;timeZone?:string;nowIso?:string}):{archivedCommitmentIds:string[]}{
  const nowIso=options.nowIso??new Date(this.now()).toISOString();
  const nowMs=Date.parse(nowIso);
  if(!Number.isFinite(nowMs))return {archivedCommitmentIds:[]};
  const maxAgeDays=Math.max(1,Math.floor(options.maxAgeDays));
  const maxAgeMs=maxAgeDays*86_400_000;
  const db=this.store.db;
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assistant_control_state'").get())return {archivedCommitmentIds:[]};
  const restoredStmt=db.prepare("SELECT current,json_extract(metadata_json,'$.restoredAt') AS restored_at FROM assistant_control_state WHERE id=? AND kind='assistant_auto_archive'");
  const archivedCommitmentIds:string[]=[];
  const activeCommitments=this.commitmentPage({kind:'all'});
  for(const item of activeCommitments){
   if(item.status!=='pending_confirmation')continue;
   if(this.followed(item.id))continue;
   if(item.deadline?.at){
    const dueMs=Date.parse(item.deadline.at);
    if(Number.isFinite(dueMs)&&dueMs>nowMs)continue;
   }
   const artifactId=`auto-archive:commitment:${item.id}`;
   const prev=restoredStmt.get(artifactId) as {current:number;restored_at:string|null}|undefined;
   if(prev&&prev.current===0&&prev.restored_at){
    const restoredMs=Date.parse(prev.restored_at);
    if(Number.isFinite(restoredMs)&&nowMs-restoredMs<maxAgeMs)continue;
   }
   const latestProgress=[...item.timeline].reverse().find(event=>event.kind==='progress');
   const progressMs=latestProgress?Date.parse(latestProgress.occurredAt??latestProgress.createdAt):NaN;
   if(Number.isFinite(progressMs)&&nowMs-progressMs<maxAgeMs)continue;
   const uuidDeps=item.evidenceDependencies.ids.filter(id=>uuid.safeParse(id).success);
   let capture=uuidDeps.length?this.store.evidenceMetadata(uuidDeps)[0]:undefined;
   if(!capture&&uuidDeps.length&&db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='material_state'").get()&&db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='evidence_links'").get()){
    const matRow=db.prepare(`SELECT SUBSTR(m.target_id,9) AS capture_id
     FROM material_state e
     JOIN evidence_links m ON m.owner_type='material_rev' AND m.owner_id=e.item_id||'@'||e.revision
     WHERE e.kind='material_evidence' AND e.content_text IN (SELECT value FROM json_each(?)) AND m.target_type='capture' AND SUBSTR(m.target_id,1,8)='capture:'
     LIMIT 1`).get(JSON.stringify(uuidDeps)) as {capture_id:string}|undefined;
    if(matRow?.capture_id)capture=this.store.evidenceMetadata([matRow.capture_id])[0];
   }
   const contentAt=capture?sourceContentTime(capture):item.createdAt;
   const ingestedAt=capture?.capturedAt??item.createdAt;
   const backfill=capture?isHistoricalContentBackfill({
    contentAt,ingestedAt,title:capture.windowTitle,modifiedAt:capture.provenance?.modifiedAt,timeZone:options.timeZone,
   },maxAgeMs):false;
   const contentMs=effectiveContentTimeMs({
    contentAt,ingestedAt,title:capture?.windowTitle,modifiedAt:capture?.provenance?.modifiedAt,timeZone:options.timeZone,
   });
   const updatedMs=Date.parse(item.updatedAt);
   const effectiveMs=Number.isFinite(progressMs)
    ?progressMs
    :(contentMs!==undefined&&Number.isFinite(updatedMs)?Math.min(updatedMs,contentMs):(contentMs??updatedMs));
   if(!backfill&&(!Number.isFinite(effectiveMs)||nowMs-effectiveMs<=maxAgeMs))continue;
   const reasonCode:AutoArchivedReasonCode=backfill?'historical_backfill':'age_expired';
   const reason=backfill
    ?moteText('历史回溯资料（超过 {0} 天）',maxAgeDays)
    :moteText('超过 {0} 天未确认且无未来截止日期',maxAgeDays);
   const metadata=JSON.stringify({
    entityKind:'commitment',
    title:trimmed(item.title,200),
    reason,
    archivedAt:nowIso,
   });
   db.prepare(`INSERT INTO assistant_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
    VALUES(?,?,'assistant_auto_archive',?,?,?,1,?,?)
    ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,content_text=excluded.content_text,metadata_json=excluded.metadata_json,current=1,updated_at=excluded.updated_at`)
    .run(artifactId,item.id,String(item.revision),reasonCode,metadata,nowIso,nowIso);
   archivedCommitmentIds.push(item.id);
  }
  return {archivedCommitmentIds};
 }

 listAutoArchived(limit=50):AutoArchivedItem[]{
  const topics=this.cards?.listAutoArchived?.({entityKind:'card',cardKinds:['topic'],limit})??[];
  const commitments=this.cards?.listAutoArchived?.({entityKind:'commitment',limit})??[];
  return [...topics,...commitments]
   .sort((a,b)=>b.archivedAt.localeCompare(a.archivedAt))
   .slice(0,limit);
 }

 restoreAutoArchived(id:string):{id:string;entityKind:'card'|'commitment';restored:true}{
  uuid.parse(id);
  const db=this.store.db;
  const commitArtifactId=`auto-archive:commitment:${id}`;
  const commitRow=db.prepare("SELECT 1 FROM assistant_control_state WHERE id=? AND kind='assistant_auto_archive' AND current=1").get(commitArtifactId);
  if(commitRow){
   const at=new Date(this.now()).toISOString();
   db.prepare("UPDATE assistant_control_state SET current=0,metadata_json=json_set(metadata_json,'$.restoredAt',?),updated_at=? WHERE id=?").run(at,at,commitArtifactId);
   return {id,entityKind:'commitment',restored:true};
  }
  if(this.cards?.restoreAutoArchivedCard){
   const restored=this.cards.restoreAutoArchivedCard(id);
   return {id:restored.id,entityKind:'card',restored:true};
  }
  throw new StoreError('Auto-archived goal not found',404);
 }

 /** The existing routine service is the persistent follow-up mechanism. The
  * commitment id is the idempotency key, so a repeated click cannot create a
  * second rule. */
 follow(raw:{id:string;expectedRevision:number;scope?:QueryScope}):GoalFollowResult{
  const input=z.object({id:uuid,expectedRevision:revision.positive(),scope:queryScopeSchema.optional()}).strict().parse(raw);
  const scope=input.scope??({kind:'all'} as const),commitment=this.commitments.get(input.id,scope);
  if(commitment.revision!==input.expectedRevision)throw new StoreError('Goal changed; reload before continuing',409);
  const existing=this.followed(commitment.id);if(existing)return {followed:true,routineId:existing};
  const evidenceIds=commitment.evidenceDependencies.ids.filter(id=>uuid.safeParse(id).success);
  const routine=this.routines.create({requestId:commitment.id,goal:trimmed(commitment.title,7600),scope:input.scope??{kind:'selection',evidenceIds},
   timeZone:this.timeZone(),trigger:{kind:'daily',localTime:'09:00'},matterId:null,event:null});
  return {followed:true,routineId:routine.id};
 }

 /** A hand-entered goal is a normal Todo. It carries no model inference and the
  * existing Todo transport remains its detail and completion path. */
 create(raw:unknown){
  const input=goalCreateInputSchema.parse(raw);
  const todo=this.todos.create({title:input.title,dueAt:input.due?.at??null,...(input.due?.text?{description:input.due.text}:{})});
  return {id:todo.id,kind:'todo' as const,revision:todo.version};
 }

 todoReference(id:string){
  const todo=this.todos.get(id);
  if(todo.status!=='open'||!this.evidenceVisible(todo.evidenceIds,{kind:'all'}))throw new StoreError('Task not found',404);
  return {id:todo.id,title:todo.title,evidenceIds:todo.evidenceIds};
 }

 private correctCommitment(input:{id:string;action:'complete'|'dismiss'|'reject';expectedRevision:number;scope?:QueryScope}):GoalActionResult{
  const scope=input.scope??({kind:'all'} as const),commitment=this.commitments.get(input.id,scope);
  if(commitment.revision!==input.expectedRevision)throw new StoreError('Goal changed; reload before continuing',409);
  if(input.action==='reject'&&commitment.status!=='pending_confirmation')throw new StoreError('Only an inferred goal can be rejected',409);
  const target=[...commitment.timeline].reverse().find(event=>event.origin==='proposal'&&event.kind!=='reminder'&&event.evidence.length>0);
  if(!target)throw new StoreError('Goal has no current proposal to correct',409);
  const summary=input.action==='complete'?'Owner marked the goal complete':input.action==='reject'?'Owner rejected the inferred goal':'Owner dismissed the goal';
  const saved=this.commitments.correct({commitmentId:commitment.id,eventId:randomUUID(),targetEventId:target.eventId,occurredAt:null,summary,
   changes:{status:input.action==='complete'?'completed':'cancelled'},
   evidence:target.evidence.map(proof=>({id:proof.id,offset:proof.offset,quote:proof.quote})),evidenceDependencies:target.evidenceDependencies},
   input.expectedRevision,scope,()=>{});
  // A closed goal no longer needs its daily follow-up. Failure to pause cannot
  // undo the already committed correction, so the rule is best-effort here.
  try{const routineId=this.followed(commitment.id);if(routineId){const rule=this.routines.get(routineId);
   if(rule.enabled)this.routines.update({ruleId:rule.id,expectedRevision:rule.revision,enabled:false});}}catch{}
  return {id:saved.id,kind:'commitment',revision:saved.revision,status:saved.status};
 }

 /** The goal surface mutates the domain that already owns each item: commitments
  * use their revision-checked correction timeline, Todos use their versioned
  * update, and calendar proposals use their existing dismissal. */
 correct(raw:{id:string;kind:'commitment'|'todo'|'event';action:'complete'|'dismiss'|'reject';expectedRevision:number;scope?:QueryScope}):GoalActionResult{
  const input=z.object({id:uuid,kind:z.enum(['commitment','todo','event']),action,expectedRevision:revision.positive(),scope:queryScopeSchema.optional()}).strict().parse(raw);
  if(input.kind==='commitment')return this.correctCommitment(input);
  if(input.kind==='todo'){
   if(input.action==='reject')throw new StoreError('Only an inferred goal can be rejected',409);
   const todo=this.todos.update(input.id,{version:input.expectedRevision,status:input.action==='complete'?'completed':'cancelled'});
   return {id:todo.id,kind:'todo',revision:todo.version,status:todo.status};
  }
  const actions=this.actions();if(!actions)throw new StoreError('Calendar actions are unavailable',503);
  const current=actions.get(input.id);
  if(input.action==='reject')throw new StoreError('Only an inferred goal can be rejected',409);
  if(current.status==='proposed'){
   const dismissed=actions.dismiss(input.id,input.expectedRevision);
   return {id:dismissed.id,kind:'event',revision:dismissed.version,status:dismissed.status};
  }
  if(input.action==='dismiss')throw new StoreError('A confirmed calendar event cannot be dismissed here',409);
  return {id:current.id,kind:'event',revision:current.version,status:current.status};
 }
}
