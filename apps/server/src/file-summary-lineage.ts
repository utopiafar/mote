import {createHash} from 'node:crypto';
import type {SourceContextDeclaration} from '@mote/shared';
import type {FileStore} from './files.js';
import type {EvidenceStore as Store} from './evidence-store.js';
import {writeChanges} from './pg-evidence.js';

async function summaryHash(files:FileStore,id:string,context?:SourceContextDeclaration){
  const hash=createHash('sha256');
  if(context)hash.update(JSON.stringify({sourceContext:context}));
  for(const record of await files.preferredChunks(id))hash.update(JSON.stringify([record.id,record.ocrText,record.fileEvidence]));
  return hash.digest('hex');
}

/** Stable transcript and confirmed speaker attribution fingerprint only; source
 * description updates apply forward-only and do not invalidate finished summaries. */
export async function fileSummaryTranscriptFingerprint(files:FileStore,id:string){
  return await summaryHash(files,id);
}

/** A summary depends on the complete preferred transcript and owner-confirmed
 * speaker attribution, plus the source context active when the run starts. */
export async function fileSummaryInputFingerprint(files:FileStore,id:string){
  const version=await files.version(id),context=await files.sources.contexts.identity(version.source_id);
  return await summaryHash(files,id,context);
}

/** Legacy summaries saved before transcriptFingerprint was stored remain valid
 * when only the source description version advanced while transcript chunks did not. */
export async function fileSummaryInputFingerprintCurrent(files:FileStore,id:string,storedFingerprint:unknown):Promise<boolean> {
  if(typeof storedFingerprint!=='string'||!storedFingerprint)return false;
  if(storedFingerprint===await fileSummaryInputFingerprint(files,id)||storedFingerprint===await fileSummaryTranscriptFingerprint(files,id))return true;
  const sourceId=(await files.version(id)).source_id;
  const current=await files.sources.contexts.identity(sourceId);
  return Boolean(current&&storedFingerprint===await summaryHash(files,id,current));
}

/** Called in the same transaction as a transcript/attribution mutation. The
 * engine separately checks the pinned fingerprint before accepting late work. */
export async function invalidateFileSummary(store:Store,id:string){
  await store.db.transaction(async tx=>{
    const changed=await tx.run("UPDATE item_outputs SET current=false WHERE item_id=$1 AND kind='file_artifact' AND revision='summary' AND current",[id]);
    if(changed.changes)await writeChanges(tx,[id],'upsert');
    await tx.run(`UPDATE pipeline_work_queue SET content_text='waiting',
      metadata_json=metadata_json || '{"available_at":0,"error":null}',updated_at=now()
      WHERE id=$1 AND kind='file_job' AND content_text!='cancelled'`,['fj:'+id]);
  });
}
