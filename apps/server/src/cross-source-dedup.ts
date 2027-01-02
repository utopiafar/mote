import {captureRangeSql} from './file-access.js';
import {consistentArchive} from './assets.js';
import {PgParams} from './pg-evidence.js';
import {ingestSourcePrecedence} from './ingest-pipeline.js';
import type {EvidenceStore as Store} from './evidence-store.js';

export interface CanonicalDuplicateMatch {
  readonly canonicalCaptureId:string;
  readonly canonicalSourceId:string;
  readonly objectHash:string;
}

type DuplicateRow={id:string;source_id:string;kind:string;asset_hash:string;occurred_at:Date};
/** Compare only currently readable copies. Never return a source identity from a paused grant. */
async function duplicates(store:Pick<Store,'db'>,ids?:readonly string[]){
  const rows=await store.db.all<DuplicateRow>(`
    SELECT i.id,f.source_id,s.kind,f.asset_hash,i.occurred_at
    FROM files f JOIN items i ON i.id=f.id JOIN sources s ON s.id=f.source_id
    WHERE f.asset_hash IS NOT NULL AND ($1::text[] IS NULL OR f.asset_hash IN (SELECT asset_hash FROM files WHERE id=ANY($1)))
      AND ${captureRangeSql(store.db,{},new PgParams()).where} ORDER BY i.occurred_at,f.source_id,i.id`,[ids??null]);
  return canonicalMatches(rows,ids);
}

// Plain imports keep the original in the archive, separate from file processing.
// Require the direct archive receipt for both copies and the same decoder part.
export async function findArchivedDocumentDuplicate(store:Store,captureId:string,fileId:string,excludedSourceIds:readonly string[]=[]){
  const rows=await store.db.all<DuplicateRow>(`
    SELECT i.id,i.source_id,s.kind,f.asset_hash,i.occurred_at
    FROM items t JOIN items original ON original.id=t.payload_json#>>'{provenance,document,fileId}'
    JOIN items f ON f.asset_hash=original.asset_hash
    JOIN file_control_state link ON link.content_text=f.id AND link.kind='capture_file' AND link.current
    JOIN items i ON i.id=link.item_id JOIN sources s ON s.id=i.source_id
    WHERE t.id=$1 AND original.id=$2 AND original.kind='archived_file' AND i.source_id<>ALL($3::text[])
      AND f.kind='archived_file' AND f.deleted_at IS NULL AND NOT f.privacy_excluded AND ${consistentArchive}
      AND link.metadata_json->>'fileId'=f.id AND link.metadata_json->>'hash'=f.asset_hash
      AND i.capture_source='file' AND i.payload_json#>>'{provenance,layer}'='original'
      AND i.payload_json#>>'{provenance,document,fileId}'=f.id
      AND i.payload_json#>>'{provenance,document,path}'=f.metadata_json->>'relativePath'
      AND i.external_id=(f.metadata_json->>'relativePath')||substring(t.external_id FROM ':[0-9]+$')
      AND i.payload_json#>>'{provenance,document,originalMetadata,decoder}' IN ('utf8-v2','document-v1')
      AND (i.payload_json#>'{provenance,document}')-'path'-'fileId'=(t.payload_json#>'{provenance,document}')-'path'-'fileId'
      AND i.revision=t.revision AND i.body_text=t.body_text
      AND NOT EXISTS(SELECT FROM file_control_state other WHERE other.item_id=i.id AND other.kind='capture_file'
        AND other.current AND other.content_text<>f.id)
      AND ${captureRangeSql(store.db,{},new PgParams()).where}
    ORDER BY i.occurred_at,i.source_id,i.id`,[captureId,fileId,excludedSourceIds]);
  return canonicalMatches(rows,[captureId]).get(captureId);
}

function canonicalMatches(rows:DuplicateRow[],ids?:readonly string[]){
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
