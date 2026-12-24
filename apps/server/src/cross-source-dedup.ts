import {captureRangeSql} from './file-access.js';
import {PgParams} from './pg-evidence.js';
import {ingestSourcePrecedence} from './ingest-pipeline.js';
import type {EvidenceStore as Store} from './evidence-store.js';

export interface CanonicalDuplicateMatch {
  readonly canonicalCaptureId:string;
  readonly canonicalSourceId:string;
  readonly objectHash:string;
}


/** Compare only currently readable copies. Never return a source identity from a paused grant. */
async function duplicates(store:Pick<Store,'db'>,ids?:readonly string[]){
  const rows=await store.db.all<{id:string;source_id:string;kind:string;asset_hash:string;occurred_at:Date}>(`
    SELECT i.id,f.source_id,s.kind,f.asset_hash,i.occurred_at
    FROM files f JOIN items i ON i.id=f.id JOIN sources s ON s.id=f.source_id
    WHERE f.asset_hash IS NOT NULL AND ($1::text[] IS NULL OR f.asset_hash IN (SELECT asset_hash FROM files WHERE id=ANY($1)))
      AND ${captureRangeSql(store.db,{},new PgParams()).where} ORDER BY i.occurred_at,f.source_id,i.id`,[ids??null]);
  const winners=new Map<string,typeof rows[number]>();
  for(const r of rows){
    const prev=winners.get(r.asset_hash);
    if(!prev||ingestSourcePrecedence(r.kind)<ingestSourcePrecedence(prev.kind))winners.set(r.asset_hash,r);
  }
  const result=new Map<string,CanonicalDuplicateMatch>(),wanted=ids&&new Set(ids);
  for(const r of rows){
    const winner=winners.get(r.asset_hash)!;
    if(winner.source_id!==r.source_id&&(!wanted||wanted.has(r.id)))
      result.set(r.id,{canonicalCaptureId:winner.id,canonicalSourceId:winner.source_id,objectHash:r.asset_hash});
  }
  return result;
}
export async function findCanonicalDuplicateCapture(store:Store,captureId:string){
  return (await duplicates(store,[captureId])).get(captureId);
}
export async function listShadowedCaptureIds(store:Pick<Store,'db'>,restrictTo?:readonly string[]){
  return new Set((await duplicates(store,restrictTo)).keys());
}
export async function findShadowedMaterialDuplicate(store:Store,captureIds:readonly string[]){
  if(!captureIds.length)return;
  const matches=await duplicates(store,captureIds);
  if(captureIds.every(id=>matches.has(id)))return matches.get(captureIds[0]);
}
