import type {DatabaseSync} from 'node:sqlite';
import type {EvidenceStore as Store} from './evidence-store.js';
import {EVIDENCE_LINKS_DDL} from './unified-storage.js';
import {EVIDENCE_LINK_OWNER,EVIDENCE_LINK_ROLE,deleteEvidenceLinksByOwner,hasEvidenceLinksTable} from './evidence-links.js';
import {sourceContextFieldsChanged} from './assistant-card-storage.js';

function hasTable(db:DatabaseSync,name:string):boolean{
 return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function hasCommitmentLedger(db:DatabaseSync):boolean{
 return hasTable(db,'assistant_commitments')&&hasTable(db,'assistant_commitment_events')&&hasEvidenceLinksTable(db);
}

/** A correction refers to a specific timeline item. If that item is retired,
 * its corrections cannot remain as independent derived prose. Receipts stay
 * behind to reject a late replay of a removed item. */
function retireCommitmentEvents(db:DatabaseSync,directEventIds:readonly string[],erase:boolean):string[]{
 if(!directEventIds.length||!hasCommitmentLedger(db))return [];
 const directJson=JSON.stringify([...new Set(directEventIds)]);
 const affected=db.prepare(
  'SELECT event_id,commitment_id,stale,private_json FROM assistant_commitment_events WHERE event_id IN (SELECT value FROM json_each(?)) OR target_event_id IN (SELECT value FROM json_each(?))',
 ).all(directJson,directJson) as Array<{event_id:string;commitment_id:string;stale:number;private_json:string|null}>;
 if(!affected.length)return [];
 const affectedEventIds=affected.map(r=>r.event_id);
 const eligible=affected.filter(r=>erase?(r.stale===0||r.private_json!==null):r.stale===0);
 const affectedCommitments=[...new Set(eligible.map(r=>r.commitment_id))];
 if(affectedCommitments.length){
  db.prepare(
   `UPDATE assistant_commitments SET revision=revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE id IN (SELECT value FROM json_each(?))`,
  ).run(JSON.stringify(affectedCommitments));
 }
 if(eligible.length){
  db.prepare(
   `UPDATE assistant_commitment_events SET stale=1${erase?',private_json=NULL':''}
    WHERE event_id IN (SELECT value FROM json_each(?))`,
  ).run(JSON.stringify(eligible.map(r=>r.event_id)));
 }
 if(erase){
  deleteEvidenceLinksByOwner(db,EVIDENCE_LINK_OWNER.assistantCommitmentEvent,affectedEventIds);
 }
 return affectedEventIds;
}

/** Called from the same transaction as evidence retirement. Ordinary version
 * changes leave historical private bodies stale; deletion/withdrawal erases
 * only the affected entries and their corrections. */
export function invalidateAssistantCommitmentEvidenceDb(db:DatabaseSync,ids?:readonly string[],deleted:boolean|'retired'=false):string[]{
 if(ids!==undefined&&!ids.length)return [];
 if(!hasCommitmentLedger(db))return [];
 const direct=ids===undefined
  ?db.prepare(
     'SELECT DISTINCT owner_id FROM evidence_links WHERE owner_type=? AND role=?',
    ).all(EVIDENCE_LINK_OWNER.assistantCommitmentEvent,EVIDENCE_LINK_ROLE.evidence).map(r=>String(r.owner_id))
  :db.prepare(
     "SELECT DISTINCT owner_id FROM evidence_links WHERE owner_type=? AND target_type IN ('item','capture') AND role=? AND target_id IN (SELECT value FROM json_each(?))",
    ).all(EVIDENCE_LINK_OWNER.assistantCommitmentEvent,EVIDENCE_LINK_ROLE.evidence,JSON.stringify([...new Set(ids)])).map(r=>String(r.owner_id));
 return retireCommitmentEvents(db,direct,Boolean(deleted));
}

export function invalidateAssistantCommitmentEvidence(store:Store,ids?:readonly string[],deleted:boolean|'retired'=false){
 return invalidateAssistantCommitmentEvidenceDb(store.db,ids,deleted);
}

/** Explicit replacement for `assistant_commitments_source_changed`. */
export function onSourceConnectionChangedForCommitments(
 db:DatabaseSync,
 sourceId:string,
 previous:Record<string,unknown>|undefined,
 next:Record<string,unknown>|undefined,
):void{
 if(!hasCommitmentLedger(db)||!sourceContextFieldsChanged(previous,next))return;
 const direct=db.prepare(
  "SELECT DISTINCT owner_id FROM evidence_links WHERE owner_type=? AND target_type='source' AND role=? AND target_id=?",
 ).all(EVIDENCE_LINK_OWNER.assistantCommitmentEvent,EVIDENCE_LINK_ROLE.context,sourceId).map(r=>String(r.owner_id));
 retireCommitmentEvents(db,direct,false);
}

/** Explicit replacement for `assistant_commitments_source_deleted`. */
export function onSourceConnectionDeletedForCommitments(db:DatabaseSync,sourceId:string):void{
 if(!hasCommitmentLedger(db))return;
 const direct=db.prepare(
  "SELECT DISTINCT owner_id FROM evidence_links WHERE owner_type=? AND target_type='source' AND role=? AND target_id=?",
 ).all(EVIDENCE_LINK_OWNER.assistantCommitmentEvent,EVIDENCE_LINK_ROLE.context,sourceId).map(r=>String(r.owner_id));
 retireCommitmentEvents(db,direct,true);
}

const LEGACY_COMMITMENT_TRIGGERS=[
 'assistant_commitments_captures_deleted',
 'assistant_commitments_file_chunks_deleted',
 'assistant_commitments_memories_deleted',
 'assistant_commitments_context_artifacts_deleted',
 'assistant_commitments_memory_changed',
 'assistant_commitments_source_deleted',
 'assistant_commitments_source_changed',
] as const;

/** Installed for every vault writer, including maintenance-only processes. */
export function installAssistantCommitments(store:Store){
 const db=store.db;
 db.exec(`${EVIDENCE_LINKS_DDL}
 CREATE TABLE IF NOT EXISTS assistant_commitments(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,cursor_key TEXT NOT NULL,revision INTEGER NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS assistant_commitments_revision ON assistant_commitments(revision);
 CREATE TABLE IF NOT EXISTS assistant_commitment_events(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,event_id TEXT NOT NULL UNIQUE,commitment_id TEXT NOT NULL REFERENCES assistant_commitments(id) ON DELETE CASCADE,
  target_event_id TEXT,request_hash TEXT NOT NULL,stale INTEGER NOT NULL DEFAULT 0,private_json TEXT,created_at TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS assistant_commitment_events_timeline ON assistant_commitment_events(commitment_id,seq);
 CREATE INDEX IF NOT EXISTS assistant_commitment_events_target ON assistant_commitment_events(target_event_id);
 ${LEGACY_COMMITMENT_TRIGGERS.map(name=>`DROP TRIGGER IF EXISTS ${name};`).join('\n ')}
 DROP TABLE IF EXISTS assistant_commitment_evidence;
 DROP TABLE IF EXISTS assistant_commitment_context;`);
 store.registerStorage('assistant-commitments',{
  assistant_commitments:'length(CAST(id AS BLOB))+length(CAST(cursor_key AS BLOB))+128',
  assistant_commitment_events:'length(CAST(event_id AS BLOB))+length(CAST(commitment_id AS BLOB))+coalesce(length(CAST(target_event_id AS BLOB)),0)+length(CAST(request_hash AS BLOB))+coalesce(length(CAST(private_json AS BLOB)),0)+128',
 });
}
