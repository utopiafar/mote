import type {EvidenceDependencies} from '@mote/shared';
import type {PgDatabase} from './pg-database.js';
import type {EvidenceStore as Store} from './evidence-store.js';
import {StoreError} from './store-error.js';
import {ACTIONS_REVISION,bumpProjectionRevision} from './projection-revisions.js';
import {resolveDependencies} from './conversation-lineage.js';
import {asyncEvery} from './async-collections.js';
import {EVIDENCE_LINK_OWNER,EVIDENCE_LINK_ROLE,EVIDENCE_LINK_TARGET,deleteEvidenceLinksByOwner,addEvidenceLinks} from './evidence-links.js';
import {retireOwnerQuestionsForAssistantTaskOperations} from './owner-questions-schema.js';

/** SQL fragment for retiring `task_records` matching `selection`.
 * Keep the request receipt and dependency identities; erase both private bodies.
 * A stale task cannot be resumed by a late worker or an idempotent retry. */
export function retireTaskRecordsSql(selection:string){
  return `UPDATE task_records SET state='stale',revision=revision+1,input_json=NULL,result_json=NULL,
    updated_at=now() WHERE (state!='stale' OR input_json IS NOT NULL OR result_json IS NOT NULL) AND id IN (${selection});`;
}

/** Non-destructive updates retire only active/uncompleted tasks (and child batch
 * records whose parent task has not succeeded yet) while preserving completed
 * historical task results as snapshots. */
export function retireActiveTaskRecordsSql(selection:string){
  return `UPDATE task_records SET state='stale',revision=revision+1,input_json=NULL,result_json=NULL,
    updated_at=now() WHERE state NOT IN ('stale','cancelled')
    AND NOT (state='succeeded' AND (kind NOT IN ('batch','batch.item') OR NOT EXISTS(
      SELECT 1 FROM task_records p WHERE p.operation_id=task_records.operation_id
        AND p.kind NOT IN ('batch','batch.item') AND p.state!='succeeded'
    ))) AND id IN (${selection});`;
}

export interface RetiredTaskRow {
  readonly id:string;
  readonly kind:string;
  readonly operation_id:string;
  readonly state:string;
}

async function retireActionProposalsForTasks(db:PgDatabase,ids:readonly string[]){
  const retired=await db.run(`UPDATE action_proposals SET json=((CASE WHEN json->>'status' IN ('proposed','approved','dismissed','stale') THEN json-'message' ELSE json END)||jsonb_build_object('evidence','[]'::jsonb,'uncertainty','','version',(json->>'version')::bigint+1))
    ||CASE WHEN json->>'status' IN ('proposed','approved','dismissed','stale') THEN
       jsonb_build_object('status','stale','event','{"title":"来源已删除的日程建议","start":null,"end":null,"timeZone":null,"allDay":false,"location":"","description":""}'::jsonb)
       ELSE '{}'::jsonb END
    WHERE id IN (SELECT content_text FROM assistant_control_state WHERE kind='assistant_action_link' AND item_id=ANY($1) AND metadata_json->>'kind'!='todo.create')`,[ids]);
  if(retired.changes)await bumpProjectionRevision(db,ACTIONS_REVISION);
}

/** Explicit application-layer handler invoked whenever `task_records` rows transition
 * to `stale` or `cancelled`. Replaces triggers in `assistant-card-storage`,
 * `assistant-actions`, `assistant-task-questions`, and `chat-storage-schema`. */
export async function onTaskRecordsRetired(db:PgDatabase,rows:readonly RetiredTaskRow[]):Promise<void>{
  if(!rows.length)return;
  const seen=new Set<string>();
  let queue:RetiredTaskRow[]=[...rows];
  while(queue.length){
    const batch:RetiredTaskRow[]=[];
    for(const row of queue){
      const key=`${row.id}:${row.state}`;
      if(seen.has(key))continue;
      seen.add(key);
      batch.push(row);
    }
    queue=[];
    if(!batch.length)break;
    const allIds=[...new Set(batch.map(r=>r.id))];
    const staleIds=[...new Set(batch.filter(r=>r.state==='stale').map(r=>r.id))];
    const assistantTaskOps=[...new Set(batch.filter(r=>r.kind==='assistant.task').map(r=>r.operation_id))];
    const staleAssistantTaskOps=[...new Set(batch.filter(r=>r.kind==='assistant.task'&&r.state==='stale').map(r=>r.operation_id))];

    if(staleIds.length){
      await db.run(`UPDATE assistant_cards SET accepted_task_id=NULL,revision=revision+1,updated_at=now() WHERE accepted_task_id=ANY($1)`,[staleIds]);
      await db.run(`UPDATE assistant_control_state SET metadata_json=metadata_json||'{"snapshot_json":null}'::jsonb WHERE kind='assistant_task_scope' AND id IN (SELECT 'ats:'||id FROM unnest($1::text[]) id)`,[staleIds]);
    }
    await retireActionProposalsForTasks(db,allIds);
    if(assistantTaskOps.length)await retireOwnerQuestionsForAssistantTaskOperations(db,assistantTaskOps);
    if(staleAssistantTaskOps.length){
      const children=await db.all<RetiredTaskRow>(`UPDATE task_records SET state='stale',revision=revision+1,input_json=NULL,result_json=NULL,
          updated_at=now() WHERE state!='stale' AND kind IN ('batch','batch.item') AND operation_id=ANY($1)
          RETURNING id,kind,operation_id,state`,[staleAssistantTaskOps]);
      if(children.length)queue.push(...children);
    }
  }
}

export function retireTaskRecords(db:PgDatabase,selectionSql:string,params:readonly unknown[]=[],options:{activeOnly?:boolean}={}){
  return db.transaction(async tx=>{
    const base=options.activeOnly?retireActiveTaskRecordsSql(selectionSql):retireTaskRecordsSql(selectionSql);
    const sql=base.replace(/;\s*$/,' RETURNING id,kind,operation_id,state');
    const retired=await tx.all<RetiredTaskRow>(sql,params);
    if(retired.length)await onTaskRecordsRetired(db,retired);
    return retired;
  });
}

export async function retireTaskRecordsByIds(db:PgDatabase,ids:readonly string[],options:{activeOnly?:boolean;kind?:string}={}){
  if(!ids.length)return [];
  return retireTaskRecords(db,'SELECT id FROM task_records WHERE id=ANY($1) AND ($2::text IS NULL OR kind=$2)',[ids,options.kind],options);
}

export async function reconcileRetiredTaskRecords(db:PgDatabase,ids:readonly string[]){
  if(!ids.length)return;
  const rows=await db.all<RetiredTaskRow>("SELECT id,kind,operation_id,state FROM task_records WHERE state IN ('stale','cancelled') AND id=ANY($1)",[ids]);
  if(rows.length)await onTaskRecordsRetired(db,rows);
}

export async function onTaskRecordsDeleted(db:PgDatabase,taskIds:readonly string[]){
  if(!taskIds.length)return;
  await db.run('UPDATE assistant_cards SET accepted_task_id=NULL,revision=revision+1,updated_at=now() WHERE accepted_task_id=ANY($1)',[taskIds]);
  await retireActionProposalsForTasks(db,taskIds);
  await db.run(`UPDATE todos SET version=version+1,json=json||jsonb_build_object('title','待办','description','','dueAt',NULL,'evidenceIds','[]'::jsonb,'version',version+1)
    WHERE id IN (SELECT content_text FROM assistant_control_state WHERE kind='assistant_action_link' AND item_id=ANY($1) AND metadata_json->>'kind'='todo.create')`,[taskIds]);
  await db.run("DELETE FROM assistant_control_state WHERE kind IN ('assistant_action_link','assistant_task_scope','assistant_task_turn','assistant_onboarding_item') AND item_id=ANY($1)",[taskIds]);
  await db.run("DELETE FROM assistant_control_state WHERE kind='assistant_task_runtime' AND id IN (SELECT 'atr:'||id FROM unnest($1::text[]) id)",[taskIds]);
  await deleteEvidenceLinksByOwner(db,EVIDENCE_LINK_OWNER.task,taskIds);
}

export async function deleteTaskRecordsByIds(db:PgDatabase,taskIds:readonly string[]){
  if(!taskIds.length)return 0;
  return db.transaction(async tx=>{
    await onTaskRecordsDeleted(db,taskIds);
    return (await tx.run('DELETE FROM task_records WHERE id=ANY($1)',[taskIds])).changes;
  });
}

export async function onConversationTurnsDeleted(db:PgDatabase,turns:readonly {id:string;conversation_id:string}[]){
  if(!turns.length)return;
  const tasks=await db.all<{item_id:string}>(`SELECT DISTINCT a.item_id FROM assistant_control_state a
    JOIN jsonb_to_recordset($1::jsonb) t(id text,conversation_id text) ON a.metadata_json->>'turn_id'=t.id
    AND a.metadata_json->>'conversation_id'=t.conversation_id WHERE a.kind='assistant_task_turn'`,[JSON.stringify(turns)]);
  await retireTaskRecordsByIds(db,tasks.map(r=>r.item_id));
}

export async function invalidateTaskEvidenceDb(db:PgDatabase,ids?:readonly string[],deleted:boolean|'retired'=false){
  if(ids!==undefined&&!ids.length)return [];
  const selection=ids===undefined?'SELECT id FROM task_records':
    `SELECT owner_id FROM evidence_links WHERE owner_type='task' AND target_type IN ('item','capture') AND role='evidence' AND target_id=ANY($1)`;
  return retireTaskRecords(db,selection,ids===undefined?[]:[ids],{activeOnly:deleted!==true&&ids!==undefined});
}

/** Participates in the caller's evidence/forget transaction and covers private
 * inputs of tasks which have not produced any result yet. */
export function invalidateTaskEvidence(store:Store,ids?:readonly string[],deleted:boolean|'retired'=false){
  return invalidateTaskEvidenceDb(store.db,ids,deleted);
}

/** These are host disclosure receipts, never citations or processing grants.
 * Resolve ancestors now, before a disposable derived representation disappears. */
export function validateTaskDependencies(dependencies:EvidenceDependencies):EvidenceDependencies{
  if(dependencies?.version!==1||dependencies.complete!==true||!Array.isArray(dependencies.ids)||
    dependencies.ids.some(id=>typeof id!=='string'||!id||id.length>512))
    throw new StoreError('Task requires complete evidence dependencies',409);
  return {version:1,complete:true,ids:[...new Set(dependencies.ids)].sort()};
}
export async function taskEvidenceIds(store:Store,dependencies:EvidenceDependencies){
  const resolved=await resolveDependencies(store,validateTaskDependencies(dependencies));
  return [...new Set(resolved!.ids)].sort();
}

/** Discovery and disclosure use the same original roots. An intermediate
 * chunk or Material dependency is not itself a grant for sibling records. */
export async function taskSelectionAllows(store:Store,id:string,selected:readonly string[],ancestors?:readonly string[],seen=new Set<string>()):Promise<boolean>{
  if(selected.includes(id))return true;
  if(seen.has(id))return false;
  seen.add(id);
  // A file excerpt can itself be a capture. Follow its original as well.
  const lineage=ancestors??await taskEvidenceIds(store,{version:1,complete:true,ids:[id]});
  const roots=await store.existingCaptureIds(lineage.filter(parent=>parent!==id));
  return roots.length>0&&await asyncEvery(roots,root=>taskSelectionAllows(store,root,selected,undefined,new Set(seen)));
}

export function addTaskEvidence(store:Store,id:string,ids:readonly string[]){
  return addEvidenceLinks(store.db,EVIDENCE_LINK_OWNER.task,id,EVIDENCE_LINK_TARGET.item,ids,EVIDENCE_LINK_ROLE.evidence);
}

export function deleteTaskEvidence(db:PgDatabase,taskIds:readonly string[]){
  return deleteEvidenceLinksByOwner(db,EVIDENCE_LINK_OWNER.task,taskIds,EVIDENCE_LINK_ROLE.evidence);
}
