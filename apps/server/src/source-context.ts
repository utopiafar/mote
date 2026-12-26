import {onSourceConnectionChangedForCards} from './assistant-card-storage.js';
import {createHash} from 'node:crypto';
import {z} from 'zod';
import {
  sourceContextDeclarationSchema,
  sourceContextUpdateSchema,
  type SourceContextDeclaration,
} from '@mote/shared';
import {StoreError,type EvidenceStore as Store} from './evidence-store.js';
import {ContextAnnotationStore,sourceAnnotationFingerprint} from './context-annotations.js';
import {sourceContextArchiveDeclarationSchema as declarationSchema,portableSourceContextSchema,type PortableSourceContext} from './source-context-contract.js';
export {portableSourceContextSchema,type PortableSourceContext} from './source-context-contract.js';

/** Source-level description facade directly backed by the unified plaintext
 * `context_annotations` table (`target_type='source'`). */
export class SourceContextStore {
  readonly annotations:ContextAnnotationStore;
  constructor(private readonly store:Store,annotations?:ContextAnnotationStore){
    this.annotations=annotations??new ContextAnnotationStore(store);
  }
  private async source(sourceId:string){
    sourceContextDeclarationSchema.shape.sourceId.parse(sourceId);
    const row=await this.store.db.get<{json:Record<string,unknown>}>("SELECT config_json AS json FROM sources WHERE id=$1 AND config_json ? 'id'",[sourceId]);
    if(!row)throw new StoreError('Source not found',404);
    return row.json;
  }
  async identity(sourceId:string){
    await this.source(sourceId);
    const row=await this.annotations.get('source',sourceId);
    if(!row||!row.note.length)return undefined;
    return {
      sourceId,
      version:row.revision,
      fingerprint:sourceAnnotationFingerprint({sourceId,version:row.revision,description:row.note}),
    };
  }
  async current(sourceId:string){
    await this.source(sourceId);
    const row=await this.annotations.get('source',sourceId);
    if(!row||(row.revision===0&&!row.note.length))return {sourceId,version:0,description:''};
    const fingerprint=sourceAnnotationFingerprint({sourceId,version:row.revision,description:row.note});
    return {
      sourceId,
      version:row.revision,
      description:row.note,
      fingerprint,
      ...(row.updatedAt?{updatedAt:row.updatedAt}:{}),
    };
  }
  /** Stable owner configuration disclosed by the source directory. Runtime
   * progress is point-in-time metadata and cannot revoke an ordinary query. */
  async metadataIdentity(sourceId:string){
    return this.metadataPin(sourceId,await this.source(sourceId));
  }
  private metadataPin(sourceId:string,source:Record<string,unknown>){
    const value={
      sourceId,
      kind:source.kind,
      deviceId:source.deviceId,
      retention:source.retention,
      enabled:source.enabled,
      ownerRelation:source.ownerRelation??null,
      ownerRelationVersion:source.ownerRelationVersion??0,
    };
    return {
      sourceId,
      version:1,
      kind:'metadata',
      fingerprint:createHash('sha256').update(JSON.stringify(['source-directory-metadata@1',value])).digest('hex'),
    };
  }
  /** The Agent classifies attribution pins synchronously. Capture only the
   * version identities at admission, then revalidate every disclosed pin on
   * the asynchronous transport and result boundaries. */
  async queryPinSnapshot(){
    const rows=await this.store.db.all<{id:string;config_json:Record<string,unknown>;note:string|null;revision:number|null}>(`
      SELECT s.id,s.config_json,a.note,a.revision FROM sources s LEFT JOIN context_annotations a
        ON a.target_type='source' AND a.target_id=s.id WHERE s.config_json ? 'id'`);
    const live=new Set<string>();
    const key=(pin:SourceContextDeclaration)=>JSON.stringify([pin.sourceId,pin.kind??'description',pin.version,pin.fingerprint]);
    for(const row of rows){
      live.add(key({...this.metadataPin(row.id,row.config_json),kind:'metadata'}));
      if(row.note&&row.revision)live.add(key({sourceId:row.id,version:row.revision,
        fingerprint:sourceAnnotationFingerprint({sourceId:row.id,version:row.revision,description:row.note})}));
    }
    return (pin:SourceContextDeclaration)=>live.has(key(pin));
  }
  async getAtVersion(sourceId:string,version:number,expectedFingerprint?:string){
    sourceContextDeclarationSchema.shape.sourceId.parse(sourceId);
    z.number().int().positive().parse(version);
    const row=await this.annotations.get('source',sourceId);
    if(!row||row.revision!==version)return undefined;
    const fp=sourceAnnotationFingerprint({sourceId,version:row.revision,description:row.note});
    if(expectedFingerprint!==undefined&&fp!==expectedFingerprint)return undefined;
    return {
      sourceId,
      version:row.revision,
      description:row.note,
      fingerprint:fp,
      ...(row.updatedAt?{updatedAt:row.updatedAt}:{}),
    };
  }
  async open(pins:readonly SourceContextDeclaration[]){
    return (await Promise.all(pins.map(async pin=>{
      if(pin.kind==='metadata')return [];
      const value=await this.getAtVersion(pin.sourceId,pin.version,pin.fingerprint);
      return value&&value.description.length
        ?[{sourceId:value.sourceId,version:value.version,fingerprint:pin.fingerprint,description:value.description}]
        :[];
    }))).flat();
  }
  /** Keep `source_connections.sourceContext` and `ownerRelation` synchronized with `context_annotations`. */
  async syncSourceRecord(sourceId:string){
    const source=await this.source(sourceId);
    const row=await this.annotations.get('source',sourceId);
    const next:Record<string,unknown>={...source,updatedAt:new Date().toISOString()};
    if(row&&row.note.length>0){
      next.sourceContext={
        version:row.revision,
        fingerprint:sourceAnnotationFingerprint({sourceId,version:row.revision,description:row.note}),
      };
    }else{
      delete next.sourceContext;
    }
    const prevRelation=source.ownerRelation??null;
    const nextRelation=row?.ownerRelation??null;
    if(prevRelation!==nextRelation){
      if(nextRelation===null)delete next.ownerRelation;
      else next.ownerRelation=nextRelation;
      next.ownerRelationVersion=(Number(source.ownerRelationVersion??0))+1;
    }
    await this.store.db.run('UPDATE sources SET config_json=$1,updated_at=$2 WHERE id=$3',[next,next.updatedAt,sourceId]);
    await onSourceConnectionChangedForCards(this.store.db,sourceId,source,next);
    await this.store.invalidation.bumpProjection('connections','library');
  }
  /** Caller owns the surrounding transaction. Repeating an acknowledged value is
   * harmless; a lost response can retry one version. */
  async set(sourceId:string,input:z.infer<typeof sourceContextUpdateSchema>){
    if(!this.store.db.inTransaction)throw new StoreError('Source context writes require a transaction');
    const patch=sourceContextUpdateSchema.parse(input);
    await this.store.db.get("SELECT id FROM sources WHERE id=$1 FOR UPDATE",[sourceId]);
    const current=await this.current(sourceId);
    if(patch.expectedVersion!==current.version){
      if(patch.expectedVersion===current.version-1&&patch.description===current.description)return {snapshot:current,changed:false};
      throw new StoreError('Source context version changed; refresh and retry',409);
    }
    if(patch.description===current.description)return {snapshot:current,changed:false};
    if(patch.description===''&&current.version>0){
      const existing=await this.annotations.get('source',sourceId);
      const nextRevision=(existing?.revision??current.version)+1;
      await this.store.db.run(`INSERT INTO context_annotations(target_type,target_id,owner_relation,note,revision,updated_at)
        VALUES('source',$1,'','',$2,$3)
        ON CONFLICT(target_type,target_id) DO UPDATE SET
          note='',revision=excluded.revision,updated_at=excluded.updated_at`,[
        sourceId,
        nextRevision,
        new Date().toISOString(),
      ]);
      await this.syncSourceRecord(sourceId);
      return {snapshot:await this.current(sourceId),changed:true};
    }
    const saved=await this.annotations.set('source',sourceId,{note:patch.description});
    await this.syncSourceRecord(sourceId);
    return {snapshot:await this.current(sourceId),changed:saved.changed};
  }
  async export(){
    return {
      declarations:(await this.annotations.list('source'))
        .filter(row=>row.note.length>0)
        .map(row=>declarationSchema.parse({
          sourceId:row.targetId,
          version:row.revision,
          description:row.note,
          fingerprint:sourceAnnotationFingerprint({sourceId:row.targetId,version:row.revision,description:row.note}),
          updatedAt:row.updatedAt??new Date().toISOString(),
        })),
    };
  }
  async restore(raw:PortableSourceContext){
    const value=portableSourceContextSchema.parse(raw),seen=new Set<string>();
    const latestBySource=new Map<string,typeof value.declarations[number]>();
    for(const declaration of value.declarations){
      const key=JSON.stringify([declaration.sourceId,declaration.version]);
      if(seen.has(key)||sourceAnnotationFingerprint(declaration)!==declaration.fingerprint){
        throw new StoreError('Invalid portable source context declaration');
      }
      seen.add(key);
      await this.source(declaration.sourceId);
      const prev=latestBySource.get(declaration.sourceId);
      if(!prev||declaration.version>prev.version)latestBySource.set(declaration.sourceId,declaration);
    }
    for(const declaration of latestBySource.values()){
      const prior=await this.annotations.get('source',declaration.sourceId);
      if(prior&&prior.revision>=declaration.version){
        if(prior.revision===declaration.version&&prior.note!==declaration.description){
          throw new StoreError('Portable source context conflicts with an existing declaration',409);
        }
        continue;
      }
      const source=await this.source(declaration.sourceId);
      const ownerRelation=typeof source.ownerRelation==='string'?source.ownerRelation:'';
      await this.store.db.run(`INSERT INTO context_annotations(target_type,target_id,owner_relation,note,revision,updated_at)
        VALUES('source',$1,$2,$3,$4,$5)
        ON CONFLICT(target_type,target_id) DO UPDATE SET
          note=excluded.note,revision=excluded.revision,updated_at=excluded.updated_at`,[
        declaration.sourceId,
        ownerRelation,
        declaration.description,
        declaration.version,
        declaration.updatedAt,
      ]);
      await this.syncSourceRecord(declaration.sourceId);
    }
  }
}
