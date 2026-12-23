import type {EvidenceStore as Store} from './evidence-store.js';

export interface CanonicalDuplicateMatch {
  readonly canonicalCaptureId:string;
  readonly canonicalSourceId:string;
  readonly objectHash:string;
}

type SiblingRow={
  capture_id:string;
  source_id:string;
  object_hash:string;
  source_kind:string|null;
  created_at:string;
};

/** Precedence rank across sources holding byte-identical active files:
 * live/synced sources (local-files, connectors) outrank static archive uploads
 * so e.g. Android call_rec is canonical over a manual call_rec.zip import. */
function sourcePrecedence(kind:string|null):number {
  if(kind==='upload')return 2;
  if(!kind)return 1;
  return 0;
}

function compareCandidates(a:SiblingRow,b:SiblingRow):number {
  const pa=sourcePrecedence(a.source_kind),pb=sourcePrecedence(b.source_kind);
  if(pa!==pb)return pa-pb;
  if(a.created_at!==b.created_at)return a.created_at<b.created_at?-1:1;
  if(a.source_id!==b.source_id)return a.source_id<b.source_id?-1:1;
  return a.capture_id<b.capture_id?-1:a.capture_id>b.capture_id?1:0;
}

/** Detect whether an active file capture is byte-for-byte shadowed by a higher-
 * precedence active copy in another source (matching exact `file_control_state` `file_version` object hash).
 * Read-only and purely deterministic; never deletes or hides the file in Library. */
export function findCanonicalDuplicateCapture(store:Store,captureId:string):CanonicalDuplicateMatch|undefined {
  const db=store.db;
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='file_control_state'").get())return undefined;
  const current=db.prepare(`
    SELECT v.item_id AS capture_id,json_extract(v.metadata_json,'$.source_id') AS source_id,v.content_text AS object_hash,s.kind AS source_kind,COALESCE(c.occurred_at,'') AS created_at
    FROM file_control_state v
    JOIN file_control_state h ON h.item_id=v.item_id AND h.kind='file_head'
    JOIN items c ON c.id=v.item_id AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL
    LEFT JOIN sources s ON s.id=json_extract(v.metadata_json,'$.source_id') AND json_extract(s.config_json,'$.id') IS NOT NULL
    WHERE v.id=? AND v.kind='file_version' AND v.content_text!=''
  `).get('fv:'+captureId) as SiblingRow|undefined;
  if(!current?.object_hash)return undefined;

  const siblings=db.prepare(`
    SELECT v.item_id AS capture_id,json_extract(v.metadata_json,'$.source_id') AS source_id,v.content_text AS object_hash,s.kind AS source_kind,COALESCE(c.occurred_at,'') AS created_at
    FROM file_control_state v
    JOIN file_control_state h ON h.item_id=v.item_id AND h.kind='file_head'
    JOIN items c ON c.id=v.item_id AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL
    LEFT JOIN sources s ON s.id=json_extract(v.metadata_json,'$.source_id') AND json_extract(s.config_json,'$.id') IS NOT NULL
    WHERE v.kind='file_version' AND v.content_text=? AND json_extract(v.metadata_json,'$.source_id')!=?
  `).all(current.object_hash,current.source_id) as SiblingRow[];
  if(!siblings.length)return undefined;

  const ranked=[current,...siblings].sort(compareCandidates);
  const winner=ranked[0]!;
  if(winner.capture_id===current.capture_id)return undefined;
  return {canonicalCaptureId:winner.capture_id,canonicalSourceId:winner.source_id,objectHash:current.object_hash};
}

/** Return the complete set of active file capture IDs shadowed by a higher-
 * precedence byte-identical copy in another source. Runs one bounded SQL pass
 * so hot read projections (like Ideas) can check duplicates in O(1). */
export function listShadowedCaptureIds(store:Store,restrictTo?:readonly string[]):Set<string> {
  const shadowed=new Set<string>();
  const db=store.db;
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='file_control_state'").get())return shadowed;
  const rows=db.prepare(`
    SELECT v.item_id AS capture_id,json_extract(v.metadata_json,'$.source_id') AS source_id,v.content_text AS object_hash,s.kind AS source_kind,COALESCE(c.occurred_at,'') AS created_at
    FROM file_control_state v
    JOIN file_control_state h ON h.item_id=v.item_id AND h.kind='file_head'
    JOIN items c ON c.id=v.item_id AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL
    LEFT JOIN sources s ON s.id=json_extract(v.metadata_json,'$.source_id') AND json_extract(s.config_json,'$.id') IS NOT NULL
    WHERE v.kind='file_version' AND v.content_text!='' AND v.content_text IN (
      SELECT fv.content_text
      FROM file_control_state fv
      JOIN file_control_state fh ON fh.item_id=fv.item_id AND fh.kind='file_head'
      WHERE fv.kind='file_version' AND fv.content_text!=''
      ${restrictTo?`AND fv.content_text IN (
        SELECT content_text FROM file_control_state WHERE kind='file_version'
          AND id IN (SELECT 'fv:'||value FROM json_each(?))
      )`:''}
      GROUP BY fv.content_text
      HAVING COUNT(DISTINCT json_extract(fv.metadata_json,'$.source_id'))>1
    )
  `).all(...(restrictTo?[JSON.stringify(restrictTo)]:[])) as SiblingRow[];
  const byHash=new Map<string,SiblingRow[]>();
  for(const row of rows){
    let group=byHash.get(row.object_hash);
    if(!group){group=[];byHash.set(row.object_hash,group);}
    group.push(row);
  }
  for(const group of byHash.values()){
    group.sort(compareCandidates);
    const winnerId=group[0]?.capture_id;
    for(const row of group){
      if(row.capture_id!==winnerId)shadowed.add(row.capture_id);
    }
  }
  return shadowed;
}

/** Check whether every capture backing a Material is shadowed by a canonical
 * cross-source duplicate. Returns the first canonical match if fully shadowed. */
export function findShadowedMaterialDuplicate(store:Store,captureIds:readonly string[]):CanonicalDuplicateMatch|undefined {
  if(!captureIds.length)return undefined;
  let first:CanonicalDuplicateMatch|undefined;
  for(const id of captureIds){
    const match=findCanonicalDuplicateCapture(store,id);
    if(!match)return undefined;
    first??=match;
  }
  return first;
}
