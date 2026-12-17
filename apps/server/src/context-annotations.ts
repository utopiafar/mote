import {createHash} from 'node:crypto';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import type {DatabaseSync} from 'node:sqlite';
import {z} from 'zod';
import {IDEAS_BASE_REVISION,LIBRARY_REVISION,bumpProjectionRevision} from './projection-revisions.js';
import {
  annotationTargetIdSchema,
  annotationTargetTypeSchema,
  contextAnnotationSchema,
  contextAnnotationUpdateSchema,
  ownerRelationSchema,
  sourceAnnotationUpdateSchema,
  sourceDescriptionDeclarationSchema,
  type AnnotationTargetType,
  type CaptureInput,
  type ContextAnnotation,
  type ItemAnnotationEntry,
  type OwnerRelation,
  type ResolvedContextAnnotation,
} from '@mote/shared';
import {StoreError,type EvidenceStore as Store} from './evidence-store.js';
import {installSchemaPlan,type SchemaInstallation} from './schema-installation.js';
import {installUnifiedStorageSchema} from './unified-storage.js';

const materialIdPattern=/^mat_[a-f0-9]{64}$/;
const uuidPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const contextAnnotationsSchemaInstallation={
  owner:'context-annotations',
  requires:[],
  install:(db:DatabaseSync)=>{installUnifiedStorageSchema(db);},
} as const satisfies SchemaInstallation;

type AnnotationRow={
  target_type:string;
  target_id:string;
  owner_relation:string;
  note:string;
  revision:number;
  updated_at:string;
};

/** Transport prose is removed before canonical evidence, search or heartbeat storage. */
export function withoutOwnerDescription(input:CaptureInput):CaptureInput {
  if(input.metadata?.ownerDescription===undefined)return input;
  const {ownerDescription:_dropped,...metadata}=input.metadata;
  return {...input,metadata};
}

/** Stable SHA-256 fingerprint for an item-level annotation pin. */
export function itemAnnotationFingerprint(value:{targetId:string;revision:number;ownerRelation:OwnerRelation|null;note:string}):string {
  return createHash('sha256').update(JSON.stringify({
    targetId:value.targetId,
    revision:value.revision,
    ownerRelation:value.ownerRelation,
    note:value.note,
  })).digest('hex');
}

/** Stable SHA-256 fingerprint for a source-level description pin. */
export function sourceAnnotationFingerprint(value:{sourceId:string;version:number;description:string}):string {
  return createHash('sha256').update(JSON.stringify({
    sourceId:value.sourceId,
    version:value.version,
    description:value.description,
  })).digest('hex');
}

function rowToAnnotation(row:AnnotationRow):ContextAnnotation {
  const ownerRelation=row.owner_relation===''?null:ownerRelationSchema.parse(row.owner_relation);
  return {
    targetType:annotationTargetTypeSchema.parse(row.target_type),
    targetId:String(row.target_id),
    ownerRelation,
    note:String(row.note),
    revision:Number(row.revision),
    updatedAt:String(row.updated_at),
  };
}

function toItemEntry(annotation:ContextAnnotation,open:boolean):ItemAnnotationEntry {
  const entry:ItemAnnotationEntry={
    targetId:annotation.targetId,
    revision:annotation.revision,
    fingerprint:itemAnnotationFingerprint({
      targetId:annotation.targetId,
      revision:annotation.revision,
      ownerRelation:annotation.ownerRelation,
      note:annotation.note,
    }),
    ...(annotation.ownerRelation!==null?{ownerRelation:annotation.ownerRelation}:{}),
    ...(open&&annotation.note.length>0?{note:annotation.note}:{}),
  };
  return entry;
}

/** Unified plaintext owner annotations (`context_annotations`), replacing the
 * 5 legacy declaration stores (source/record/material/import/capture-import). */
export class ContextAnnotationStore {
  constructor(readonly store:Store){
    installSchemaPlan(store.db,[contextAnnotationsSchemaInstallation]);
  }
  get(targetType:AnnotationTargetType,targetId:string):ContextAnnotation|undefined {
    annotationTargetTypeSchema.parse(targetType);
    annotationTargetIdSchema.parse(targetId);
    const row=this.store.db.prepare(
      'SELECT target_type,target_id,owner_relation,note,revision,updated_at FROM context_annotations WHERE target_type=? AND target_id=?',
    ).get(targetType,targetId) as AnnotationRow|undefined;
    return row?rowToAnnotation(row):undefined;
  }
  set(
    targetType:AnnotationTargetType,
    targetId:string,
    input:{ownerRelation?:OwnerRelation|null;note?:string},
  ):{annotation:ContextAnnotation|undefined;changed:boolean} {
    annotationTargetTypeSchema.parse(targetType);
    annotationTargetIdSchema.parse(targetId);
    const patch=contextAnnotationUpdateSchema.parse(input);
    const existing=this.get(targetType,targetId);
    const nextRelation:OwnerRelation|null=patch.ownerRelation!==undefined?patch.ownerRelation:(existing?.ownerRelation??null);
    const nextNote:string=patch.note!==undefined?patch.note:(existing?.note??'');
    if(nextRelation===null&&nextNote===''){
      if(!existing)return {annotation:undefined,changed:false};
      this.store.db.prepare('DELETE FROM context_annotations WHERE target_type=? AND target_id=?').run(targetType,targetId);
      bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,LIBRARY_REVISION);
      return {annotation:undefined,changed:true};
    }
    if(existing&&existing.ownerRelation===nextRelation&&existing.note===nextNote){
      return {annotation:existing,changed:false};
    }
    const revision=(existing?.revision??0)+1;
    const updatedAt=new Date().toISOString();
    const relationColumn=nextRelation??'';
    this.store.db.prepare(`INSERT INTO context_annotations(target_type,target_id,owner_relation,note,revision,updated_at)
      VALUES(?,?,?,?,?,?)
      ON CONFLICT(target_type,target_id) DO UPDATE SET
        owner_relation=excluded.owner_relation,
        note=excluded.note,
        revision=excluded.revision,
        updated_at=excluded.updated_at`).run(targetType,targetId,relationColumn,nextNote,revision,updatedAt);
    bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,LIBRARY_REVISION);
    return {
      annotation:{targetType,targetId,ownerRelation:nextRelation,note:nextNote,revision,updatedAt},
      changed:true,
    };
  }
  delete(targetType:AnnotationTargetType,targetId:string):boolean {
    annotationTargetTypeSchema.parse(targetType);
    annotationTargetIdSchema.parse(targetId);
    const result=this.store.db.prepare('DELETE FROM context_annotations WHERE target_type=? AND target_id=?').run(targetType,targetId);
    if(Number(result.changes)>0)bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,LIBRARY_REVISION);
    return Number(result.changes)>0;
  }
  /** Bind or update a capture's owner description during ingress (duplicates allowed; no 409). */
  bindCaptureDescription(captureId:string,description:string|undefined):boolean {
    if(description===undefined)return false;
    const exists=this.store.db.prepare('SELECT 1 FROM items WHERE id=? AND fingerprint IS NOT NULL AND deleted_at IS NULL').get(captureId);
    if(!exists)throw new StoreError('Record description has no original capture',409);
    const text=z.string().max(12000).parse(description);
    if(!text&&!this.get('item',captureId))return false;
    return this.set('item',captureId,{note:text}).changed;
  }
  /** Attach an import batch instruction onto a newly imported capture item. */
  setImportNote(captureId:string,instruction:string|undefined):boolean {
    if(!instruction||!instruction.trim())return false;
    const text=z.string().max(12000).parse(instruction);
    return this.set('item',captureId,{note:text}).changed;
  }
  /** Sync `owner_relation` from legacy `SourceStore.register`/`update` without
   * bumping `revision` (keeps `source_connections.sourceContext.version` aligned). */
  syncOwnerRelation(targetType:AnnotationTargetType,targetId:string,ownerRelation:OwnerRelation|null):void {
    annotationTargetTypeSchema.parse(targetType);
    annotationTargetIdSchema.parse(targetId);
    const existing=this.get(targetType,targetId);
    const relationColumn=ownerRelation??'';
    if(!existing){
      if(ownerRelation===null)return;
      this.store.db.prepare(
        'INSERT INTO context_annotations(target_type,target_id,owner_relation,note,revision,updated_at) VALUES(?,?,?,?,0,?)',
      ).run(targetType,targetId,relationColumn,'',new Date().toISOString());
      bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,LIBRARY_REVISION);
      return;
    }
    if(existing.ownerRelation===ownerRelation)return;
    if(ownerRelation===null&&existing.note===''&&existing.revision===0){
      this.store.db.prepare('DELETE FROM context_annotations WHERE target_type=? AND target_id=?').run(targetType,targetId);
      bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,LIBRARY_REVISION);
      return;
    }
    this.store.db.prepare(
      'UPDATE context_annotations SET owner_relation=?,updated_at=? WHERE target_type=? AND target_id=?',
    ).run(relationColumn,new Date().toISOString(),targetType,targetId);
    bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,LIBRARY_REVISION);
  }
  /** Merge an answered owner question into an item's unified annotation note,
   * preserving exact leading/trailing whitespace of the owner's reply. */
  appendItemNote(targetId:string,entry:string):{annotation:ContextAnnotation|undefined;changed:boolean} {
    if(!entry.trim())return {annotation:this.get('item',targetId),changed:false};
    const existing=this.get('item',targetId);
    const prior=existing?.note??'';
    if(prior===entry||prior.split('\n\n').includes(entry)){
      return {annotation:existing,changed:false};
    }
    const combined=prior?`${prior}\n\n${entry}`:entry;
    return this.set('item',targetId,{note:combined.slice(0,12000)});
  }
  /** Resolve effective annotation with `item > source > default` precedence. */
  resolveForItem(itemId:string,sourceId?:string):ResolvedContextAnnotation {
    const item=this.get('item',itemId)??null;
    const source=sourceId?this.get('source',sourceId)??null:null;
    const ownerRelation:OwnerRelation=item?.ownerRelation??source?.ownerRelation??'unknown';
    const basis=item?.ownerRelation!=null?'item':source?.ownerRelation!=null?'source':'default';
    const note=item?.note.length?item.note:(source?.note??'');
    return {ownerRelation,basis,note,item,source};
  }
  /** Read item annotation entries for exact target IDs (sorted by `targetId`). */
  itemEntries(targetIds:readonly string[],open=true):ItemAnnotationEntry[] {
    const unique=[...new Set(targetIds.filter(Boolean))];
    if(!unique.length)return [];
    const rows=this.store.db.prepare(
      `SELECT target_type,target_id,owner_relation,note,revision,updated_at
       FROM context_annotations
       WHERE target_type='item' AND target_id IN (SELECT value FROM json_each(?))
       ORDER BY target_id`,
    ).all(JSON.stringify(unique)) as AnnotationRow[];
    return rows.map(row=>toItemEntry(rowToAnnotation(row),open));
  }
  /** Read item annotation entries for a material and its ancestor captures (via `evidence_links`). */
  itemEntriesWithLineage(materialId:string|undefined,captureIds:readonly string[],open=true):ItemAnnotationEntry[] {
    const ids=new Set<string>();
    if(materialId)ids.add(materialId);
    if(captureIds.length){
      const hasLinks=Boolean(this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='evidence_links'").get());
      if(hasLinks){
        const rows=this.store.db.prepare(`WITH RECURSIVE originals(id) AS (
          SELECT value FROM json_each(?)
          UNION SELECT l.owner_id FROM evidence_links l JOIN originals o ON l.target_id=o.id WHERE l.owner_type='file' AND l.target_type='item' AND l.role='file_evidence'
        ) SELECT DISTINCT id FROM originals`).all(JSON.stringify([...new Set(captureIds)])) as {id:string}[];
        for(const row of rows)ids.add(String(row.id));
      }else{
        for(const id of captureIds)ids.add(id);
      }
    }
    return this.itemEntries([...ids],open);
  }
  list(targetType?:AnnotationTargetType):ContextAnnotation[] {
    const rows=targetType
      ?this.store.db.prepare('SELECT target_type,target_id,owner_relation,note,revision,updated_at FROM context_annotations WHERE target_type=? ORDER BY target_type,target_id').all(annotationTargetTypeSchema.parse(targetType)) as AnnotationRow[]
      :this.store.db.prepare('SELECT target_type,target_id,owner_relation,note,revision,updated_at FROM context_annotations ORDER BY target_type,target_id').all() as AnnotationRow[];
    return rows.map(rowToAnnotation);
  }
  export():ContextAnnotation[] {
    return this.list();
  }
  restore(rows:readonly ContextAnnotation[]):void {
    const parsed=z.array(contextAnnotationSchema).parse(rows);
    const seen=new Set<string>();
    for(const row of parsed){
      const key=`${row.targetType}\0${row.targetId}`;
      if(seen.has(key))throw new StoreError('Duplicate portable context annotation');
      seen.add(key);
      if(row.revision<1)continue;
      const existing=this.get(row.targetType,row.targetId);
      if(existing){
        if(existing.revision===row.revision&&(existing.ownerRelation!==row.ownerRelation||existing.note!==row.note)){
          throw new StoreError('Portable context annotation conflicts with destination',409);
        }
        if(existing.revision>=row.revision)continue;
      }
      this.store.db.prepare(`INSERT INTO context_annotations(target_type,target_id,owner_relation,note,revision,updated_at)
        VALUES(?,?,?,?,?,?)
        ON CONFLICT(target_type,target_id) DO UPDATE SET
          owner_relation=excluded.owner_relation,
          note=excluded.note,
          revision=excluded.revision,
          updated_at=excluded.updated_at`).run(
        row.targetType,
        row.targetId,
        row.ownerRelation??'',
        row.note,
        row.revision,
        row.updatedAt??new Date().toISOString(),
      );
    }
  }
}

export interface ContextAnnotationRouteDeps {
  readonly store:Store;
  readonly annotations:ContextAnnotationStore;
  readonly owner:(request:FastifyRequest)=>void;
  readonly syncSourceRecord:(sourceId:string,annotation:ContextAnnotation|undefined)=>void;
  readonly refreshMaterial:(materialId:string)=>string|undefined;
  readonly refreshSourceMaterials:(sourceId:string)=>string[];
  readonly findMaterialsForCapture:(captureId:string)=>string[];
  readonly getSourceOwnerRelation:(sourceId:string)=>OwnerRelation|null;
  readonly reprocess:(input:{materialIds:string[];captureIds?:string[];originKey:string})=>Promise<string[]>;
}

function emptySourceAnnotation(sourceId:string,ownerRelation:OwnerRelation|null):ContextAnnotation {
  return {targetType:'source',targetId:sourceId,ownerRelation,note:'',revision:0};
}

function assertSourceExists(store:Store,sourceId:string){
  const row=store.db.prepare("SELECT 1 FROM sources WHERE id=? AND json_extract(config_json,'$.id') IS NOT NULL").get(sourceId);
  if(!row)throw new StoreError('Source not found',404);
}

function resolveItemTarget(store:Store,itemId:string):{kind:'material'|'capture';sourceId?:string} {
  if(materialIdPattern.test(itemId)){
    const row=store.db.prepare("SELECT content_text AS source_id FROM material_state WHERE id='mh:'||? AND kind='material_head' AND current=1").get(itemId) as {source_id:string}|undefined;
    if(!row)throw new StoreError('Material not found',404);
    return {kind:'material',sourceId:String(row.source_id)};
  }
  if(uuidPattern.test(itemId)){
    const row=store.db.prepare("SELECT json_extract(payload_json,'$.provenance.sourceId') AS source_id FROM items WHERE id=? AND fingerprint IS NOT NULL AND deleted_at IS NULL").get(itemId) as {source_id:string|null}|undefined;
    if(!row)throw new StoreError('Capture not found',404);
    return {kind:'capture',sourceId:row.source_id??undefined};
  }
  throw new StoreError('Invalid annotation item identifier',400);
}

/** Register unified owner annotation HTTP routes (`/api/annotations/{source,item}/:id`). */
export function registerContextAnnotationRoutes(app:FastifyInstance,deps:ContextAnnotationRouteDeps){
  const {store,annotations,owner}=deps;

  app.get('/api/annotations/source/:sourceId',async request=>{
    owner(request);
    const sourceId=sourceDescriptionDeclarationSchema.shape.sourceId.parse((request.params as {sourceId:string}).sourceId);
    assertSourceExists(store,sourceId);
    return annotations.get('source',sourceId)??emptySourceAnnotation(sourceId,deps.getSourceOwnerRelation(sourceId));
  });

  app.put('/api/annotations/source/:sourceId',{bodyLimit:32768},async request=>{
    owner(request);
    const sourceId=sourceDescriptionDeclarationSchema.shape.sourceId.parse((request.params as {sourceId:string}).sourceId);
    assertSourceExists(store,sourceId);
    const body=sourceAnnotationUpdateSchema.parse(request.body??{});
    const reprocessExisting=body.reprocessExisting===true;
    let saved:{annotation:ContextAnnotation|undefined;changed:boolean};
    let refreshedMaterialIds:string[]=[];
    const db=store.db,own=!db.isTransaction;
    if(own)db.exec('BEGIN IMMEDIATE');
    try{
      saved=annotations.set('source',sourceId,{
        ...(body.ownerRelation!==undefined?{ownerRelation:body.ownerRelation}:{}),
        ...(body.note!==undefined?{note:body.note}:{}),
      });
      if(saved.changed){
        deps.syncSourceRecord(sourceId,saved.annotation);
      }
      if(reprocessExisting){
        refreshedMaterialIds=deps.refreshSourceMaterials(sourceId);
      }
      if(own)db.exec('COMMIT');
    }catch(error){
      if(own&&db.isTransaction)db.exec('ROLLBACK');
      throw error;
    }
    const reprocessedJobIds=reprocessExisting&&refreshedMaterialIds.length
      ?await deps.reprocess({
        materialIds:refreshedMaterialIds,
        originKey:`annotation:source:${sourceId}:r${saved.annotation?.revision??0}:${Date.now()}`,
      })
      :[];
    return {
      annotation:saved.annotation??null,
      reprocessedJobIds,
    };
  });

  app.delete('/api/annotations/source/:sourceId',async request=>{
    owner(request);
    const sourceId=sourceDescriptionDeclarationSchema.shape.sourceId.parse((request.params as {sourceId:string}).sourceId);
    assertSourceExists(store,sourceId);
    let deleted=false;
    const db=store.db,own=!db.isTransaction;
    if(own)db.exec('BEGIN IMMEDIATE');
    try{
      deleted=annotations.delete('source',sourceId);
      if(deleted)deps.syncSourceRecord(sourceId,undefined);
      if(own)db.exec('COMMIT');
    }catch(error){
      if(own&&db.isTransaction)db.exec('ROLLBACK');
      throw error;
    }
    return {deleted,targetType:'source' as const,targetId:sourceId};
  });

  app.get('/api/annotations/item/:itemId',async request=>{
    owner(request);
    const itemId=annotationTargetIdSchema.parse((request.params as {itemId:string}).itemId);
    const target=resolveItemTarget(store,itemId);
    const annotation=annotations.get('item',itemId)??null;
    return {
      annotation,
      resolved:annotations.resolveForItem(itemId,target.sourceId),
    };
  });

  app.put('/api/annotations/item/:itemId',{bodyLimit:32768},async request=>{
    owner(request);
    const itemId=annotationTargetIdSchema.parse((request.params as {itemId:string}).itemId);
    const target=resolveItemTarget(store,itemId);
    const body=contextAnnotationUpdateSchema.parse(request.body??{});
    let saved:{annotation:ContextAnnotation|undefined;changed:boolean};
    let materialRef:string|undefined;
    let affectedMaterialIds:string[]=[];
    const db=store.db,own=!db.isTransaction;
    if(own)db.exec('BEGIN IMMEDIATE');
    try{
      saved=annotations.set('item',itemId,{
        ...(body.ownerRelation!==undefined?{ownerRelation:body.ownerRelation}:{}),
        ...(body.note!==undefined?{note:body.note}:{}),
      });
      if(saved.changed){
        if(target.kind==='material'){
          materialRef=deps.refreshMaterial(itemId);
          affectedMaterialIds=[itemId];
        }else{
          affectedMaterialIds=deps.findMaterialsForCapture(itemId);
          for(const matId of affectedMaterialIds){
            const ref=deps.refreshMaterial(matId);
            if(!materialRef&&ref)materialRef=ref;
          }
        }
      }
      if(own)db.exec('COMMIT');
    }catch(error){
      if(own&&db.isTransaction)db.exec('ROLLBACK');
      throw error;
    }
    const reprocessedJobIds=saved.changed
      ?await deps.reprocess({
        materialIds:affectedMaterialIds,
        ...(target.kind==='capture'&&!affectedMaterialIds.length?{captureIds:[itemId]}:{}),
        originKey:`annotation:item:${itemId}:r${saved.annotation?.revision??0}:${Date.now()}`,
      })
      :[];
    return {
      annotation:saved.annotation??null,
      resolved:annotations.resolveForItem(itemId,target.sourceId),
      ...(materialRef?{materialRef}:{}),
      reprocessedJobIds,
    };
  });

  app.delete('/api/annotations/item/:itemId',async request=>{
    owner(request);
    const itemId=annotationTargetIdSchema.parse((request.params as {itemId:string}).itemId);
    const target=resolveItemTarget(store,itemId);
    let deleted=false;
    let materialRef:string|undefined;
    let affectedMaterialIds:string[]=[];
    const db=store.db,own=!db.isTransaction;
    if(own)db.exec('BEGIN IMMEDIATE');
    try{
      deleted=annotations.delete('item',itemId);
      if(deleted){
        if(target.kind==='material'){
          materialRef=deps.refreshMaterial(itemId);
          affectedMaterialIds=[itemId];
        }else{
          affectedMaterialIds=deps.findMaterialsForCapture(itemId);
          for(const matId of affectedMaterialIds){
            const ref=deps.refreshMaterial(matId);
            if(!materialRef&&ref)materialRef=ref;
          }
        }
      }
      if(own)db.exec('COMMIT');
    }catch(error){
      if(own&&db.isTransaction)db.exec('ROLLBACK');
      throw error;
    }
    const reprocessedJobIds=deleted
      ?await deps.reprocess({
        materialIds:affectedMaterialIds,
        ...(target.kind==='capture'&&!affectedMaterialIds.length?{captureIds:[itemId]}:{}),
        originKey:`annotation:item:${itemId}:clear:${Date.now()}`,
      })
      :[];
    return {
      deleted,
      resolved:annotations.resolveForItem(itemId,target.sourceId),
      ...(materialRef?{materialRef}:{}),
      reprocessedJobIds,
    };
  });
}
