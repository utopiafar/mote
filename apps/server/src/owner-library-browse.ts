import {createHash} from 'node:crypto';
import type {StatementSync} from 'node:sqlite';
import {z} from 'zod';
import {formatEvidenceRef,sourceContentTime,libraryMaterialTypes,type CapturePreview,type LibraryMaterialType} from '@mote/shared';
import {moteText} from './i18n.js';
import {StoreError,type EvidenceStore as Store} from './evidence-store.js';
import {storedCaptureLibraryVersion} from './capture-library-version.js';
import type {EvidenceReader} from './evidence-reader.js';
import type {MaterialStore,MaterialRecord} from './materials.js';
import {browseFilePreviewMetadata,type BrowseFilePreview} from './file-evidence.js';
import type {FileStore} from './files.js';
import {sourceMaterialFileExcerpt} from './source-material-view.js';
import {sendConditionalJson} from './http-etag.js';
import type {FastifyInstance} from 'fastify';

const querySchema=z.object({query:z.string().min(1).max(500).optional(),sourceId:z.string().min(1).max(128).optional(),kind:z.string().min(1).max(128).optional(),type:z.enum(libraryMaterialTypes).optional(),origin:z.literal('notes').optional(),deviceId:z.string().min(1).max(128).optional(),after:z.string().datetime({offset:true}).optional(),before:z.string().datetime({offset:true}).optional(),limit:z.coerce.number().int().min(1).max(100).default(24),cursor:z.string().max(8192).optional()}).strict().refine(value=>!value.origin||!value.sourceId&&!value.kind,{message:'Note origin cannot be combined with a material source or kind'});
type Query=z.infer<typeof querySchema>;
const positionSchema=z.object({material:z.string().optional(),notes:z.string().optional(),materialDone:z.boolean(),notesDone:z.boolean()}).strict();
type Position=z.infer<typeof positionSchema>;
export type OwnerBrowseMaterialPreview={excerpt?:string;sourceExcerpt?:string;file?:BrowseFilePreview|null};
export type OwnerBrowseEntry={entryType:'material';ref:string;contentAt:string;material:MaterialRecord;preview?:OwnerBrowseMaterialPreview}|{entryType:'capture';ref:string;contentAt:string;revision:string;capture:CapturePreview};
const materialTime=(value:MaterialRecord)=>new Date(value.origin.lastAt??value.origin.firstAt??value.updatedAt).toISOString();
const encode=(value:unknown)=>Buffer.from(JSON.stringify(value)).toString('base64url');

/** A read projection of existing owner entities. It never publishes notes or
 * changes the Material-only catalog used by native clients and model tools. */
export class OwnerLibraryBrowse {
 private representedStatement?:StatementSync;
 private facets?:{generation:string;ownerIdentity:string;registryRevision:number;sourceNames:string;value:Pick<ReturnType<MaterialStore['catalog']['list']>,'types'|'sources'|'sourcesTruncated'>};
 constructor(private materials:MaterialStore,private reader:Pick<EvidenceReader,'archivedEvidence'>&Partial<Pick<EvidenceReader,'evidence'>>,private files?:Pick<FileStore,'store'|'readableHistoricalFile'|'readableFile'>){}
 private get store():Store{return this.materials.store;}
 private generation(){return this.materials.catalog.generation()+':'+String(this.store.db.prepare('SELECT COALESCE(MAX(seq),0) version FROM changes').get()!.version);}
 private represented(record:{id:string;provenance?:{revision?:string}},query:Query,version:string){
  if(query.origin)return false;
  // Only an exact, full singleton note replacement can suppress its original.
  // Missing version pins, grouped materials and derived summaries never do.
  const statement=this.representedStatement??=this.store.db.prepare(`SELECT h.item_id AS id FROM material_state h JOIN material_state r ON r.id='mr:'||h.item_id||'@'||h.revision AND r.kind='material_revision'
    JOIN evidence_links m ON m.owner_type='material_rev' AND m.owner_id=h.item_id||'@'||h.revision
    WHERE h.kind='material_head' AND json_extract(h.metadata_json,'$.kind')='mote.note' AND h.current=1 AND CAST(json_extract(h.metadata_json,'$.sequence') AS INTEGER)>=CAST(COALESCE(json_extract(h.metadata_json,'$.min_visible_sequence'),1) AS INTEGER) AND CAST(json_extract(r.metadata_json,'$.member_count') AS INTEGER)=1
      AND m.target_type='capture' AND m.target_id=? AND json_extract(m.metadata_json,'$.source_revision') IS NOT NULL
      AND (json_extract(m.metadata_json,'$.source_revision')=? OR json_extract(m.metadata_json,'$.source_revision')=?)
      AND json_extract(r.metadata_json,'$.manifest.coverage.state')='complete' AND json_extract(r.metadata_json,'$.manifest.fidelity.state')='lossless'
      AND json_extract(r.metadata_json,'$.manifest.retention.original')='retained'`);
  const rows=statement.all(formatEvidenceRef('capture',record.id),version,record.provenance?.revision??'');
  return rows.some(row=>this.materials.list({...query,cursor:undefined,id:String(row.id),type:'note',limit:1,order:'source'}).items.length>0);
 }
 private possibleReplacements(ids:string[],query:Query){
  if(query.origin||!ids.length)return new Set<string>();
  const rows=this.store.db.prepare(`SELECT DISTINCT m.target_id AS ref FROM material_state h JOIN material_state r ON r.id='mr:'||h.item_id||'@'||h.revision AND r.kind='material_revision'
   JOIN evidence_links m ON m.owner_type='material_rev' AND m.owner_id=h.item_id||'@'||h.revision
   WHERE h.kind='material_head' AND json_extract(h.metadata_json,'$.kind')='mote.note' AND h.current=1 AND CAST(json_extract(h.metadata_json,'$.sequence') AS INTEGER)>=CAST(COALESCE(json_extract(h.metadata_json,'$.min_visible_sequence'),1) AS INTEGER) AND CAST(json_extract(r.metadata_json,'$.member_count') AS INTEGER)=1
    AND m.target_type='capture' AND m.target_id IN (${ids.map(()=>'?').join(',')}) AND json_extract(m.metadata_json,'$.source_revision') IS NOT NULL
    AND json_extract(r.metadata_json,'$.manifest.coverage.state')='complete' AND json_extract(r.metadata_json,'$.manifest.fidelity.state')='lossless'
    AND json_extract(r.metadata_json,'$.manifest.retention.original')='retained'`).all(...ids.map(id=>formatEvidenceRef('capture',id)));
  return new Set(rows.map(row=>String(row.ref)));
 }
 private currentFacets(generation:string,ownerIdentity:string){
  // Head generation covers counts and visibility, but not source labels or
  // runtime renderer registration. Read these live before reusing metadata.
  const sourceNames=JSON.stringify(this.store.db.prepare("SELECT id,json_extract(config_json,'$.name') name FROM sources WHERE json_extract(config_json,'$.id') IS NOT NULL ORDER BY id").all()),registryRevision=this.materials.catalog.registry.revision,cached=this.facets;
  if(cached&&cached.generation===generation&&cached.ownerIdentity===ownerIdentity&&cached.registryRevision===registryRevision&&cached.sourceNames===sourceNames)return structuredClone(cached.value);
  const {types,sources,sourcesTruncated}=this.materials.catalog.list({limit:1},ownerIdentity),value={types,sources,sourcesTruncated};
  this.facets={generation,ownerIdentity,registryRevision,sourceNames,value};return structuredClone(value);
 }
 list(query:Query,ownerIdentity:string){
  const {cursor,...filter}=query,generation=this.generation(),scope=createHash('sha256').update(JSON.stringify(['owner-browse',ownerIdentity,filter,this.materials.catalog.registry.revision])).digest('hex');
  let position:Position={materialDone:Boolean(query.origin),notesDone:Boolean(query.sourceId||query.kind||query.type&&query.type!=='note')};
  if(cursor){const sealed=this.materials.catalog.openPosition(cursor);if(sealed.scope!==scope||sealed.generation!==generation)throw new StoreError('Library cursor changed; restart browsing',409);try{position=positionSchema.parse(JSON.parse(sealed.inner));}catch{throw new StoreError('Invalid library cursor',400);}}
  const count=query.limit+1;
  const materialPage=position.materialDone?{items:[],nextCursor:null}:this.materials.list({...filter,cursor:position.material,limit:Math.min(100,count),order:'source'});
  const materialEntries=materialPage.items.map(material=>({entryType:'material' as const,ref:material.ref,contentAt:materialTime(material),material}));
  const notes:{entry:Extract<OwnerBrowseEntry,{entryType:'capture'}>;cursor:string}[]=[];let noteCursor=position.notes,notesExhausted=position.notesDone;
  while(!notesExhausted&&notes.length<count){
   // Reuse the same original visibility, literal search and content time as
   // existing owner capture browsing. No direct weaker captures SQL path.
   const page=this.store.searchPage({source:'note',collection:'content',query:query.query,deviceId:query.deviceId,after:query.after,before:query.before,limit:100,cursor:noteCursor,includeTotal:false});
   const possible=this.possibleReplacements(page.items.map(candidate=>candidate.id),query);
   for(const candidate of page.items){
    const nextCursor=encode({t:new Date(sourceContentTime(candidate)).toISOString(),id:candidate.id});
    const record=this.reader.archivedEvidence([formatEvidenceRef('capture',candidate.id)],{deviceId:query.deviceId,after:query.after,before:query.before})[0];
    const revision=record&&storedCaptureLibraryVersion(this.store,record.id);
    if(record&&revision&&(!possible.has(formatEvidenceRef('capture',record.id))||!this.represented(record,query,revision)))notes.push({entry:{entryType:'capture',ref:formatEvidenceRef('capture',record.id),contentAt:new Date(sourceContentTime(record)).toISOString(),revision,capture:this.store.preview(record)},cursor:nextCursor});
    noteCursor=nextCursor;if(notes.length===count)break;
   }
   if(notes.length===count)break;
   notesExhausted=!page.nextCursor;noteCursor=page.nextCursor??noteCursor;
  }
  const items:OwnerBrowseEntry[]=[...materialEntries,...notes.map(value=>value.entry)].sort((a,b)=>b.contentAt.localeCompare(a.contentAt)||b.ref.localeCompare(a.ref)).slice(0,query.limit);
  const usedMaterials=items.filter((value):value is Extract<OwnerBrowseEntry,{entryType:'material'}>=>value.entryType==='material'),usedNotes=items.filter(value=>value.entryType==='capture');
  if(usedMaterials.length){
   const previews=this.materials.browsePreviews(usedMaterials.map(entry=>entry.material),sourceMaterialFileExcerpt);
   const captureIds=[...previews.values()].flatMap(value=>value.captureId?[value.captureId]:[]);
   const fileMeta=this.files&&captureIds.length?browseFilePreviewMetadata(this.files,this.reader,captureIds):new Map<string,BrowseFilePreview>();
   for(const entry of usedMaterials){
    const raw=previews.get(entry.material.ref);
    const preview:OwnerBrowseMaterialPreview={
     ...(raw?.excerpt!==undefined?{excerpt:raw.excerpt}:{}),
     ...(raw?.sourceExcerpt!==undefined?{sourceExcerpt:raw.sourceExcerpt}:{}),
     ...(entry.material.kind==='mote.file'&&this.files?{file:raw?.captureId?fileMeta.get(raw.captureId)??null:null}:{}),
    };
    if(preview.excerpt!==undefined||preview.sourceExcerpt!==undefined||preview.file!==undefined)entry.preview=preview;
   }
  }
  const lastMaterial=usedMaterials.at(-1),lastNote=usedNotes.at(-1);
  const next:Position={...position,
   ...(lastMaterial?.entryType==='material'?{material:encode({u:materialTime(lastMaterial.material),id:lastMaterial.material.id})}:{}),
   ...(lastNote?{notes:notes.find(value=>value.entry.ref===lastNote.ref)!.cursor}:{}),
   materialDone:position.materialDone||!materialPage.nextCursor&&usedMaterials.length===materialEntries.length,
   notesDone:position.notesDone||notesExhausted&&usedNotes.length===notes.length};
  const more=materialEntries.length>usedMaterials.length||notes.length>usedNotes.length||!next.materialDone||!next.notesDone;
  const catalog=this.currentFacets(generation,ownerIdentity);
  return {schemaVersion:1 as const,revision:generation,types:catalog.types,sources:catalog.sources,sourcesTruncated:catalog.sourcesTruncated,noteOrigin:{origin:'notes' as const,label:moteText('记录')},items,nextCursor:more?this.materials.catalog.sealPosition({scope,generation,inner:JSON.stringify(next)}):null};
 }
}
/** Mounted behind the same default-deny owner route hook as Material browsing. */
export function registerOwnerLibraryBrowse(app:FastifyInstance,materials:MaterialStore,reader:Pick<EvidenceReader,'archivedEvidence'>&Partial<Pick<EvidenceReader,'evidence'>>,files?:Pick<FileStore,'store'|'readableHistoricalFile'|'readableFile'>){const browse=new OwnerLibraryBrowse(materials,reader,files);app.get('/api/library/browse',async(req,reply)=>sendConditionalJson(req,reply,browse.list(querySchema.parse(req.query),String(req.headers.authorization??''))));}
