import type {OperationState} from '@mote/shared';
import type {PgDatabase,PgTransaction} from './pg-database.js';
import {bumpProjectionRevision,IDEAS_STARTED_REVISION} from './projection-revisions.js';
import {publishOperations} from './operation-journal.js';
import {lockEvidence} from './pg-evidence.js';
export {currentOperationChangeCursor,readOperationChanges} from './operation-journal.js';

type Store={db:PgDatabase};
export type OperationMembership={generation?:{slot:string;version:string};optional?:boolean};
export type OperationProgressRow={
 id:string;created_at:number;updated_at:number;total:number;not_scheduled:number;
 waiting:number;running:number;blocked:number;succeeded:number;failed:number;cancelled:number;superseded:number;
 state:OperationState;kind:string;
};


export function publishOperationChangeDb(db:PgDatabase,id:string){return publishOperations(db,[id]);}
export function publishOperationChange({db}:Store,id:string){return publishOperationChangeDb(db,id);}
export function publishQueryChange({db}:Store,id:string){return publishOperations(db,['query:'+id],true);}

type AncestorEntry={op:string;opt?:number};
async function ancestors(tx:PgTransaction,id:string){
  const rows=await tx.all<{id:string}>(`WITH RECURSIVE parents(id) AS (
    SELECT parent_id FROM operation_parents WHERE child_id=$1 UNION
    SELECT p.parent_id FROM operation_parents p JOIN parents a ON a.id=p.child_id
  ) SELECT id FROM parents ORDER BY id`,[id]);
  return rows.map(r=>r.id);
}

export const actionJobRevisionSql="CASE j.state WHEN 'waiting' THEN 'pending' WHEN 'succeeded' THEN 'completed' ELSE j.state END";
export async function syncActionJobForStep(db:PgDatabase,stepId:string){
  await db.run(`UPDATE pipeline_work_queue q SET revision=${actionJobRevisionSql},metadata_json=q.metadata_json||jsonb_build_object('attempts',j.attempts),
    updated_at=now() FROM jobs j WHERE j.id=$1 AND j.kind='actions.extract' AND q.kind='action_job'
    AND q.id='aj:'||(j.input->>'jobKey')`,[stepId]);
}
type StepMembership={id:string;operation_id:string;active:boolean;kind:string;ancestors_json:AncestorEntry[]};
// Only UPDATE ... RETURNING callers with an uninterrupted row lock may
// supply membership. Standalone callers always acquire their own lock.
export async function publishStepOperationChanges(db:PgDatabase,stepId:string,locked?:StepMembership):Promise<void>{
    if(!db.inTransaction)return db.transaction(()=>publishStepOperationChanges(db,stepId));
    const row=locked?.id===stepId?locked:await db.get<StepMembership>(
      'SELECT id,operation_id,active,kind,ancestors_json FROM jobs WHERE id=$1 FOR SHARE',[stepId]);
    if(row?.kind==='actions.extract')await syncActionJobForStep(db,stepId);
    if(!row?.active)return;
    await publishOperations(db,[row.operation_id,...row.ancestors_json.map(a=>a.op)]);
    if(/^(assistant-task:|workflow:assistant:|task:)/.test(row.operation_id)||await db.get(`
      SELECT 1 FROM assistant_cards c JOIN task_records t ON t.id=c.accepted_task_id WHERE t.operation_id=$1 LIMIT 1`,[row.operation_id]))
      await bumpProjectionRevision(db,IDEAS_STARTED_REVISION);
}

export const OPERATION_MEMBERSHIP_CTE_SQL=`
  SELECT j.operation_id,j.queue_seq AS op_rowid,j.id AS step_id,j.created_at,j.updated_at,j.state,j.error,j.optional
  FROM jobs j WHERE j.active
  UNION ALL
  SELECT a->>'op',j.queue_seq,j.id,j.created_at,j.updated_at,j.state,j.error,coalesce((a->>'opt')::boolean,j.optional)
  FROM jobs j CROSS JOIN LATERAL jsonb_array_elements(j.ancestors_json) a WHERE j.active`;

export const OPERATION_PROGRESS_SELECT_SQL=`
  m.operation_id AS id,
  MIN(m.op_rowid) AS op_rowid,
  MIN(m.created_at) AS created_at,
  MAX(m.updated_at) AS updated_at,
  COUNT(*) AS total,
  SUM(CASE WHEN m.optional AND m.state='blocked' AND m.error IN ('summary_disabled','archive_only','appledouble_metadata') THEN 1 ELSE 0 END) AS not_scheduled,
  SUM(CASE WHEN m.state='waiting' THEN 1 ELSE 0 END) AS waiting,
  SUM(CASE WHEN m.state='running' THEN 1 ELSE 0 END) AS running,
  SUM(CASE WHEN m.state='blocked' AND NOT m.optional THEN 1 ELSE 0 END) AS blocked,
  SUM(CASE WHEN m.state='succeeded' THEN 1 ELSE 0 END) AS succeeded,
  SUM(CASE WHEN m.state='failed' AND NOT m.optional THEN 1 ELSE 0 END) AS failed,
  SUM(CASE WHEN m.state='cancelled' AND NOT m.optional THEN 1 ELSE 0 END) AS cancelled,
  SUM(CASE WHEN m.state='superseded' AND NOT m.optional THEN 1 ELSE 0 END) AS superseded`;

export const OPERATION_STATE_CASE_SQL=`CASE
  WHEN total=not_scheduled THEN 'skipped'
  WHEN running>0 THEN 'running'
  WHEN waiting>0 THEN 'waiting'
  WHEN failed>0 THEN 'failed'
  WHEN blocked>0 THEN 'blocked'
  WHEN superseded>0 THEN 'superseded'
  WHEN cancelled>0 THEN 'cancelled'
  ELSE 'succeeded' END`;

export function readOperationProgress({db}:Store,id:string){
  return db.get<OperationProgressRow>(`WITH m AS (${OPERATION_MEMBERSHIP_CTE_SQL}), grouped AS (
    SELECT ${OPERATION_PROGRESS_SELECT_SQL} FROM m WHERE m.operation_id=$1 GROUP BY m.operation_id
  ) SELECT *,${OPERATION_STATE_CASE_SQL} AS state,split_part(id,':',1) AS kind FROM grouped`,[id]);
}

export function linkOperation({db}:Store,operationId:string,stepId:string,membership:OperationMembership={},project?:()=>Promise<void>){
  return db.transaction(async tx=>{
    await lockEvidence(tx,['operation-tree']);
    const row=await tx.get<{operation_id:string;ancestors_json:AncestorEntry[]}>(
      'SELECT operation_id,ancestors_json FROM jobs WHERE id=$1 FOR UPDATE',[stepId]);
    if(!row)return;
    const {slot='',version=''}=membership.generation??{},optional=membership.optional??false;
    const entries=new Map(row.ancestors_json.map(a=>[a.op,a]));
    const own=row.operation_id===operationId;
    if(!own)entries.set(operationId,{op:operationId,opt:Number(optional)});
    for(const op of await ancestors(tx,operationId))if(!entries.has(op))entries.set(op,own?{op}:{op,opt:Number(optional)});
    if(membership.generation)await tx.run(`UPDATE jobs SET active=(generation=$3) WHERE operation_id=$1
      AND slot=$2 AND active IS DISTINCT FROM (generation=$3)`,[operationId,slot,version]);
    const json=JSON.stringify([...entries.values()]);
    if(own)await tx.run('UPDATE jobs SET slot=$2,generation=$3,optional=$4,active=true,ancestors_json=$5 WHERE id=$1',
      [stepId,slot,version,optional,json]);
    else await tx.run('UPDATE jobs SET ancestors_json=$2 WHERE id=$1',[stepId,json]);
    // Project the new membership before taking the journal sequence lock.
    // File commits lock the evidence sequence first and cannot be replayed.
    await project?.();
    await publishOperations(db,[operationId,...entries.keys()]);
  });
}
export function updateStepMembershipOptional({db}:Store,operationId:string,stepId:string,optional:boolean){
  return db.transaction(async tx=>{
    const row=await tx.get<{ancestors_json:AncestorEntry[]}>(`UPDATE jobs SET optional=$2 WHERE id=$1 AND active
      AND optional IS DISTINCT FROM $2 AND operation_id=$3 RETURNING ancestors_json`,[stepId,optional,operationId]);
    if(row)await publishOperations(db,[operationId,...row.ancestors_json.map(a=>a.op)]);
  });
}
export function linkOperationParent({db}:Store,parentId:string,childId:string){
  return db.transaction(async tx=>{
    await lockEvidence(tx,['operation-tree']);
    if(parentId===childId)throw Error('An operation cannot contain itself');
    const above=await ancestors(tx,parentId);
    if(above.includes(childId))throw Error('Operation ancestry cycle');
    if(!(await tx.run('INSERT INTO operation_parents(child_id,parent_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[childId,parentId])).changes)return;
    const rows=await tx.all<{id:string;ancestors_json:AncestorEntry[]}>(`SELECT id,ancestors_json FROM jobs
      WHERE operation_id=$1 OR ancestors_json @> jsonb_build_array(jsonb_build_object('op',$1::text)) ORDER BY id FOR UPDATE`,[childId]);
    const changed=new Set<string>();
    for(const r of rows){
      const entries=new Map(r.ancestors_json.map(a=>[a.op,a]));
      for(const op of [parentId,...above])if(!entries.has(op)){entries.set(op,{op});changed.add(op);}
      await tx.run('UPDATE jobs SET ancestors_json=$2 WHERE id=$1',[r.id,JSON.stringify([...entries.values()])]);
    }
    await publishOperations(db,[...changed]);
  });
}
export async function hasOperationParent({db}:Store,parentId:string,childId:string){
  return !!await db.get(`SELECT FROM operation_parents WHERE child_id=$1 AND parent_id=$2
    UNION ALL SELECT FROM jobs WHERE operation_id=$1 AND ancestors_json @> jsonb_build_array(jsonb_build_object('op',$2::text)) LIMIT 1`,[childId,parentId]);
}
export function removeOperationMembership({db}:Store,operationId:string){
  return db.transaction(async tx=>{
    await lockEvidence(tx,['operation-tree']);
    await tx.run('DELETE FROM operation_parents WHERE child_id=$1 OR parent_id=$1',[operationId]);
    const removed=await tx.run('UPDATE jobs SET active=false WHERE operation_id=$1 AND active',[operationId]);
    const children=await tx.run(`UPDATE jobs SET ancestors_json=coalesce((SELECT jsonb_agg(a) FROM
      jsonb_array_elements(ancestors_json) a WHERE a->>'op'<>$1),'[]'::jsonb)
      WHERE ancestors_json @> jsonb_build_array(jsonb_build_object('op',$1::text))`,[operationId]);
    const count=removed.changes+children.changes;
    if(count)await publishOperations(db,[operationId]);
    return count;
  });
}
