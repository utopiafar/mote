import type {EvidenceDependencies} from '@mote/shared';
import type {DatabaseSync} from 'node:sqlite';
import type {SchemaInstallation} from './schema-installation.js';
import type {EvidenceStore as Store} from './evidence-store.js';
import {StoreError} from './evidence-store.js';
import {ACTIONS_REVISION,bumpProjectionRevision} from './projection-revisions.js';
import {resolveDependencies} from './conversation-lineage.js';
import {EVIDENCE_LINKS_DDL} from './unified-storage.js';
import {EVIDENCE_LINK_OWNER,EVIDENCE_LINK_ROLE,EVIDENCE_LINK_TARGET,deleteEvidenceLinksByOwner,hasEvidenceLinksTable} from './evidence-links.js';
import {retireOwnerQuestionsForAssistantTaskOperations} from './owner-questions-schema.js';

export const taskEvidenceSchemaInstallation={
 owner:'task-evidence',requires:['task-records'],
 prerequisites:[
  {owner:'unified-storage',objects:[{type:'table',name:'evidence_links'}]},
 ],
 install:taskEvidenceSchema,
} as const satisfies SchemaInstallation;

function hasTable(db:DatabaseSync,name:string):boolean{
 return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function hasColumn(db:DatabaseSync,table:string,column:string):boolean{
 return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{name:string}>).some(c=>c.name===column);
}

/** SQL fragment for retiring `task_records` matching `selection`.
 * Keep the request receipt and dependency identities; erase both private bodies.
 * A stale task cannot be resumed by a late worker or an idempotent retry. */
export function retireTaskRecordsSql(selection:string){
  return `UPDATE task_records SET state='stale',revision=revision+1,input_json=NULL,result_json=NULL,
    updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE state!='stale' AND id IN (${selection});`;
}

/** Non-destructive updates retire only active/uncompleted tasks (and child batch
 * records whose parent task has not succeeded yet) while preserving completed
 * historical task results as snapshots. */
export function retireActiveTaskRecordsSql(selection:string){
  return `UPDATE task_records SET state='stale',revision=revision+1,input_json=NULL,result_json=NULL,
    updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE state NOT IN ('stale','cancelled')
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

function retireActionProposalsForTasks(db:DatabaseSync,encodedTaskIds:string):void{
  if(!hasTable(db,'action_proposals')||!hasTable(db,'assistant_control_state'))return;
  const retired=db.prepare(`UPDATE action_proposals SET json=CASE WHEN json_extract(json,'$.status') IN ('proposed','approved','dismissed','stale')
     THEN json_remove(json_set(json,'$.evidence',json('[]'),'$.uncertainty','',
       '$.event',json('{"title":"来源已删除的日程建议","start":null,"end":null,"timeZone":null,"allDay":false,"location":"","description":""}'),
       '$.version',json_extract(json,'$.version')+1,
       '$.status',CASE WHEN json_extract(json,'$.status') IN ('proposed','approved','dismissed') THEN 'stale' ELSE json_extract(json,'$.status') END),'$.message')
     ELSE json_set(json,'$.evidence',json('[]'),'$.uncertainty','','$.version',json_extract(json,'$.version')+1)
     END
    WHERE id IN (SELECT content_text FROM assistant_control_state WHERE kind='assistant_action_link' AND item_id IN (SELECT value FROM json_each(?)) AND json_extract(metadata_json,'$.kind')!='todo.create')`).run(encodedTaskIds);
  if(retired.changes)bumpProjectionRevision(db,ACTIONS_REVISION);
}

/** Explicit application-layer handler invoked whenever `task_records` rows transition
 * to `stale` or `cancelled`. Replaces triggers in `assistant-card-storage`,
 * `assistant-actions`, `assistant-task-questions`, and `chat-storage-schema`. */
export function onTaskRecordsRetired(db:DatabaseSync,rows:readonly RetiredTaskRow[]):void{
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
      const encodedStale=JSON.stringify(staleIds);
      if(hasTable(db,'assistant_cards')&&hasColumn(db,'assistant_cards','accepted_task_id')){
        db.prepare(`UPDATE assistant_cards SET accepted_task_id=NULL,revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE accepted_task_id IN (SELECT value FROM json_each(?))`).run(encodedStale);
      }
      if(hasTable(db,'assistant_control_state')){
        db.prepare(`UPDATE assistant_control_state SET metadata_json=json_set(metadata_json,'$.snapshot_json',null) WHERE +kind='assistant_task_scope' AND id IN (SELECT 'ats:'||value FROM json_each(?))`).run(encodedStale);
      }
    }
    if(allIds.length){
      retireActionProposalsForTasks(db,JSON.stringify(allIds));
    }
    if(assistantTaskOps.length){
      retireOwnerQuestionsForAssistantTaskOperations(db,assistantTaskOps);
    }
    if(staleAssistantTaskOps.length&&hasTable(db,'task_records')){
      const children=db.prepare(
        `UPDATE task_records SET state='stale',revision=revision+1,input_json=NULL,result_json=NULL,
          updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE state!='stale' AND kind IN ('batch','batch.item')
           AND operation_id IN (SELECT value FROM json_each(?))
         RETURNING id,kind,operation_id,state`,
      ).all(JSON.stringify(staleAssistantTaskOps)) as unknown as RetiredTaskRow[];
      if(children.length)queue.push(...children);
    }
  }
}

/** Execute a task retirement UPDATE and synchronously cascade dependent cleanups. */
export function retireTaskRecords(
  db:DatabaseSync,
  selectionSql:string,
  params:readonly (string|number|bigint|null)[]=[],
  options:{activeOnly?:boolean}={},
):RetiredTaskRow[]{
  if(!hasTable(db,'task_records'))return [];
  const base=options.activeOnly?retireActiveTaskRecordsSql(selectionSql):retireTaskRecordsSql(selectionSql);
  const sql=base.replace(/;\s*$/,' RETURNING id,kind,operation_id,state');
  const retired=db.prepare(sql).all(...params) as unknown as RetiredTaskRow[];
  if(retired.length)onTaskRecordsRetired(db,retired);
  return retired;
}

export function retireTaskRecordsByIds(
  db:DatabaseSync,
  ids:readonly string[],
  options:{activeOnly?:boolean;kind?:string}={},
):RetiredTaskRow[]{
  if(!ids.length)return [];
  const encoded=JSON.stringify([...new Set(ids)]);
  if(options.kind){
    return retireTaskRecords(db,'SELECT id FROM task_records WHERE kind=? AND id IN (SELECT value FROM json_each(?))',[options.kind,encoded],options);
  }
  return retireTaskRecords(db,'SELECT value FROM json_each(?)',[encoded],options);
}

/** Reconcile dependent state for tasks already transitioned to `stale`/`cancelled`
 * (for example by a legacy trigger still active until U3-2 completes). */
export function reconcileRetiredTaskRecords(db:DatabaseSync,ids:readonly string[]):void{
  if(!ids.length||!hasTable(db,'task_records'))return;
  const rows=db.prepare(
    "SELECT id,kind,operation_id,state FROM task_records WHERE state IN ('stale','cancelled') AND id IN (SELECT value FROM json_each(?))",
  ).all(JSON.stringify([...new Set(ids)])) as unknown as RetiredTaskRow[];
  if(rows.length)onTaskRecordsRetired(db,rows);
}

/** Explicit cleanup before/after deleting `task_records` rows. Replaces triggers
 * in `assistant-card-storage`, `assistant-actions`, `chat-storage-schema`,
 * `assistant-task-runtime-schema`, and `assistant-onboarding`. */
export function onTaskRecordsDeleted(db:DatabaseSync,taskIds:readonly string[]):void{
  if(!taskIds.length)return;
  const unique=[...new Set(taskIds)];
  const encoded=JSON.stringify(unique);
  if(hasTable(db,'assistant_cards')&&hasColumn(db,'assistant_cards','accepted_task_id')){
    db.prepare(`UPDATE assistant_cards SET accepted_task_id=NULL,revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE accepted_task_id IN (SELECT value FROM json_each(?))`).run(encoded);
  }
  retireActionProposalsForTasks(db,encoded);
  if(hasTable(db,'todos')&&hasTable(db,'assistant_control_state')){
    db.prepare(`UPDATE todos SET version=version+1,json=json_set(json,'$.title','待办','$.description','','$.dueAt',NULL,'$.evidenceIds',json('[]'),'$.version',version+1)
      WHERE id IN (SELECT content_text FROM assistant_control_state WHERE kind='assistant_action_link' AND item_id IN (SELECT value FROM json_each(?)) AND json_extract(metadata_json,'$.kind')='todo.create')`).run(encoded);
  }
  if(hasTable(db,'assistant_control_state')){
    db.prepare("DELETE FROM assistant_control_state WHERE kind IN ('assistant_action_link','assistant_task_scope','assistant_task_turn','assistant_onboarding_item') AND item_id IN (SELECT value FROM json_each(?))").run(encoded);
    db.prepare("DELETE FROM assistant_control_state WHERE +kind='assistant_task_runtime' AND id IN (SELECT 'atr:'||value FROM json_each(?))").run(encoded);
  }
  deleteEvidenceLinksByOwner(db,EVIDENCE_LINK_OWNER.task,unique);
}

/** Delete `task_records` rows matching `ids` together with all dependent cleanup. */
export function deleteTaskRecordsByIds(db:DatabaseSync,taskIds:readonly string[]):number{
  if(!taskIds.length||!hasTable(db,'task_records'))return 0;
  const unique=[...new Set(taskIds)];
  onTaskRecordsDeleted(db,unique);
  return Number(db.prepare('DELETE FROM task_records WHERE id IN (SELECT value FROM json_each(?))').run(JSON.stringify(unique)).changes??0);
}

/** Retire assistant tasks anchored to deleted conversation turns.
 * Replaces `assistant_task_turn_deleted` trigger. */
export function onConversationTurnsDeleted(db:DatabaseSync,turns:readonly {id:string;conversation_id:string}[]):void{
  if(!turns.length||!hasTable(db,'assistant_control_state')||!hasTable(db,'task_records'))return;
  const taskIds=db.prepare(
    `SELECT DISTINCT ia.item_id FROM assistant_control_state ia
     JOIN json_each(?) t ON json_extract(ia.metadata_json,'$.turn_id')=json_extract(t.value,'$.id')
       AND json_extract(ia.metadata_json,'$.conversation_id')=json_extract(t.value,'$.conversation_id')
     WHERE ia.kind='assistant_task_turn'`,
  ).all(JSON.stringify(turns)).map(row=>String(row.item_id));
  if(taskIds.length)retireTaskRecordsByIds(db,taskIds);
}

export function invalidateTaskEvidenceDb(db:DatabaseSync,ids?:readonly string[],deleted:boolean|'retired'=false):RetiredTaskRow[]{
  if(ids!==undefined&&!ids.length)return [];
  if(!hasTable(db,'task_records')||(ids!==undefined&&!hasEvidenceLinksTable(db)))return [];
  const selection=ids===undefined?'SELECT id FROM task_records':
    `SELECT owner_id FROM evidence_links WHERE owner_type='${EVIDENCE_LINK_OWNER.task}' AND target_type IN ('item','capture') AND role='${EVIDENCE_LINK_ROLE.evidence}' AND target_id IN (SELECT value FROM json_each(?))`;
  const activeOnly=!(deleted===true||ids===undefined);
  return retireTaskRecords(db,selection,ids===undefined?[]:[JSON.stringify([...new Set(ids)])],{activeOnly});
}

/** Participates in the caller's evidence/forget transaction and covers private
 * inputs of tasks which have not produced any result yet. */
export function invalidateTaskEvidence(store:Store,ids?:readonly string[],deleted:boolean|'retired'=false){
  return invalidateTaskEvidenceDb(store.db,ids,deleted);
}

function taskEvidenceSchema(db:DatabaseSync){
  db.exec(`${EVIDENCE_LINKS_DDL}
    DROP TRIGGER IF EXISTS task_captures_deleted;
    DROP TRIGGER IF EXISTS task_file_chunks_deleted;
    DROP TRIGGER IF EXISTS task_memories_deleted;
    DROP TRIGGER IF EXISTS task_context_artifacts_deleted;
    DROP TABLE IF EXISTS task_evidence;`);
}

/** These are host disclosure receipts, never citations or processing grants.
 * Resolve ancestors now, before a disposable derived representation disappears. */
export function validateTaskDependencies(dependencies:EvidenceDependencies):EvidenceDependencies{
  if(dependencies?.version!==1||dependencies.complete!==true||!Array.isArray(dependencies.ids)||
    dependencies.ids.some(id=>typeof id!=='string'||!id||id.length>512))
    throw new StoreError('Task requires complete evidence dependencies',409);
  return {version:1,complete:true,ids:[...new Set(dependencies.ids)].sort()};
}
export function taskEvidenceIds(store:Store,dependencies:EvidenceDependencies):string[]{
  return [...new Set(resolveDependencies(store,validateTaskDependencies(dependencies))!.ids)].sort();
}

export function addTaskEvidence(store:Store,id:string,ids:readonly string[]){
  const createdAt=new Date().toISOString();
  const insert=store.db.prepare(`INSERT OR IGNORE INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at)
    SELECT ?,?,?,value,?,'{}',? FROM json_each(?)`);
  const pageSize=1024;
  for(let offset=0;offset<ids.length;offset+=pageSize){
    insert.run(EVIDENCE_LINK_OWNER.task,id,EVIDENCE_LINK_TARGET.item,EVIDENCE_LINK_ROLE.evidence,createdAt,JSON.stringify(ids.slice(offset,offset+pageSize)));
  }
}

export function deleteTaskEvidence(db:DatabaseSync,taskIds:readonly string[]):number{
  return deleteEvidenceLinksByOwner(db,EVIDENCE_LINK_OWNER.task,taskIds,EVIDENCE_LINK_ROLE.evidence);
}
