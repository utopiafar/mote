import {deleteEvidenceLinksByOwner} from './evidence-links.js';
import {browserTopics,type FootprintRange} from './browser-evidence-storage.js';
import {forgetRetiredConversationRoots} from './conversation-retention.js';
import {codingGroupCheckpoint,forgetCodingSource,hasCodingConversationData,ingestCodingBatch,type CodingIngestOptions} from './coding-conversation.js';
import type {MaterialMemoryWork} from './material-memory-work.js';
import type {MaterialStore} from './materials.js';
import {sourceItemToIngestEnvelope} from './ingest-adapters.js';
import {IngestPipeline,regroupIngestSiblings} from './ingest-pipeline.js';
import {materialAnchors} from './evidence-dependencies.js';
import {onSourceConnectionChangedForCards,onSourceConnectionDeletedForCards} from './assistant-card-storage.js';
import {recordReminderMoves,resetSourceReminders} from './assistant-routine-storage.js';
import {canonicalFingerprintJson} from '@mote/shared/fingerprints';
import {PgParams,lockEvidence,removeArtifacts,writeChanges} from './pg-evidence.js';
import {revokeMemoryEvidence} from './memory-evidence-revocation.js';
import {captureRangeSql,visibleCaptureSql} from './file-access.js';
import type {SourcePipelineRuntime} from './source-pipelines.js';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import {CONNECTIONS_REVISION,IDEAS_BASE_REVISION,LIBRARY_REVISION,bumpProjectionRevision} from './projection-revisions.js';
import {provenanceSchema,sourceRevisionFields,sourceOwnerAccountSchema,type OwnerRelation,type SourceOwnerAccount,sourceCapabilities,sourceConnectionSchema,sourceStatusSchema,sourceItemSchema,type SourceConnection,type SourceItem,type SourceItemRecord,type CaptureRecord} from '@mote/shared';
import {EvidenceStore as Store,StoreError,sha256} from './evidence-store.js';
import type {MemoryInputAuthorization} from './memory-input-authorization.js';
import {SourceContextStore} from './source-context.js';
import {SOURCE_REGISTERED_SQL,sourceHeadId,sourceVersionId} from './unified-storage.js';

const uuid=(text:string)=>{const h=createHash('sha256').update(text).digest('hex');return `${h.slice(0,8)}-${h.slice(8,12)}-5${h.slice(13,16)}-a${h.slice(17,20)}-${h.slice(20,32)}`;};
// JSONB does not retain property insertion order, including free-form connector metadata.
export function sourceRevisionHash({observedAt:_,...semantic}:SourceItem){
  return sha256(canonicalFingerprintJson(semantic));
}
type Version={capture_id:string;hash:string};
export type SourceRegistration=z.infer<typeof sourceConnectionSchema>;
class SourceNotFound extends StoreError{
  readonly code='source_not_found';
  constructor(){super('Source not found',404);}
}
export function isAbsentSource(error:unknown){
  return error instanceof SourceNotFound;
}

export function matchesSyncScope(source:SourceConnection,scope:number,access?:number){
  return source.enabled&&(source.syncScopeVersion??0)===scope&&
    (access===undefined||(source.syncAccessVersion??0)===access);
}

export class SourceStore {
  private readonly authorizationListeners=new Set<(id:string)=>void|Promise<void>>();
  private capabilityEpoch=0;
  readonly capabilities=sourceCapabilities.clone();
  readonly contexts:SourceContextStore;
  constructor(public store:Store,public pipelines?:SourcePipelineRuntime,private readonly memoryInputs:MemoryInputAuthorization|undefined=pipelines?.memoryWork.inputs){
    this.contexts=new SourceContextStore(store);
    pipelines?.bindSourcePause(id=>this.update(id,{enabled:false}));
    const origRegister=this.capabilities.register.bind(this.capabilities);
    const origUnregister=this.capabilities.unregister.bind(this.capabilities);
    this.capabilities.register=(kind,descriptor)=>{origRegister(kind,descriptor);this.capabilityEpoch++;};
    this.capabilities.unregister=kind=>{origUnregister(kind);this.capabilityEpoch++;};
  }
  authorityEpoch():number{return this.capabilityEpoch;}
  usesMemoryInputs(inputs:MemoryInputAuthorization){return this.memoryInputs===inputs;}

  private control<T>(write:()=>Promise<T>,authorize?:()=>unknown){
    return this.store.db.transaction(async()=>{
      await authorize?.();const result=await write();await authorize?.();return result;
    });
  }
  async listSources(){
    return (await this.store.db.all<{config_json:SourceConnection}>(`SELECT config_json FROM sources WHERE ${SOURCE_REGISTERED_SQL} ORDER BY id`)).map(r=>this.present(r.config_json));
  }
  async sourceNames(ids:readonly string[]){
    if(!ids.length)return new Map<string,string>();
    const rows=await this.store.db.all<{id:string;name:string}>(`SELECT id,config_json->>'name' AS name
      FROM sources WHERE id=ANY($1::text[]) AND ${SOURCE_REGISTERED_SQL}`,[[...new Set(ids)]]);
    return new Map(rows.map(row=>[row.id,row.name]));
  }
  async findSource(id:string){
    try{return await this.getSource(id);}catch(error){if(!isAbsentSource(error))throw error;}
  }
  async tombstonedItems(items:readonly {sourceId:string;externalId:string}[]){
    const rows=items.length?await this.store.db.all<{source_id:string;external_id:string}>(`
      SELECT h.item_id AS source_id,h.revision AS external_id
      FROM unnest($1::text[],$2::text[]) w(source_id,external_id)
      JOIN connector_sync_state h ON h.kind='source_head' AND h.item_id=w.source_id AND h.revision=w.external_id
      WHERE NOT h.current`,[items.map(item=>item.sourceId),items.map(item=>item.externalId)]):[];
    const deleted=new Set(rows.map(row=>sourceHeadId(row.source_id,row.external_id)));
    return (sourceId:string,externalId:string)=>deleted.has(sourceHeadId(sourceId,externalId));
  }
  /** Check only the explicitly selected connections. Callers with a concrete
   * reference-layer item check that item under its own source grant. */
  async contentSourcesAvailable(ids:readonly string[],lock=false){
    const selected=[...new Set(ids)];
    if(!selected.length)return true;
    const rows=await this.store.db.all<{config_json:SourceConnection}>(`SELECT config_json FROM sources
      WHERE id=ANY($1) AND ${SOURCE_REGISTERED_SQL} AND enabled AND NOT excluded
      ORDER BY id ${lock?'FOR UPDATE':''}`,[selected]);
    return rows.length===selected.length&&rows.every(({config_json:source})=>this.present(source).enabled&&source.retention!=='reference');
  }
  async versionCapture(sourceId:string,externalId:string,revision:string){
    const row=await this.store.db.get<{content_text:string}>(
      "SELECT content_text FROM connector_sync_state WHERE kind='source_version' AND id=$1",
      [sourceVersionId(sourceId,externalId,revision)]);
    return row?.content_text;
  }
  async getSource(id:string){return this.readSource(id,false);}
  sourceForUpdate(id:string){return this.readSource(id,true);}
  private async readSource(id:string,lock:boolean){
    const row=await this.store.db.get<{config_json:SourceConnection}>(`SELECT config_json FROM sources WHERE id=$1 AND ${SOURCE_REGISTERED_SQL} ${lock?'FOR UPDATE':''}`,[id]);
    if(!row)throw new SourceNotFound();
    return this.present(row.config_json);
  }
  async register(raw:unknown,authorize?:(source:SourceRegistration)=>void|Promise<void>){
    const input=sourceConnectionSchema.parse(raw);
    return this.store.db.transaction(async tx=>{
    await lockEvidence(tx,['source:'+input.id]);
    await authorize?.(input);
    const existing=(await tx.get<{config_json:SourceConnection}>(`SELECT config_json FROM sources WHERE id=$1 AND ${SOURCE_REGISTERED_SQL} FOR UPDATE`,[input.id]))?.config_json;
    if(input.syncScopeVersion!==undefined||input.syncPolicyVersion!==undefined||input.syncAccessVersion!==undefined)throw new StoreError('Source synchronization version is read-only',403);
    if(input.ownerAccount)throw new StoreError('Source owner account is host-managed metadata',403);
    if(input.sourceContext)throw new StoreError('Source context is owner control plane metadata; use the source context API',403);
    if(!this.capabilities.has(input.kind))throw new StoreError('Source adapter is not installed',409);
    if(existing){if(existing.kind!==input.kind||existing.deviceId!==input.deviceId||existing.platform!==input.platform)throw new StoreError('Source identity cannot be changed',409);return this.present(existing);}
    const now=new Date().toISOString(),value={...input,syncScopeVersion:0,syncPolicyVersion:0,ownerRelationVersion:input.ownerRelation?1:undefined,createdAt:now,updatedAt:now};await this.save(value);
    if(input.ownerRelation)await this.contexts.annotations.syncOwnerRelation('source',input.id,input.ownerRelation);
    await authorize?.(input);
    return this.present(value);
    });
  }
  updateContext(id:string,patch:{expectedVersion:number;description:string},authorize?:()=>void|Promise<void>){
    return this.control(async()=>(await this.contexts.set(id,patch)).snapshot,authorize);
  }
  update(id:string,patch:{name?:string;enabled?:boolean;retention?:SourceConnection['retention'];initialSync?:'all'|'new_only';ownerRelation?:OwnerRelation|null},authorize?:(source:SourceConnection)=>void|Promise<void>){
    return this.store.db.transaction(async tx=>{
    if('syncScopeVersion' in patch||'syncPolicyVersion' in patch||'syncAccessVersion' in patch)throw new StoreError('Source synchronization version is read-only',403);
    if('ownerAccount' in patch)throw new StoreError('Source owner account is host-managed metadata',403);
    const existing=await this.sourceForUpdate(id),{createdAt:_,updatedAt:__,status:___,capabilities:____,...fields}=existing,input=sourceConnectionSchema.parse({...fields,...patch,...('ownerRelation' in patch?{ownerRelation:patch.ownerRelation??undefined,ownerRelationVersion:(existing.ownerRelationVersion??0)+(patch.ownerRelation!==(existing.ownerRelation??null)?1:0)||undefined}:{})});
    if(input.enabled&&!this.capabilities.has(input.kind))throw new StoreError('Source adapter is not installed',409);
    const value={...existing,...input,updatedAt:new Date().toISOString()};
    if(existing.enabled&&!input.enabled||existing.retention!==input.retention)value.syncAccessVersion=(existing.syncAccessVersion??0)+1;
    // A new owner-selected history policy has no coverage until its producer
    // starts the new range; ordinary pause/resume keeps the current checkpoint.
    if((existing.initialSync??'all')!==(input.initialSync??'all')){value.syncScopeVersion=(existing.syncScopeVersion??0)+1;value.syncPolicyVersion=(existing.syncPolicyVersion??0)+1;if(value.status){const {coverage,...status}=value.status;value.status=status;}}
    await authorize?.(existing);await this.save(value,existing);
    if(!existing.enabled&&value.enabled){
      // Discovery can consume a change while its source is paused. Replay
      // visible heads missing an organizer mapping, independently of Memory.
      // This creates no admission grant and never resets a claimed input.
      const pending=await tx.all<{id:string}>(`SELECT DISTINCT h.content_text AS id
        FROM connector_sync_state h
        JOIN items i ON i.id=h.content_text AND i.source_id=h.item_id
        WHERE h.kind='source_head' AND h.item_id=$1 AND h.current
          AND ${captureRangeSql(this.store.db,{},new PgParams(),true).where}
          AND NOT EXISTS(SELECT FROM pipeline_work_queue w WHERE w.kind='mo_input' AND w.item_id=i.id)
        ORDER BY id`,[id]);
      await writeChanges(tx,pending.map(row=>row.id),'upsert');
    }
    if('ownerRelation' in patch)await this.contexts.annotations.syncOwnerRelation('source',id,patch.ownerRelation??null);
    await authorize?.(value);
    return this.present(value);
    });
  }
  /** Host-only verified connector account identity; never accepted from public source APIs.
   * Applies forward-only so backfilling or updating connector account metadata does not
   * retroactively invalidate published memories, files, cards, or historical conversations. */
  updateOwnerAccount(id:string,ownerAccount:SourceOwnerAccount|undefined){
    const parsed=ownerAccount===undefined?undefined:sourceOwnerAccountSchema.parse(ownerAccount);
    return this.control(async()=>{
      const existing=await this.sourceForUpdate(id);
      if((existing.ownerAccount?.provider??undefined)===parsed?.provider&&(existing.ownerAccount?.name??undefined)===parsed?.name)return existing;
      const {ownerAccount:_,...rest}=existing;
      const value:SourceConnection={...rest,...(parsed?{ownerAccount:parsed}:{}),updatedAt:new Date().toISOString()};
      await this.save(value,existing);
      return this.present(value);
    });
  }
  private present(value:SourceConnection):SourceConnection{return this.capabilities.has(value.kind)?{...value,capabilities:{...this.capabilities.describe(value),...(value.kind==='coding-agent'?{codingEvidenceFieldsVersion:1 as const}:{})}}:{...value,enabled:false,status:{...value.status,state:'error',code:'source_adapter_unavailable'}};}
  /** Notify consumers with frozen source selections after the source write commits. */
  onAuthorizationChange(listener:(id:string)=>void|Promise<void>){
    this.authorizationListeners.add(listener);
    return ()=>{this.authorizationListeners.delete(listener);};
  }
  /** Explicitly delete a registered source connection and retire dependent card/commitment context. */
  deleteSource(id:string){
    return this.control(async()=>{
      const removed=await this.store.db.run('DELETE FROM sources WHERE id=$1',[id]);
      if(removed.changes){
        await onSourceConnectionDeletedForCards(this.store.db,id);
        await bumpProjectionRevision(this.store.db,'connections','ideas-base','library');
        this.store.db.afterCommit(async()=>{this.capabilityEpoch++;for(const listener of this.authorizationListeners)await listener(id);});
      }
      return removed.changes>0;
    });
  }
  private async save(value:SourceConnection,previous?:SourceConnection){
    const {capabilities,...persisted}=value;
    await this.store.db.run(`INSERT INTO sources(id,kind,name,device_id,platform,enabled,owner_account_json,config_json)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(id) DO UPDATE SET
        kind=excluded.kind,name=excluded.name,device_id=excluded.device_id,platform=excluded.platform,
        enabled=excluded.enabled,owner_account_json=excluded.owner_account_json,config_json=excluded.config_json,updated_at=now()`,
      [value.id,value.kind,value.name,value.deviceId,value.platform,value.enabled,value.ownerAccount,persisted]);
    if(previous)await onSourceConnectionChangedForCards(this.store.db,value.id,previous,persisted);
    const retentionOnly=previous!==undefined&&previous.enabled===value.enabled&&value.enabled&&
      (previous.retention==='reference')!==(value.retention==='reference');
    if(!previous||previous.enabled!==value.enabled||retentionOnly){
      // Resume can still be waiting on authorization or replaying pending inputs.
      // Stamp the effective interval at the end of the source transaction.
      const granted=value.enabled&&(!retentionOnly||value.retention!=='reference');
      this.store.db.beforeCommit(db=>resetSourceReminders(db,value.id,granted?new Date().toISOString():null,retentionOnly));
    }
    await bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,LIBRARY_REVISION,CONNECTIONS_REVISION);
    if(previous&&(previous.enabled!==value.enabled||previous.retention!==value.retention||previous.syncScopeVersion!==value.syncScopeVersion||
      (previous.status?.state==='permission_required')!==(value.status?.state==='permission_required'))){
      this.store.db.afterCommit(async()=>{this.capabilityEpoch++;for(const listener of this.authorizationListeners)await listener(value.id);});
    }
  }
  /** A withdrawal is one authorization change. Never publish a cleared
   * checkpoint while the previous grant is still enabled. */
  withdrawSync(id:string,code?:string,authorize?:(source:SourceConnection)=>void|Promise<void>){
    return this.control(async()=>{
      const value=await this.sourceForUpdate(id);
      await authorize?.(value);
      const status=code?sourceStatusSchema.parse({state:'permission_required',code}):undefined;
      await this.save({...value,enabled:false,status,syncScopeVersion:(value.syncScopeVersion??0)+1,updatedAt:new Date().toISOString()},value);
      await authorize?.(value);
    });
  }
  private checkScope(value:SourceConnection,expectedVersion:number,expectedAccess?:number){
    if(!matchesSyncScope(value,expectedVersion,expectedAccess))throw Object.assign(new StoreError('Source synchronization scope changed',409),{code:'source_scope_changed'});
    return value;
  }
  /** Optimistic read. Mutations lock the live source and validate again at commit. */
  async assertSyncScope(id:string,expectedVersion:number,expectedAccess?:number){
    return this.checkScope(await this.getSource(id),expectedVersion,expectedAccess);
  }
  /** Serialize private cursor publication with withdrawal. Never retry a
   * callback that may already have replaced a connector's private file. */
  withSyncScope<T>(pin:SourceConnection,write:()=>Promise<T>){
    return this.store.db.transaction(async()=>{
      const live=this.checkScope(await this.sourceForUpdate(pin.id),pin.syncScopeVersion??0,pin.syncAccessVersion??0);
      if(live.retention!==pin.retention)throw new StoreError('Source retention changed',409);
      return write();
    },{maxRetries:0});
  }
  reportStatus(id:string,status:NonNullable<SourceConnection['status']>,expectedScopeVersion?:number,authorize?:(source:SourceConnection)=>void|Promise<void>,expectedAccess?:number){
    return this.control(async()=>{
      const value=await this.sourceForUpdate(id);
      await authorize?.(value);
      if(expectedScopeVersion!==undefined)this.checkScope(value,expectedScopeVersion,expectedAccess);
      const input=sourceStatusSchema.parse(status),coverage=input.coverage??value.status?.coverage;
      const next={...value,status:{...input,...(coverage?{coverage}:{})},updatedAt:new Date().toISOString()};
      await this.save(next,value);
      await authorize?.(value);
    });
  }
  /** Explicit range/authorization changes withdraw coverage and advance the
   * durable generation even when no coverage has been published yet. */
  resetCoverage(id:string,authorize?:(source:SourceConnection)=>void|Promise<void>){
    return this.control(async()=>{
      const value=await this.sourceForUpdate(id),next={...value,syncScopeVersion:(value.syncScopeVersion??0)+1,updatedAt:new Date().toISOString()};
      await authorize?.(value);
      if(value.status){const {coverage,...status}=value.status;next.status=status;}
      await this.save(next,value);
      await authorize?.(value);
    });
  }
  // Owner inventory includes old revisions and paused sources. Never infer
  // ownership from the human-readable source name, device or URL alone.
  private async browserGroups(sourceId?:string){
    const rows=await this.store.db.all<{source_id:string;id:string;uri:string;created_at:Date}>(`
      SELECT i.source_id,i.id,i.uri,i.created_at FROM items i
      JOIN sources s ON s.id=i.source_id AND s.kind='custom' AND s.platform='import' AND s.config_json->>'id'=s.id
      JOIN connector_sync_state v ON v.kind='source_version' AND v.item_id=s.id AND v.content_text=i.id
      WHERE i.fingerprint IS NOT NULL AND i.platform='import' AND i.provider_meta_json ? 'browser'
        AND i.payload_json#>'{provenance,providerMeta,browser}'=i.provider_meta_json->'browser'
        AND ($1::text IS NULL OR s.id=$1) ORDER BY i.created_at,i.id`,[sourceId??null]);
    const groups=new Map<string,{sourceId:string;origin:string|null;ids:string[];lastReceivedAt:string}>();
    for(const row of rows){
      for(const origin of [null,new URL(row.uri).origin]){
        const key=JSON.stringify([row.source_id,origin]);
        const group=groups.get(key)??{sourceId:row.source_id,origin,ids:[] as string[],lastReceivedAt:''};
        group.ids.push(row.id);group.lastReceivedAt=row.created_at.toISOString();groups.set(key,group);
      }
    }
    return [...groups.values()].map(group=>({...group,count:group.ids.length,version:sha256(JSON.stringify(group))}));
  }
  async browserFootprint(range:FootprintRange){
    return browserTopics(this.store.db,range);
  }
  async browserHistory(){
    return (await this.browserGroups()).map(({ids,...view})=>view);
  }
  async forgetBrowserHistory(sourceId:string,origin:string|null,version:string,authorize:()=>void){
    return this.store.db.transaction(async tx=>{
      await lockEvidence(tx,['source-intake:'+sourceId]);
      await this.sourceForUpdate(sourceId);
      authorize();
      const selected=(await this.browserGroups(sourceId)).find(row=>row.origin===origin);
      if(!selected||selected.version!==version)throw new StoreError('Browser history changed. Refresh before confirming.',409);
      const result=await this.store.deletion.privacyForget({captureIds:selected.ids},{gcAssets:false});
      if(result.forgottenCaptureIds.length!==selected.count)throw new StoreError('Browser history changed',409);
      authorize();
      return {removed:selected.count};
    });
  }
  private item(c:CaptureRecord,current:boolean):SourceItemRecord {
    // Use the source schema order for replay comparisons after a JSONB round trip.
    const p=provenanceSchema.parse(c.provenance);
    return {...sourceRevisionFields(c,p),sourceId:p.sourceId,captureId:c.id,receivedAt:c.receivedAt,current};
  }
  async getItem(sourceId:string,externalId:string){
    const row=await this.store.db.get<{id:string;current:boolean}>("SELECT content_text id,current FROM connector_sync_state WHERE id=$1",[sourceHeadId(sourceId,externalId)]);
    if(!row)return;
    // A connector needs its cancellation receipt for replay, never a withdrawn body.
    const c=row.current?(await this.store.evidence([row.id]))[0]:(await this.store.historicalEvidence([row.id],true))[0];
    if(!row.current&&!c?.provenance?.deleted)return;
    return c?this.item(c,true):undefined;
  }
  /** Explicit owner archive inspection. Never grant this capability to
   * adapters, model readers, collectors or the ordinary source routes. */
  async ownerHistory(sourceId:string,externalId:string){
    await this.getSource(sourceId);
    return this.versions(sourceId,externalId,true);
  }
  async history(sourceId:string,externalId:string){
    const source=await this.getSource(sourceId);
    if(!source.enabled)return [];
    return this.versions(sourceId,externalId,false);
  }
  private async versions(sourceId:string,externalId:string,owner:boolean){
    const rows=await this.store.db.all<{id:string;current:boolean}>(`SELECT v.content_text id,(h.content_text=v.content_text AND h.current) AS current
      FROM connector_sync_state v JOIN connector_sync_state h ON h.id=$1 WHERE v.kind='source_version' AND v.item_id=$2
      AND v.revision=$3 ORDER BY v.created_at DESC,v.id LIMIT 100`,[sourceHeadId(sourceId,externalId),sourceId,externalId]);
    const ids=rows.map(r=>r.id);
    const records=owner?await this.store.ownerArchiveEvidence(ids):await this.store.historicalEvidence(ids);
    return records.map(c=>this.item(c,!!rows.find(r=>r.id===c.id)?.current));
  }
  async upsert(sourceId:string,raw:unknown,authorize?:(source:SourceConnection)=>unknown,transaction?:(result:{id:string;duplicate:boolean})=>unknown){
    return (await this.upsertBatch(sourceId,[raw],authorize,transaction)).receipts[0];
  }
  async upsertBatch(sourceId:string,raw:unknown,authorize?:(source:SourceConnection)=>unknown,transaction?:(result:{id:string;duplicate:boolean},index:number)=>unknown){
    const items=z.array(sourceItemSchema).min(1).parse(raw);
    const identities=items.map(i=>sourceVersionId(sourceId,i.externalId,i.revision));
    if(new Set(identities).size!==items.length)throw new StoreError('Batch contains duplicate source revisions',409);
    return this.store.db.transaction(async tx=>{
      // Serialize competing source revisions, leaving owner control writes free
      // to revoke a grant while originals are prepared. Lock the source only
      // at the unified ingest boundary, before the first insert.
      await lockEvidence(tx,['source-intake:'+sourceId]);
      const source=await this.getSource(sourceId);
      await authorize?.(source);
      if(!source.enabled)throw new StoreError('Source is paused',409);
      for(const item of items){
        if(Date.parse(item.observedAt)>Date.now()+86400000)throw new StoreError('Observation cannot be in the future');
        if(item.providerMeta?.browser&&(source.kind!=='custom'||source.platform!=='import'))
          throw new StoreError('Browser observations require a standalone import source',409);
        if(source.retention==='reference'&&item.layer!=='reference')throw new StoreError('This source accepts references only',409);
      }
      if(this.pipelines&&(await this.pipelines.select(source))?.storage==='conversation'){
        if(transaction)throw new StoreError('Record transaction callbacks are unavailable for conversation sources',409);
        return (await this.pipelines.receive(source,items,()=>authorize?.(source)))!;
      }
      const plans:{item:SourceItem;hash:string;id:string;prior:Version|undefined;capture:unknown}[]=[];
      for(const item of items){
        const {observedAt}=item,hash=sourceRevisionHash(item);
        const prior=await tx.get<Version>("SELECT content_text capture_id,metadata_json->>'hash' hash FROM connector_sync_state WHERE id=$1",
          [sourceVersionId(sourceId,item.externalId,item.revision)]);
        if(prior&&prior.hash!==hash)throw new StoreError('Revision already has different content',409);
        const id=prior?.capture_id??uuid(JSON.stringify([sourceId,item.externalId,item.revision]));
        const existing=prior?await tx.get<{payload_json:CaptureRecord}>('SELECT payload_json FROM items WHERE id=$1 AND fingerprint IS NOT NULL AND deleted_at IS NULL FOR UPDATE',[id]):undefined;
        if(prior&&!existing)throw new StoreError('This revision was removed from the archive',410);
        // Older receipts could hash metadata that never reached the original.
        // Never acknowledge that loss as a successful replay or rewrite history.
        if(existing&&!isDeepStrictEqual(existing.payload_json.provenance?.providerMeta,item.providerMeta))
          throw new StoreError('Stored source metadata does not match this revision',409);
        const provenance={sourceId,externalId:item.externalId,revision:item.revision,layer:item.layer,mimeType:item.mimeType,uri:item.uri,
          modifiedAt:item.modifiedAt,calendar:item.calendar,deleted:item.deleted,metadata:item.metadata,document:item.document,
          ...(item.providerMeta?{providerMeta:item.providerMeta}:{})};
        plans.push({item,hash,id,prior,capture:existing?.payload_json??{id,deviceId:source.deviceId,deviceName:source.name,platform:source.platform,
          capturedAt:observedAt,durationMs:0,appId:'mote.source.'+source.kind,appName:source.name,windowTitle:item.title,
          ocrText:item.deleted||item.layer==='reference'?'':item.text,source:item.kind,provenance,privacy:{excluded:false,redacted:false,mode:'none'}}});
      }
      const movedEvents=new Set<string>();
      const receipts=await this.store.ingestBatch(plans.map(p=>p.capture),async(ack,index)=>{
        const {id,item,hash,prior}=plans[index];
        if(!prior){
          const headId=sourceHeadId(sourceId,item.externalId);
          const head=await tx.get<{id:string;at:Date}>('SELECT content_text id,updated_at AS at FROM connector_sync_state WHERE id=$1 FOR UPDATE',[headId]);
          await tx.run(`INSERT INTO connector_sync_state(id,item_id,kind,revision,content_text,metadata_json,created_at,updated_at)
            VALUES($1,$2,'source_version',$3,$4,$5,$6,$6)`,[identities[index],sourceId,item.externalId,id,{revision:item.revision,hash},item.observedAt]);
          if(!ack.duplicate)await this.memoryInputs?.receive({sourceId,inputKey:id,captureId:id},!item.deleted);
          if(!head||Date.parse(item.observedAt)>=head.at.getTime()){
            // Provider identity and iCalendar UID belong to the accepted
            // source item. Keep capture_source for capture filters and use
            // the same semantic key and arbitration as canonical envelopes.
            const calendar=item.kind==='calendar'?sourceItemToIngestEnvelope(source,item,id):undefined;
            const previous=calendar&&head?await tx.get<{key:string|null;calendar:SourceItem['calendar']|null}>(
              `SELECT semantic_fingerprint AS key,payload_json#>'{provenance,calendar}' AS calendar FROM items WHERE id=$1`,[head.id]):undefined;
            const priorKey=previous?.key??null;
            const key=!item.deleted&&calendar?.semanticFingerprint||null;
            if(calendar){
              await lockEvidence(tx,[priorKey,key].filter((value):value is string=>!!value));
              await tx.run('UPDATE items SET source_kind=$2,semantic_fingerprint=$3 WHERE id=$1',[id,calendar.sourceKind,key]);
            }
            if(head&&item.deleted){
              // Pin every prior version and its formal anchors before the
              // tombstone withdraws current evidence from the organizer.
              const versions=await tx.all<{id:string}>(`SELECT content_text AS id FROM connector_sync_state
                WHERE kind='source_version' AND item_id=$1 AND revision=$2 AND content_text<>$3`,[sourceId,item.externalId,id]);
              const ids=versions.map(row=>row.id);
              const anchors=await materialAnchors(tx,ids);
              await this.store.invalidateConversationAnswers([...ids,...anchors.map(row=>row.id)],'retired');
            }
            await tx.run(`INSERT INTO connector_sync_state(id,item_id,kind,revision,content_text,current,created_at,updated_at)
              VALUES($1,$2,'source_head',$3,$4,$5,$6,$6) ON CONFLICT(id) DO UPDATE SET
              content_text=excluded.content_text,current=excluded.current,updated_at=excluded.updated_at`,
              [headId,sourceId,item.externalId,id,!item.deleted,item.observedAt]);
            if(calendar&&head&&!item.deleted&&item.calendar&&item.calendar.status!=='cancelled'&&
              (!previous?.calendar||previous.calendar.status==='cancelled'||Date.parse(previous.calendar.start)!==Date.parse(item.calendar.start)))
              movedEvents.add(item.externalId);
            if(key||priorKey){
              const {promotedSiblingIds}=await regroupIngestSiblings(this.store.db,tx,id,new Date().toISOString(),
                null,key,priorKey?{asset_hash:null,semantic_fingerprint:priorKey}:undefined);
              await writeChanges(tx,promotedSiblingIds,'supersede');
            }
            if(head){
              await this.store.invalidateMemoryEvidence(head.id);
              await revokeMemoryEvidence(this.store.db,await removeArtifacts(tx,[],[head.id]),false);
              await writeChanges(tx,[head.id],'supersede');
            }
          }
          await bumpProjectionRevision(this.store.db,'ideas-base','library');
        }
        await transaction?.(ack,index);
      },async()=>{
        const live=this.checkScope(await this.sourceForUpdate(sourceId),source.syncScopeVersion??0,source.syncAccessVersion??0);
        if(live.retention!==source.retention||live.kind!==source.kind||live.deviceId!==source.deviceId||live.platform!==source.platform)
          throw new StoreError('Source changed during intake',409);
        await authorize?.(source);
      });
      await authorize?.(source);
      if(movedEvents.size)this.store.db.beforeCommit(db=>recordReminderMoves(db,sourceId,[...movedEvents]));
      return {receipts:receipts.map((ack,i)=>({id:ack.id,sourceId,externalId:items[i].externalId,revision:items[i].revision,duplicate:ack.duplicate}))};
    });
  }
  async listItems(args:{sourceIds?:readonly string[];sourceId?:string;deviceId?:string;kind?:string;after?:string;before?:string;limit?:number;cursor?:string;includeDeleted?:boolean;collectedOrder?:boolean}={}){
    const p=new PgParams(),sort=args.collectedOrder?'i.occurred_at':'i.context_at';
    const clauses=["h.kind='source_head'",'i.fingerprint IS NOT NULL','i.deleted_at IS NULL','NOT i.privacy_excluded'];
    if(!args.includeDeleted)clauses.push('h.current',visibleCaptureSql(this.store.db));
    if(args.sourceIds)clauses.push('h.item_id=ANY('+p.bind(args.sourceIds)+')');
    if(args.sourceId)clauses.push('h.item_id='+p.bind(args.sourceId));
    if(args.deviceId)clauses.push('i.device_id='+p.bind(args.deviceId));
    if(args.kind)clauses.push('i.capture_source='+p.bind(args.kind));
    if(args.after)clauses.push((args.collectedOrder?sort:'i.context_end')+'>='+p.bind(args.after));
    if(args.before)clauses.push(sort+'<'+p.bind(args.before));
    if(args.cursor){
      const c=z.object({at:z.string().datetime(),id:z.string().uuid()}).parse(JSON.parse(Buffer.from(args.cursor,'base64url').toString()));
      const at=p.bind(c.at);
      clauses.push(`(${sort}<${at} OR (${sort}=${at} AND i.id>${p.bind(c.id)}))`);
    }
    const limit=Math.min(200,Math.max(1,args.limit??50));
    const rows=await this.store.db.all<{id:string;at:Date;deleted:boolean}>(`SELECT i.id,${sort} AS at,NOT h.current AS deleted
      FROM items i JOIN connector_sync_state h ON i.id=h.content_text JOIN sources s ON s.id=h.item_id AND s.enabled AND NOT s.excluded
      WHERE ${clauses.join(' AND ')} ORDER BY ${sort} DESC,i.id LIMIT ${p.bind(limit+1)}`,p.values);
    const ids=rows.slice(0,limit).map(r=>r.id);
    const records=await (args.includeDeleted?this.store.historicalEvidence(ids):this.store.evidence(ids));
    const items=records.map(c=>({...this.item(c,true),deleted:!!rows.find(r=>r.id===c.id)?.deleted}));
    const last=rows[limit-1];
    return {items,nextCursor:rows.length>limit?Buffer.from(JSON.stringify({at:last.at.toISOString(),id:last.id})).toString('base64url'):null};
  }
  async summary(){
    const layers=await this.store.db.all(`SELECT coalesce(payload_json#>>'{provenance,layer}','original') layer,count(*) count
      FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL GROUP BY layer`);
    return {sources:(await this.listSources()).length,layers,originals:'PostgreSQL retains authored text and source snapshots.',
      index:'pg_trgm and optional embeddings',history:'Immutable revisions with a current pointer.'};
  }
}

type PipelineIdentity={id:string;storage:string};

/** Durable source bindings, policy and conversation receipts share the source
 * row. The runtime supplies admission and policy, never a transaction handle. */
export class SourcePipelineStore {
  private readonly ingest:IngestPipeline;
  constructor(private readonly store:Store,private readonly materials:MaterialStore,private readonly memoryWork:MaterialMemoryWork){
    this.ingest=new IngestPipeline(store.db);
  }

  groupCheckpoint(sourceId:string,group:string){
    return codingGroupCheckpoint(this.store.db,sourceId,group);
  }

  async options(sourceId:string){
    const row=await this.store.db.get<{metadata_json:unknown}>(
      "SELECT metadata_json FROM connector_sync_state WHERE id=$1 AND kind='source_pipeline_config'",['sp_cfg:'+sourceId]);
    return row?.metadata_json??{};
  }

  binding(sourceId:string){
    return this.store.db.get<PipelineIdentity>(
      "SELECT revision AS id,content_text AS storage FROM connector_sync_state WHERE id=$1 AND kind='source_pipeline_binding'",['sp_bind:'+sourceId]);
  }

  async conversationScope(sourceId:string){
    const row=await this.store.db.get<{source:SourceConnection|null;id:string;storage:string}>(`
      SELECT s.config_json AS source,b.revision AS id,b.content_text AS storage
      FROM connector_sync_state b LEFT JOIN sources s ON s.id=b.item_id AND s.config_json->>'id' IS NOT NULL
      WHERE b.id=$1 AND b.kind='source_pipeline_binding'`,['sp_bind:'+sourceId]);
    if(row)return {source:row.source,binding:{id:row.id,storage:row.storage}};
  }

  receive(source:SourceConnection,items:SourceItem[],pipeline:PipelineIdentity,
      options:()=>Promise<CodingIngestOptions>,assertCurrent:()=>Promise<void>){
    return this.store.db.transaction(async tx=>{
      const current=await tx.get<{enabled:boolean;kind:string}>('SELECT enabled,kind FROM sources WHERE id=$1 FOR UPDATE',[source.id]);
      if(!current?.enabled||current.kind!==source.kind)throw new StoreError('Source is paused or changed',409);
      await assertCurrent();
      const result=await ingestCodingBatch(this.store.db,this.ingest,this.materials,this.memoryWork,source,items,await options());
      await tx.run(`INSERT INTO connector_sync_state(id,item_id,kind,revision,content_text)
        VALUES($1,$2,'source_pipeline_binding',$3,$4) ON CONFLICT(id) DO NOTHING`,
        ['sp_bind:'+source.id,source.id,pipeline.id,pipeline.storage]);
      await assertCurrent();
      return result;
    });
  }

  configure<T extends {pipelineId?:string}>(sourceId:string,value:T,
      select:(source:SourceConnection|undefined)=>Promise<PipelineIdentity|undefined>,
      assertCurrent:(selected:PipelineIdentity|undefined)=>void){
    return this.store.db.transaction(async tx=>{
      const row=await tx.get<{config_json:SourceConnection}>(
        `SELECT config_json FROM sources WHERE id=$1 AND ${SOURCE_REGISTERED_SQL} FOR UPDATE`,[sourceId]);
      const selected=await select(row?.config_json);
      if(value.pipelineId&&selected){
        await tx.run(`INSERT INTO connector_sync_state(id,item_id,kind,revision,content_text)
          VALUES($1,$2,'source_pipeline_binding',$3,$4)
          ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,content_text=excluded.content_text,updated_at=now()`,
          ['sp_bind:'+sourceId,sourceId,selected.id,selected.storage]);
      }
      await tx.run(`INSERT INTO connector_sync_state(id,item_id,kind,metadata_json)
        VALUES($1,$2,'source_pipeline_config',$3)
        ON CONFLICT(id) DO UPDATE SET metadata_json=excluded.metadata_json,updated_at=now()`,['sp_cfg:'+sourceId,sourceId,value]);
      assertCurrent(selected);
      return value;
    });
  }

  async forget(sourceId:string,pause:(id:string)=>Promise<unknown>,assertCurrent:()=>void){
    await this.store.db.transaction(async tx=>{
      await tx.get('SELECT id FROM sources WHERE id=$1 FOR UPDATE',[sourceId]);
      if(!await this.binding(sourceId)&&!await hasCodingConversationData(this.store.db,sourceId)){
        throw new StoreError('Source has no pipeline',409);
      }
      await pause(sourceId);
      await forgetRetiredConversationRoots(this.store,{sourceId});
      await this.store.revokeReleasedMemory({sourceId});
      const deleted=await tx.all<{id:string}>(`DELETE FROM memory_deletions WHERE id IN (
          SELECT d.owner_id FROM evidence_links d
          LEFT JOIN items c ON c.id=d.target_id AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL
          LEFT JOIN material_state e ON e.id='me:'||d.target_id AND e.kind='material_evidence'
          LEFT JOIN material_state m ON m.id='mh:'||e.item_id AND m.kind='material_head'
          WHERE d.owner_type='memory_deletion' AND d.target_type='item'
            AND (c.payload_json#>>'{provenance,sourceId}'=$1 OR m.content_text=$1))
          OR (json->'derivationSourceIds') ? $1 RETURNING id`,[sourceId]);
      await deleteEvidenceLinksByOwner(tx,'memory_deletion',deleted.map(row=>row.id));
      const heads=await tx.all<{id:string}>("SELECT item_id AS id FROM material_state WHERE kind='material_head' AND content_text=$1 ORDER BY item_id",[sourceId]);
      for(const {id} of heads){
        await this.memoryWork.withdraw(id);
        await this.materials.forget(id);
      }
      await this.memoryWork.inputs.forgetSource(sourceId);
      await tx.run("DELETE FROM pipeline_work_queue WHERE kind='source_pipeline_work' AND item_id=$1",[sourceId]);
      await tx.run("DELETE FROM connector_sync_state WHERE kind IN ('source_pipeline_binding','source_archive_version') AND item_id=$1",[sourceId]);
      await forgetCodingSource(this.store.db,sourceId);
      assertCurrent();
      await this.store.invalidation.onItemsForgotten({sourceId});
      assertCurrent();
    });
  }
}
