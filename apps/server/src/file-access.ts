import type {DatabaseSync} from 'node:sqlite';
import {sourceCaptureCurrentSql,sourceRegisteredSql} from './unified-storage.js';

/** Host-owned SQL expressions only. Device-origin absence is an observation,
 * not a revocation of a previously retained file. */
export const readableFileSql=(capture:string,allowPausedSource=false)=>`EXISTS (SELECT 1 FROM file_versions fv
  JOIN file_heads fh ON fh.capture_id=fv.capture_id
  JOIN sources fs ON fs.id=fv.source_id AND ${sourceRegisteredSql('fs')}
  JOIN connector_sync_state sh ON sh.kind='source_head' AND sh.item_id=fv.source_id AND sh.revision=fv.external_id
  WHERE fv.capture_id=${capture} ${allowPausedSource?'':`AND json_extract(fs.config_json,'$.enabled')=1
    AND (json_extract(fs.config_json,'$.retention')!='reference' OR json_extract(fv.manifest,'$.item.layer')='reference')`}
    AND (sh.content_text=fv.capture_id AND sh.current=1 OR fh.origin_missing=1 AND sh.current=0
      AND EXISTS(SELECT 1 FROM file_versions missing WHERE missing.capture_id=sh.content_text AND missing.source_id=fv.source_id AND missing.external_id=fv.external_id)))`;

/** The SQL candidate and coverage counts must use the same attachment lineage
 * as fileAttachmentAvailable, before a vector worker sees any candidates. */
export function availableFileAttachmentSql(db:DatabaseSync,capture:string){
  const tables=db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type='table' AND name IN ('items','file_control_state')").get();
  if(Number(tables?.count)!==2)return `NOT EXISTS(SELECT 1 FROM file_versions av WHERE av.capture_id=${capture} AND json_extract(av.manifest,'$.item.document.attachmentOf') IS NOT NULL)`;
  return `(
  NOT EXISTS(SELECT 1 FROM file_versions av WHERE av.capture_id=${capture} AND json_extract(av.manifest,'$.item.document.attachmentOf') IS NOT NULL)
  OR EXISTS(SELECT 1 FROM file_versions av JOIN file_evidence_links l ON l.capture_id=av.capture_id
    JOIN captures parent ON parent.id=l.parent_id JOIN file_control_state cf ON cf.item_id=parent.id AND cf.kind='capture_file'
    JOIN items original ON original.id=cf.content_text AND original.kind='archived_file' AND original.asset_hash=av.object_hash
    WHERE av.capture_id=${capture} AND json_extract(av.manifest,'$.item.document.attachmentOf.captureId')=parent.id
      AND json_extract(av.manifest,'$.item.document.attachmentOf.fileId')=original.id
      AND av.source_id=json_extract(parent.json,'$.provenance.sourceId')
      AND EXISTS(SELECT 1 FROM json_each(parent.json,'$.provenance.document.attachments') d WHERE json_extract(d.value,'$.id')=original.id)
      AND ${sourceCaptureCurrentSql('parent.id')}
      AND ${sourceCaptureCurrentSql('av.capture_id')})
)`;
}
