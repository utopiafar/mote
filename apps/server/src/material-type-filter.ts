import type {PgParams} from './pg-evidence.js';
import type {LibraryMaterialType} from '@mote/shared';
import {DOCUMENT_MIME_TYPES} from './document-decoder.js';
import {StoreError} from './evidence-store.js';

const primary=`FROM evidence_links m JOIN items c ON m.target_id LIKE 'capture:%' AND c.id=substr(m.target_id,9) AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL
  LEFT JOIN file_control_state f ON f.id='fv:'||c.id AND f.kind='file_version'
  WHERE m.owner_type='material_rev' AND m.owner_id=h.item_id||'@'||h.revision AND CAST((m.metadata_json->>'idx') AS INTEGER)=0 AND m.target_type='capture'
    AND ((m.metadata_json->>'source_revision') IS NULL OR (m.metadata_json->>'source_revision')=(c.payload_json#>>'{provenance,revision}'))`;
const mime=`lower(trim(COALESCE((f.metadata_json#>>'{manifest,item,mimeType}'),(c.payload_json#>>'{provenance,mimeType}'),'')))`;
const headKind=`(h.metadata_json->>'kind')`;
const originalFile=`${headKind}='mote.file' AND (c.payload_json->>'source')='file'`;

/** SQL uses the published revision's primary original, never a newer file head,
 * attachment, title, or inferred content class. Apply before cursor/LIMIT.
 * An image reference or text transcript can match more than one filter. */
export function materialTypePredicate(type:LibraryMaterialType,params:PgParams):string{
  switch(type){
    case 'note':return `${headKind}=${params.bind('mote.note')}`;
    case 'coding':return `${headKind}=${params.bind('mote.coding-session')}`;
    case 'calendar':return `${headKind}=${params.bind('mote.calendar')}`;
    case 'document':return `EXISTS(SELECT 1 ${primary} AND ${originalFile}
      AND (${mime} LIKE 'text/%' OR ${mime} =ANY(${params.bind(['application/json',...DOCUMENT_MIME_TYPES])}::text[])))`;
    case 'image':return `EXISTS(SELECT 1 ${primary} AND ${originalFile} AND ${mime} LIKE 'image/%')`;
    case 'email':return `EXISTS(SELECT 1 ${primary} AND (
      (${headKind}='mote.message' AND (c.payload_json#>>'{provenance,document,originalMetadata,provider}')='gmail')
      OR ${mime}='message/rfc822'))`;
    case 'reference':return `EXISTS(SELECT 1 ${primary} AND (c.payload_json#>>'{provenance,layer}')='reference')`;
    case 'transcript':return `EXISTS(SELECT 1 ${primary} AND (
      (c.payload_json#>>'{provenance,document,contentRole}')='transcript'
      OR (${headKind}='mote.file' AND EXISTS(SELECT 1 FROM material_state b
        WHERE b.kind='material_block' AND b.item_id=h.item_id AND b.revision=h.revision AND (b.metadata_json->>'kind')='text'
          AND jsonb_array_length(b.metadata_json->'member_ids')=1 AND (b.metadata_json#>>'{member_ids,0}')=(m.metadata_json->>'id')
          AND ((b.metadata_json->>'format')='transcript' OR ((b.metadata_json->>'format')='speech-text' AND jsonb_typeof(b.metadata_json#>'{locator,startMs}')='number'))))))`;
    default:throw new StoreError('Invalid library material type',400);
  }
}
