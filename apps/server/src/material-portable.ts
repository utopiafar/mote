import {z} from 'zod';
import {contextAnnotationSchema,sourceContextPins,type ContextAnnotation} from '@mote/shared';
import {MaterialStore,materialId,materialManifestSchema,materialEvidenceContextSchema} from './materials.js';
import {StoreError,sha256,type EvidenceStore as Store} from './evidence-store.js';
import {ContextAnnotationStore,sourceAnnotationFingerprint} from './context-annotations.js';
import {SourceContextStore} from './source-context.js';
import {captureContextMembers,isCaptureContextSourceId} from './capture-context.js';
import {onMaterialHeadUpdated} from './retirement-hooks.js';
import {hasMaterialsSchema,materialBlockId,materialBlockVersionId,materialEvidenceId,materialHeadId,materialPayloadId,materialRevOwnerId,materialRevisionId,MATERIAL_ANCHOR_OWNER,MATERIAL_ANCHOR_ROLE,MATERIAL_REV_OWNER} from './unified-storage.js';

const hash=z.string().regex(/^[a-f0-9]{64}$/),id=z.string().regex(/^mat_[a-f0-9]{64}$/),uuid=z.string().uuid();
const text=z.string(),integer=z.number().int().nonnegative(),flag=z.number().int().min(0).max(1),at=z.string().datetime({offset:true});
const nullable=<T extends z.ZodTypeAny>(schema:T)=>schema.nullable();
const block={material_id:id,idx:integer,block_id:text,kind:z.enum(['text','asset']),format:nullable(text),payload_hash:hash,
  asset_hash:nullable(hash),mime_type:nullable(text),member_ids:text,locator:nullable(text),start_offset:integer,end_offset:integer,anchor_id:nullable(uuid)};
const schemas={
  heads:z.object({id,source_id:text,external_id:text,kind:text,revision:hash,sequence:integer,retired:flag,device_id:nullable(text),
    first_at:nullable(at),last_at:nullable(at),created_at:at,updated_at:at,min_visible_sequence:integer}).strict(),
  revisions:z.object({material_id:id,revision:hash,sequence:integer,manifest:text,created_at:at,text_length:integer,block_count:integer,member_count:integer,asset_count:integer,draft_hash:nullable(hash)}).strict(),
  blocks:z.object({...block,revision:hash,identity_hash:nullable(hash)}).strict(),
  blockVersions:z.object({...block,from_revision:hash,from_sequence:integer,until_sequence:nullable(integer)}).strict(),
  members:z.object({material_id:id,revision:hash,idx:integer,id:text,kind:text,ref:text,source_revision:nullable(text),locator:nullable(text)}).strict(),
  payloads:z.object({hash,text}).strict(),
  evidence:z.object({id:uuid,material_id:id,revision:hash,block_id:text,invalidated:flag}).strict(),
  contexts:z.object({anchor_id:uuid,json:text}).strict(),
  dependencies:z.object({anchor_id:uuid,evidence_id:uuid}).strict(),
  codingSnapshots:z.object({material_id:id,revision:hash,archive_checkpoint:nullable(text),append_epoch:nullable(integer),head_count:nullable(integer)}).strict(),
  indexing:z.object({material_id:id,enabled:flag}).strict(),
};
const keys={heads:['id'],revisions:['material_id','revision'],blocks:['material_id','revision','idx'],blockVersions:['material_id','from_revision','idx'],
  members:['material_id','revision','idx'],payloads:['hash'],evidence:['id'],contexts:['anchor_id'],dependencies:['anchor_id','evidence_id'],
  codingSnapshots:['material_id','revision'],indexing:['material_id']} as const;
const sectionSchema=z.object({version:z.literal(1),...Object.fromEntries(Object.entries(schemas).map(([key,schema])=>[key,z.array(schema).max(400000)])),
  assets:z.array(z.object({hash,bytes:integer,dataBase64:z.string()}).strict()).max(20000),annotations:z.array(contextAnnotationSchema).max(200000).optional(),checksum:hash}).strict();
type Name=keyof typeof schemas;
type Portable=Record<Name,Record<string,string|number|null>[]> & {version:1;assets:{hash:string;bytes:number;dataBase64:string}[];annotations?:ContextAnnotation[];checksum:string};
const names=Object.keys(schemas) as Name[];
const canonical=(value:unknown):unknown=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([key,item])=>[key,canonical(item)])):value;
const digest=(value:unknown)=>sha256(JSON.stringify(canonical(value)));
const revisionKey=(row:Record<string,unknown>)=>JSON.stringify([row.material_id,row.revision]);
function groupRows(rows:Portable[Name],key:(row:Portable[Name][number])=>string){
  const groups=new Map<string,Portable[Name]>();for(const row of rows){const value=key(row),group=groups.get(value)??[];group.push(row);groups.set(value,group);}return groups;
}

function materialsActivated(db:Store['db']):boolean{
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='material_state'").get())return false;
  return hasMaterialsSchema(db)||Boolean(db.prepare("SELECT 1 FROM material_state WHERE kind='material_head' LIMIT 1").get());
}

export function portableMaterialEstimate(store:Store){
  const annotations=store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='context_annotations'").get()?Number(store.db.prepare('SELECT coalesce(sum(length(CAST(note AS BLOB))+length(CAST(target_id AS BLOB))+64),0) n FROM context_annotations').get()!.n):0;
  if(!materialsActivated(store.db))return annotations;
  const payload=Number(store.db.prepare("SELECT coalesce(sum(length(CAST(content_text AS BLOB))),0) n FROM material_state WHERE kind='material_payload'").get()!.n);
  const zeroCopy=Number(store.db.prepare(`SELECT coalesce(sum(length(CAST(text AS BLOB))),0) n FROM (
    SELECT DISTINCT b.content_text,sc.text FROM material_state b JOIN item_chunks sc ON sc.id=json_extract(b.metadata_json,'$.source_chunk_id')
    WHERE b.kind IN ('material_block','material_block_version')
  )`).get()!.n);
  const assets=Number(store.db.prepare(`SELECT coalesce(sum(a.bytes),0) n FROM assets a WHERE a.hash IN
    (SELECT json_extract(metadata_json,'$.asset_hash') FROM material_state WHERE kind IN ('material_block','material_block_version') AND json_extract(metadata_json,'$.asset_hash') IS NOT NULL)`).get()!.n);
  return payload+zeroCopy+Math.ceil(assets*4/3)+annotations;
}
function readPortableSection(db:Store['db'],name:Name):Portable[Name]{
  switch(name){
    case 'heads':return db.prepare(`SELECT item_id AS id,content_text AS source_id,json_extract(metadata_json,'$.external_id') AS external_id,json_extract(metadata_json,'$.kind') AS kind,revision,CAST(json_extract(metadata_json,'$.sequence') AS INTEGER) AS sequence,CASE WHEN current=0 THEN 1 ELSE 0 END AS retired,json_extract(metadata_json,'$.device_id') AS device_id,json_extract(metadata_json,'$.first_at') AS first_at,json_extract(metadata_json,'$.last_at') AS last_at,created_at,updated_at,CAST(COALESCE(json_extract(metadata_json,'$.min_visible_sequence'),1) AS INTEGER) AS min_visible_sequence FROM material_state WHERE kind='material_head' ORDER BY item_id`).all() as Portable[Name];
    case 'revisions':return db.prepare(`SELECT item_id AS material_id,revision,CAST(json_extract(metadata_json,'$.sequence') AS INTEGER) AS sequence,json_extract(metadata_json,'$.manifest') AS manifest,created_at,CAST(json_extract(metadata_json,'$.text_length') AS INTEGER) AS text_length,CAST(json_extract(metadata_json,'$.block_count') AS INTEGER) AS block_count,CAST(json_extract(metadata_json,'$.member_count') AS INTEGER) AS member_count,CAST(json_extract(metadata_json,'$.asset_count') AS INTEGER) AS asset_count,NULLIF(content_text,'') AS draft_hash FROM material_state WHERE kind='material_revision' ORDER BY item_id,revision`).all() as Portable[Name];
    case 'blocks':return db.prepare(`SELECT item_id AS material_id,revision,CAST(json_extract(metadata_json,'$.idx') AS INTEGER) AS idx,json_extract(metadata_json,'$.block_id') AS block_id,json_extract(metadata_json,'$.kind') AS kind,json_extract(metadata_json,'$.format') AS format,content_text AS payload_hash,json_extract(metadata_json,'$.asset_hash') AS asset_hash,json_extract(metadata_json,'$.mime_type') AS mime_type,json_extract(metadata_json,'$.member_ids') AS member_ids,json_extract(metadata_json,'$.locator') AS locator,CAST(json_extract(metadata_json,'$.start_offset') AS INTEGER) AS start_offset,CAST(json_extract(metadata_json,'$.end_offset') AS INTEGER) AS end_offset,json_extract(metadata_json,'$.anchor_id') AS anchor_id,json_extract(metadata_json,'$.identity_hash') AS identity_hash FROM material_state WHERE kind='material_block' ORDER BY item_id,revision,CAST(json_extract(metadata_json,'$.idx') AS INTEGER)`).all() as Portable[Name];
    case 'blockVersions':return db.prepare(`SELECT item_id AS material_id,revision AS from_revision,CAST(json_extract(metadata_json,'$.from_sequence') AS INTEGER) AS from_sequence,CASE WHEN json_extract(metadata_json,'$.until_sequence') IS NULL THEN NULL ELSE CAST(json_extract(metadata_json,'$.until_sequence') AS INTEGER) END AS until_sequence,CAST(json_extract(metadata_json,'$.idx') AS INTEGER) AS idx,json_extract(metadata_json,'$.block_id') AS block_id,json_extract(metadata_json,'$.kind') AS kind,json_extract(metadata_json,'$.format') AS format,content_text AS payload_hash,json_extract(metadata_json,'$.asset_hash') AS asset_hash,json_extract(metadata_json,'$.mime_type') AS mime_type,json_extract(metadata_json,'$.member_ids') AS member_ids,json_extract(metadata_json,'$.locator') AS locator,CAST(json_extract(metadata_json,'$.start_offset') AS INTEGER) AS start_offset,CAST(json_extract(metadata_json,'$.end_offset') AS INTEGER) AS end_offset,json_extract(metadata_json,'$.anchor_id') AS anchor_id FROM material_state WHERE kind='material_block_version' ORDER BY item_id,revision,CAST(json_extract(metadata_json,'$.idx') AS INTEGER)`).all() as Portable[Name];
    case 'members':return db.prepare(`SELECT json_extract(metadata_json,'$.material_id') AS material_id,json_extract(metadata_json,'$.revision') AS revision,CAST(json_extract(metadata_json,'$.idx') AS INTEGER) AS idx,json_extract(metadata_json,'$.id') AS id,target_type AS kind,target_id AS ref,json_extract(metadata_json,'$.source_revision') AS source_revision,json_extract(metadata_json,'$.locator') AS locator FROM evidence_links WHERE owner_type='${MATERIAL_REV_OWNER}' ORDER BY json_extract(metadata_json,'$.material_id'),json_extract(metadata_json,'$.revision'),CAST(json_extract(metadata_json,'$.idx') AS INTEGER)`).all() as Portable[Name];
    case 'payloads':return db.prepare(`SELECT hash,text FROM (
      SELECT item_id AS hash,content_text AS text FROM material_state WHERE kind='material_payload'
      UNION
      SELECT b.content_text AS hash,COALESCE(sc.text,p.content_text,'') AS text FROM material_state b
        LEFT JOIN item_chunks sc ON sc.id=json_extract(b.metadata_json,'$.source_chunk_id')
        LEFT JOIN material_state p ON p.id='mp:'||b.content_text AND p.kind='material_payload'
        WHERE b.kind IN ('material_block','material_block_version')
    ) ORDER BY hash`).all() as Portable[Name];
    case 'evidence':return db.prepare(`SELECT content_text AS id,item_id AS material_id,revision,json_extract(metadata_json,'$.block_id') AS block_id,CASE WHEN current=0 THEN 1 ELSE 0 END AS invalidated FROM material_state WHERE kind='material_evidence' ORDER BY content_text`).all() as Portable[Name];
    case 'dependencies':return db.prepare(`SELECT owner_id AS anchor_id,target_id AS evidence_id FROM evidence_links WHERE owner_type='${MATERIAL_ANCHOR_OWNER}' AND target_type='item' AND role='${MATERIAL_ANCHOR_ROLE}' ORDER BY owner_id,target_id`).all() as Portable[Name];
    case 'contexts':return db.prepare("SELECT item_id AS anchor_id,metadata_json AS json FROM material_state WHERE kind='material_evidence_ctx' ORDER BY item_id").all() as Portable[Name];
    case 'codingSnapshots':return db.prepare("SELECT item_id AS material_id,revision,json_extract(metadata_json,'$.archive_checkpoint') AS archive_checkpoint,json_extract(metadata_json,'$.append_epoch') AS append_epoch,json_extract(metadata_json,'$.head_count') AS head_count FROM material_state WHERE kind='material_coding_snapshot' ORDER BY item_id,revision").all() as Portable[Name];
    case 'indexing':return db.prepare("SELECT item_id AS material_id,current AS enabled FROM pipeline_work_queue WHERE kind='material_index_request' ORDER BY item_id").all() as Portable[Name];
  }
}
function findPortableRow(db:Store['db'],name:Name,row:Record<string,string|number|null>):Record<string,unknown>|undefined{
  switch(name){
    case 'revisions':return db.prepare(`SELECT item_id AS material_id,revision,CAST(json_extract(metadata_json,'$.sequence') AS INTEGER) AS sequence,json_extract(metadata_json,'$.manifest') AS manifest,created_at,CAST(json_extract(metadata_json,'$.text_length') AS INTEGER) AS text_length,CAST(json_extract(metadata_json,'$.block_count') AS INTEGER) AS block_count,CAST(json_extract(metadata_json,'$.member_count') AS INTEGER) AS member_count,CAST(json_extract(metadata_json,'$.asset_count') AS INTEGER) AS asset_count,NULLIF(content_text,'') AS draft_hash FROM material_state WHERE id=? AND kind='material_revision'`).get(materialRevisionId(String(row.material_id),String(row.revision)));
    case 'blocks':return db.prepare(`SELECT item_id AS material_id,revision,CAST(json_extract(metadata_json,'$.idx') AS INTEGER) AS idx,json_extract(metadata_json,'$.block_id') AS block_id,json_extract(metadata_json,'$.kind') AS kind,json_extract(metadata_json,'$.format') AS format,content_text AS payload_hash,json_extract(metadata_json,'$.asset_hash') AS asset_hash,json_extract(metadata_json,'$.mime_type') AS mime_type,json_extract(metadata_json,'$.member_ids') AS member_ids,json_extract(metadata_json,'$.locator') AS locator,CAST(json_extract(metadata_json,'$.start_offset') AS INTEGER) AS start_offset,CAST(json_extract(metadata_json,'$.end_offset') AS INTEGER) AS end_offset,json_extract(metadata_json,'$.anchor_id') AS anchor_id,json_extract(metadata_json,'$.identity_hash') AS identity_hash FROM material_state WHERE id=? AND kind='material_block'`).get(materialBlockId(String(row.material_id),String(row.revision),Number(row.idx)));
    case 'blockVersions':return db.prepare(`SELECT item_id AS material_id,revision AS from_revision,CAST(json_extract(metadata_json,'$.from_sequence') AS INTEGER) AS from_sequence,CASE WHEN json_extract(metadata_json,'$.until_sequence') IS NULL THEN NULL ELSE CAST(json_extract(metadata_json,'$.until_sequence') AS INTEGER) END AS until_sequence,CAST(json_extract(metadata_json,'$.idx') AS INTEGER) AS idx,json_extract(metadata_json,'$.block_id') AS block_id,json_extract(metadata_json,'$.kind') AS kind,json_extract(metadata_json,'$.format') AS format,content_text AS payload_hash,json_extract(metadata_json,'$.asset_hash') AS asset_hash,json_extract(metadata_json,'$.mime_type') AS mime_type,json_extract(metadata_json,'$.member_ids') AS member_ids,json_extract(metadata_json,'$.locator') AS locator,CAST(json_extract(metadata_json,'$.start_offset') AS INTEGER) AS start_offset,CAST(json_extract(metadata_json,'$.end_offset') AS INTEGER) AS end_offset,json_extract(metadata_json,'$.anchor_id') AS anchor_id FROM material_state WHERE id=? AND kind='material_block_version'`).get(materialBlockVersionId(String(row.material_id),String(row.from_revision),Number(row.idx)));
    case 'members':return db.prepare(`SELECT json_extract(metadata_json,'$.material_id') AS material_id,json_extract(metadata_json,'$.revision') AS revision,CAST(json_extract(metadata_json,'$.idx') AS INTEGER) AS idx,json_extract(metadata_json,'$.id') AS id,target_type AS kind,target_id AS ref,json_extract(metadata_json,'$.source_revision') AS source_revision,json_extract(metadata_json,'$.locator') AS locator FROM evidence_links WHERE owner_type='${MATERIAL_REV_OWNER}' AND owner_id=? AND CAST(json_extract(metadata_json,'$.idx') AS INTEGER)=?`).get(materialRevOwnerId(String(row.material_id),String(row.revision)),Number(row.idx));
    case 'payloads':{
      const hit=db.prepare("SELECT item_id AS hash,content_text AS text FROM material_state WHERE id=? AND kind='material_payload'").get(materialPayloadId(String(row.hash)));
      if(hit)return hit;
      return db.prepare(`SELECT b.content_text AS hash,COALESCE(sc.text,'') AS text FROM material_state b LEFT JOIN item_chunks sc ON sc.id=json_extract(b.metadata_json,'$.source_chunk_id') WHERE b.kind IN ('material_block','material_block_version') AND b.content_text=? LIMIT 1`).get(String(row.hash));
    }
    case 'evidence':return db.prepare("SELECT content_text AS id,item_id AS material_id,revision,json_extract(metadata_json,'$.block_id') AS block_id,CASE WHEN current=0 THEN 1 ELSE 0 END AS invalidated FROM material_state WHERE id=? AND kind='material_evidence'").get(materialEvidenceId(String(row.id)));
    case 'dependencies':return db.prepare(`SELECT owner_id AS anchor_id,target_id AS evidence_id FROM evidence_links WHERE owner_type='${MATERIAL_ANCHOR_OWNER}' AND owner_id=? AND target_type='item' AND target_id=? AND role='${MATERIAL_ANCHOR_ROLE}'`).get(String(row.anchor_id),String(row.evidence_id));
    case 'contexts':return db.prepare("SELECT item_id AS anchor_id,metadata_json AS json FROM material_state WHERE id=? AND kind='material_evidence_ctx'").get(`mat_ec:${row.anchor_id}`);
    case 'codingSnapshots':return db.prepare("SELECT item_id AS material_id,revision,json_extract(metadata_json,'$.archive_checkpoint') AS archive_checkpoint,json_extract(metadata_json,'$.append_epoch') AS append_epoch,json_extract(metadata_json,'$.head_count') AS head_count FROM material_state WHERE id=? AND kind='material_coding_snapshot'").get(`mat_cs:${row.material_id}:${row.revision}`);
    default:return undefined;
  }
}
function insertPortableSection(db:Store['db'],name:Name,rows:Portable[Name]){
  const nowIso=new Date().toISOString();
  if(name==='revisions'){
    const stmt=db.prepare("INSERT OR IGNORE INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_revision',?,?,?,1,?,?)");
    for(const row of rows)stmt.run(materialRevisionId(String(row.material_id),String(row.revision)),row.material_id,row.revision,row.draft_hash??'',JSON.stringify({sequence:Number(row.sequence),manifest:JSON.parse(String(row.manifest)),text_length:Number(row.text_length),block_count:Number(row.block_count),member_count:Number(row.member_count),asset_count:Number(row.asset_count),draft_hash:row.draft_hash}),row.created_at,row.created_at);
    return;
  }
  if(name==='payloads'){
    const stmt=db.prepare("INSERT OR IGNORE INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_payload','1',?,'{}',1,?,?)");
    for(const row of rows)if(String(row.text)!=='')stmt.run(materialPayloadId(String(row.hash)),row.hash,row.text,nowIso,nowIso);
    return;
  }
  if(name==='members'){
    const stmt=db.prepare(`INSERT OR IGNORE INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('${MATERIAL_REV_OWNER}',?,?,?,?,?,?)`);
    for(const row of rows)stmt.run(materialRevOwnerId(String(row.material_id),String(row.revision)),row.kind,row.ref,`member:${row.id}`,JSON.stringify({material_id:row.material_id,revision:row.revision,idx:Number(row.idx),id:row.id,kind:row.kind,ref:row.ref,source_revision:row.source_revision,locator:row.locator===null?null:JSON.parse(String(row.locator))}),nowIso);
    return;
  }
  if(name==='evidence'){
    const stmt=db.prepare("INSERT OR IGNORE INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_evidence',?,?,?,?,?,?)");
    for(const row of rows)stmt.run(materialEvidenceId(String(row.id)),row.material_id,row.revision,row.id,JSON.stringify({block_id:row.block_id}),Number(row.invalidated)?0:1,nowIso,nowIso);
    return;
  }
  if(name==='dependencies'){
    const stmt=db.prepare(`INSERT OR IGNORE INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('${MATERIAL_ANCHOR_OWNER}',?,'item',?,'${MATERIAL_ANCHOR_ROLE}','{}',?)`);
    for(const row of rows)stmt.run(row.anchor_id,row.evidence_id,nowIso);
    return;
  }
  if(name==='blocks'){
    const stmt=db.prepare("INSERT OR IGNORE INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_block',?,?,?,1,?,?)");
    for(const row of rows)stmt.run(materialBlockId(String(row.material_id),String(row.revision),Number(row.idx)),row.material_id,row.revision,row.payload_hash,JSON.stringify({idx:Number(row.idx),block_id:row.block_id,kind:row.kind,format:row.format,asset_hash:row.asset_hash,mime_type:row.mime_type,member_ids:JSON.parse(String(row.member_ids)),locator:row.locator===null?null:JSON.parse(String(row.locator)),start_offset:Number(row.start_offset),end_offset:Number(row.end_offset),anchor_id:row.anchor_id,identity_hash:row.identity_hash,source_chunk_id:null}),nowIso,nowIso);
    return;
  }
  if(name==='blockVersions'){
    const stmt=db.prepare("INSERT OR IGNORE INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_block_version',?,?,?,?,?,?)");
    for(const row of rows)stmt.run(materialBlockVersionId(String(row.material_id),String(row.from_revision),Number(row.idx)),row.material_id,row.from_revision,row.payload_hash,JSON.stringify({from_sequence:Number(row.from_sequence),until_sequence:row.until_sequence===null?null:Number(row.until_sequence),idx:Number(row.idx),block_id:row.block_id,kind:row.kind,format:row.format,asset_hash:row.asset_hash,mime_type:row.mime_type,member_ids:JSON.parse(String(row.member_ids)),locator:row.locator===null?null:JSON.parse(String(row.locator)),start_offset:Number(row.start_offset),end_offset:Number(row.end_offset),anchor_id:row.anchor_id,source_chunk_id:null}),row.until_sequence===null?1:0,nowIso,nowIso);
    return;
  }
  if(name==='contexts'){
    const stmt=db.prepare("INSERT OR IGNORE INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_evidence_ctx','1','',?,1,?,?)");
    for(const row of rows)stmt.run(`mat_ec:${row.anchor_id}`,row.anchor_id,row.json,nowIso,nowIso);
    return;
  }
  if(name==='codingSnapshots'){
    const stmt=db.prepare("INSERT OR IGNORE INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_coding_snapshot',?,'',?,1,?,?)");
    for(const row of rows)stmt.run(`mat_cs:${row.material_id}:${row.revision}`,row.material_id,row.revision,JSON.stringify({archive_checkpoint:row.archive_checkpoint,append_epoch:row.append_epoch,head_count:row.head_count}),nowIso,nowIso);
    return;
  }
}

export function exportPortableMaterials(store:Store):Portable|undefined{
  if(!materialsActivated(store.db)){
    const hasAnnotations=store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='context_annotations'").get()&&store.db.prepare('SELECT 1 FROM context_annotations LIMIT 1').get();
    if(!hasAnnotations)return undefined;
    new MaterialStore(store);
  }
  const body={version:1} as Omit<Portable,'checksum'>;
  for(const name of names)body[name]=readPortableSection(store.db,name);
  const assets=store.db.prepare("SELECT DISTINCT json_extract(metadata_json,'$.asset_hash') hash FROM material_state WHERE kind IN ('material_block','material_block_version') AND json_extract(metadata_json,'$.asset_hash') IS NOT NULL").all();
  body.assets=assets.map(row=>{const bytes=store.assets.read(String(row.hash));return {hash:String(row.hash),bytes:bytes.length,dataBase64:bytes.toString('base64')};});
  if(store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='context_annotations'").get()){
    const annotations=new ContextAnnotationStore(store).export();if(annotations.length)body.annotations=annotations;
  }
  return {...body,checksum:digest(body)};
}

/** Preflight structural and byte integrity before any archive mutation. SQL
 * projections are fixed by the host; an archive cannot name tables or columns. */
export function preparePortableMaterials(raw:unknown):Portable|undefined{
  if(raw===undefined)return undefined; // Earlier v2 archives had no formal materials.
  const parsed=sectionSchema.parse(raw) as unknown as Portable,{checksum,...body}=parsed;
  if(digest(body)!==checksum)throw new StoreError('Material archive checksum mismatch');
  for(const name of names){const seen=new Set<string>();for(const row of parsed[name]){const key=JSON.stringify(keys[name].map(key=>row[key]));if(seen.has(key))throw new StoreError('Duplicate material archive identity');seen.add(key);}}
  if(new Set(parsed.assets.map(asset=>asset.hash)).size!==parsed.assets.length)throw new StoreError('Duplicate material asset identity');
  for(const asset of parsed.assets){const bytes=Buffer.from(asset.dataBase64,'base64');if(bytes.length!==asset.bytes||sha256(bytes)!==asset.hash)throw new StoreError('Material asset checksum mismatch');}
  for(const payload of parsed.payloads)if(sha256(String(payload.text))!==payload.hash)throw new StoreError('Material payload checksum mismatch');
  return parsed;
}

/** Restores immutable proof before Memory and rebuilds only the search
 * projection. Runs inside EvidenceStore's all-or-nothing import transaction. */
export function restorePortableMaterials(store:Store,portable:Portable|undefined,archiveSources?:readonly {id:string;sourceContext?:{version:number;fingerprint:string}}[]){
  const annotations=new ContextAnnotationStore(store);
  const sourceContexts=new SourceContextStore(store,annotations);
  const incomingSourceAnnotations=new Map((portable?.annotations??[]).filter(row=>row.targetType==='source').map(row=>[row.targetId,row]));
  for(const source of archiveSources??[]){
    if(!source.sourceContext)continue;
    const match=incomingSourceAnnotations.get(source.id);
    if(!match){
      throw new StoreError('Source context declaration is missing or changed');
    }
    if(match.revision!==source.sourceContext.version||sourceAnnotationFingerprint({sourceId:source.id,version:match.revision,description:match.note})!==source.sourceContext.fingerprint){
      throw new StoreError('Invalid portable source context declaration');
    }
  }
  if(portable?.annotations?.length){
    annotations.restore(portable.annotations);
    for(const row of portable.annotations){
      if(row.targetType==='source'&&store.db.prepare("SELECT 1 FROM sources WHERE id=? AND json_extract(config_json,'$.id') IS NOT NULL").get(row.targetId)){
        const current=annotations.get('source',row.targetId);
        if(current&&current.revision===row.revision)sourceContexts.syncSourceRecord(row.targetId);
      }
    }
  }
  if(!portable)return undefined;
  const materials=new MaterialStore(store),db=store.db;
  const heads=new Map(portable.heads.map(row=>[row.id,row])),revisions=new Map(portable.revisions.map(row=>[revisionKey(row),row]));
  const revisionSequences=new Set(portable.revisions.map(row=>JSON.stringify([row.material_id,row.sequence])));
  if(revisionSequences.size!==portable.revisions.length)throw new StoreError('Material archive contains duplicate history sequences');
  const payloads=new Map(portable.payloads.map(row=>[row.hash,String(row.text)])),anchors=new Map(portable.evidence.map(row=>[row.id,row]));
  const dependencies=new Map<string,string[]>();for(const row of portable.dependencies){const old=dependencies.get(String(row.anchor_id))??[];old.push(String(row.evidence_id));dependencies.set(String(row.anchor_id),old);}
  const allBlocks=[...portable.blocks,...portable.blockVersions];
  const membersByRevision=groupRows(portable.members,revisionKey),blocksByRevision=groupRows(portable.blocks,revisionKey),versionsByMaterial=groupRows(portable.blockVersions,row=>String(row.material_id));
  const blocksByAnchor=groupRows(allBlocks.filter(row=>row.anchor_id!==null),row=>String(row.anchor_id)),evidenceByMaterial=groupRows(portable.evidence,row=>String(row.material_id));
  const codingRevisions=new Set(portable.codingSnapshots.map(revisionKey)),assetHashes=new Set(portable.assets.map(asset=>asset.hash)),indexingByMaterial=new Map(portable.indexing.map(row=>[row.material_id,row]));
  for(const head of portable.heads){
    if(head.id!==materialId(String(head.source_id),String(head.external_id))||!revisions.has(JSON.stringify([head.id,head.revision])))throw new StoreError('Material head identity or revision mismatch');
    const current=revisions.get(JSON.stringify([head.id,head.revision]))!;if(current.sequence!==head.sequence)throw new StoreError('Material head sequence mismatch');
  }
  for(const revision of portable.revisions){
    const head=heads.get(revision.material_id);if(!head)throw new StoreError('Material revision has no head');
    const manifest=JSON.parse(String(revision.manifest));
    if(manifest.retired===true){if(manifest.id!==head.id||revision.block_count!==0||revision.member_count!==0)throw new StoreError('Invalid retired material revision');continue;}
    const normalized=materialManifestSchema.parse(manifest);
    if(normalized.attributionContext?.sourceContexts?.some(entry=>entry.description!==undefined)||normalized.attributionContext?.itemAnnotations?.some(entry=>entry.note!==undefined)){
      throw new StoreError('Material archive contains annotation prose outside context_annotations');
    }
    if(normalized.id!==head.id||normalized.origin.sourceId!==head.source_id||normalized.origin.externalId!==head.external_id)throw new StoreError('Material revision source identity mismatch');
    const members=(membersByRevision.get(revisionKey(revision))??[]).sort((a,b)=>Number(a.idx)-Number(b.idx));
    if(members.length!==revision.member_count||members.some((row,i)=>row.idx!==i))throw new StoreError('Material member layout mismatch');
    for(const member of members){if(member.kind==='capture'&&(member.ref!=='capture:'+member.id||!store.evidence([String(member.id)]).length))throw new StoreError('Material archive is missing its original capture');}
    const channelMembers=captureContextMembers(store,members.filter(member=>member.kind==='capture').map(member=>String(member.id)));
    for(const pin of sourceContextPins(normalized.attributionContext)){
      if((isCaptureContextSourceId(pin.sourceId)?!channelMembers.has(pin.sourceId):pin.sourceId!==normalized.origin.sourceId))throw new StoreError('Material source context declaration has unrelated or missing source scope');
    }
    const coding=codingRevisions.has(revisionKey(revision));
    const blocks=(coding?(versionsByMaterial.get(String(revision.material_id))??[]).filter(row=>Number(row.from_sequence)<=Number(revision.sequence)&&(row.until_sequence===null||Number(row.until_sequence)>Number(revision.sequence))):(blocksByRevision.get(revisionKey(revision))??[])).sort((a,b)=>Number(a.idx)-Number(b.idx));
    let offset=0,assetCount=0;
    for(const [i,block] of blocks.entries()){
      const value=payloads.get(block.payload_hash);if(value===undefined||block.idx!==i||block.start_offset!==offset)throw new StoreError('Material block layout or payload mismatch');
      const memberIds=z.array(z.string()).parse(JSON.parse(String(block.member_ids)));
      if(memberIds.some(id=>!members.some(row=>row.id===id)))throw new StoreError('Material block has an unknown original member');
      if(block.locator!==null)z.record(z.unknown()).parse(JSON.parse(String(block.locator)));
      const end=offset+value.length+(block.format==='markdown-fragment'?0:1);if(block.end_offset!==end)throw new StoreError('Material block text range mismatch');offset=end;
      if(block.kind==='asset'){
        assetCount++;if(!block.asset_hash||!block.mime_type||value!==`[asset ${block.block_id} ${block.mime_type} ${block.asset_hash}]`||!assetHashes.has(String(block.asset_hash)))throw new StoreError('Material original asset is missing');
      }else if(block.asset_hash!==null||block.mime_type!==null)throw new StoreError('Text block has unexpected asset metadata');
      if(block.anchor_id!==null){
        const anchor=anchors.get(block.anchor_id);if(!anchor||anchor.material_id!==block.material_id||anchor.block_id!==block.block_id||!revisions.has(revisionKey(anchor)))throw new StoreError('Material block is missing its evidence anchor');
        const originalIds=new Set(members.filter(row=>memberIds.includes(String(row.id))).map(row=>String(row.id)));
        const inputs=dependencies.get(String(anchor.id));if(!inputs?.length||inputs.some(input=>!originalIds.has(input)||!store.evidence([input]).length))throw new StoreError('Material anchor has missing or unrelated input lineage');
      }
    }
    if(blocks.length!==revision.block_count||assetCount!==revision.asset_count||offset!==revision.text_length)throw new StoreError('Material revision coverage mismatch');
    if(normalized.artifacts?.some(a=>a.blockIds?.some(id=>!blocks.some(row=>row.block_id===id))))throw new StoreError('Material artifact references missing blocks');
  }
  for(const block of allBlocks)if(!heads.has(block.material_id)||!revisions.has(JSON.stringify([block.material_id,block.revision??block.from_revision])))throw new StoreError('Material block has no revision');
  for(const version of portable.blockVersions){
    const revision=revisions.get(JSON.stringify([version.material_id,version.from_revision]))!;
    if(version.from_sequence!==revision.sequence||!codingRevisions.has(revisionKey(revision))||
      (version.until_sequence!==null&&(Number(version.until_sequence)<=Number(version.from_sequence)||!revisionSequences.has(JSON.stringify([version.material_id,version.until_sequence])))))throw new StoreError('Material block history interval mismatch');
  }
  for(const anchor of portable.evidence){
    const blocks=blocksByAnchor.get(String(anchor.id))??[],original=blocks.find(row=>row.material_id===anchor.material_id&&row.block_id===anchor.block_id&&(row.revision??row.from_revision)===anchor.revision);
    if(!original)throw new StoreError('Material evidence anchor has no block');
    // An unchanged block may reuse its immutable quote anchor after moving in
    // the layout. Its textual proof and original membership must stay exact.
    const proof=(row:Portable[Name][number])=>digest(Object.fromEntries(['kind','format','payload_hash','asset_hash','mime_type','member_ids','locator'].map(key=>[key,row[key]])));
    if(blocks.some(row=>proof(row)!==proof(original)))throw new StoreError('Material evidence anchor refers to divergent block proof');
  }
  for(const row of portable.dependencies)if(!anchors.has(row.anchor_id))throw new StoreError('Material dependency has no anchor');
  for(const row of portable.contexts){
    if(!anchors.has(row.anchor_id))throw new StoreError('Material context has no anchor');
    const context=materialEvidenceContextSchema.parse(JSON.parse(String(row.json)));
    if(context.attributionContext?.sourceContexts?.some(entry=>entry.description!==undefined)||context.attributionContext?.itemAnnotations?.some(entry=>entry.note!==undefined)){
      throw new StoreError('Material evidence archive contains annotation prose outside context_annotations');
    }
    const channelMembers=captureContextMembers(store,dependencies.get(String(row.anchor_id))??[]);
    for(const pin of sourceContextPins(context.attributionContext)){
      const anchor=anchors.get(row.anchor_id)!,head=heads.get(anchor.material_id)!;
      if((isCaptureContextSourceId(pin.sourceId)?!channelMembers.has(pin.sourceId):pin.sourceId!==head.source_id))throw new StoreError('Material evidence source context declaration has unrelated or missing source scope');
    }
  }
  for(const row of portable.codingSnapshots)if(!revisions.has(revisionKey(row)))throw new StoreError('Coding material snapshot has no revision');
  for(const row of portable.indexing)if(!heads.has(row.material_id))throw new StoreError('Material search projection has no head');

  for(const asset of portable.assets)store.assets.putParts([Buffer.from(asset.dataBase64,'base64')],asset.bytes,asset.hash).release();
  // Reject divergent immutable histories instead of overwriting destination proof.
  for(const name of names.filter(name=>!['heads','indexing'].includes(name))){
    for(const row of portable[name]){
      const prior=findPortableRow(db,name,row);
      const immutable=(value:Record<string,unknown>)=>Object.fromEntries(Object.entries(value).filter(([key])=>!(name==='evidence'&&key==='invalidated')&&!(name==='blockVersions'&&key==='until_sequence')));
      if(prior&&digest(immutable(prior))!==digest(immutable(row)))throw new StoreError('Material archive conflicts with an immutable destination version',409);
      if(name==='blockVersions'&&prior?.until_sequence!==null&&row.until_sequence!==null&&prior&&prior.until_sequence!==row.until_sequence)throw new StoreError('Material archive contains divergent block histories',409);
      if(name==='revisions'){const sequence=db.prepare("SELECT revision FROM material_state WHERE kind='material_revision' AND item_id=? AND CAST(json_extract(metadata_json,'$.sequence') AS INTEGER)=?").get(row.material_id,Number(row.sequence));if(sequence&&sequence.revision!==row.revision)throw new StoreError('Material archive contains divergent revision histories',409);}
    }
  }
  const insertedHeads=new Set<string>();
  const headMeta=(head:Record<string,string|number|null>)=>JSON.stringify({external_id:head.external_id,kind:head.kind,sequence:Number(head.sequence),device_id:head.device_id,first_at:head.first_at,last_at:head.last_at,min_visible_sequence:Number(head.min_visible_sequence)});
  for(const head of portable.heads){const prior=db.prepare("SELECT content_text AS source_id,json_extract(metadata_json,'$.external_id') AS external_id FROM material_state WHERE id=? AND kind='material_head'").get(materialHeadId(String(head.id)));if(prior&&(prior.source_id!==head.source_id||prior.external_id!==head.external_id))throw new StoreError('Material archive source identity conflict',409);if(!prior){insertedHeads.add(String(head.id));db.prepare("INSERT INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_head',?,?,?,?,?,?)").run(materialHeadId(String(head.id)),head.id,head.revision,head.source_id,headMeta(head),Number(head.retired)?0:1,head.created_at,head.updated_at);}}
  for(const name of ['revisions','payloads','members','evidence','contexts','dependencies','blocks','blockVersions','codingSnapshots'] as Name[])insertPortableSection(db,name,portable[name]);
  for(const head of portable.heads){
    const prior=db.prepare("SELECT CAST(json_extract(metadata_json,'$.sequence') AS INTEGER) AS sequence,revision FROM material_state WHERE id=? AND kind='material_head'").get(materialHeadId(String(head.id)))!;
    if(Number(head.sequence)>Number(prior.sequence)){
      const incomingBlocks=codingRevisions.has(JSON.stringify([head.id,head.revision]))?(versionsByMaterial.get(String(head.id))??[]).filter(row=>Number(row.from_sequence)<=Number(head.sequence)&&(row.until_sequence===null||Number(row.until_sequence)>Number(head.sequence))):(blocksByRevision.get(JSON.stringify([head.id,head.revision]))??[]);
      const retained=new Set(incomingBlocks.map(row=>row.anchor_id));for(const anchor of materials.evidenceIds(String(head.id)))if(!retained.has(anchor))store.invalidateMemoryEvidence(anchor);
      db.prepare("UPDATE material_state SET revision=?,content_text=?,metadata_json=?,current=?,created_at=?,updated_at=? WHERE id=? AND kind='material_head'").run(head.revision,head.source_id,headMeta(head),Number(head.retired)?0:1,head.created_at,head.updated_at,materialHeadId(String(head.id)));
      onMaterialHeadUpdated(db,String(head.id),String(head.source_id),Number(head.sequence),String(head.revision),Number(head.retired),Number(head.min_visible_sequence));
    }
    for(const row of versionsByMaterial.get(String(head.id))??[])if(row.until_sequence!==null)db.prepare("UPDATE material_state SET current=0,metadata_json=json_set(metadata_json,'$.until_sequence',?) WHERE id=? AND kind='material_block_version' AND json_extract(metadata_json,'$.until_sequence') IS NULL").run(Number(row.until_sequence),materialBlockVersionId(String(row.material_id),String(row.from_revision),Number(row.idx)));
    // Imported source pointers may already have been superseded at destination.
    for(const anchor of evidenceByMaterial.get(String(head.id))??[])if(Number(db.prepare("SELECT current FROM material_state WHERE id=? AND kind='material_evidence'").get(materialEvidenceId(String(anchor.id)))?.current??1)===1&&(anchor.invalidated===1||(dependencies.get(String(anchor.id))??[]).some(input=>!store.isCurrentEvidence(input))))store.invalidateMemoryEvidence(String(anchor.id));
    const current=db.prepare("SELECT CASE WHEN current=0 THEN 1 ELSE 0 END AS retired FROM material_state WHERE id=? AND kind='material_head'").get(materialHeadId(String(head.id)))!,indexing=indexingByMaterial.get(head.id);
    const enabled=insertedHeads.has(String(head.id))?indexing?.enabled:db.prepare("SELECT current AS enabled FROM pipeline_work_queue WHERE id=? AND kind='material_index_request'").get(`mat_idx:${head.id}`)?.enabled;
    materials.setSearchable(String(head.id),Boolean(enabled)&&current.retired===0);
  }
  return materials;
}
