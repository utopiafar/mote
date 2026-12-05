import type {OperationChanges,OperationState} from '@mote/shared';
import type {EvidenceStore as Store} from './evidence-store.js';
import type {DatabaseSync} from 'node:sqlite';
import type {SchemaInstallation} from './schema-installation.js';
import {databaseSavepoints,observeDatabaseTransactions} from './sqlite-database.js';
import {MEMORY_CHANGE_TABLE,ensureMemoryOperationChangeHook,isMemoryOperationChangeHookInstalled} from './memory-storage-schema.js';

export const operationProjectionSchemaInstallation={
 owner:'operation-projection',requires:['execution'],
 install:operationProjectionSchema,
} as const satisfies SchemaInstallation;

export type OperationMembership={generation?:{slot:string;version:string};optional?:boolean};
export type OperationProgressRow={
 id:string;created_at:number;updated_at:number;total:number;not_scheduled:number;
 waiting:number;running:number;blocked:number;succeeded:number;failed:number;cancelled:number;stale:number;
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
function changeLogFor(db:DatabaseSync):OperationChangeLog{
 let log=changeLogs.get(db);
 if(!log){log=new OperationChangeLog(db);changeLogs.set(db,log);}
 return log;
}

export function publishOperationChangeDb(db:DatabaseSync,operationId:string){
 changeLogFor(db).publish(db,operationId);
}
export function publishOperationChange(store:Store,operationId:string){
 if(store.db.isOpen)publishOperationChangeDb(store.db,operationId);
}
export function publishStepOperationChanges(db:DatabaseSync,stepId:string){
 for(const row of db.prepare('SELECT DISTINCT operation_id FROM execution_operation_steps WHERE step_id=? AND active=1').all(stepId)){
  publishOperationChangeDb(db,String(row.operation_id));
 }
}
export function currentOperationChangeCursor(store:Store):number{
 return changeLogFor(store.db).cursor();
}
export function readOperationChanges(store:Store,since:number):OperationChanges{
 return changeLogFor(store.db).changes(since);
}

export const OPERATION_PROGRESS_SELECT_SQL=`
  o.operation_id AS id,
  MIN(o.rowid) AS op_rowid,
  MIN(e.created_at) AS created_at,
  MAX(e.updated_at) AS updated_at,
  COUNT(*) AS total,
  SUM(CASE WHEN o.optional=1 AND e.state='blocked' AND e.error IN ('summary_disabled','archive_only','appledouble_metadata') THEN 1 ELSE 0 END) AS not_scheduled,
  SUM(CASE WHEN e.state='waiting' THEN 1 ELSE 0 END) AS waiting,
  SUM(CASE WHEN e.state='running' THEN 1 ELSE 0 END) AS running,
  SUM(CASE WHEN e.state='blocked' AND o.optional=0 THEN 1 ELSE 0 END) AS blocked,
  SUM(CASE WHEN e.state='succeeded' THEN 1 ELSE 0 END) AS succeeded,
  SUM(CASE WHEN e.state='failed' AND o.optional=0 THEN 1 ELSE 0 END) AS failed,
  SUM(CASE WHEN e.state='cancelled' AND o.optional=0 THEN 1 ELSE 0 END) AS cancelled,
  SUM(CASE WHEN e.state='stale' AND o.optional=0 THEN 1 ELSE 0 END) AS stale`;

export const OPERATION_STATE_CASE_SQL=`CASE
  WHEN total=not_scheduled THEN 'skipped'
  WHEN running>0 THEN 'running'
  WHEN waiting>0 THEN 'waiting'
  WHEN failed>0 THEN 'failed'
  WHEN blocked>0 THEN 'blocked'
  WHEN stale>0 THEN 'stale'
  WHEN cancelled>0 THEN 'cancelled'
  ELSE 'succeeded' END`;

export function readOperationProgress(store:Store,id:string):OperationProgressRow|undefined{
 const row=store.db.prepare(`WITH grouped AS (
  SELECT ${OPERATION_PROGRESS_SELECT_SQL}
  FROM execution_operation_steps o
  JOIN execution_steps e ON e.id=o.step_id
  WHERE o.operation_id=? AND o.active=1
  GROUP BY o.operation_id
 ) SELECT *,${OPERATION_STATE_CASE_SQL} AS state,substr(id,1,instr(id,':')-1) AS kind FROM grouped`).get(id) as OperationProgressRow|undefined;
 return row&&Number(row.total)>0?row:undefined;
}

const RETIRED_TRIGGERS=[
 'operation_changes_bounded','operation_link_added','operation_link_changed','operation_link_removed',
 'operation_step_changed','operation_step_removed','operation_changed','operation_created',
 'operation_memory_changed','operation_memory_removed','operation_child_added','operation_child_changed','operation_child_removed',
] as const;

/** Minimal operation hierarchy & index schema. Progress is computed directly
 * from execution_operation_steps + execution_steps without trigger-maintained shadow tables. */
function operationProjectionSchema(db:DatabaseSync){
 for(const trigger of RETIRED_TRIGGERS)db.exec(`DROP TRIGGER IF EXISTS ${trigger}`);
 db.exec(`DROP TABLE IF EXISTS operation_progress;
  DROP TABLE IF EXISTS operation_generations;
  DROP TABLE IF EXISTS operation_changes;`);
 if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='storage_ledger_meters'").get()){
  db.exec("DELETE FROM storage_ledger_meters WHERE name IN ('operation_progress','operation_changes')");
 }
 db.exec(`CREATE INDEX IF NOT EXISTS operation_membership_generation ON execution_operation_steps(operation_id,slot,generation,active);
  CREATE TABLE IF NOT EXISTS operation_parents(parent_id TEXT NOT NULL,child_id TEXT NOT NULL,PRIMARY KEY(parent_id,child_id));
  CREATE INDEX IF NOT EXISTS operation_parent_children ON operation_parents(child_id,parent_id);`);
 changeLogFor(db);
}

function ancestorsWithSlots(db:DatabaseSync,operationId:string,slot:string):Array<{id:string;slot:string}>{
 return db.prepare(`WITH RECURSIVE anc(id,slot_path) AS (
  SELECT parent_id,? FROM operation_parents WHERE child_id=?
  UNION ALL
  SELECT p.parent_id,anc.id||':'||anc.slot_path FROM operation_parents p JOIN anc ON p.child_id=anc.id
 ) SELECT id,slot_path AS slot FROM anc`).all(`${operationId}:${slot}`,operationId).map(row=>({id:String(row.id),slot:String(row.slot)}));
}

function ancestorIds(db:DatabaseSync,operationId:string):string[]{
 return db.prepare(`WITH RECURSIVE anc(id) AS (
  SELECT parent_id FROM operation_parents WHERE child_id=?
  UNION
  SELECT p.parent_id FROM operation_parents p JOIN anc ON p.child_id=anc.id
 ) SELECT id FROM anc`).all(operationId).map(row=>String(row.id));
}

export function linkOperation(store:Store,operationId:string,stepId:string,membership:OperationMembership={}){
 const db=store.db,slot=membership.generation?.slot??'',version=membership.generation?.version??'',optional=Number(membership.optional??false);
 const changedOps=new Set<string>();
 if(membership.generation){
  const switched=db.prepare('UPDATE execution_operation_steps SET active=(generation=?) WHERE operation_id=? AND slot=? AND active!=(generation=?) RETURNING step_id,active,optional,generation').all(version,operationId,slot,version);
  if(switched.length){
   changedOps.add(operationId);
   const parents=ancestorIds(db,operationId);
   if(parents.length){
    const propagate=db.prepare('UPDATE execution_operation_steps SET active=?,optional=?,generation=? WHERE operation_id=? AND step_id=?');
    for(const row of switched){
     for(const parentId of parents){
      if(propagate.run(Number(row.active),Number(row.optional),String(row.generation),parentId,String(row.step_id)).changes)changedOps.add(parentId);
     }
    }
   }
  }
 }
 const existed=Boolean(db.prepare('SELECT 1 FROM execution_operation_steps WHERE operation_id=? AND step_id=?').get(operationId,stepId));
 const result=db.prepare('INSERT INTO execution_operation_steps(operation_id,step_id,slot,generation,optional,active) VALUES(?,?,?,?,?,1) ON CONFLICT(operation_id,step_id) DO UPDATE SET slot=excluded.slot,generation=excluded.generation,optional=excluded.optional,active=1 WHERE slot!=excluded.slot OR generation!=excluded.generation OR optional!=excluded.optional OR active!=1').run(operationId,stepId,slot,version,optional);
 if(result.changes){
  changedOps.add(operationId);
  if(!existed){
   const parents=ancestorsWithSlots(db,operationId,slot);
   if(parents.length){
    const insertParent=db.prepare('INSERT OR IGNORE INTO execution_operation_steps(operation_id,step_id,slot,generation,active,optional) VALUES(?,?,?,?,1,?)');
    for(const parent of parents){
     if(insertParent.run(parent.id,stepId,parent.slot,version,optional).changes)changedOps.add(parent.id);
    }
   }
  }else{
   const parents=ancestorIds(db,operationId);
   if(parents.length){
    const updateParent=db.prepare('UPDATE execution_operation_steps SET active=1,optional=?,generation=? WHERE operation_id=? AND step_id=?');
    for(const parentId of parents){
     if(updateParent.run(optional,version,parentId,stepId).changes)changedOps.add(parentId);
    }
   }
  }
 }
 for(const opId of changedOps)publishOperationChangeDb(db,opId);
}

export function updateStepMembershipOptional(store:Store,operationId:string,stepId:string,optional:boolean){
 const db=store.db,flag=Number(optional);
 const changed=db.prepare('UPDATE execution_operation_steps SET optional=? WHERE operation_id=? AND step_id=? AND active=1 AND optional!=?').run(flag,operationId,stepId,flag).changes;
 if(!changed)return;
 publishOperationChangeDb(db,operationId);
 const parents=ancestorIds(db,operationId);
 if(parents.length){
  const updateParent=db.prepare('UPDATE execution_operation_steps SET optional=? WHERE operation_id=? AND step_id=? AND optional!=?');
  for(const parentId of parents){
   if(updateParent.run(flag,parentId,stepId,flag).changes)publishOperationChangeDb(db,parentId);
  }
 }
}

/** Durable parent attribution copies membership, never execution state. Later
 * child admission and generation changes propagate through linkOperation(). */
export function linkOperationParent(store:Store,parentId:string,childId:string){
 const db=store.db;if(parentId===childId)throw Error('An operation cannot contain itself');
 if(db.prepare('WITH RECURSIVE descendants(id) AS (SELECT child_id FROM operation_parents WHERE parent_id=? UNION SELECT p.child_id FROM operation_parents p JOIN descendants d ON p.parent_id=d.id) SELECT 1 FROM descendants WHERE id=? LIMIT 1').get(childId,parentId))throw Error('Operation ancestry cycle');
 if(db.prepare('SELECT 1 FROM operation_parents WHERE parent_id=? AND child_id=?').get(parentId,childId))return;
 const own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');
 try{
  db.prepare('INSERT INTO operation_parents VALUES(?,?)').run(parentId,childId);
  const childRows=db.prepare('SELECT step_id,slot,generation,active,optional FROM execution_operation_steps WHERE operation_id=?').all(childId);
  const changedOps=new Set<string>();
  if(childRows.length){
   const targets=[{id:parentId,prefix:''},...ancestorsWithSlots(db,parentId,'').map(a=>({id:a.id,prefix:a.slot}))];
   const insert=db.prepare('INSERT OR IGNORE INTO execution_operation_steps(operation_id,step_id,slot,generation,active,optional) VALUES(?,?,?,?,?,?)');
   for(const row of childRows){
    const childSlot=`${childId}:${String(row.slot)}`;
    for(const target of targets){
     const slot=target.prefix?`${target.prefix}${childSlot}`:childSlot;
     if(insert.run(target.id,String(row.step_id),slot,String(row.generation),Number(row.active),Number(row.optional)).changes){
      changedOps.add(target.id);
     }
    }
   }
  }
  for(const opId of changedOps)publishOperationChangeDb(db,opId);
  if(own)db.exec('COMMIT');
 }catch(error){if(own){if(db.isTransaction){db.exec('ROLLBACK');}}throw error;}
}
