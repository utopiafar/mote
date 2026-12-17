import type {DatabaseSync} from 'node:sqlite';
import {sourceCaptureCurrentSql,sourceRegisteredSql} from './unified-storage.js';

/** Host-owned SQL expressions only. Device-origin absence is an observation,
 * not a revocation of a previously retained file. */
export const readableFileSql=(capture:string,allowPausedSource=false)=>`EXISTS (SELECT 1 FROM file_control_state fv
  JOIN file_control_state fh ON fh.item_id=fv.item_id AND fh.kind='file_head'
  JOIN sources fs ON fs.id=json_extract(fv.metadata_json,'$.source_id') AND ${sourceRegisteredSql('fs')}
  JOIN connector_sync_state sh ON sh.kind='source_head' AND sh.item_id=json_extract(fv.metadata_json,'$.source_id') AND sh.revision=json_extract(fv.metadata_json,'$.external_id')
  WHERE fv.id='fv:'||(${capture}) AND fv.kind='file_version' ${allowPausedSource?'':`AND json_extract(fs.config_json,'$.enabled')=1
    AND (json_extract(fs.config_json,'$.retention')!='reference' OR json_extract(fv.metadata_json,'$.manifest.item.layer')='reference')`}
    AND (sh.content_text=fv.item_id AND sh.current=1 OR fh.current=0 AND sh.current=0
      AND EXISTS(SELECT 1 FROM file_control_state missing WHERE missing.id='fv:'||sh.content_text AND missing.kind='file_version' AND json_extract(missing.metadata_json,'$.source_id')=json_extract(fv.metadata_json,'$.source_id') AND json_extract(missing.metadata_json,'$.external_id')=json_extract(fv.metadata_json,'$.external_id'))))`;

/** The SQL candidate and coverage counts must use the same attachment lineage
 * as fileAttachmentAvailable, before a vector worker sees any candidates. */
export function availableFileAttachmentSql(db:DatabaseSync,capture:string){
  const tables=db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type='table' AND name IN ('items','file_control_state')").get();
  if(Number(tables?.count)!==2)return `NOT EXISTS(SELECT 1 FROM file_control_state av WHERE av.id='fv:'||(${capture}) AND av.kind='file_version' AND json_extract(av.metadata_json,'$.manifest.item.document.attachmentOf') IS NOT NULL)`;
  return `(
  NOT EXISTS(SELECT 1 FROM file_control_state av WHERE av.id='fv:'||(${capture}) AND av.kind='file_version' AND json_extract(av.metadata_json,'$.manifest.item.document.attachmentOf') IS NOT NULL)
  OR EXISTS(SELECT 1 FROM file_control_state av JOIN evidence_links l ON l.owner_type='file' AND l.target_type='item' AND l.target_id=av.item_id AND l.role='file_evidence'
    JOIN items parent ON parent.id=l.owner_id AND parent.fingerprint IS NOT NULL AND parent.deleted_at IS NULL JOIN file_control_state cf ON cf.item_id=parent.id AND cf.kind='capture_file'
    JOIN items original ON original.id=cf.content_text AND original.kind='archived_file' AND original.asset_hash=NULLIF(av.content_text,'')
    WHERE av.id='fv:'||(${capture}) AND av.kind='file_version' AND json_extract(av.metadata_json,'$.manifest.item.document.attachmentOf.captureId')=parent.id
      AND json_extract(av.metadata_json,'$.manifest.item.document.attachmentOf.fileId')=original.id
      AND json_extract(av.metadata_json,'$.source_id')=json_extract(parent.payload_json,'$.provenance.sourceId')
      AND EXISTS(SELECT 1 FROM json_each(parent.payload_json,'$.provenance.document.attachments') d WHERE json_extract(d.value,'$.id')=original.id)
      AND ${sourceCaptureCurrentSql('parent.id')}
      AND ${sourceCaptureCurrentSql('av.item_id')})
)`;
}
