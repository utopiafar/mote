import {createHash} from 'node:crypto';
import type {SourceContextDeclaration} from '@mote/shared';
import type {FileStore} from './files.js';
import type {EvidenceStore as Store} from './evidence-store.js';

function summaryHash(files:FileStore,id:string,context?:SourceContextDeclaration){
  const hash=createHash('sha256');
  if(context)hash.update(JSON.stringify({sourceContext:context}));
  for(const record of files.preferredChunks(id))hash.update(JSON.stringify([record.id,record.ocrText,record.fileEvidence]));
  return hash.digest('hex');
}

/** Stable transcript and confirmed speaker attribution fingerprint only; source
 * description updates apply forward-only and do not invalidate finished summaries. */
export function fileSummaryTranscriptFingerprint(files:FileStore,id:string){
  return summaryHash(files,id);
}

/** A summary depends on the complete preferred transcript and owner-confirmed
 * speaker attribution, plus the source context active when the run starts. */
export function fileSummaryInputFingerprint(files:FileStore,id:string){
  const version=files.version(id),context=files.sources.contexts.identity(version.source_id);
  return summaryHash(files,id,context);
}

/** Legacy summaries saved before transcriptFingerprint was stored remain valid
 * when only the source description version advanced while transcript chunks did not. */
export function fileSummaryInputFingerprintCurrent(files:FileStore,id:string,storedFingerprint:unknown):boolean {
  if(typeof storedFingerprint!=='string'||!storedFingerprint)return false;
  if(storedFingerprint===fileSummaryInputFingerprint(files,id)||storedFingerprint===fileSummaryTranscriptFingerprint(files,id))return true;
  const sourceId=files.version(id).source_id;
  const rows=files.store.db.prepare("SELECT CAST(revision AS INTEGER) AS version,content_text AS fingerprint FROM item_artifacts WHERE kind='source_context_declaration' AND item_id=?").all(sourceId) as {version:number;fingerprint:string}[];
  return rows.some(row=>storedFingerprint===summaryHash(files,id,{sourceId,version:Number(row.version),fingerprint:String(row.fingerprint)}));
}

/** Called in the same transaction as a transcript/attribution mutation. The
 * engine separately checks the pinned fingerprint before accepting late work. */
export function invalidateFileSummary(store:Store,id:string){
  store.db.prepare("UPDATE file_artifacts SET current=0 WHERE capture_id=? AND kind='summary' AND current=1").run(id);
  store.db.prepare("UPDATE file_jobs SET summary_state='waiting',available_at=0,error=NULL WHERE capture_id=? AND summary_state!='cancelled'").run(id);
}
