import {moteConversationSourceId} from '@mote/shared';
import {escapeLiteral} from 'pg';
import {centralOcrStatusSql} from './plugins/central-ocr-state.js';
import type {PgParams} from './pg-evidence.js';
import type {Range} from './evidence-store.js';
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

/** A folder or Browser pause preserves the archive but withdraws its reader grant,
 * including projections that no longer need to open the file itself. */
export const archiveSourceVisibleSql=(sourceId:string)=>`NOT EXISTS(SELECT FROM sources grant_source
  WHERE grant_source.id=${sourceId} AND (grant_source.excluded OR (grant_source.kind='local-files' AND NOT grant_source.enabled)
    OR (grant_source.kind='custom' AND grant_source.platform='import'
      AND (NOT grant_source.enabled OR grant_source.config_json->>'retention'='reference')
      AND EXISTS(SELECT FROM items observation WHERE observation.source_id=grant_source.id
        AND observation.fingerprint IS NOT NULL AND observation.provider_meta_json ? 'browser'))))`;

/** Source history may use older versions, but never an old authorization. */
export function historicalCaptureSql(db:PgDatabase,ownerArchive=false){
  // The owner's selected message is stored by Conversations, without a
  // connector registration. An untrusted source label alone proves nothing.
  const chat=ownerArchive?`OR (i.source_id=${escapeLiteral(moteConversationSourceId)} AND i.device_id=i.source_id
    AND i.capture_source='message' AND i.external_id=i.id AND EXISTS(
      SELECT FROM conversation_turns t WHERE t.id=i.id AND t.json->>'question'=i.body_text))`:'';
  return `i.deleted_at IS NULL AND NOT i.privacy_excluded AND i.fingerprint IS NOT NULL
    AND ((i.source_id IS NULL AND i.provenance_source_id IS NULL AND i.payload_json#>>'{provenance,sourceId}' IS NULL)
      OR EXISTS(SELECT FROM sources s WHERE s.id=i.source_id AND ${sourceRegisteredSql('s')}) ${chat})
    AND ${ownerArchive?'NOT EXISTS(SELECT FROM sources s WHERE s.id=i.source_id AND s.excluded)':authorizedSourceSql('i')} AND ${availableFileAttachmentSql(db,'i.id')}`;
}

/** Shared by capture, context, daily counts and chunk ranking. Apply before LIMIT. */
export function visibleCaptureSql(db:PgDatabase,alias='i',byId=false){
  const id=alias+'.id';
  return `(${authorizedSourceSql(alias)}
    AND (${sourceCaptureCurrentSql(id)} OR EXISTS(SELECT 1 FROM file_control_state h WHERE h.kind='file_head' AND h.item_id=${id}))
    AND (NOT EXISTS(SELECT 1 FROM file_control_state v WHERE v.id='fv:'||${id} AND v.kind='file_version') OR ${readableFileSql(id)})
    AND ${availableFileAttachmentSql(db,id)}
    AND (EXISTS(SELECT 1 FROM file_control_state own WHERE own.id='fv:'||${id} AND own.kind='file_version')
      OR NOT EXISTS(SELECT 1 FROM evidence_links l JOIN file_control_state parent ON parent.id='fv:'||l.owner_id
        AND parent.kind='file_version' WHERE l.owner_type='file' AND l.target_type='item' AND l.target_id=${id} AND l.role='file_evidence'
        ${byId?`AND NOT EXISTS(SELECT 1 FROM items original_parent WHERE original_parent.id=l.owner_id
          AND original_parent.deleted_at IS NULL AND NOT original_parent.privacy_excluded AND original_parent.canonical_item_id IS NULL
          AND ${readableFileSql('original_parent.id')} AND ${availableFileAttachmentSql(db,'original_parent.id')})`:''})))`;
}

/** Artifact alias a. Only the preferred current dialogue may contribute chunks. */
export const activeChunks="a.current AND NOT EXISTS (SELECT 1 FROM item_outputs preferred WHERE preferred.item_id=a.item_id AND preferred.kind='file_artifact' AND preferred.current AND ((preferred.revision='corrected-dialogue' AND a.revision!='corrected-dialogue') OR (preferred.revision='refined-dialogue' AND a.revision NOT IN ('corrected-dialogue','refined-dialogue')) OR (preferred.revision='dialogue' AND a.revision IN ('transcript','text','image-text'))))";

export function captureRangeSql(db:PgDatabase,range:Range,p:PgParams,byId=false){
    const clauses=['i.fingerprint IS NOT NULL','i.deleted_at IS NULL','NOT i.privacy_excluded','i.canonical_item_id IS NULL',visibleCaptureSql(db,'i',byId)];
    const order=range.capturedOrder?'i.occurred_at':'i.context_at';
    clauses.push(...captureFilters(range,p));
    return {where:clauses.join(' AND '),order};
}

// Apply optional filters after segmenting the full authorized screen sequence.
export function captureFilters(range:Range,p:PgParams){
    const clauses:string[]=[],order=range.capturedOrder?'i.occurred_at':'i.context_at';
    if(range.after)clauses.push((range.capturedOrder?order:'i.context_end')+'>='+p.bind(range.after));
    if(range.before)clauses.push(order+'<'+p.bind(range.before));
    for(const [field,value] of [['i.device_id',range.deviceId],['i.provenance_source_id',range.sourceId],['i.capture_source',range.source]] as const)
      if(value!==undefined)clauses.push(field+'='+p.bind(value));
    if(range.sourceIds)clauses.push('i.provenance_source_id=ANY('+p.bind(range.sourceIds)+')');
    if(range.sources)clauses.push('i.capture_source=ANY('+p.bind(range.sources)+')');
    if(range.sessionId){
      const session=p.bind(range.sessionId);
      clauses.push(`(i.payload_json#>>'{provenance,document,coding,sessionId}'=${session}
        OR (i.provider_meta_json#>>'{browser,kind}'='message' AND i.provider_meta_json#>>'{browser,sessionId}'=${session}))`);
    }
    for(const key of ['projectKey','repositoryKey','provider'] as const)
      if(range[key])clauses.push(`i.payload_json#>>'{provenance,document,coding,${key}}'=${p.bind(range[key])}`);
    if(range.collection==='activity')clauses.push("i.privacy_collection='activity'");
    if(range.collection==='content')clauses.push("i.privacy_collection IS DISTINCT FROM 'activity' AND i.capture_source<>'activity'");
    if(range.appId!==undefined){
      const app=p.bind(range.appId);
      clauses.push(`(CASE WHEN i.capture_source='media' THEN EXISTS(SELECT FROM jsonb_array_elements(i.payload_json#>'{metadata,media,sessions}') v WHERE v->>'appId'=${app}) ELSE i.app_id=${app} END)`);
    }
    if(range.ocrStatus)clauses.push(`(CASE WHEN i.central_ocr_status='completed' THEN 'completed' WHEN i.ocr_status='disabled' THEN coalesce(${centralOcrStatusSql},i.ocr_status) ELSE i.ocr_status END)=${p.bind(range.ocrStatus)}`);
    return clauses;
}
