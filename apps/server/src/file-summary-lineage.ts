import {createHash} from 'node:crypto';
import type {SourceContextDeclaration} from '@mote/shared';
import type {FileStore} from './files.js';
import type {EvidenceStore as Store} from './evidence-store.js';
import {recordUpsertChange} from './retirement-hooks.js';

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
  const current=files.sources.contexts.identity(sourceId);
  return Boolean(current&&storedFingerprint===summaryHash(files,id,current));
}

/** Called in the same transaction as a transcript/attribution mutation. The
 * engine separately checks the pinned fingerprint before accepting late work. */
export function invalidateFileSummary(store:Store,id:string){
  const changed=store.db.prepare("UPDATE item_outputs SET current=0 WHERE item_id=? AND kind='file_artifact' AND revision='summary' AND current=1").run(id).changes;
  if(changed)recordUpsertChange(store.db,id);
  store.db.prepare("UPDATE pipeline_work_queue SET content_text='waiting',metadata_json=json_set(metadata_json,'$.available_at',0,'$.error',NULL),updated_at=? WHERE id=? AND kind='file_job' AND content_text!='cancelled'").run(new Date().toISOString(),'fj:'+id);
}
