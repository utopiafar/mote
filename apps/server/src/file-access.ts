import type {PgDatabase} from './pg-database.js';
import {sourceCaptureCurrentSql,sourceRegisteredSql} from './unified-storage.js';

/** Host-owned SQL expressions only. Device-origin absence is an observation,
 * not a revocation of a previously retained file. */
export const readableFileSql=(capture:string,allowPausedSource=false)=>`EXISTS (SELECT 1 FROM file_control_state fv
  JOIN file_control_state fh ON fh.item_id=fv.item_id AND fh.kind='file_head'
  JOIN sources fs ON fs.id=(fv.metadata_json#>>'{source_id}') AND ${sourceRegisteredSql('fs')}
  JOIN connector_sync_state sh ON sh.kind='source_head' AND sh.item_id=(fv.metadata_json#>>'{source_id}') AND sh.revision=(fv.metadata_json#>>'{external_id}')
  WHERE fv.id='fv:'||(${capture}) AND fv.kind='file_version' ${allowPausedSource?'':`AND fs.enabled AND NOT fs.excluded
    AND ((fs.config_json#>>'{retention}')!='reference' OR (fv.metadata_json#>>'{manifest,item,layer}')='reference')`}
    AND (sh.content_text=fv.item_id AND sh.current OR NOT fh.current AND NOT sh.current
      AND EXISTS(SELECT 1 FROM file_control_state missing WHERE missing.id='fv:'||sh.content_text AND missing.kind='file_version' AND (missing.metadata_json#>>'{source_id}')=(fv.metadata_json#>>'{source_id}') AND (missing.metadata_json#>>'{external_id}')=(fv.metadata_json#>>'{external_id}'))))`;

/** The SQL candidate and coverage counts must use the same attachment lineage
 * as fileAttachmentAvailable, before applying the ranking limit. */
export function availableFileAttachmentSql(_db:PgDatabase,capture:string){
  return `(
  NOT EXISTS(SELECT 1 FROM file_control_state av WHERE av.id='fv:'||(${capture}) AND av.kind='file_version' AND (av.metadata_json#>>'{manifest,item,document,attachmentOf}') IS NOT NULL)
  OR EXISTS(SELECT 1 FROM file_control_state av JOIN evidence_links l ON l.owner_type='file' AND l.target_type='item' AND l.target_id=av.item_id AND l.role='file_evidence'
    JOIN items parent ON parent.id=l.owner_id AND parent.fingerprint IS NOT NULL AND parent.deleted_at IS NULL AND NOT parent.privacy_excluded JOIN file_control_state cf ON cf.item_id=parent.id AND cf.kind='capture_file'
    JOIN items original ON original.id=cf.content_text AND original.kind='archived_file' AND original.asset_hash=NULLIF(av.content_text,'')
    WHERE av.id='fv:'||(${capture}) AND av.kind='file_version' AND (av.metadata_json#>>'{manifest,item,document,attachmentOf,captureId}')=parent.id
      AND (av.metadata_json#>>'{manifest,item,document,attachmentOf,fileId}')=original.id
      AND (av.metadata_json#>>'{source_id}')=(parent.payload_json#>>'{provenance,sourceId}')
      AND EXISTS(SELECT 1 FROM jsonb_array_elements(parent.payload_json#>'{provenance,document,attachments}') d WHERE (d.value#>>'{id}')=original.id)
      AND ${sourceCaptureCurrentSql('parent.id')}
      AND ${sourceCaptureCurrentSql('av.item_id')})
)`;
}

function authorizedSourceSql(alias:string){
  return `(NOT EXISTS(SELECT FROM sources s WHERE s.id=${alias}.source_id AND (s.excluded OR NOT s.enabled
      OR (s.config_json->>'retention'='reference' AND ${alias}.payload_json#>>'{provenance,layer}' IS DISTINCT FROM 'reference')))
    AND (NOT EXISTS(SELECT FROM connector_sync_state registered WHERE registered.kind='source_version' AND registered.content_text=${alias}.id)
      OR EXISTS(SELECT FROM sources live WHERE live.id=${alias}.source_id AND ${sourceRegisteredSql('live')})))`;
}

/** Source history may use older versions, but never an old authorization. */
export function historicalCaptureSql(db:PgDatabase){
  return `i.deleted_at IS NULL AND NOT i.privacy_excluded AND i.fingerprint IS NOT NULL
    AND EXISTS(SELECT FROM sources s WHERE s.id=i.source_id AND ${sourceRegisteredSql('s')})
    AND ${authorizedSourceSql('i')} AND ${availableFileAttachmentSql(db,'i.id')}`;
}

/** Shared by capture, context, daily counts and chunk ranking. Apply before LIMIT. */
export function visibleCaptureSql(db:PgDatabase,alias='i'){
  const id=alias+'.id';
  return `(${authorizedSourceSql(alias)}
    AND (${sourceCaptureCurrentSql(id)} OR EXISTS(SELECT 1 FROM file_control_state h WHERE h.kind='file_head' AND h.item_id=${id}))
    AND (NOT EXISTS(SELECT 1 FROM file_control_state v WHERE v.id='fv:'||${id} AND v.kind='file_version') OR ${readableFileSql(id)})
    AND ${availableFileAttachmentSql(db,id)}
    AND (EXISTS(SELECT 1 FROM file_control_state own WHERE own.id='fv:'||${id} AND own.kind='file_version')
      OR NOT EXISTS(SELECT 1 FROM evidence_links l JOIN file_control_state parent ON parent.id='fv:'||l.owner_id
        AND parent.kind='file_version' WHERE l.owner_type='file' AND l.target_type='item' AND l.target_id=${id} AND l.role='file_evidence')))`;
}

/** Artifact alias a. Only the preferred current dialogue may contribute chunks. */
export const activeChunks="a.current AND NOT EXISTS (SELECT 1 FROM item_outputs preferred WHERE preferred.item_id=a.item_id AND preferred.kind='file_artifact' AND preferred.current AND ((preferred.revision='corrected-dialogue' AND a.revision!='corrected-dialogue') OR (preferred.revision='refined-dialogue' AND a.revision NOT IN ('corrected-dialogue','refined-dialogue')) OR (preferred.revision='dialogue' AND a.revision IN ('transcript','text','image-text'))))";
