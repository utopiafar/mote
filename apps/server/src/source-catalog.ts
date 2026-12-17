import type {DatabaseSync} from 'node:sqlite';
import {z} from 'zod';
import {navigationScopeSchema} from './context-navigation.js';
import {availableFileAttachmentSql,readableFileSql} from './file-access.js';
import type {Range} from './evidence-store.js';
import type {SchemaInstallation} from './schema-installation.js';
import {sourceRegisteredSql} from './unified-storage.js';

export const sourceCatalogSchemaInstallation={owner:'source-catalog',requires:['unified-storage'],install:initializeSourceCatalog} as const satisfies SchemaInstallation;

/** Literal URI structure only. Never opens a remote URI or interprets its contents. */
function parent(json:unknown){const record=JSON.parse(String(json)),uri=record.provenance?.uri;if(!uri)return '';try{const url=new URL(uri);url.search='';url.hash='';url.pathname=url.pathname.slice(0,url.pathname.lastIndexOf('/')+1);return url.href;}catch{return '';}}
export function initializeSourceCatalog(db:DatabaseSync){
 db.function('mote_catalog_parent',{deterministic:true},parent);
}
export function browseSourceCatalog(db:DatabaseSync,sourceId:string,input:Range&{parent?:string;cursor?:string;limit?:number}={},visible:(captureId:string)=>boolean=()=>true){
 const args=z.object({...navigationScopeSchema.shape,parent:z.string().max(2048).optional(),cursor:z.string().max(8192).optional(),limit:z.number().int().min(1).max(100).default(30)}).strict().parse(input);
 const clauses=['sc.source_id=?',"s.enabled=1",`(NOT EXISTS(SELECT 1 FROM file_control_state v WHERE v.id='fv:'||sc.capture_id AND v.kind='file_version') OR ${readableFileSql('sc.capture_id')})`,availableFileAttachmentSql(db,'sc.capture_id'),"(EXISTS(SELECT 1 FROM file_control_state own WHERE own.id='fv:'||sc.capture_id AND own.kind='file_version') OR NOT EXISTS(SELECT 1 FROM evidence_links l JOIN file_control_state parent ON parent.id='fv:'||l.owner_id AND parent.kind='file_version' WHERE l.owner_type='file' AND l.target_type='item' AND l.target_id=sc.capture_id AND l.role='file_evidence'))"],values:(string|number)[]=[sourceId];
 for(const [key,column] of [['sourceId','sc.source_id'],['deviceId','c.device_id'],['after','c.context_at'],['before','c.context_at'],['appId',"json_extract(c.payload_json,'$.appId')"],['source',"json_extract(c.payload_json,'$.source')"],['projectKey',"json_extract(c.payload_json,'$.provenance.document.coding.projectKey')"],['repositoryKey',"json_extract(c.payload_json,'$.provenance.document.coding.repositoryKey')"],['provider',"json_extract(c.payload_json,'$.provenance.document.coding.provider')"],['sessionId',"json_extract(c.payload_json,'$.provenance.document.coding.sessionId')"]] as const)if(args[key]){clauses.push(`${column} ${key==='after'?'>=':key==='before'?'<':'='} ?`);values.push(key==='after'||key==='before'?new Date(args[key]!).toISOString():args[key]!);}
 if(args.collection==='activity')clauses.push("json_extract(c.payload_json,'$.privacy.collection')='activity'");
 if(args.collection==='content')clauses.push("COALESCE(json_extract(c.payload_json,'$.privacy.collection'),'content')='content'");
 // The source head becomes a tombstone when a device reports the original
 // missing. Its retained file head is still a distinct, readable location.
 const catalog=`(SELECT sh.item_id AS source_id,sh.revision AS external_id,sh.content_text AS capture_id,mote_catalog_parent(c0.payload_json) AS parent_uri,
     COALESCE(json_extract(c0.payload_json,'$.windowTitle'),'') AS title,
     COALESCE(
       (SELECT ia.content_text FROM item_outputs ia WHERE ia.id='file_coverage:'||sh.content_text),
       CASE WHEN json_extract(c0.payload_json,'$.ocrText')='' THEN 'catalog' ELSE COALESCE(json_extract(c0.payload_json,'$.provenance.document.fileIndex.coverage'),'full') END
     ) AS coverage
   FROM connector_sync_state sh JOIN items c0 ON c0.id=sh.content_text AND c0.deleted_at IS NULL
   WHERE sh.kind='source_head' AND sh.current=1 AND json_extract(c0.payload_json,'$.source')='file'
   UNION ALL SELECT h.revision,h.content_text,h.item_id,mote_catalog_parent(original.payload_json),
     COALESCE(json_extract(original.payload_json,'$.windowTitle'),''),
     COALESCE(
       (SELECT ia.content_text FROM item_outputs ia WHERE ia.id='file_coverage:'||h.item_id),
       COALESCE(json_extract(si.metadata_json,'$.coverage'),'catalog')
     )
   FROM file_control_state h JOIN items original ON original.id=h.item_id AND original.deleted_at IS NULL LEFT JOIN item_outputs si ON si.id='fsx:'||h.item_id AND si.kind='file_snapshot_index'
   WHERE h.kind='file_head' AND h.current=0 AND NOT EXISTS(SELECT 1 FROM connector_sync_state existing JOIN items ec ON ec.id=existing.content_text AND ec.deleted_at IS NULL WHERE existing.kind='source_head' AND existing.item_id=h.revision AND existing.revision=h.content_text AND existing.current=1 AND json_extract(ec.payload_json,'$.source')='file'))`;
 const from=`FROM ${catalog} sc JOIN items c ON c.id=sc.capture_id AND c.deleted_at IS NULL JOIN sources s ON s.id=sc.source_id AND ${sourceRegisteredSql('s')} WHERE ${clauses.join(' AND ')}`;
 if(args.parent===undefined){
  const after=args.cursor?z.object({source:z.literal(sourceId),parent:z.string()}).parse(JSON.parse(Buffer.from(args.cursor,'base64url').toString())).parent:'';
  const directories:{parent:string;files:number;indexed:number}[]=[];
  for(const row of db.prepare(`SELECT sc.parent_uri,sc.coverage,sc.capture_id ${from} AND sc.parent_uri>=? ORDER BY sc.parent_uri,sc.title,sc.external_id`).iterate(...values,after)){
   if(!visible(String(row.capture_id)))continue;
   const parent=String(row.parent_uri);let directory=directories.at(-1);
   if(!directory||directory.parent!==parent){directory={parent,files:0,indexed:0};directories.push(directory);if(directories.length>args.limit)break;}
   directory.files++;if(row.coverage!=='catalog')directory.indexed++;
  }
  const items=directories.slice(0,args.limit),last=directories[args.limit];return {directories:items,items:[],nextCursor:last?Buffer.from(JSON.stringify({source:sourceId,parent:last.parent})).toString('base64url'):null,coverage:'Known directory catalog; indexed is not semantic completeness',modelCalls:0};
 }
 const position=args.cursor?z.object({source:z.literal(sourceId),parent:z.literal(args.parent),title:z.string(),id:z.string()}).parse(JSON.parse(Buffer.from(args.cursor,'base64url').toString())):undefined;
 const rows:{id:string;evidenceId:string;title:string;coverage:string}[]=[];
 for(const row of db.prepare(`SELECT sc.external_id AS id,sc.capture_id AS evidenceId,sc.title,sc.coverage ${from} AND sc.parent_uri=? ${position?'AND (sc.title>? OR (sc.title=? AND sc.external_id>?))':''} ORDER BY sc.title,sc.external_id`).iterate(...values,args.parent,...(position?[position.title,position.title,position.id]:[]))){
  if(!visible(String(row.evidenceId)))continue;rows.push({id:String(row.id),evidenceId:String(row.evidenceId),title:String(row.title),coverage:String(row.coverage)});if(rows.length>args.limit)break;
 }
 const items=rows.slice(0,args.limit),last=items.at(-1);return {directories:[],items,nextCursor:rows.length>args.limit&&last?Buffer.from(JSON.stringify({source:sourceId,parent:args.parent,title:last.title,id:last.id})).toString('base64url'):null,coverage:'Catalog / full or partial text index; originals may be offline',modelCalls:0};
}
