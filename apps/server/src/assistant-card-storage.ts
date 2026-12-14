import type {EvidenceStore as Store} from './evidence-store.js';
import {retireTaskRecordsSql} from './task-evidence.js';

/** A version and its feedback can outlive its current projection. Cleanup also
 * increments the card revision when only historical material was affected, so
 * an analysis based on the old history cannot overwrite the corrected state. */
function retirementStatements(selection:string,versionTable='assistant_card_evidence',feedbackTable='assistant_card_feedback_evidence'){
 const versions=`SELECT card_id,version FROM ${versionTable} WHERE ${selection}`;
 const feedback=`SELECT feedback_seq FROM ${feedbackTable} WHERE ${selection}`;
 const affected=`SELECT card_id FROM ${versionTable} WHERE ${selection} UNION SELECT f.card_id FROM assistant_card_feedback f WHERE f.seq IN (${feedback})`;
 const other=versionTable==='assistant_card_evidence'?'assistant_card_context':'assistant_card_evidence';
 const current=`(id,current_version) IN (${versions})`;
 return [
  `UPDATE assistant_cards SET state=CASE WHEN ${current} THEN 'stale' ELSE state END,
   accepted_task_id=CASE WHEN ${current} THEN NULL ELSE accepted_task_id END,
   read_at=CASE WHEN ${current} THEN NULL ELSE read_at END,revision=revision+1,
   updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id IN (${affected})`,
  `DELETE FROM assistant_card_feedback WHERE (card_id,version) IN (${versions}) OR seq IN (${feedback})`,
  `UPDATE assistant_card_versions SET private_json=NULL WHERE (card_id,version) IN (${versions})`,
  `DELETE FROM ${other} WHERE (card_id,version) IN (${versions})`,
  `DELETE FROM ${versionTable} WHERE (card_id,version) IN (${versions})`,
 ];
}

/** A source can supply an original without contributing a source-context pin. */
function sourceEvidence(sourceId:string){
 return `SELECT c.id FROM captures c JOIN (
    SELECT evidence_id FROM assistant_card_evidence UNION SELECT evidence_id FROM assistant_card_feedback_evidence
  ) d ON d.evidence_id=c.id WHERE json_extract(c.json,'$.provenance.sourceId')=${sourceId}
  UNION SELECT capture_id FROM source_versions WHERE source_id=${sourceId}
  UNION SELECT c.id FROM file_chunks c JOIN file_versions v ON v.capture_id=c.capture_id WHERE v.source_id=${sourceId}`;
}

function markCardEvidenceStale(evidence:string){
 const versions=`SELECT e.card_id,e.version FROM assistant_card_evidence e JOIN assistant_card_versions v USING(card_id,version)
  WHERE v.stale=0 AND e.evidence_id IN (${evidence})`;
 const feedback=`SELECT e.feedback_seq FROM assistant_card_feedback_evidence e JOIN assistant_card_feedback f ON f.seq=e.feedback_seq
  WHERE f.stale=0 AND e.evidence_id IN (${evidence})`;
 return `UPDATE assistant_cards SET state=CASE WHEN (id,current_version) IN (${versions}) THEN 'stale' ELSE state END,
   revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
   WHERE id IN (SELECT card_id FROM (${versions}) UNION SELECT card_id FROM assistant_card_feedback WHERE seq IN (${feedback}));
  UPDATE assistant_card_versions SET stale=1 WHERE stale=0 AND (card_id,version) IN (${versions});
  UPDATE assistant_card_feedback SET stale=1 WHERE stale=0 AND seq IN (${feedback});`;
}

/** Formal Material tables are optional in a maintenance-only vault. Once
 * installed, their triggers persist for every writer of that vault. */
export function installAssistantCardMaterialVisibility(db:Store['db']){
 const anchors=(sourceId:string)=>`SELECT e.id FROM material_evidence e JOIN material_heads h ON h.id=e.material_id WHERE h.source_id=${sourceId}`;
 db.exec(`CREATE TRIGGER IF NOT EXISTS assistant_cards_material_source_revoked AFTER UPDATE OF json ON source_connections
  WHEN ${sourceAccessRevoked} BEGIN ${markCardEvidenceStale(anchors('new.id'))} END;
 CREATE TRIGGER IF NOT EXISTS assistant_cards_material_source_deleted BEFORE DELETE ON source_connections BEGIN
  ${retirementStatements(`evidence_id IN (${anchors('old.id')})`).join(';')}; END;
 CREATE TRIGGER IF NOT EXISTS assistant_cards_material_anchor_deleted BEFORE DELETE ON material_evidence BEGIN
  ${retirementStatements('evidence_id=old.id').join(';')}; END;`);
}

const sourceAccessRevoked=`(json_extract(old.json,'$.enabled')=1 AND json_extract(new.json,'$.enabled')=0)
 OR (json_extract(old.json,'$.retention')!='reference' AND json_extract(new.json,'$.retention')='reference')`;

/** Private version bodies and owner feedback are purged in the same transaction
 * as evidence deletion. Ordinary revisions mark historical versions stale;
 * identity/version receipts remain so a delayed replay cannot restore prose. */
export function invalidateAssistantCardEvidence(store:Store,ids?:readonly string[],deleted:boolean|'retired'=false){
 if(ids!==undefined&&!ids.length)return;
 const db=store.db,selection=ids===undefined?'1':'evidence_id IN (SELECT value FROM json_each(?1))';
 const params=ids===undefined?[]:[JSON.stringify(ids)];
 if(!deleted){
  const versions=`SELECT e.card_id,e.version FROM assistant_card_evidence e JOIN assistant_card_versions v ON v.card_id=e.card_id AND v.version=e.version WHERE v.stale=0 AND ${ids===undefined?'1':"e.evidence_id IN (SELECT value FROM json_each(?1))"}`;
  const feedback=`SELECT f.seq FROM assistant_card_feedback f JOIN assistant_card_feedback_evidence e ON e.feedback_seq=f.seq WHERE f.stale=0 AND ${ids===undefined?'1':"e.evidence_id IN (SELECT value FROM json_each(?1))"}`;
  const affected=ids===undefined?'SELECT id FROM assistant_cards':`SELECT card_id FROM (${versions}) UNION SELECT card_id FROM assistant_card_feedback WHERE seq IN (${feedback})`;
  const current=ids===undefined?'1':`(id,current_version) IN (${versions})`;
  db.prepare(`UPDATE assistant_cards SET state=CASE WHEN ${current} THEN 'stale' ELSE state END,revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id IN (${affected})`).run(...params);
  db.prepare(`UPDATE assistant_card_versions SET stale=1 WHERE ${ids===undefined?'1':`(card_id,version) IN (SELECT card_id,version FROM assistant_card_evidence WHERE ${selection})`}`).run(...params);
  db.prepare(`UPDATE assistant_card_feedback SET stale=1 WHERE ${ids===undefined?'1':`seq IN (SELECT feedback_seq FROM assistant_card_feedback_evidence WHERE ${selection})`}`).run(...params);
  return;
 }
 if(ids===undefined){
  db.exec(`UPDATE assistant_cards SET state='stale',revision=revision+1,accepted_task_id=NULL,read_at=NULL,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now');
   DELETE FROM assistant_card_feedback; UPDATE assistant_card_versions SET private_json=NULL; DELETE FROM assistant_card_evidence; DELETE FROM assistant_card_context;`);
 }else for(const statement of retirementStatements(selection))db.prepare(statement).run(...params);
}

/** Install on every vault open, including maintenance-only writers. */
export function installAssistantCards(store:Store){
 const db=store.db;
 db.exec(`CREATE TABLE IF NOT EXISTS assistant_cards(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,cursor_key TEXT NOT NULL,kind TEXT NOT NULL,matter_id TEXT,
  revision INTEGER NOT NULL,current_version TEXT NOT NULL,state TEXT NOT NULL,accepted_task_id TEXT,
  read_at TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS assistant_cards_revision ON assistant_cards(revision);
 CREATE INDEX IF NOT EXISTS assistant_cards_accepted_task ON assistant_cards(accepted_task_id) WHERE accepted_task_id IS NOT NULL;
 CREATE TABLE IF NOT EXISTS assistant_card_versions(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,card_id TEXT NOT NULL REFERENCES assistant_cards(id) ON DELETE CASCADE,
  version TEXT NOT NULL,request_hash TEXT NOT NULL,state TEXT NOT NULL,stale INTEGER NOT NULL DEFAULT 0,private_json TEXT,created_at TEXT NOT NULL,
  UNIQUE(card_id,version));
 CREATE INDEX IF NOT EXISTS assistant_card_versions_history ON assistant_card_versions(card_id,seq DESC);
 CREATE TABLE IF NOT EXISTS assistant_card_evidence(
  card_id TEXT NOT NULL,version TEXT NOT NULL,evidence_id TEXT NOT NULL,
  PRIMARY KEY(card_id,version,evidence_id),FOREIGN KEY(card_id,version) REFERENCES assistant_card_versions(card_id,version) ON DELETE CASCADE);
 CREATE INDEX IF NOT EXISTS assistant_card_evidence_original ON assistant_card_evidence(evidence_id,card_id,version);
 CREATE TABLE IF NOT EXISTS assistant_card_context(
  card_id TEXT NOT NULL,version TEXT NOT NULL,source_id TEXT NOT NULL,
  PRIMARY KEY(card_id,version,source_id),FOREIGN KEY(card_id,version) REFERENCES assistant_card_versions(card_id,version) ON DELETE CASCADE);
 CREATE INDEX IF NOT EXISTS assistant_card_context_source ON assistant_card_context(source_id,card_id,version);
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
 CREATE INDEX IF NOT EXISTS assistant_card_feedback_context_source ON assistant_card_feedback_context(source_id,feedback_seq);`);
 for(const table of ['captures','file_chunks','memories'])db.exec(`CREATE TRIGGER IF NOT EXISTS assistant_cards_${table}_deleted BEFORE DELETE ON ${table} BEGIN ${retirementStatements('evidence_id=old.id').join(';')}; END;`);
 db.exec(`DROP TRIGGER IF EXISTS assistant_cards_context_artifacts_deleted;
 CREATE TRIGGER assistant_cards_context_artifacts_deleted BEFORE DELETE ON item_artifacts WHEN old.kind='ctx_artifact' BEGIN ${retirementStatements('evidence_id=old.id').join(';')}; END;`);
 db.exec(`CREATE TRIGGER IF NOT EXISTS assistant_cards_memory_changed AFTER UPDATE OF json ON memories WHEN new.json IS NOT old.json BEGIN
  UPDATE assistant_cards SET state=CASE WHEN (id,current_version) IN (SELECT card_id,version FROM assistant_card_evidence WHERE evidence_id=new.id) THEN 'stale' ELSE state END,
   revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id IN (
    SELECT e.card_id FROM assistant_card_evidence e JOIN assistant_card_versions v ON v.card_id=e.card_id AND v.version=e.version WHERE e.evidence_id=new.id AND v.stale=0
    UNION SELECT f.card_id FROM assistant_card_feedback f JOIN assistant_card_feedback_evidence e ON e.feedback_seq=f.seq WHERE e.evidence_id=new.id AND f.stale=0);
  UPDATE assistant_card_versions SET stale=1 WHERE (card_id,version) IN (SELECT card_id,version FROM assistant_card_evidence WHERE evidence_id=new.id);
  UPDATE assistant_card_feedback SET stale=1 WHERE seq IN (SELECT feedback_seq FROM assistant_card_feedback_evidence WHERE evidence_id=new.id);
 END;`);
 // An accepted task has its own evidence scope and lifecycle. If it retires,
 // remove the link without treating task text as card evidence.
 db.exec(`CREATE TRIGGER IF NOT EXISTS assistant_cards_task_stale AFTER UPDATE OF state ON task_records
 WHEN new.state='stale' AND old.state!='stale' BEGIN
  UPDATE assistant_cards SET accepted_task_id=NULL,revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE accepted_task_id=new.id;
 END;
 CREATE TRIGGER IF NOT EXISTS assistant_cards_task_deleted BEFORE DELETE ON task_records BEGIN
  UPDATE assistant_cards SET accepted_task_id=NULL,revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE accepted_task_id=old.id;
 END;`);
 // A suggestion's content and source declarations are part of the accepted
 // task's input. Retire that private input if the suggestion is superseded,
 // withdrawn or explicitly corrected; an old worker cannot publish over it.
 db.exec(`CREATE TRIGGER IF NOT EXISTS assistant_accepted_task_card_changed AFTER UPDATE OF state,current_version ON assistant_cards
 WHEN old.accepted_task_id IS NOT NULL AND (new.state='stale' AND old.state!='stale' OR new.current_version!=old.current_version) BEGIN
  ${retireTaskRecordsSql("SELECT id FROM task_records WHERE id=old.accepted_task_id AND kind='assistant.task'")}
 END;
 CREATE TRIGGER IF NOT EXISTS assistant_accepted_task_card_deleted BEFORE DELETE ON assistant_cards
 WHEN old.accepted_task_id IS NOT NULL BEGIN
  ${retireTaskRecordsSql("SELECT id FROM task_records WHERE id=old.accepted_task_id AND kind='assistant.task'")}
 END;
 CREATE TRIGGER IF NOT EXISTS assistant_accepted_task_card_corrected AFTER INSERT ON assistant_card_feedback
 WHEN new.action='correct' BEGIN
  ${retireTaskRecordsSql("SELECT t.id FROM task_records t JOIN assistant_cards c ON c.accepted_task_id=t.id WHERE c.id=new.card_id AND t.kind='assistant.task'")}
 END;
 CREATE TRIGGER IF NOT EXISTS assistant_accepted_task_work_stale AFTER UPDATE OF state ON task_records
 WHEN new.kind='assistant.task' AND new.state='stale' AND old.state!='stale' BEGIN
  ${retireTaskRecordsSql("SELECT id FROM task_records WHERE operation_id=new.operation_id AND kind IN ('batch','batch.item')")}
 END;`);
 // Metadata and owner declarations are separate from original captures. Track
 // their identities without ever treating them as new evidence or permission.
 db.exec(`CREATE TRIGGER IF NOT EXISTS assistant_cards_source_deleted BEFORE DELETE ON source_connections BEGIN
  ${retirementStatements('source_id=old.id','assistant_card_context','assistant_card_feedback_context').join(';')}; END;
 DROP TRIGGER IF EXISTS assistant_cards_source_changed;
 CREATE TRIGGER assistant_cards_source_changed AFTER UPDATE OF json ON source_connections
 WHEN json_extract(old.json,'$.kind') IS NOT json_extract(new.json,'$.kind')
   OR json_extract(old.json,'$.deviceId') IS NOT json_extract(new.json,'$.deviceId')
   OR json_extract(old.json,'$.retention') IS NOT json_extract(new.json,'$.retention')
   OR json_extract(old.json,'$.enabled') IS NOT json_extract(new.json,'$.enabled')
   OR json_extract(old.json,'$.sourceContext') IS NOT json_extract(new.json,'$.sourceContext')
   OR json_extract(old.json,'$.ownerRelation') IS NOT json_extract(new.json,'$.ownerRelation') BEGIN
  UPDATE assistant_cards SET state=CASE WHEN (id,current_version) IN (SELECT card_id,version FROM assistant_card_context WHERE source_id=new.id) THEN 'stale' ELSE state END,
   revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id IN (
    SELECT c.card_id FROM assistant_card_context c JOIN assistant_card_versions v ON v.card_id=c.card_id AND v.version=c.version WHERE c.source_id=new.id AND v.stale=0
    UNION SELECT f.card_id FROM assistant_card_feedback f JOIN assistant_card_feedback_context c ON c.feedback_seq=f.seq WHERE c.source_id=new.id AND f.stale=0);
  UPDATE assistant_card_versions SET stale=1 WHERE (card_id,version) IN (SELECT card_id,version FROM assistant_card_context WHERE source_id=new.id);
  UPDATE assistant_card_feedback SET stale=1 WHERE seq IN (SELECT feedback_seq FROM assistant_card_feedback_context WHERE source_id=new.id);
 END;`);
 db.exec(`CREATE INDEX IF NOT EXISTS assistant_cards_feed ON assistant_cards(seq DESC) WHERE state!='stale';
 CREATE TRIGGER IF NOT EXISTS assistant_cards_evidence_source_revoked AFTER UPDATE OF json ON source_connections
  WHEN ${sourceAccessRevoked} BEGIN ${markCardEvidenceStale(sourceEvidence('new.id'))} END;
 CREATE TRIGGER IF NOT EXISTS assistant_cards_evidence_source_deleted BEFORE DELETE ON source_connections BEGIN
  ${retirementStatements(`evidence_id IN (${sourceEvidence('old.id')})`).join(';')}; END;`);
 store.registerStorage('assistant-cards',{
  assistant_cards:'length(CAST(id AS BLOB))+length(CAST(cursor_key AS BLOB))+length(CAST(kind AS BLOB))+coalesce(length(CAST(matter_id AS BLOB)),0)+length(CAST(current_version AS BLOB))+coalesce(length(CAST(accepted_task_id AS BLOB)),0)+256',
  assistant_card_versions:'length(CAST(card_id AS BLOB))+length(CAST(version AS BLOB))+length(CAST(request_hash AS BLOB))+coalesce(length(CAST(private_json AS BLOB)),0)+128',
  assistant_card_evidence:'length(CAST(card_id AS BLOB))+length(CAST(version AS BLOB))+length(CAST(evidence_id AS BLOB))+64',
  assistant_card_context:'length(CAST(card_id AS BLOB))+length(CAST(version AS BLOB))+length(CAST(source_id AS BLOB))+64',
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
  // Re-check under the writer lock so concurrent vault opens remain idempotent.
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
