import type {LibraryMaterialType} from '@mote/shared';
import {DOCUMENT_MIME_TYPES} from './document-decoder.js';
import {StoreError} from './evidence-store.js';

const primary=`FROM evidence_links m JOIN items c ON m.target_id LIKE 'capture:%' AND c.id=substr(m.target_id,9) AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL
  LEFT JOIN file_control_state f ON f.id='fv:'||c.id AND f.kind='file_version'
  WHERE m.owner_type='material_rev' AND m.owner_id=h.item_id||'@'||h.revision AND CAST(json_extract(m.metadata_json,'$.idx') AS INTEGER)=0 AND m.target_type='capture'
    AND (json_extract(m.metadata_json,'$.source_revision') IS NULL OR json_extract(m.metadata_json,'$.source_revision')=json_extract(c.payload_json,'$.provenance.revision'))`;
const mime=`lower(trim(COALESCE(json_extract(f.metadata_json,'$.manifest.item.mimeType'),json_extract(c.payload_json,'$.provenance.mimeType'),'')))`;
const headKind=`json_extract(h.metadata_json,'$.kind')`;
const originalFile=`${headKind}='mote.file' AND json_extract(c.payload_json,'$.source')='file'`;

/** SQL uses the published revision's primary original, never a newer file head,
 * attachment, title, or inferred content class. Apply before cursor/LIMIT.
 * An image reference or text transcript can match more than one filter. */
export function materialTypePredicate(type:LibraryMaterialType):{sql:string;values:string[]}{
  switch(type){
    case 'note':return {sql:`${headKind}=?`,values:['mote.note']};
    case 'coding':return {sql:`${headKind}=?`,values:['mote.coding-session']};
    case 'calendar':return {sql:`${headKind}=?`,values:['mote.calendar']};
    case 'document':return {sql:`EXISTS(SELECT 1 ${primary} AND ${originalFile}
      AND (${mime} LIKE 'text/%' OR ${mime} IN (${['application/json',...DOCUMENT_MIME_TYPES].map(()=>'?').join(',')})))`,values:['application/json',...DOCUMENT_MIME_TYPES]};
    case 'image':return {sql:`EXISTS(SELECT 1 ${primary} AND ${originalFile} AND ${mime} LIKE 'image/%')`,values:[]};
    case 'email':return {sql:`EXISTS(SELECT 1 ${primary} AND (
      (${headKind}='mote.message' AND json_extract(c.payload_json,'$.provenance.document.originalMetadata.provider')='gmail')
      OR ${mime}='message/rfc822'))`,values:[]};
    case 'reference':return {sql:`EXISTS(SELECT 1 ${primary} AND json_extract(c.payload_json,'$.provenance.layer')='reference')`,values:[]};
    case 'transcript':return {sql:`EXISTS(SELECT 1 ${primary} AND (
      json_extract(c.payload_json,'$.provenance.document.contentRole')='transcript'
      OR (${headKind}='mote.file' AND EXISTS(SELECT 1 FROM material_state b
        WHERE b.kind='material_block' AND b.item_id=h.item_id AND b.revision=h.revision AND json_extract(b.metadata_json,'$.kind')='text'
          AND json_array_length(b.metadata_json,'$.member_ids')=1 AND json_extract(b.metadata_json,'$.member_ids[0]')=json_extract(m.metadata_json,'$.id')
          AND (json_extract(b.metadata_json,'$.format')='transcript' OR (json_extract(b.metadata_json,'$.format')='speech-text' AND json_type(b.metadata_json,'$.locator.startMs') IN ('integer','real')))))))`,values:[]};
    default:throw new StoreError('Invalid library material type',400);
  }
}
