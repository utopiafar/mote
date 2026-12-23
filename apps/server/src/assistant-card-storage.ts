import type {DatabaseSync} from 'node:sqlite';
import type {EvidenceStore as Store} from './evidence-store.js';
import {EVIDENCE_LINKS_DDL} from './unified-storage.js';
import {
  CARD_CONTEXT_ROLE_PREFIX,
  CARD_EVIDENCE_ROLE_PREFIX,
  EVIDENCE_LINK_OWNER,
  EVIDENCE_LINK_TARGET,
  deleteEvidenceLinksByOwner,
  hasEvidenceLinksTable,
} from './evidence-links.js';
import {retireTaskRecordsByIds} from './task-evidence.js';

function hasTable(db:DatabaseSync,name:string):boolean{
 return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function hasCardLedger(db:DatabaseSync):boolean{
 return hasTable(db,'assistant_cards')&&hasTable(db,'assistant_card_versions')&&hasEvidenceLinksTable(db);
}

const EV_SUBSTR_START=CARD_EVIDENCE_ROLE_PREFIX.length+1; // 10
const CTX_SUBSTR_START=CARD_CONTEXT_ROLE_PREFIX.length+1; // 9

const SOURCE_TRACKED_KEYS=['kind','deviceId','retention','enabled','sourceContext','ownerRelation'] as const;

export function sourceContextFieldsChanged(previous:Record<string,unknown>|undefined,next:Record<string,unknown>|undefined):boolean{
 if(!previous||!next)return false;
 for(const key of SOURCE_TRACKED_KEYS){
  if(JSON.stringify(previous[key]??null)!==JSON.stringify(next[key]??null))return true;
 }
 return false;
}

export function isSourceAccessRevoked(previous:Record<string,unknown>|undefined,next:Record<string,unknown>|undefined):boolean{
 if(!previous||!next)return false;
 if(previous.enabled===true&&next.enabled===false)return true;
 if(previous.retention!=='reference'&&next.retention==='reference')return true;
 return false;
}

/** Collect all evidence IDs supplied by `sourceId` (captures, source_versions,
 * item_chunks, and optional material evidence anchors). */
function sourceEvidenceIds(db:DatabaseSync,sourceId:string):string[]{
 const ids=new Set<string>();
 if(hasTable(db,'items')&&hasEvidenceLinksTable(db)){
  const hasFb=hasTable(db,'assistant_card_feedback_evidence');
  const rows=db.prepare(
   `SELECT c.id FROM items c JOIN (
      SELECT target_id AS evidence_id FROM evidence_links
        WHERE owner_type='assistant_card' AND target_type='item' AND role GLOB 'evidence:*'
      ${hasFb?'UNION SELECT evidence_id FROM assistant_card_feedback_evidence':''}
    ) d ON d.evidence_id=c.id WHERE c.fingerprint IS NOT NULL AND c.deleted_at IS NULL AND json_extract(c.payload_json,'$.provenance.sourceId')=?`,
  ).all(sourceId) as Array<{id:string}>;
  for(const row of rows)ids.add(row.id);
 }
 if(hasTable(db,'connector_sync_state')){
  for(const row of db.prepare("SELECT content_text AS capture_id FROM connector_sync_state WHERE kind='source_version' AND item_id=?").all(sourceId) as Array<{capture_id:string}>){
   ids.add(row.capture_id);
  }
 }
 if(hasTable(db,'item_chunks')&&hasTable(db,'file_control_state')){
  for(const row of db.prepare("SELECT c.id FROM item_chunks c JOIN file_control_state v ON v.id='fv:'||c.item_id AND v.kind='file_version' WHERE json_extract(v.metadata_json,'$.source_id')=?").all(sourceId) as Array<{id:string}>){
   ids.add(row.id);
  }
 }
 if(hasTable(db,'material_state')){
  for(const row of db.prepare("SELECT e.content_text AS id FROM material_state e JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head' WHERE e.kind='material_evidence' AND h.content_text=?").all(sourceId) as Array<{id:string}>){
   ids.add(row.id);
  }
 }
 return [...ids];
}

function retireCardVersionsAndFeedback(
 db:DatabaseSync,
 targetType:'item'|'source',
 targetIds:readonly string[],
):string[]{
 if(!targetIds.length||!hasCardLedger(db))return [];
 const encoded=JSON.stringify([...new Set(targetIds)]);
 const isSource=targetType==='source';
 const roleGlob=isSource?`${CARD_CONTEXT_ROLE_PREFIX}*`:`${CARD_EVIDENCE_ROLE_PREFIX}*`;
 const substrStart=isSource?CTX_SUBSTR_START:EV_SUBSTR_START;
 const fbTable=isSource?'assistant_card_feedback_context':'assistant_card_feedback_evidence';
 const fbCol=isSource?'source_id':'evidence_id';
 const hasFb=hasTable(db,'assistant_card_feedback')&&hasTable(db,fbTable);

 const versions=db.prepare(
  `SELECT DISTINCT owner_id AS c,substr(role,${substrStart}) AS v FROM evidence_links
   WHERE owner_type=? AND target_type IN (${isSource?"'source'":"'item','capture'"})
     AND role GLOB ? AND target_id IN (SELECT value FROM json_each(?))`,
 ).all(EVIDENCE_LINK_OWNER.assistantCard,roleGlob,encoded) as Array<{c:string;v:string}>;

 const feedbackSeqs=hasFb
  ?db.prepare(`SELECT DISTINCT feedback_seq FROM ${fbTable} WHERE ${fbCol} IN (SELECT value FROM json_each(?))`).all(encoded).map(r=>Number(r.feedback_seq))
  :[];

 if(!versions.length&&!feedbackSeqs.length)return [];

 const versionsJson=JSON.stringify(versions);
 const fbJson=JSON.stringify(feedbackSeqs);
 const versionsSub=`SELECT json_extract(value,'$.c'),json_extract(value,'$.v') FROM json_each(?1)`;
 const affectedCardIds=new Set<string>();
 for(const pair of versions)affectedCardIds.add(pair.c);
 if(feedbackSeqs.length){
  for(const row of db.prepare('SELECT DISTINCT card_id FROM assistant_card_feedback WHERE seq IN (SELECT value FROM json_each(?))').all(fbJson) as Array<{card_id:string}>){
   affectedCardIds.add(row.card_id);
  }
 }
 const affectedJson=JSON.stringify([...affectedCardIds]);

 // Capture accepted tasks on cards transitioning to stale before clearing accepted_task_id.
 const acceptedTasksToRetire=versions.length
  ?db.prepare(
     `SELECT DISTINCT accepted_task_id FROM assistant_cards
      WHERE accepted_task_id IS NOT NULL AND state!='stale'
        AND id IN (SELECT value FROM json_each(?2))
        AND (id,current_version) IN (${versionsSub})`,
    ).all(versionsJson,affectedJson).map(r=>String(r.accepted_task_id))
  :[];

 db.prepare(
  `UPDATE assistant_cards SET
     state=CASE WHEN (id,current_version) IN (${versionsSub}) THEN 'stale' ELSE state END,
     accepted_task_id=CASE WHEN (id,current_version) IN (${versionsSub}) THEN NULL ELSE accepted_task_id END,
     read_at=CASE WHEN (id,current_version) IN (${versionsSub}) THEN NULL ELSE read_at END,
     revision=revision+1,
     updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
   WHERE id IN (SELECT value FROM json_each(?2))`,
 ).run(versionsJson,affectedJson);

 if(hasFb){
  db.prepare(
   `DELETE FROM assistant_card_feedback
    WHERE (card_id,version) IN (${versionsSub})
       OR seq IN (SELECT value FROM json_each(?2))`,
  ).run(versionsJson,fbJson);
 }
 if(versions.length){
  db.prepare(`UPDATE assistant_card_versions SET private_json=NULL WHERE (card_id,version) IN (${versionsSub})`).run(versionsJson);
  db.prepare(
   `DELETE FROM evidence_links
    WHERE owner_type=?2
      AND (owner_id,role) IN (
        SELECT json_extract(value,'$.c'),'${CARD_EVIDENCE_ROLE_PREFIX}'||json_extract(value,'$.v') FROM json_each(?1)
        UNION ALL
        SELECT json_extract(value,'$.c'),'${CARD_CONTEXT_ROLE_PREFIX}'||json_extract(value,'$.v') FROM json_each(?1)
      )`,
  ).run(versionsJson,EVIDENCE_LINK_OWNER.assistantCard);
 }
 if(acceptedTasksToRetire.length){
  retireTaskRecordsByIds(db,acceptedTasksToRetire,{kind:'assistant.task'});
 }
 return [...affectedCardIds];
}

function markCardVersionsAndFeedbackStale(
 db:DatabaseSync,
 targetType:'item'|'source',
 targetIds:readonly string[],
):string[]{
 if(!targetIds.length||!hasCardLedger(db))return [];
 const encoded=JSON.stringify([...new Set(targetIds)]);
 const isSource=targetType==='source';
 const roleGlob=isSource?`${CARD_CONTEXT_ROLE_PREFIX}*`:`${CARD_EVIDENCE_ROLE_PREFIX}*`;
 const substrStart=isSource?CTX_SUBSTR_START:EV_SUBSTR_START;
 const fbTable=isSource?'assistant_card_feedback_context':'assistant_card_feedback_evidence';
 const fbCol=isSource?'source_id':'evidence_id';
 const hasFb=hasTable(db,'assistant_card_feedback')&&hasTable(db,fbTable);

 const versions=db.prepare(
  `SELECT DISTINCT e.owner_id AS c,substr(e.role,${substrStart}) AS v
   FROM evidence_links e
   JOIN assistant_card_versions v ON v.card_id=e.owner_id AND v.version=substr(e.role,${substrStart})
   WHERE e.owner_type=? AND e.target_type IN (${isSource?"'source'":"'item','capture'"})
     AND e.role GLOB ? AND e.target_id IN (SELECT value FROM json_each(?))
     AND v.stale=0`,
 ).all(EVIDENCE_LINK_OWNER.assistantCard,roleGlob,encoded) as Array<{c:string;v:string}>;

 const feedbackSeqs=hasFb
  ?db.prepare(
     `SELECT DISTINCT f.seq FROM ${fbTable} e
      JOIN assistant_card_feedback f ON f.seq=e.feedback_seq
      WHERE f.stale=0 AND e.${fbCol} IN (SELECT value FROM json_each(?))`,
    ).all(encoded).map(r=>Number(r.seq))
  :[];

 if(!versions.length&&!feedbackSeqs.length)return [];

 const versionsJson=JSON.stringify(versions);
 const fbJson=JSON.stringify(feedbackSeqs);
 const versionsSub=`SELECT json_extract(value,'$.c'),json_extract(value,'$.v') FROM json_each(?1)`;
 const affectedCardIds=new Set<string>();
 for(const pair of versions)affectedCardIds.add(pair.c);
 if(feedbackSeqs.length){
  for(const row of db.prepare('SELECT DISTINCT card_id FROM assistant_card_feedback WHERE seq IN (SELECT value FROM json_each(?))').all(fbJson) as Array<{card_id:string}>){
   affectedCardIds.add(row.card_id);
  }
 }
 const affectedJson=JSON.stringify([...affectedCardIds]);

 const acceptedTasksToRetire=versions.length
  ?db.prepare(
     `SELECT DISTINCT accepted_task_id FROM assistant_cards
      WHERE accepted_task_id IS NOT NULL AND state!='stale'
        AND id IN (SELECT value FROM json_each(?2))
        AND (id,current_version) IN (${versionsSub})`,
    ).all(versionsJson,affectedJson).map(r=>String(r.accepted_task_id))
  :[];

 db.prepare(
  `UPDATE assistant_cards SET
     state=CASE WHEN (id,current_version) IN (${versionsSub}) THEN 'stale' ELSE state END,
     revision=revision+1,
     updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
   WHERE id IN (SELECT value FROM json_each(?2))`,
 ).run(versionsJson,affectedJson);

 if(versions.length){
  db.prepare(`UPDATE assistant_card_versions SET stale=1 WHERE stale=0 AND (card_id,version) IN (${versionsSub})`).run(versionsJson);
 }
 if(hasFb&&feedbackSeqs.length){
  db.prepare('UPDATE assistant_card_feedback SET stale=1 WHERE stale=0 AND seq IN (SELECT value FROM json_each(?))').run(fbJson);
 }
 if(acceptedTasksToRetire.length){
  retireTaskRecordsByIds(db,acceptedTasksToRetire,{kind:'assistant.task'});
 }
 return [...affectedCardIds];
}

/** Retire only open real-time reminder / question cards referencing `evidenceIds`
 * (used by Tier 2 normal delete to keep historical cards intact). */
export function retireReminderCardsForEvidence(db:DatabaseSync,evidenceIds:readonly string[]):string[]{
 if(!evidenceIds.length||!hasCardLedger(db))return [];
 const encoded=JSON.stringify([...new Set(evidenceIds)]);
 const versions=db.prepare(
  `SELECT DISTINCT e.owner_id AS c,substr(e.role,${EV_SUBSTR_START}) AS v
   FROM evidence_links e
   JOIN assistant_cards c ON c.id=e.owner_id AND c.current_version=substr(e.role,${EV_SUBSTR_START})
   JOIN assistant_card_versions v ON v.card_id=c.id AND v.version=c.current_version
   WHERE e.owner_type=? AND e.target_type IN ('item','capture')
     AND e.role GLOB '${CARD_EVIDENCE_ROLE_PREFIX}*'
     AND e.target_id IN (SELECT value FROM json_each(?))
     AND c.state='open' AND v.stale=0 AND v.private_json IS NOT NULL
     AND (c.kind IN ('question','reminder')
       OR (CASE WHEN v.private_json LIKE 'json:%' THEN json_extract(substr(v.private_json,6),'$.reminderReason')
                WHEN substr(v.private_json,1,1)='{' THEN json_extract(v.private_json,'$.reminderReason')
                ELSE NULL END) IS NOT NULL)`,
 ).all(EVIDENCE_LINK_OWNER.assistantCard,encoded) as Array<{c:string;v:string}>;
 if(!versions.length)return [];
 const cardIds=[...new Set(versions.map(v=>v.c))];
 const versionsJson=JSON.stringify(versions);
 const acceptedTasks=db.prepare(
  "SELECT DISTINCT accepted_task_id FROM assistant_cards WHERE accepted_task_id IS NOT NULL AND state!='stale' AND id IN (SELECT value FROM json_each(?))",
 ).all(JSON.stringify(cardIds)).map(r=>String(r.accepted_task_id));
 db.prepare(
  `UPDATE assistant_cards SET state='stale',revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
   WHERE id IN (SELECT value FROM json_each(?)) AND state!='stale'`,
 ).run(JSON.stringify(cardIds));
 db.prepare(
  `UPDATE assistant_card_versions SET stale=1 WHERE stale=0 AND (card_id,version) IN (SELECT json_extract(value,'$.c'),json_extract(value,'$.v') FROM json_each(?))`,
 ).run(versionsJson);
 if(acceptedTasks.length)retireTaskRecordsByIds(db,acceptedTasks,{kind:'assistant.task'});
 return cardIds;
}

/** Explicit replacement for `assistant_cards_source_changed`, `assistant_cards_evidence_source_revoked`,
 * and `assistant_cards_material_source_revoked`. */
export function onSourceConnectionChangedForCards(
 db:DatabaseSync,
 sourceId:string,
 previous:Record<string,unknown>|undefined,
 next:Record<string,unknown>|undefined,
):void{
 if(!hasCardLedger(db))return;
 if(sourceContextFieldsChanged(previous,next)){
  markCardVersionsAndFeedbackStale(db,'source',[sourceId]);
 }
 if(isSourceAccessRevoked(previous,next)){
  const evIds=sourceEvidenceIds(db,sourceId);
  if(evIds.length)markCardVersionsAndFeedbackStale(db,'item',evIds);
 }
}

/** Explicit replacement for `assistant_cards_source_deleted`, `assistant_cards_evidence_source_deleted`,
 * and `assistant_cards_material_source_deleted`. */
export function onSourceConnectionDeletedForCards(db:DatabaseSync,sourceId:string):void{
 if(!hasCardLedger(db))return;
 const evIds=sourceEvidenceIds(db,sourceId);
 if(evIds.length)retireCardVersionsAndFeedback(db,'item',evIds);
 retireCardVersionsAndFeedback(db,'source',[sourceId]);
}

/** Explicit replacement for `assistant_accepted_task_card_changed`. */
export function onAssistantCardHeadUpdated(
 db:DatabaseSync,
 previous:{accepted_task_id:string|null;state:string;current_version:string},
 next:{state:string;current_version:string},
):void{
 if(!previous.accepted_task_id)return;
 if((next.state==='stale'&&previous.state!=='stale')||next.current_version!==previous.current_version){
  retireTaskRecordsByIds(db,[previous.accepted_task_id],{kind:'assistant.task'});
 }
}

/** Explicit replacement for `assistant_accepted_task_card_deleted` + link cleanup. */
export function onAssistantCardDeleted(db:DatabaseSync,cardId:string,acceptedTaskId?:string|null):void{
 if(acceptedTaskId)retireTaskRecordsByIds(db,[acceptedTaskId],{kind:'assistant.task'});
 deleteEvidenceLinksByOwner(db,EVIDENCE_LINK_OWNER.assistantCard,[cardId]);
}

/** Explicit replacement for `assistant_accepted_task_card_corrected`. */
export function onAssistantCardFeedbackInserted(db:DatabaseSync,cardId:string,action:string):void{
 if(action!=='correct'||!hasTable(db,'assistant_cards'))return;
 const row=db.prepare('SELECT accepted_task_id FROM assistant_cards WHERE id=?').get(cardId) as {accepted_task_id:string|null}|undefined;
 if(row?.accepted_task_id){
  retireTaskRecordsByIds(db,[row.accepted_task_id],{kind:'assistant.task'});
 }
}

/** Drop legacy Material-visibility triggers (replaced by explicit hooks above). */
export function installAssistantCardMaterialVisibility(db:DatabaseSync){
 db.exec(`DROP TRIGGER IF EXISTS assistant_cards_material_source_revoked;
  DROP TRIGGER IF EXISTS assistant_cards_material_source_deleted;
  DROP TRIGGER IF EXISTS assistant_cards_material_anchor_deleted;`);
}

/** Private version bodies and owner feedback are purged in the same transaction
 * as evidence deletion. Ordinary revisions mark historical versions stale;
 * identity/version receipts remain so a delayed replay cannot restore prose. */
export function invalidateAssistantCardEvidenceDb(db:DatabaseSync,ids?:readonly string[],deleted:boolean|'retired'=false):string[]{
 if(ids!==undefined&&!ids.length)return [];
 if(!hasCardLedger(db))return [];
 if(ids===undefined){
  const acceptedTasks=db.prepare("SELECT DISTINCT accepted_task_id FROM assistant_cards WHERE accepted_task_id IS NOT NULL AND state!='stale'").all().map(r=>String(r.accepted_task_id));
  const affected=db.prepare('SELECT id FROM assistant_cards').all().map(r=>String(r.id));
  if(!deleted){
   db.exec(`UPDATE assistant_cards SET state='stale',revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now');
    UPDATE assistant_card_versions SET stale=1;
    UPDATE assistant_card_feedback SET stale=1;`);
  }else{
   db.exec(`UPDATE assistant_cards SET state='stale',revision=revision+1,accepted_task_id=NULL,read_at=NULL,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now');
    DELETE FROM assistant_card_feedback;
    UPDATE assistant_card_versions SET private_json=NULL;`);
   db.prepare('DELETE FROM evidence_links WHERE owner_type=?').run(EVIDENCE_LINK_OWNER.assistantCard);
  }
  if(acceptedTasks.length)retireTaskRecordsByIds(db,acceptedTasks,{kind:'assistant.task'});
  return affected;
 }
 return deleted?retireCardVersionsAndFeedback(db,'item',ids):markCardVersionsAndFeedbackStale(db,'item',ids);
}

export function invalidateAssistantCardEvidence(store:Store,ids?:readonly string[],deleted:boolean|'retired'=false){
 return invalidateAssistantCardEvidenceDb(store.db,ids,deleted);
}

const LEGACY_CARD_TRIGGERS=[
 'assistant_cards_material_source_revoked',
 'assistant_cards_material_source_deleted',
 'assistant_cards_material_anchor_deleted',
 'assistant_cards_captures_deleted',
 'assistant_cards_file_chunks_deleted',
 'assistant_cards_memories_deleted',
 'assistant_cards_context_artifacts_deleted',
 'assistant_cards_memory_changed',
 'assistant_cards_task_stale',
 'assistant_cards_task_deleted',
 'assistant_accepted_task_card_changed',
 'assistant_accepted_task_card_deleted',
 'assistant_accepted_task_card_corrected',
 'assistant_accepted_task_work_stale',
 'assistant_cards_source_deleted',
 'assistant_cards_source_changed',
 'assistant_cards_evidence_source_revoked',
 'assistant_cards_evidence_source_deleted',
] as const;

// Support pre-cutover json: bodies in the same expression as the feed index.
export const activityClockSql=`julianday(json_extract(CASE WHEN substr(private_json,1,5)='json:' THEN substr(private_json,6) ELSE private_json END,'$.activity.at'))`;

/** Install on every vault open, including maintenance-only writers. */
export function installAssistantCards(store:Store){
 const db=store.db;
 db.exec(`${EVIDENCE_LINKS_DDL}
 CREATE TABLE IF NOT EXISTS assistant_cards(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,cursor_key TEXT NOT NULL,kind TEXT NOT NULL,matter_id TEXT,
  revision INTEGER NOT NULL,current_version TEXT NOT NULL,state TEXT NOT NULL,accepted_task_id TEXT,
  read_at TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS assistant_cards_revision ON assistant_cards(revision);
 CREATE INDEX IF NOT EXISTS assistant_cards_accepted_task ON assistant_cards(accepted_task_id) WHERE accepted_task_id IS NOT NULL;
 CREATE INDEX IF NOT EXISTS assistant_cards_feed ON assistant_cards(seq DESC) WHERE state!='stale';
 CREATE TABLE IF NOT EXISTS assistant_card_versions(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,card_id TEXT NOT NULL REFERENCES assistant_cards(id) ON DELETE CASCADE,
  version TEXT NOT NULL,request_hash TEXT NOT NULL,state TEXT NOT NULL,stale INTEGER NOT NULL DEFAULT 0,private_json TEXT,created_at TEXT NOT NULL,
  UNIQUE(card_id,version));
 CREATE INDEX IF NOT EXISTS assistant_cards_open_ideas ON assistant_cards(id,current_version)
  WHERE kind IN ('suggestion','question') AND state='open' AND accepted_task_id IS NULL;
 CREATE INDEX IF NOT EXISTS assistant_cards_created ON assistant_cards(julianday(created_at) DESC,id DESC) WHERE state!='stale';
 CREATE INDEX IF NOT EXISTS assistant_card_versions_activity ON assistant_card_versions(${activityClockSql} DESC,card_id DESC)
  WHERE stale=0 AND private_json IS NOT NULL AND ${activityClockSql} IS NOT NULL;
 CREATE INDEX IF NOT EXISTS assistant_card_versions_history ON assistant_card_versions(card_id,seq DESC);
 CREATE TABLE IF NOT EXISTS assistant_card_feedback(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,card_id TEXT NOT NULL,version TEXT NOT NULL,action TEXT NOT NULL,
  private_json TEXT,stale INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,FOREIGN KEY(card_id,version) REFERENCES assistant_card_versions(card_id,version) ON DELETE CASCADE);
 CREATE INDEX IF NOT EXISTS assistant_card_feedback_history ON assistant_card_feedback(card_id,seq);
 CREATE TABLE IF NOT EXISTS assistant_card_feedback_evidence(
  feedback_seq INTEGER NOT NULL REFERENCES assistant_card_feedback(seq) ON DELETE CASCADE,evidence_id TEXT NOT NULL,
  PRIMARY KEY(feedback_seq,evidence_id));
 CREATE INDEX IF NOT EXISTS assistant_card_feedback_evidence_original ON assistant_card_feedback_evidence(evidence_id,feedback_seq);
 CREATE TABLE IF NOT EXISTS assistant_card_feedback_context(
  feedback_seq INTEGER NOT NULL REFERENCES assistant_card_feedback(seq) ON DELETE CASCADE,source_id TEXT NOT NULL,
  PRIMARY KEY(feedback_seq,source_id));
 CREATE INDEX IF NOT EXISTS assistant_card_feedback_context_source ON assistant_card_feedback_context(source_id,feedback_seq);
 ${LEGACY_CARD_TRIGGERS.map(name=>`DROP TRIGGER IF EXISTS ${name};`).join('\n ')}
 DROP TABLE IF EXISTS assistant_card_evidence;
 DROP TABLE IF EXISTS assistant_card_context;`);
 store.registerStorage('assistant-cards',{
  assistant_cards:'length(CAST(id AS BLOB))+length(CAST(cursor_key AS BLOB))+length(CAST(kind AS BLOB))+coalesce(length(CAST(matter_id AS BLOB)),0)+length(CAST(current_version AS BLOB))+coalesce(length(CAST(accepted_task_id AS BLOB)),0)+256',
  assistant_card_versions:'length(CAST(card_id AS BLOB))+length(CAST(version AS BLOB))+length(CAST(request_hash AS BLOB))+coalesce(length(CAST(private_json AS BLOB)),0)+128',
  assistant_card_feedback:'length(CAST(card_id AS BLOB))+length(CAST(version AS BLOB))+length(CAST(action AS BLOB))+coalesce(length(CAST(private_json AS BLOB)),0)+128',
  assistant_card_feedback_evidence:'length(CAST(evidence_id AS BLOB))+64',
  assistant_card_feedback_context:'length(CAST(source_id AS BLOB))+64',
 });
 retireLegacyCardFeedbackScopes(store);
}

/** Idempotently wipe and drop the retired 1:1 feedback-scope shadow table on upgrade. */
export function retireLegacyCardFeedbackScopes(store:Store){
 const db=store.db;
 const inspect=()=>({
  hasTable:Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assistant_card_feedback_scopes'").get()),
  hasMeter:Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='storage_ledger_meters'").get())
   &&Boolean(db.prepare("SELECT 1 FROM storage_ledger_meters WHERE name='assistant_card_feedback_scopes' LIMIT 1").get()),
 });
 const initial=inspect();
 if(!initial.hasTable&&!initial.hasMeter)return;
 const own=!db.isTransaction,needSecureDelete=initial.hasTable&&own;
 const previousSecureDelete=needSecureDelete?Number((db.prepare('PRAGMA secure_delete').get() as {secure_delete?:number}|undefined)?.secure_delete??0):1;
 try{
  if(needSecureDelete&&!previousSecureDelete)db.exec('PRAGMA secure_delete=ON');
  if(own)db.exec('BEGIN IMMEDIATE');
  const live=inspect();
  if(live.hasTable){
   db.exec('DELETE FROM assistant_card_feedback_scopes');
   db.exec('DROP TABLE IF EXISTS assistant_card_feedback_scopes');
  }
  if(live.hasMeter)db.prepare("DELETE FROM storage_ledger_meters WHERE name='assistant_card_feedback_scopes'").run();
  if(own)db.exec('COMMIT');
 }catch(error){
  if(own&&db.isTransaction)db.exec('ROLLBACK');
  throw error;
 }finally{
  if(needSecureDelete&&!previousSecureDelete)db.exec('PRAGMA secure_delete=OFF');
 }
}
