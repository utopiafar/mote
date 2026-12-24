import type {PgDatabase} from './pg-database.js';
import {ASSISTANT_REVISION,IDEAS_BASE_REVISION,OWNER_QUESTIONS_REVISION,bumpProjectionRevision} from './projection-revisions.js';
import {deleteEvidenceLinksByOwner} from './evidence-links.js';

export async function retireOwnerQuestions(db:PgDatabase,ids:readonly string[],pendingOnly=false,removeLinks=false){
 if(!ids.length)return [];
 const retired=await db.all<{id:string}>(`UPDATE owner_questions SET
  json=(json-'private'-'continuationId')||jsonb_build_object('state','superseded','revision',(json->>'revision')::bigint+1),
  updated_at=date_trunc('milliseconds',clock_timestamp())
  WHERE id=ANY($1::text[]) AND state<>'superseded' AND (NOT $2::boolean OR state IN ('open','deferred')) RETURNING id`,[ids,pendingOnly]);
 if(removeLinks)await deleteEvidenceLinksByOwner(db,'owner_question',ids);
 if(retired.length)await bumpProjectionRevision(db,IDEAS_BASE_REVISION,ASSISTANT_REVISION,OWNER_QUESTIONS_REVISION);
 return retired.map(row=>row.id);
}
export async function retireOwnerQuestionsForEvidence(db:PgDatabase,ids:readonly string[],pendingOnly=false,options:{removeLinks?:boolean}={}){
 if(!ids.length)return [];
 return db.transaction(async tx=>{
  const rows=await tx.all<{id:string}>(`SELECT DISTINCT owner_id AS id FROM evidence_links
   WHERE owner_type='owner_question' AND target_type='item' AND role='evidence' AND target_id=ANY($1::text[])`,[ids]);
  return retireOwnerQuestions(db,rows.map(r=>r.id),pendingOnly,options.removeLinks);
 });
}
export async function retireOwnerQuestionsForMaterials(db:PgDatabase,ids:readonly string[],options:{removeLinks?:boolean}={}){
 if(!ids.length)return [];
 return db.transaction(async tx=>{
  const rows=await tx.all<{id:string}>('SELECT id FROM owner_questions WHERE material_id=ANY($1::text[])',[ids]);
  return retireOwnerQuestions(db,rows.map(r=>r.id),false,options.removeLinks);
 });
}

/** Supersede `mote.assistant-task-question` entries when their parent assistant task
 * enters `stale` or `cancelled`. Replaces `assistant_task_question_retired` trigger. */
export async function retireOwnerQuestionsForAssistantTaskOperations(db:PgDatabase,operationIds:readonly string[]){
 if(!operationIds.length)return [];
 const retired=await db.all<{id:string}>(`UPDATE owner_questions SET
   json=(json-'private'-'continuationId'-'ignoredAt')||jsonb_build_object('state','superseded','revision',(json->>'revision')::bigint+1),
   updated_at=date_trunc('milliseconds',clock_timestamp())
   WHERE json#>>'{provider,id}'='mote.assistant-task-question' AND operation_id=ANY($1) AND state!='superseded'
   RETURNING id`,[operationIds]);
 if(retired.length)await bumpProjectionRevision(db,IDEAS_BASE_REVISION,ASSISTANT_REVISION,OWNER_QUESTIONS_REVISION);
 return retired.map(row=>row.id);
}
