import type {OperationChanges,OperationState} from '@mote/shared';
import type {EvidenceStore as Store} from './evidence-store.js';
import type {DatabaseSync} from 'node:sqlite';
import type {SchemaInstallation} from './schema-installation.js';
import {databaseSavepoints,observeDatabaseTransactions} from './sqlite-database.js';
import {IDEAS_STARTED_REVISION,OPERATIONS_REVISION,QUERY_REVISION,bumpProjectionRevision} from './projection-revisions.js';
import {MEMORY_CHANGE_TABLE,ensureMemoryOperationChangeHook,isMemoryOperationChangeHookInstalled} from './memory-storage-schema.js';

export const operationProjectionSchemaInstallation={
 owner:'operation-projection',requires:['execution'],
 install:operationProjectionSchema,
} as const satisfies SchemaInstallation;

export type OperationMembership={generation?:{slot:string;version:string};optional?:boolean};
export type OperationProgressRow={
 id:string;created_at:number;updated_at:number;total:number;not_scheduled:number;
 waiting:number;running:number;blocked:number;succeeded:number;failed:number;cancelled:number;superseded:number;
 state:OperationState;kind:string;
};

const MAX_OPERATION_CHANGES=100_000;
let lastChangeBase=0;

type ChangeEntry={seq:number;id:string};
type TxFrame={name?:string;ids:string[]};
class OperationChangeLog {
 readonly base:number;
 last:number;
 private entries:ChangeEntry[]=[];
 private head=0;
 private rootPending:string[]=[];
 private savepoints:TxFrame[]=[];
 constructor(private readonly db:DatabaseSync){
  lastChangeBase=Math.max(lastChangeBase+1000,Date.now()*1000);
  this.base=lastChangeBase;
  this.last=this.base;
  this.savepoints=databaseSavepoints(db).map(name=>({name,ids:[]}));
  ensureMemoryOperationChangeHook(db);
  observeDatabaseTransactions(db,{
   onSavepoint:name=>{this.savepoints.push({name,ids:[]});},
   onRollbackTo:name=>{
    for(let i=this.savepoints.length-1;i>=0;i--){
     if(this.savepoints[i]!.name===name){
      this.savepoints.length=i+1;
      this.savepoints[i]!.ids.length=0;
      return;
     }
    }
   },
   onRelease:name=>{
    for(let i=this.savepoints.length-1;i>=0;i--){
     if(this.savepoints[i]!.name===name){
      const merged:string[]=[];
      for(let j=i;j<this.savepoints.length;j++)merged.push(...this.savepoints[j]!.ids);
      this.savepoints.length=i;
      const target=this.savepoints.length?this.savepoints[this.savepoints.length-1]!.ids:this.rootPending;
      target.push(...merged);
      return;
     }
    }
   },
   onCommit:()=>{this.flushPending();this.drainMemoryChanges();},
   onRollback:()=>{this.rootPending.length=0;this.savepoints.length=0;},
  });
 }
 private push(operationId:string){
  this.entries.push({seq:++this.last,id:operationId});
  const live=this.entries.length-this.head;
  if(live>MAX_OPERATION_CHANGES){
   this.head=this.entries.length-MAX_OPERATION_CHANGES;
   if(this.head>=4096){this.entries=this.entries.slice(this.head);this.head=0;}
  }
 }
 private drainMemoryChanges(){
  if(!this.db.isOpen||this.db.isTransaction)return;
  if(!isMemoryOperationChangeHookInstalled(this.db)&&!ensureMemoryOperationChangeHook(this.db))return;
  if(!this.db.prepare(`SELECT 1 FROM temp.${MEMORY_CHANGE_TABLE} LIMIT 1`).get())return;
  const rows=this.db.prepare(`DELETE FROM temp.${MEMORY_CHANGE_TABLE} RETURNING id`).all();
  for(const row of rows)this.push('memory:'+String(row.id));
 }
 private flushPending(){
  if(this.savepoints.length){
   for(const frame of this.savepoints)this.rootPending.push(...frame.ids);
   this.savepoints.length=0;
  }
  if(!this.rootPending.length)return;
  const pending=this.rootPending;
  this.rootPending=[];
  for(const id of pending)this.push(id);
 }
 publish(db:DatabaseSync,operationId:string){
  if(db.isTransaction){
   const target=this.savepoints.length?this.savepoints[this.savepoints.length-1]!.ids:this.rootPending;
   target.push(operationId);
   return;
  }
  this.drainMemoryChanges();
  this.push(operationId);
 }
 cursor():number{
  this.drainMemoryChanges();
  return this.last;
 }
 changes(since:number):OperationChanges{
  this.drainMemoryChanges();
  const earliest=this.head<this.entries.length?this.entries[this.head]!.seq:this.last+1;
  if(since>this.last||(since>0&&since<earliest-1))return {ids:[],cursor:this.last,reset:true,hasMore:false};
  const start=since<earliest?this.head:this.head+(since-earliest+1);
  if(start>=this.entries.length)return {ids:[],cursor:since,reset:false,hasMore:false};
  const end=Math.min(this.entries.length,start+200);
  const ids=new Set<string>();
  for(let i=start;i<end;i++)ids.add(this.entries[i]!.id);
  return {ids:[...ids],cursor:this.entries[end-1]!.seq,reset:false,hasMore:this.entries.length>end};
 }
}

const changeLogs=new WeakMap<DatabaseSync,OperationChangeLog>();
const parentLinks=new WeakMap<DatabaseSync,Map<string,Set<string>>>();

function changeLogFor(db:DatabaseSync):OperationChangeLog{
 let log=changeLogs.get(db);
 if(!log){log=new OperationChangeLog(db);changeLogs.set(db,log);}
 return log;
}
function parentsMapFor(db:DatabaseSync):Map<string,Set<string>>{
 let map=parentLinks.get(db);
 if(!map){map=new Map();parentLinks.set(db,map);}
 return map;
}
function ancestorIds(db:DatabaseSync,operationId:string):string[]{
 const map=parentsMapFor(db),result=new Set<string>(),queue=[operationId];
 while(queue.length){
  const cur=queue.shift()!;
  for(const parent of map.get(cur)??[]){
   if(!result.has(parent)){result.add(parent);queue.push(parent);}
  }
 }
 return [...result];
}
function isDescendant(db:DatabaseSync,candidateDescendant:string,ancestor:string):boolean{
 const map=parentsMapFor(db),seen=new Set<string>(),queue=[candidateDescendant];
 while(queue.length){
  const cur=queue.shift()!;
  for(const parent of map.get(cur)??[]){
   if(parent===ancestor)return true;
   if(!seen.has(parent)){seen.add(parent);queue.push(parent);}
  }
 }
 return false;
}

export function publishOperationChangeDb(db:DatabaseSync,operationId:string){
 changeLogFor(db).publish(db,operationId);
 // The cursor carries IDs (including ancestors). SSE only needs to wake its
 // readers. Query publications already have their own durable wake-up.
 bumpProjectionRevision(db,OPERATIONS_REVISION);
}
export function publishOperationChange(store:Store,operationId:string){
 if(store.db.isOpen)publishOperationChangeDb(store.db,operationId);
}
/** Keep the polling cursor and the SSE revision in the same write transaction. */
export function publishQueryChange(store:Store,id:string){
 if(!store.db.isOpen)return;
 changeLogFor(store.db).publish(store.db,'query:'+id);
 bumpProjectionRevision(store.db,QUERY_REVISION);
}
type AncestorEntry={op:string;opt?:number};
function parseAncestors(raw:string|undefined|null):AncestorEntry[]{
 if(!raw||raw==='[]')return [];
 const parsed=JSON.parse(raw) as Array<string|AncestorEntry>;
 return parsed.map(entry=>typeof entry==='string'?{op:entry}:entry);
}

export function syncActionJobForStep(db:DatabaseSync,stepId:string){
 const hasQueue=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pipeline_work_queue'").get());
 if(!hasQueue)return;
 const row=db.prepare('SELECT kind,state,attempts,input FROM jobs WHERE id=?').get(stepId) as {kind?:string;state?:string;attempts?:number;input?:string}|undefined;
 if(!row||row.kind!=='actions.extract'||!row.input)return;
 const status=row.state==='waiting'?'pending':row.state==='succeeded'?'completed':row.state;
 db.prepare("UPDATE pipeline_work_queue SET revision=?,metadata_json=json_set(metadata_json,'$.attempts',?),updated_at=? WHERE id='aj:'||json_extract(?,'$.jobKey') AND kind='action_job'").run(status??'pending',Number(row.attempts??0),new Date().toISOString(),row.input);
}
export function publishStepOperationChanges(db:DatabaseSync,stepId:string){
 const row=db.prepare('SELECT operation_id,ancestors_json,active,kind,state,attempts,input FROM jobs WHERE id=?').get(stepId) as {operation_id?:string;ancestors_json?:string;active?:number;kind?:string;state?:string;attempts?:number;input?:string}|undefined;
 if(row?.kind==='actions.extract'&&row.input&&db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pipeline_work_queue'").get()){
  const status=row.state==='waiting'?'pending':row.state==='succeeded'?'completed':row.state;
  db.prepare("UPDATE pipeline_work_queue SET revision=?,metadata_json=json_set(metadata_json,'$.attempts',?),updated_at=? WHERE id='aj:'||json_extract(?,'$.jobKey') AND kind='action_job'").run(status??'pending',Number(row.attempts??0),new Date().toISOString(),row.input);
 }
 if(!row?.operation_id||!row.active)return;
 publishOperationChangeDb(db,row.operation_id);
 if(row.operation_id.startsWith('assistant-task:')||row.operation_id.startsWith('workflow:assistant:')||row.operation_id.startsWith('task:')){
  bumpProjectionRevision(db,IDEAS_STARTED_REVISION);
 }else if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assistant_cards'").get()&&db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_records'").get()&&db.prepare('SELECT 1 FROM assistant_cards c JOIN task_records t ON t.id=c.accepted_task_id WHERE c.accepted_task_id IS NOT NULL AND t.operation_id=? LIMIT 1').get(row.operation_id)){
  bumpProjectionRevision(db,IDEAS_STARTED_REVISION);
 }
 for(const anc of parseAncestors(row.ancestors_json))publishOperationChangeDb(db,anc.op);
}
export function currentOperationChangeCursor(store:Store):number{
 return changeLogFor(store.db).cursor();
}
export function readOperationChanges(store:Store,since:number):OperationChanges{
 return changeLogFor(store.db).changes(since);
}

/** Shared SQL projection over the single unified `jobs` table. */
export const OPERATION_MEMBERSHIP_CTE_SQL=`
  SELECT j.operation_id AS operation_id, j.rowid AS op_rowid, j.id AS step_id, j.created_at, j.updated_at, j.state, j.error, j.optional
  FROM jobs j WHERE j.active=1
  UNION ALL
  SELECT json_extract(a.value,'$.op') AS operation_id, j.rowid AS op_rowid, j.id AS step_id, j.created_at, j.updated_at, j.state, j.error, COALESCE(json_extract(a.value,'$.opt'), j.optional) AS optional
  FROM jobs j, json_each(j.ancestors_json) a WHERE j.active=1 AND j.ancestors_json!='[]'`;

export const OPERATION_PROGRESS_SELECT_SQL=`
  m.operation_id AS id,
  MIN(m.op_rowid) AS op_rowid,
  MIN(m.created_at) AS created_at,
  MAX(m.updated_at) AS updated_at,
  COUNT(*) AS total,
  SUM(CASE WHEN m.optional=1 AND m.state='blocked' AND m.error IN ('summary_disabled','archive_only','appledouble_metadata') THEN 1 ELSE 0 END) AS not_scheduled,
  SUM(CASE WHEN m.state='waiting' THEN 1 ELSE 0 END) AS waiting,
  SUM(CASE WHEN m.state='running' THEN 1 ELSE 0 END) AS running,
  SUM(CASE WHEN m.state='blocked' AND m.optional=0 THEN 1 ELSE 0 END) AS blocked,
  SUM(CASE WHEN m.state='succeeded' THEN 1 ELSE 0 END) AS succeeded,
  SUM(CASE WHEN m.state='failed' AND m.optional=0 THEN 1 ELSE 0 END) AS failed,
  SUM(CASE WHEN m.state='cancelled' AND m.optional=0 THEN 1 ELSE 0 END) AS cancelled,
  SUM(CASE WHEN m.state='superseded' AND m.optional=0 THEN 1 ELSE 0 END) AS superseded`;

export const OPERATION_STATE_CASE_SQL=`CASE
  WHEN total=not_scheduled THEN 'skipped'
  WHEN running>0 THEN 'running'
  WHEN waiting>0 THEN 'waiting'
  WHEN failed>0 THEN 'failed'
  WHEN blocked>0 THEN 'blocked'
  WHEN superseded>0 THEN 'superseded'
  WHEN cancelled>0 THEN 'cancelled'
  ELSE 'succeeded' END`;

export function readOperationProgress(store:Store,id:string):OperationProgressRow|undefined{
 const row=store.db.prepare(`WITH m AS (
   SELECT j.operation_id AS operation_id, j.rowid AS op_rowid, j.id AS step_id, j.created_at, j.updated_at, j.state, j.error, j.optional
   FROM jobs j WHERE j.active=1 AND j.operation_id=?
   UNION ALL
   SELECT json_extract(a.value,'$.op') AS operation_id, j.rowid AS op_rowid, j.id AS step_id, j.created_at, j.updated_at, j.state, j.error, COALESCE(json_extract(a.value,'$.opt'), j.optional) AS optional
   FROM jobs j, json_each(j.ancestors_json) a WHERE j.active=1 AND j.ancestors_json!='[]' AND instr(j.ancestors_json,?)>0 AND json_extract(a.value,'$.op')=?
  ), grouped AS (
   SELECT ${OPERATION_PROGRESS_SELECT_SQL} FROM m GROUP BY m.operation_id
  ) SELECT *,${OPERATION_STATE_CASE_SQL} AS state,substr(id,1,instr(id,':')-1) AS kind FROM grouped`).get(id,id,id) as OperationProgressRow|undefined;
 return row&&Number(row.total)>0?row:undefined;
}

function operationProjectionSchema(db:DatabaseSync){
 // Retired epoch-7 projection tables can still own triggers. Remove empty
 // remnants under the schema install transaction, preserving populated tables.
 const retired=['operation_progress','operation_generations','operation_changes','execution_sequence','execution_fairness','run_execution_owners'];
 const existing=db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name IN (${retired.map(()=>'?').join(',')})`).all(...retired);
 for(const name of retired){
  if(existing.some(row=>row.name===name)&&!db.prepare(`SELECT 1 FROM ${name} LIMIT 1`).get())db.exec(`DROP TABLE ${name}`);
 }
 changeLogFor(db);
}

export function linkOperation(store:Store,operationId:string,stepId:string,membership:OperationMembership={}){
 const db=store.db,slot=membership.generation?.slot??'',version=membership.generation?.version??'',optional=Number(membership.optional??false);
 const changedOps=new Set<string>();
 const ancestors=ancestorIds(db,operationId);
 if(membership.generation){
  const switched=db.prepare('UPDATE jobs SET active=(generation=?) WHERE operation_id=? AND slot=? AND active!=(generation=?) RETURNING id').all(version,operationId,slot,version);
  if(switched.length){
   changedOps.add(operationId);
   for(const anc of ancestors)changedOps.add(anc);
  }
 }
 const existing=db.prepare('SELECT operation_id,ancestors_json FROM jobs WHERE id=?').get(stepId) as {operation_id?:string;ancestors_json?:string}|undefined;
 if(!existing)return;
 const currentEntries=new Map<string,AncestorEntry>();
 for(const entry of parseAncestors(existing.ancestors_json))currentEntries.set(entry.op,entry);
 if(existing.operation_id===operationId){
  for(const anc of ancestors)if(!currentEntries.has(anc))currentEntries.set(anc,{op:anc});
  const changed=db.prepare('UPDATE jobs SET slot=?,generation=?,optional=?,active=1,ancestors_json=? WHERE id=?').run(slot,version,optional,JSON.stringify([...currentEntries.values()]),stepId).changes;
  if(changed){
   changedOps.add(operationId);
   for(const anc of currentEntries.keys())changedOps.add(anc);
  }
 }else{
  const prev=currentEntries.get(operationId);
  if(!prev||prev.opt!==optional){
   currentEntries.set(operationId,{op:operationId,opt:optional});
   changedOps.add(operationId);
  }
  for(const anc of ancestors){
   if(!currentEntries.has(anc)){currentEntries.set(anc,{op:anc,opt:optional});changedOps.add(anc);}
  }
  if(changedOps.size)db.prepare('UPDATE jobs SET ancestors_json=? WHERE id=?').run(JSON.stringify([...currentEntries.values()]),stepId);
 }
 for(const opId of changedOps)publishOperationChangeDb(db,opId);
}

export function updateStepMembershipOptional(store:Store,operationId:string,stepId:string,optional:boolean){
 const db=store.db,flag=Number(optional);
 const changed=db.prepare('UPDATE jobs SET optional=? WHERE id=? AND active=1 AND optional!=?').run(flag,stepId,flag).changes;
 if(!changed)return;
 publishOperationChangeDb(db,operationId);
 const row=db.prepare('SELECT ancestors_json FROM jobs WHERE id=?').get(stepId) as {ancestors_json?:string}|undefined;
 for(const anc of parseAncestors(row?.ancestors_json))publishOperationChangeDb(db,anc.op);
}

export function linkOperationParent(store:Store,parentId:string,childId:string){
 const db=store.db;if(parentId===childId)throw Error('An operation cannot contain itself');
 if(isDescendant(db,parentId,childId))throw Error('Operation ancestry cycle');
 const map=parentsMapFor(db);
 let parents=map.get(childId);
 if(!parents){parents=new Set();map.set(childId,parents);}
 if(parents.has(parentId))return;
 parents.add(parentId);
 const addedAncestors=[parentId,...ancestorIds(db,parentId)];
 const rows=db.prepare("SELECT id,ancestors_json FROM jobs WHERE operation_id=? UNION SELECT id,ancestors_json FROM jobs WHERE ancestors_json!='[]' AND instr(ancestors_json,?)>0 AND EXISTS(SELECT 1 FROM json_each(ancestors_json) a WHERE json_extract(a.value,'$.op')=?)").all(childId,childId,childId) as {id:string;ancestors_json:string}[];
 const changedOps=new Set<string>();
 for(const row of rows){
  const current=new Map<string,AncestorEntry>();
  for(const entry of parseAncestors(row.ancestors_json))current.set(entry.op,entry);
  let updated=false;
  for(const anc of addedAncestors)if(!current.has(anc)){current.set(anc,{op:anc});updated=true;changedOps.add(anc);}
  if(updated)db.prepare('UPDATE jobs SET ancestors_json=? WHERE id=?').run(JSON.stringify([...current.values()]),row.id);
 }
 for(const opId of changedOps)publishOperationChangeDb(db,opId);
}

export function hasOperationParent(store:Store,parentId:string,childId:string):boolean{
 if(parentsMapFor(store.db).get(childId)?.has(parentId))return true;
 return Boolean(store.db.prepare("SELECT 1 FROM jobs WHERE operation_id=? AND ancestors_json!='[]' AND EXISTS(SELECT 1 FROM json_each(ancestors_json) a WHERE json_extract(a.value,'$.op')=?) LIMIT 1").get(childId,parentId));
}

export function removeOperationMembership(store:Store,operationId:string):number{
 const db=store.db,map=parentsMapFor(db);
 for(const parents of map.values())parents.delete(operationId);
 let removed=Number(db.prepare('UPDATE jobs SET active=0 WHERE operation_id=? AND active=1').run(operationId).changes);
 const children=db.prepare("SELECT id,ancestors_json FROM jobs WHERE ancestors_json!='[]' AND instr(ancestors_json,?)>0 AND EXISTS(SELECT 1 FROM json_each(ancestors_json) a WHERE json_extract(a.value,'$.op')=?)").all(operationId,operationId) as {id:string;ancestors_json:string}[];
 for(const row of children){
  const next=parseAncestors(row.ancestors_json).filter(entry=>entry.op!==operationId);
  db.prepare('UPDATE jobs SET ancestors_json=? WHERE id=?').run(JSON.stringify(next),row.id);
  removed++;
 }
 if(removed)publishOperationChangeDb(db,operationId);
 return removed;
}
