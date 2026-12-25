import {asyncSome} from './async-collections.js';
import {createHash} from 'node:crypto';
import {z} from 'zod';
import {formatEvidenceRef,sourceContentTime,libraryMaterialTypes,type CapturePreview,type LibraryMaterialType} from '@mote/shared';
import {moteText} from './i18n.js';
import {StoreError,type EvidenceStore as Store} from './evidence-store.js';
import {storedCaptureLibraryVersion} from './capture-library-version.js';
import type {EvidenceReader} from './evidence-reader.js';
import {noteOriginal,type NoteOriginal} from './material-note-identity.js';
import type {NotesSourceAssembly} from './features/notes.js';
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
export type OwnerBrowseEntry={entryType:'material';ref:string;contentAt:string;material:MaterialRecord;noteOriginal?:NoteOriginal;preview?:OwnerBrowseMaterialPreview}|{entryType:'capture';ref:string;contentAt:string;revision:string;capture:CapturePreview};
const materialTime=(value:MaterialRecord)=>new Date(value.origin.lastAt??value.origin.firstAt??value.updatedAt).toISOString();
const encode=(value:unknown)=>Buffer.from(JSON.stringify(value)).toString('base64url');

/** A read projection of existing owner entities. It never publishes notes or
 * changes the Material-only catalog used by native clients and model tools. */
export class OwnerLibraryBrowse {
 constructor(private materials:MaterialStore,private reader:Pick<EvidenceReader,'archivedEvidence'>&Partial<Pick<EvidenceReader,'evidence'>>,private files?:Pick<FileStore,'store'|'readableHistoricalFile'|'readableFile'>,private notesSource?:Pick<NotesSourceAssembly,'resolve'>){}
 private get store():Store{return this.materials.store;}
 async list(query:Query,ownerIdentity:string){
  const {cursor,...filter}=query,generation=await this.materials.catalog.browseGeneration(),scope=createHash('sha256').update(JSON.stringify(['owner-browse',ownerIdentity,filter,this.materials.catalog.registry.revision])).digest('hex');
  let position:Position={materialDone:Boolean(query.origin),notesDone:Boolean(query.sourceId||query.kind||query.type&&query.type!=='note')};
  if(cursor){const sealed=this.materials.catalog.openPosition(cursor);if(sealed.scope!==scope||sealed.generation!==generation)throw new StoreError('Library cursor changed; restart browsing',409);try{position=positionSchema.parse(JSON.parse(sealed.inner));}catch{throw new StoreError('Invalid library cursor',400);}}
  const count=query.limit+1;
  const materialPage=position.materialDone?{items:[],nextCursor:null}:await this.materials.list({...filter,cursor:position.material,limit:Math.min(100,count),order:'source'});
  const materialEntries=materialPage.items.map(material=>({entryType:'material' as const,ref:material.ref,contentAt:materialTime(material),material}));
  const originals=new Map<string,NoteOriginal>();
  const scopeFilter={deviceId:query.deviceId,sourceId:query.sourceId,after:query.after,before:query.before};
  const notes:{entry:Extract<OwnerBrowseEntry,{entryType:'capture'}>;cursor:string}[]=[];let noteCursor=position.notes,notesExhausted=position.notesDone;
  while(!notesExhausted&&notes.length<count){
   // Reuse the same original visibility, literal search and content time as
   // existing owner capture browsing. No direct weaker captures SQL path.
   const page=await this.store.searchPage({source:'note',collection:'content',query:query.query,deviceId:query.deviceId,after:query.after,before:query.before,limit:100,cursor:noteCursor,includeTotal:false});
   const possible=await this.materials.catalog.noteReplacements(query.origin?[]:page.items.map(candidate=>candidate.id));
   for(const candidate of page.items){
    const nextCursor=encode({t:new Date(sourceContentTime(candidate)).toISOString(),id:candidate.id});
    const record=(await this.reader.archivedEvidence([formatEvidenceRef('capture',candidate.id)],scopeFilter))[0];
    const revision=record&&await storedCaptureLibraryVersion(this.store,record.id);
    if(!record||!revision){noteCursor=nextCursor;continue;}
    const replacements=possible.get(formatEvidenceRef('capture',record.id))??[];
    const represented=await asyncSome(replacements,async replacement=>{
      const original=await noteOriginal(replacement,record,revision,this.notesSource);
      if(!original)return false;
      const {id}=replacement;
      if(!(await this.materials.list({...query,cursor:undefined,id,type:'note',limit:1,order:'source'})).items.length)return false;
      originals.set(id,original);
      return true;
    });
    if(!represented)notes.push({entry:{entryType:'capture',ref:formatEvidenceRef('capture',record.id),contentAt:new Date(sourceContentTime(record)).toISOString(),revision,capture:await this.store.preview(record)},cursor:nextCursor});
    noteCursor=nextCursor;if(notes.length===count)break;
   }
   if(notes.length===count)break;
   notesExhausted=!page.nextCursor;noteCursor=page.nextCursor??noteCursor;
  }
  const items:OwnerBrowseEntry[]=[...materialEntries,...notes.map(value=>value.entry)].sort((a,b)=>b.contentAt.localeCompare(a.contentAt)||b.ref.localeCompare(a.ref)).slice(0,query.limit);
  const usedMaterials=items.filter((value):value is Extract<OwnerBrowseEntry,{entryType:'material'}>=>value.entryType==='material'),usedNotes=items.filter(value=>value.entryType==='capture');
  if(usedMaterials.length){
   // The two cursors advance independently. A material can arrive long
   // after its original, or be the only match for the query.
   const missing=usedMaterials.filter(({material})=>material.kind==='mote.note'&&!originals.has(material.id)).map(({material})=>material.id);
   if(missing.length){
    const candidates=await this.materials.catalog.noteReplacements([],missing);
    const records=await this.reader.archivedEvidence([...candidates.keys()],scopeFilter,'metadata');
    for(const record of records){
     const revision=await storedCaptureLibraryVersion(this.store,record.id);
     if(!revision)continue;
     for(const candidate of candidates.get(formatEvidenceRef('capture',record.id))??[]){
      const original=await noteOriginal(candidate,record,revision,this.notesSource);
      if(original)originals.set(candidate.id,original);
     }
    }
   }
   const previews=await this.materials.browsePreviews(usedMaterials.map(entry=>entry.material),sourceMaterialFileExcerpt);
   const captureIds=[...previews.values()].flatMap(value=>value.captureId?[value.captureId]:[]);
   const fileMeta=this.files&&captureIds.length?await browseFilePreviewMetadata(this.files,this.reader,captureIds):new Map<string,BrowseFilePreview>();
   for(const entry of usedMaterials){
    const original=originals.get(entry.material.id);
    if(original)entry.noteOriginal=original;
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
  const catalog=await this.materials.catalog.browseFacets(generation,ownerIdentity);
  for(const entry of usedMaterials)await this.materials.assertDelivery(entry.material);
  if(generation!==await this.materials.catalog.browseGeneration())throw new StoreError('Library changed; restart browsing',409);
  return {schemaVersion:1 as const,revision:generation,types:catalog.types,sources:catalog.sources,sourcesTruncated:catalog.sourcesTruncated,noteOrigin:{origin:'notes' as const,label:moteText('记录')},items,nextCursor:more?this.materials.catalog.sealPosition({scope,generation,inner:JSON.stringify(next)}):null};
 }
}
/** Mounted behind the same default-deny owner route hook as Material browsing. */
export function registerOwnerLibraryBrowse(app:FastifyInstance,materials:MaterialStore,reader:Pick<EvidenceReader,'archivedEvidence'>&Partial<Pick<EvidenceReader,'evidence'>>,files:Pick<FileStore,'store'|'readableHistoricalFile'|'readableFile'>,notesSource:Pick<NotesSourceAssembly,'resolve'>){
 const browse=new OwnerLibraryBrowse(materials,reader,files,notesSource);
 app.get('/api/library/browse',async(req,reply)=>sendConditionalJson(req,reply,await browse.list(querySchema.parse(req.query),String(req.headers.authorization??''))));
}
