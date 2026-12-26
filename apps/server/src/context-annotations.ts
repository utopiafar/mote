import {lockEvidence} from './pg-evidence.js';
import {createHash} from 'node:crypto';
import type {FastifyInstance,FastifyRequest} from 'fastify';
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
import {checkCaptureText,StoreError,type EvidenceStore as Store} from './evidence-store.js';

const materialIdPattern=/^mat_[a-f0-9]{64}$/;
const uuidPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type AnnotationRow={
  target_type:string;
  target_id:string;
  owner_relation:string;
  note:string;
  revision:number;
  updated_at:Date;
};

/** Transport prose is removed before canonical evidence, search or heartbeat storage. */
export function withoutOwnerDescription(input:CaptureInput):CaptureInput {
  if(input.metadata?.ownerDescription===undefined)return input;
  checkCaptureText(input.metadata.ownerDescription);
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
    updatedAt:row.updated_at.toISOString(),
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
  constructor(readonly store:Store){}
  async get(targetType:AnnotationTargetType,targetId:string){
    annotationTargetTypeSchema.parse(targetType);
    annotationTargetIdSchema.parse(targetId);
    const row=await this.store.db.get<AnnotationRow>('SELECT * FROM context_annotations WHERE target_type=$1 AND target_id=$2',[targetType,targetId]);
    return row?rowToAnnotation(row):undefined;
  }
  async set(targetType:AnnotationTargetType,targetId:string,input:{ownerRelation?:OwnerRelation|null;note?:string}){
    const patch=contextAnnotationUpdateSchema.parse(input);
    return this.store.db.transaction(async tx=>{
      await lockEvidence(tx,[JSON.stringify(['annotation',targetType,targetId])]);
      const existing=await this.get(targetType,targetId);
      const ownerRelation=patch.ownerRelation===undefined?existing?.ownerRelation??null:patch.ownerRelation;
      const note=patch.note??existing?.note??'';
      if(ownerRelation===null&&!note)return {annotation:undefined,changed:await this.delete(targetType,targetId)};
      if(existing&&existing.ownerRelation===ownerRelation&&existing.note===note)return {annotation:existing,changed:false};
      const revision=(existing?.revision??0)+1,updatedAt=new Date().toISOString();
      await tx.run(`INSERT INTO context_annotations(target_type,target_id,owner_relation,note,revision,updated_at)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(target_type,target_id) DO UPDATE SET
        owner_relation=excluded.owner_relation,note=excluded.note,revision=excluded.revision,updated_at=excluded.updated_at`,
        [targetType,targetId,ownerRelation??'',note,revision,updatedAt]);
      await bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,LIBRARY_REVISION);
      return {annotation:{targetType,targetId,ownerRelation,note,revision,updatedAt},changed:true};
    });
  }
  async delete(targetType:AnnotationTargetType,targetId:string){
    return this.store.db.transaction(async tx=>{
      await lockEvidence(tx,[JSON.stringify(['annotation',targetType,targetId])]);
      const result=await tx.run('DELETE FROM context_annotations WHERE target_type=$1 AND target_id=$2',[targetType,targetId]);
      if(result.changes)await bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,LIBRARY_REVISION);
      return !!result.changes;
    });
  }
  async bindCaptureDescription(id:string,description?:string){
    if(description===undefined)return false;
    return this.store.db.transaction(async tx=>{
      if(!await tx.get('SELECT 1 FROM items WHERE id=$1 AND fingerprint IS NOT NULL AND deleted_at IS NULL FOR SHARE',[id]))
        throw new StoreError('Record description has no original capture',409);
      return (await this.set('item',id,{note:z.string().max(12000).parse(description)})).changed;
    });
  }
  async setImportNote(id:string,instruction?:string){
    return !!instruction?.trim()&&(await this.set('item',id,{note:instruction})).changed;
  }
  async syncOwnerRelation(type:AnnotationTargetType,id:string,relation:OwnerRelation|null){
    await this.store.db.transaction(async tx=>{
      await lockEvidence(tx,[JSON.stringify(['annotation',type,id])]);
      const existing=await this.get(type,id);
      if((existing?.ownerRelation??null)===relation)return;
      if(!relation&&!existing?.note&&!existing?.revision){await this.delete(type,id);return;}
      await tx.run(`INSERT INTO context_annotations(target_type,target_id,owner_relation,revision)
        VALUES($1,$2,$3,0) ON CONFLICT(target_type,target_id) DO UPDATE SET owner_relation=excluded.owner_relation,updated_at=now()`,[type,id,relation??'']);
      await bumpProjectionRevision(this.store.db,'ideas-base','library');
    });
  }
  /** Merge an answered owner question into an item's unified annotation note,
   * preserving exact leading/trailing whitespace of the owner's reply. */
  async appendItemNote(targetId:string,entry:string){
    return this.store.db.transaction(async tx=>{
      await lockEvidence(tx,[JSON.stringify(['annotation','item',targetId])]);
      if(!entry.trim())return {annotation:await this.get('item',targetId),changed:false};
      const existing=await this.get('item',targetId);
      const prior=existing?.note??'';
      if(prior===entry||prior.split('\n\n').includes(entry)){
        return {annotation:existing,changed:false};
      }
      const combined=prior?`${prior}\n\n${entry}`:entry;
      return this.set('item',targetId,{note:combined.slice(0,12000)});
    });
  }
  /** Resolve effective annotation with `item > source > default` precedence. */
  async resolveForItem(itemId:string,sourceId?:string):Promise<ResolvedContextAnnotation> {
    const item=await this.get('item',itemId)??null;
    const source=sourceId?await this.get('source',sourceId)??null:null;
    const ownerRelation:OwnerRelation=item?.ownerRelation??source?.ownerRelation??'unknown';
    const basis=item?.ownerRelation!=null?'item':source?.ownerRelation!=null?'source':'default';
    const note=item?.note.length?item.note:(source?.note??'');
    return {ownerRelation,basis,note,item,source};
  }
  /** Read item annotation entries for exact target IDs (sorted by `targetId`). */
  async itemEntries(ids:readonly string[],open=true){
    const rows=await this.store.db.all<AnnotationRow>("SELECT * FROM context_annotations WHERE target_type='item' AND target_id=ANY($1) ORDER BY target_id",[ids]);
    return rows.map(row=>toItemEntry(rowToAnnotation(row),open));
  }
  async itemEntriesWithLineage(materialId:string|undefined,ids:readonly string[],open=true){
    return (await this.itemEntriesForLineages([{materialId,ids}],open))[0];
  }
  async itemEntriesForLineages(inputs:readonly {materialId?:string;ids:readonly string[]}[],open=true){
    const groups=inputs.map(()=>[] as ItemAnnotationEntry[]);
    if(!inputs.length)return groups;
    // Recurse separately per requested original. An ancestor of one excerpt
    // must never grant its annotation to a sibling or to the whole page.
    const rows=await this.store.db.all<AnnotationRow&{n:number}>(`WITH RECURSIVE requests AS (
      SELECT * FROM jsonb_to_recordset($1) AS req(n int,material text,ids text[])
    ), originals(n,id) AS (
      SELECT n,unnest(ids) FROM requests
      UNION SELECT o.n,l.owner_id FROM evidence_links l JOIN originals o ON l.target_id=o.id
      WHERE l.owner_type='file' AND l.target_type='item' AND l.role='file_evidence'
    )
    SELECT o.n,a.* FROM (SELECT n,id FROM originals UNION SELECT n,material FROM requests) o
      JOIN context_annotations a ON a.target_id=o.id AND a.target_type='item' ORDER BY o.n,a.target_id`,
    [JSON.stringify(inputs.map(({materialId,ids},n)=>({n,material:materialId,ids})))]);
    for(const row of rows)groups[row.n].push(toItemEntry(rowToAnnotation(row),open));
    return groups;
  }
  async list(targetType?:AnnotationTargetType){
    return (await this.store.db.all<AnnotationRow>('SELECT * FROM context_annotations WHERE $1::text IS NULL OR target_type=$1 ORDER BY target_type,target_id',[targetType])).map(rowToAnnotation);
  }
  export(){return this.list();}
  async restore(rows:readonly ContextAnnotation[]){
    await this.store.db.transaction(async tx=>{
    const parsed=z.array(contextAnnotationSchema).parse(rows);
    const seen=new Set<string>();
    for(const row of parsed){
      const key=`${row.targetType}\0${row.targetId}`;
      if(seen.has(key))throw new StoreError('Duplicate portable context annotation');
      seen.add(key);
      if(row.revision<1)continue;
      await lockEvidence(tx,[JSON.stringify(['annotation',row.targetType,row.targetId])]);
      const existing=await this.get(row.targetType,row.targetId);
      if(existing){
        if(existing.revision===row.revision&&(existing.ownerRelation!==row.ownerRelation||existing.note!==row.note)){
          throw new StoreError('Portable context annotation conflicts with destination',409);
        }
        if(existing.revision>=row.revision)continue;
      }
      await tx.run(`INSERT INTO context_annotations(target_type,target_id,owner_relation,note,revision,updated_at)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(target_type,target_id) DO UPDATE SET
        owner_relation=excluded.owner_relation,note=excluded.note,revision=excluded.revision,updated_at=excluded.updated_at`,
        [row.targetType,row.targetId,row.ownerRelation??'',row.note,row.revision,row.updatedAt??new Date()]);
    }
    await bumpProjectionRevision(this.store.db,'library','ideas-base');
    });
  }
}

export interface ContextAnnotationRouteDeps {
  readonly store:Store;
  readonly annotations:ContextAnnotationStore;
  readonly owner:(request:FastifyRequest)=>void;
  readonly syncSourceRecord:(sourceId:string,annotation:ContextAnnotation|undefined)=>void|Promise<void>;
  readonly refreshMaterial:(materialId:string)=>string|undefined|Promise<string|undefined>;
  readonly refreshSourceMaterials:(sourceId:string)=>string[]|Promise<string[]>;
  readonly findMaterialsForCapture:(captureId:string)=>string[]|Promise<string[]>;
  readonly getSourceOwnerRelation:(sourceId:string)=>OwnerRelation|null|Promise<OwnerRelation|null>;
  readonly reprocess:(input:{materialIds:string[];captureIds?:string[];originKey:string})=>Promise<string[]>;
}

function emptySourceAnnotation(sourceId:string,ownerRelation:OwnerRelation|null):ContextAnnotation {
  return {targetType:'source',targetId:sourceId,ownerRelation,note:'',revision:0};
}

async function assertSourceExists(store:Store,sourceId:string){
  const row=await store.db.get("SELECT 1 FROM sources WHERE id=$1 AND config_json ? 'id' FOR UPDATE",[sourceId]);
  if(!row)throw new StoreError('Source not found',404);
}

async function resolveItemTarget(store:Store,itemId:string):Promise<{kind:'material'|'capture';sourceId?:string}> {
  if(materialIdPattern.test(itemId)){
    const row=await store.db.get<{source_id:string}>("SELECT content_text AS source_id FROM material_state WHERE id='mh:'||$1 AND kind='material_head' AND current FOR SHARE",[itemId]);
    if(!row)throw new StoreError('Material not found',404);
    return {kind:'material',sourceId:String(row.source_id)};
  }
  if(uuidPattern.test(itemId)){
    const row=await store.db.get<{source_id:string|null}>("SELECT source_id FROM items WHERE id=$1 AND fingerprint IS NOT NULL AND deleted_at IS NULL AND NOT privacy_excluded FOR SHARE",[itemId]);
    if(!row)throw new StoreError('Capture not found',404);
    return {kind:'capture',sourceId:row.source_id??undefined};
  }
  throw new StoreError('Invalid annotation item identifier',400);
}

/** Register unified owner annotation HTTP routes (`/api/annotations/{source,item}/:id`). */
export function registerContextAnnotationRoutes(app:FastifyInstance,deps:ContextAnnotationRouteDeps){
  const {store,annotations,owner}=deps;

  app.get('/api/annotations/source/:sourceId',async request=>{
    await owner(request);
    const sourceId=sourceDescriptionDeclarationSchema.shape.sourceId.parse((request.params as {sourceId:string}).sourceId);
    await assertSourceExists(store,sourceId);
    return await annotations.get('source',sourceId)??emptySourceAnnotation(sourceId,await deps.getSourceOwnerRelation(sourceId));
  });

  app.put('/api/annotations/source/:sourceId',{bodyLimit:32768},async request=>{
    await owner(request);
    const sourceId=sourceDescriptionDeclarationSchema.shape.sourceId.parse((request.params as {sourceId:string}).sourceId);
    await assertSourceExists(store,sourceId);
    const body=sourceAnnotationUpdateSchema.parse(request.body??{});
    const reprocessExisting=body.reprocessExisting===true;
    let refreshedMaterialIds:string[]=[];
    const saved=await store.db.transaction(async()=>{
      await assertSourceExists(store,sourceId);
      const saved=await annotations.set('source',sourceId,{
        ...(body.ownerRelation!==undefined?{ownerRelation:body.ownerRelation}:{}),
        ...(body.note!==undefined?{note:body.note}:{}),
      });
      if(saved.changed){
        await deps.syncSourceRecord(sourceId,saved.annotation);
      }
      if(reprocessExisting){
        refreshedMaterialIds=await deps.refreshSourceMaterials(sourceId);
      }
      return saved;
    });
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
    await owner(request);
    const sourceId=sourceDescriptionDeclarationSchema.shape.sourceId.parse((request.params as {sourceId:string}).sourceId);
    await assertSourceExists(store,sourceId);
    const deleted=await store.db.transaction(async()=>{
      await assertSourceExists(store,sourceId);
      const deleted=await annotations.delete('source',sourceId);
      if(deleted)await deps.syncSourceRecord(sourceId,undefined);
      return deleted;
    });
    return {deleted,targetType:'source' as const,targetId:sourceId};
  });

  app.get('/api/annotations/item/:itemId',async request=>{
    await owner(request);
    const itemId=annotationTargetIdSchema.parse((request.params as {itemId:string}).itemId);
    const target=await resolveItemTarget(store,itemId);
    const annotation=await annotations.get('item',itemId)??null;
    return {
      annotation,
      resolved:await annotations.resolveForItem(itemId,target.sourceId),
    };
  });

  app.put('/api/annotations/item/:itemId',{bodyLimit:32768},async request=>{
    await owner(request);
    const itemId=annotationTargetIdSchema.parse((request.params as {itemId:string}).itemId);
    const target=await resolveItemTarget(store,itemId);
    const body=contextAnnotationUpdateSchema.parse(request.body??{});
    let materialRef:string|undefined;
    let affectedMaterialIds:string[]=[];
    const saved=await store.db.transaction(async()=>{
      await resolveItemTarget(store,itemId);
      const saved=await annotations.set('item',itemId,{
        ...(body.ownerRelation!==undefined?{ownerRelation:body.ownerRelation}:{}),
        ...(body.note!==undefined?{note:body.note}:{}),
      });
      if(saved.changed){
        if(target.kind==='material'){
          materialRef=await deps.refreshMaterial(itemId);
          affectedMaterialIds=[itemId];
        }else{
          affectedMaterialIds=await deps.findMaterialsForCapture(itemId);
          for(const matId of affectedMaterialIds){
            const ref=await deps.refreshMaterial(matId);
            if(!materialRef&&ref)materialRef=ref;
          }
        }
      }
      return saved;
    });
    const reprocessedJobIds=saved.changed
      ?await deps.reprocess({
        materialIds:affectedMaterialIds,
        ...(target.kind==='capture'&&!affectedMaterialIds.length?{captureIds:[itemId]}:{}),
        originKey:`annotation:item:${itemId}:r${saved.annotation?.revision??0}:${Date.now()}`,
      })
      :[];
    return {
      annotation:saved.annotation??null,
      resolved:await annotations.resolveForItem(itemId,target.sourceId),
      ...(materialRef?{materialRef}:{}),
      reprocessedJobIds,
    };
  });

  app.delete('/api/annotations/item/:itemId',async request=>{
    await owner(request);
    const itemId=annotationTargetIdSchema.parse((request.params as {itemId:string}).itemId);
    const target=await resolveItemTarget(store,itemId);
    let materialRef:string|undefined;
    let affectedMaterialIds:string[]=[];
    const deleted=await store.db.transaction(async()=>{
      await resolveItemTarget(store,itemId);
      const deleted=await annotations.delete('item',itemId);
      if(deleted){
        if(target.kind==='material'){
          materialRef=await deps.refreshMaterial(itemId);
          affectedMaterialIds=[itemId];
        }else{
          affectedMaterialIds=await deps.findMaterialsForCapture(itemId);
          for(const matId of affectedMaterialIds){
            const ref=await deps.refreshMaterial(matId);
            if(!materialRef&&ref)materialRef=ref;
          }
        }
      }
      return deleted;
    });
    const reprocessedJobIds=deleted
      ?await deps.reprocess({
        materialIds:affectedMaterialIds,
        ...(target.kind==='capture'&&!affectedMaterialIds.length?{captureIds:[itemId]}:{}),
        originKey:`annotation:item:${itemId}:clear:${Date.now()}`,
      })
      :[];
    return {
      deleted,
      resolved:await annotations.resolveForItem(itemId,target.sourceId),
      ...(materialRef?{materialRef}:{}),
      reprocessedJobIds,
    };
  });
}
