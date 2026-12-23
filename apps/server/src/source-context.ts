import {createHash} from 'node:crypto';
import {z} from 'zod';
import {
  sourceContextDeclarationSchema,
  sourceContextUpdateSchema,
  type SourceContextDeclaration,
  type SourceContextEntry,
  type SourceContextSnapshot,
} from '@mote/shared';
import {StoreError,type EvidenceStore as Store} from './evidence-store.js';
import {ContextAnnotationStore,sourceAnnotationFingerprint} from './context-annotations.js';
import {isQueryOnly,installSchemaPlan} from './schema-installation.js';
import {sourceContextSchemaInstallation} from './source-state-schema.js';
import {onSourceConnectionChanged} from './retirement-hooks.js';
import {sourceContextArchiveDeclarationSchema as declarationSchema,portableSourceContextSchema,type PortableSourceContext} from './source-context-contract.js';
export {portableSourceContextSchema,type PortableSourceContext} from './source-context-contract.js';

/** Source-level description facade directly backed by the unified plaintext
 * `context_annotations` table (`target_type='source'`). */
export class SourceContextStore {
  readonly annotations:ContextAnnotationStore;
  constructor(private readonly store:Store,annotations?:ContextAnnotationStore){
    if(!isQueryOnly(store.db))installSchemaPlan(store.db,[sourceContextSchemaInstallation]);
    this.annotations=annotations??new ContextAnnotationStore(store);
  }
  private source(sourceId:string):Record<string,unknown>{
    sourceContextDeclarationSchema.shape.sourceId.parse(sourceId);
    const row=this.store.db.prepare("SELECT config_json AS json FROM sources WHERE id=? AND json_extract(config_json,'$.id') IS NOT NULL").get(sourceId);
    if(!row)throw new StoreError('Source not found',404);
    return JSON.parse(String(row.json));
  }
  identity(sourceId:string):SourceContextDeclaration|undefined{
    this.source(sourceId);
    const row=this.annotations.get('source',sourceId);
    if(!row||!row.note.length)return undefined;
    return {
      sourceId,
      version:row.revision,
      fingerprint:sourceAnnotationFingerprint({sourceId,version:row.revision,description:row.note}),
    };
  }
  current(sourceId:string):SourceContextSnapshot{
    this.source(sourceId);
    const row=this.annotations.get('source',sourceId);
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
  metadataIdentity(sourceId:string):SourceContextDeclaration{
    const source=this.source(sourceId);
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
  getAtVersion(sourceId:string,version:number,expectedFingerprint?:string):SourceContextSnapshot|undefined{
    sourceContextDeclarationSchema.shape.sourceId.parse(sourceId);
    z.number().int().positive().parse(version);
    const row=this.annotations.get('source',sourceId);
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
  open(pins:readonly SourceContextDeclaration[]):SourceContextEntry[]{
    return pins.flatMap(pin=>{
      if(pin.kind==='metadata')return [];
      const value=this.getAtVersion(pin.sourceId,pin.version,pin.fingerprint);
      return value&&value.description.length
        ?[{sourceId:value.sourceId,version:value.version,fingerprint:pin.fingerprint,description:value.description}]
        :[];
    });
  }
  /** Keep `source_connections.sourceContext` and `ownerRelation` synchronized with `context_annotations`. */
  syncSourceRecord(sourceId:string):void {
    const source=this.source(sourceId);
    const row=this.annotations.get('source',sourceId);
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
    this.store.db.prepare('UPDATE sources SET config_json=?,updated_at=? WHERE id=?').run(JSON.stringify(next),String(next.updatedAt),sourceId);
    onSourceConnectionChanged(this.store.db,sourceId,source as unknown as Record<string,unknown>,next);
  }
  /** Caller owns the surrounding transaction. Repeating an acknowledged value is
   * harmless; a lost response can retry one version. */
  set(sourceId:string,input:z.infer<typeof sourceContextUpdateSchema>):{snapshot:SourceContextSnapshot;changed:boolean}{
    if(!this.store.db.isTransaction)throw new StoreError('Source context writes require a transaction');
    const patch=sourceContextUpdateSchema.parse(input);
    const current=this.current(sourceId);
    if(patch.expectedVersion!==current.version){
      if(patch.expectedVersion===current.version-1&&patch.description===current.description)return {snapshot:current,changed:false};
      throw new StoreError('Source context version changed; refresh and retry',409);
    }
    if(patch.description===current.description)return {snapshot:current,changed:false};
    if(patch.description===''&&current.version>0){
      const existing=this.annotations.get('source',sourceId);
      const nextRevision=(existing?.revision??current.version)+1;
      this.store.db.prepare(`INSERT INTO context_annotations(target_type,target_id,owner_relation,note,revision,updated_at)
        VALUES('source',?,'','',?,?)
        ON CONFLICT(target_type,target_id) DO UPDATE SET
          note='',revision=excluded.revision,updated_at=excluded.updated_at`).run(
        sourceId,
        nextRevision,
        new Date().toISOString(),
      );
      this.syncSourceRecord(sourceId);
      return {snapshot:this.current(sourceId),changed:true};
    }
    const saved=this.annotations.set('source',sourceId,{note:patch.description});
    this.syncSourceRecord(sourceId);
    return {snapshot:this.current(sourceId),changed:saved.changed};
  }
  export():PortableSourceContext{
    return {
      declarations:this.annotations.list('source')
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
  restore(raw:PortableSourceContext){
    const value=portableSourceContextSchema.parse(raw),seen=new Set<string>();
    const latestBySource=new Map<string,typeof value.declarations[number]>();
    for(const declaration of value.declarations){
      const key=JSON.stringify([declaration.sourceId,declaration.version]);
      if(seen.has(key)||sourceAnnotationFingerprint(declaration)!==declaration.fingerprint){
        throw new StoreError('Invalid portable source context declaration');
      }
      seen.add(key);
      this.source(declaration.sourceId);
      const prev=latestBySource.get(declaration.sourceId);
      if(!prev||declaration.version>prev.version)latestBySource.set(declaration.sourceId,declaration);
    }
    for(const declaration of latestBySource.values()){
      const prior=this.annotations.get('source',declaration.sourceId);
      if(prior&&prior.revision>=declaration.version){
        if(prior.revision===declaration.version&&prior.note!==declaration.description){
          throw new StoreError('Portable source context conflicts with an existing declaration',409);
        }
        continue;
      }
      const source=this.source(declaration.sourceId);
      const ownerRelation=typeof source.ownerRelation==='string'?source.ownerRelation:'';
      this.store.db.prepare(`INSERT INTO context_annotations(target_type,target_id,owner_relation,note,revision,updated_at)
        VALUES('source',?,?,?,?,?)
        ON CONFLICT(target_type,target_id) DO UPDATE SET
          note=excluded.note,revision=excluded.revision,updated_at=excluded.updated_at`).run(
        declaration.sourceId,
        ownerRelation,
        declaration.description,
        declaration.version,
        declaration.updatedAt,
      );
      this.syncSourceRecord(declaration.sourceId);
    }
  }
}
