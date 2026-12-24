import type {PgDatabase} from './pg-database.js';
import type {DatabaseSync} from 'node:sqlite';
import type {SchemaInstallation} from './schema-installation.js';
import {EVIDENCE_LINKS_DDL} from './unified-storage.js';
import {ASSISTANT_REVISION,IDEAS_BASE_REVISION,OWNER_QUESTIONS_REVISION,bumpProjectionRevision} from './projection-revisions.js';
import {EVIDENCE_LINK_OWNER,EVIDENCE_LINK_ROLE,EVIDENCE_LINK_TARGET,deleteEvidenceLinksByOwner,hasEvidenceLinksTable} from './evidence-links.js';

/** The owner-question-services plugin owns the durable question ledger.
 * Question dependencies reside in unified `evidence_links` (owner_type='owner_question'),
 * and cross-domain retirement runs explicitly in application transactions. */
export const ownerQuestionsSchemaInstallation={
 owner:'owner-question-services',requires:[],
 install:ownerQuestionsSchema,
} as const satisfies SchemaInstallation;

function hasTable(db:DatabaseSync,name:string):boolean{
 return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function ownerQuestionsSchema(db:DatabaseSync){
 db.exec(`${EVIDENCE_LINKS_DDL}
  CREATE TABLE IF NOT EXISTS owner_questions(id TEXT PRIMARY KEY,identity TEXT NOT NULL UNIQUE,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,json TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS owner_questions_recent ON owner_questions(updated_at DESC,id DESC);
  CREATE INDEX IF NOT EXISTS owner_questions_state_recent ON owner_questions(json_extract(json,'$.state'),updated_at DESC,id DESC);
  CREATE INDEX IF NOT EXISTS owner_questions_operation_recent ON owner_questions(json_extract(json,'$.operationId'),updated_at DESC,id DESC) WHERE json_extract(json,'$.operationId') IS NOT NULL;
  CREATE INDEX IF NOT EXISTS owner_questions_work_recent ON owner_questions(json_extract(json,'$.workId'),updated_at DESC,id DESC) WHERE json_extract(json,'$.workId') IS NOT NULL;
  CREATE INDEX IF NOT EXISTS owner_questions_material_recent ON owner_questions(json_extract(json,'$.materialId'),updated_at DESC,id DESC) WHERE json_extract(json,'$.materialId') IS NOT NULL;
  DROP TRIGGER IF EXISTS owner_question_original_deleted;
  DROP TRIGGER IF EXISTS owner_question_file_chunks_retired;
  DROP TRIGGER IF EXISTS owner_question_material_evidence_retired;
  DROP TRIGGER IF EXISTS owner_question_material_deleted;
  DROP TABLE IF EXISTS owner_question_dependencies;
  CREATE TABLE IF NOT EXISTS owner_question_replies(question_id TEXT NOT NULL REFERENCES owner_questions(id) ON DELETE CASCADE,request_id TEXT NOT NULL,request_hash TEXT NOT NULL,PRIMARY KEY(question_id,request_id));`);
}

const RETIRE_SET_SQL=`json=json_set(json_remove(json,'$.private','$.continuationId','$.ignoredAt'),'$.state','superseded','$.revision',json_extract(json,'$.revision')+1),updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')`;

/** Supersede owner questions linked to any of `evidenceIds` via `evidence_links`.
 * When `pendingOnly` is true, only `open` and `deferred` questions are retired. */
export function retireOwnerQuestionsForEvidence(
 db:DatabaseSync,
 evidenceIds:readonly string[],
 pendingOnly=false,
 options:{removeLinks?:boolean}={},
):string[]{
 if(!evidenceIds.length||!hasTable(db,'owner_questions')||!hasEvidenceLinksTable(db))return [];
 const stateClause=pendingOnly?"json_extract(json,'$.state') IN ('open','deferred')":"json_extract(json,'$.state')!='superseded'";
 const encoded=JSON.stringify([...new Set(evidenceIds)]);
 const retired=db.prepare(
  `UPDATE owner_questions SET ${RETIRE_SET_SQL}
   WHERE ${stateClause}
     AND id IN (SELECT owner_id FROM evidence_links WHERE owner_type=? AND target_type=? AND role=? AND target_id IN (SELECT value FROM json_each(?)))
   RETURNING id`,
 ).all(EVIDENCE_LINK_OWNER.ownerQuestion,EVIDENCE_LINK_TARGET.item,EVIDENCE_LINK_ROLE.evidence,encoded).map(row=>String(row.id));
 if(options.removeLinks){
  const linked=db.prepare(
   `SELECT DISTINCT owner_id FROM evidence_links WHERE owner_type=? AND target_type=? AND role=? AND target_id IN (SELECT value FROM json_each(?))`,
  ).all(EVIDENCE_LINK_OWNER.ownerQuestion,EVIDENCE_LINK_TARGET.item,EVIDENCE_LINK_ROLE.evidence,encoded).map(row=>String(row.owner_id));
  if(linked.length)deleteEvidenceLinksByOwner(db,EVIDENCE_LINK_OWNER.ownerQuestion,linked);
 }
 if(retired.length)bumpProjectionRevision(db,IDEAS_BASE_REVISION,ASSISTANT_REVISION,OWNER_QUESTIONS_REVISION);
 return retired;
}

/** Supersede owner questions referencing any of `materialIds` via `$.materialId`. */
export function retireOwnerQuestionsForMaterials(
 db:DatabaseSync,
 materialIds:readonly string[],
 options:{removeLinks?:boolean}={},
):string[]{
 if(!materialIds.length||!hasTable(db,'owner_questions'))return [];
 const encoded=JSON.stringify([...new Set(materialIds)]);
 const retired=db.prepare(
  `UPDATE owner_questions SET ${RETIRE_SET_SQL}
   WHERE json_extract(json,'$.state')!='superseded'
     AND json_extract(json,'$.materialId') IN (SELECT value FROM json_each(?))
   RETURNING id`,
 ).all(encoded).map(row=>String(row.id));
 if(options.removeLinks&&hasEvidenceLinksTable(db)){
  const allIds=db.prepare(
   "SELECT id FROM owner_questions WHERE json_extract(json,'$.materialId') IN (SELECT value FROM json_each(?))",
  ).all(encoded).map(row=>String(row.id));
  if(allIds.length)deleteEvidenceLinksByOwner(db,EVIDENCE_LINK_OWNER.ownerQuestion,allIds);
 }
 if(retired.length)bumpProjectionRevision(db,IDEAS_BASE_REVISION,ASSISTANT_REVISION,OWNER_QUESTIONS_REVISION);
 return retired;
}

/** Supersede `mote.assistant-task-question` entries when their parent assistant task
 * enters `stale` or `cancelled`. Replaces `assistant_task_question_retired` trigger. */
export async function retireOwnerQuestionsForAssistantTaskOperations(db:PgDatabase,operationIds:readonly string[]){
 if(!operationIds.length)return [];
 const retired=await db.all<{id:string}>(`UPDATE owner_questions SET
   json=(json-'private'-'continuationId'-'ignoredAt')||jsonb_build_object('state','superseded','revision',(json->>'revision')::bigint+1),
   updated_at=now()
   WHERE json#>>'{provider,id}'='mote.assistant-task-question' AND operation_id=ANY($1) AND state!='superseded'
   RETURNING id`,[operationIds]);
 if(retired.length)await bumpProjectionRevision(db,IDEAS_BASE_REVISION,ASSISTANT_REVISION,OWNER_QUESTIONS_REVISION);
 return retired.map(row=>row.id);
}
