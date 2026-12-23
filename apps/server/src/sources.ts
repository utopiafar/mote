import type {SourcePipelineRuntime} from './source-pipelines.js';
import {createHash} from 'node:crypto';
import {z} from 'zod';
import {CONNECTIONS_REVISION,IDEAS_BASE_REVISION,LIBRARY_REVISION,bumpProjectionRevision} from './projection-revisions.js';
import {ownerRelationSchema,sourceOwnerAccountSchema,type OwnerRelation,type SourceOwnerAccount,sourceCapabilities,sourceConnectionSchema,sourceStatusSchema,sourceItemSchema,type SourceConnection,type SourceItem,type SourceItemRecord,type CaptureRecord} from '@mote/shared';
import {EvidenceStore as Store,StoreError,sha256} from './evidence-store.js';
import type {MemoryInputAuthorization} from './memory-input-authorization.js';
import {SourceContextStore} from './source-context.js';
import {availableFileAttachmentSql,readableFileSql} from './file-access.js';
import {fileAttachmentAvailable} from './file-attachments.js';
import {deleteSourceConnectionInTransaction,onSourceConnectionChanged,onSourceHeadMarkedDeleted,recordSupersedeChange} from './retirement-hooks.js';
import {SOURCE_REGISTERED_SQL,sourceHeadId,sourceVersionId,upsertRegisteredSource} from './unified-storage.js';

const uuid=(text:string)=>{const h=createHash('sha256').update(text).digest('hex');return `${h.slice(0,8)}-${h.slice(8,12)}-5${h.slice(13,16)}-a${h.slice(17,20)}-${h.slice(20,32)}`;};
type Head={capture_id:string;observed_at:string;deleted:number};
type Version={capture_id:string;hash:string};
export type SourceRegistration=z.infer<typeof sourceConnectionSchema>;
export class SourceStore {
  private pending=new Map<string,Promise<unknown>>();
  private readonly authorizationListeners=new Set<(id:string)=>void>();
  private capabilityEpoch=0;
  readonly capabilities=sourceCapabilities.clone();
  readonly contexts:SourceContextStore;
  constructor(public store:Store,public pipelines?:SourcePipelineRuntime,private readonly memoryInputs:MemoryInputAuthorization|undefined=pipelines?.memoryWork.inputs){
    this.contexts=new SourceContextStore(store);
    const origRegister=this.capabilities.register.bind(this.capabilities);
    const origUnregister=this.capabilities.unregister.bind(this.capabilities);
    this.capabilities.register=(kind,descriptor)=>{origRegister(kind,descriptor);this.capabilityEpoch++;};
    this.capabilities.unregister=kind=>{origUnregister(kind);this.capabilityEpoch++;};
  }
  authorityEpoch():number{return this.capabilityEpoch;}
  usesMemoryInputs(inputs:MemoryInputAuthorization){return this.memoryInputs===inputs;}
  private control<T>(write:()=>T,authorize?:()=>void):T{
    const db=this.store.db,own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');
    try{authorize?.();const result=write();authorize?.();if(own)db.exec('COMMIT');return result;}
    catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
  }
  listSources():SourceConnection[]{return (this.store.db.prepare(`SELECT config_json AS json FROM sources WHERE ${SOURCE_REGISTERED_SQL} ORDER BY id`).all() as {json:string}[]).map(r=>this.present(JSON.parse(r.json)));}
  getSource(id:string):SourceConnection {const row=this.store.db.prepare(`SELECT config_json AS json FROM sources WHERE id=? AND ${SOURCE_REGISTERED_SQL}`).get(id) as {json:string}|undefined;if(!row)throw new StoreError('Source not found',404);return this.present(JSON.parse(row.json));}
  register(raw:unknown,authorize?:(source:SourceRegistration)=>void):SourceConnection {
    const input=sourceConnectionSchema.parse(raw),row=this.store.db.prepare(`SELECT config_json AS json FROM sources WHERE id=? AND ${SOURCE_REGISTERED_SQL}`).get(input.id) as {json:string}|undefined,existing=row?this.present(JSON.parse(row.json)):undefined;
    return this.control(()=>{
    if(input.syncScopeVersion!==undefined||input.syncPolicyVersion!==undefined)throw new StoreError('Source synchronization version is read-only',403);
    if(input.ownerAccount)throw new StoreError('Source owner account is host-managed metadata',403);
    if(input.sourceContext)throw new StoreError('Source context is owner control plane metadata; use the source context API',403);
    if(!this.capabilities.has(input.kind))throw new StoreError('Source adapter is not installed',409);
    if(existing){if(existing.kind!==input.kind||existing.deviceId!==input.deviceId||existing.platform!==input.platform)throw new StoreError('Source identity cannot be changed',409);return existing;}
    const now=new Date().toISOString(),value={...input,syncScopeVersion:0,syncPolicyVersion:0,ownerRelationVersion:input.ownerRelation?1:undefined,createdAt:now,updatedAt:now};this.save(value);
    if(input.ownerRelation)this.contexts.annotations.syncOwnerRelation('source',input.id,input.ownerRelation);
    return this.present(value);
    },()=>authorize?.(input));
  }
  /** Source descriptions apply forward-only to subsequent Materials and new
   * processing; existing Materials, published Memories, and derived artifacts stay intact. */
  updateContext(id:string,patch:{expectedVersion:number;description:string},authorize?:()=>void){
    const db=this.store.db,own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');
    try{
      authorize?.();const result=this.contexts.set(id,patch);
      authorize?.();if(own)db.exec('COMMIT');return result.snapshot;
    }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
  }
  update(id:string,patch:{name?:string;enabled?:boolean;retention?:SourceConnection['retention'];initialSync?:'all'|'new_only';ownerRelation?:OwnerRelation|null},authorize?:(source:SourceConnection)=>void):SourceConnection {
    if('syncScopeVersion' in patch||'syncPolicyVersion' in patch)throw new StoreError('Source synchronization version is read-only',403);
    if('ownerAccount' in patch)throw new StoreError('Source owner account is host-managed metadata',403);
    const existing=this.getSource(id),{createdAt:_,updatedAt:__,status:___,capabilities:____,...fields}=existing,input=sourceConnectionSchema.parse({...fields,...patch,...('ownerRelation' in patch?{ownerRelation:patch.ownerRelation??undefined,ownerRelationVersion:(existing.ownerRelationVersion??0)+(patch.ownerRelation!==(existing.ownerRelation??null)?1:0)||undefined}:{})});
    if(input.enabled&&!this.capabilities.has(input.kind))throw new StoreError('Source adapter is not installed',409);
    const value={...existing,...input,updatedAt:new Date().toISOString()};
    // A new owner-selected history policy has no coverage until its producer
    // starts the new range; ordinary pause/resume keeps the current checkpoint.
    if((existing.initialSync??'all')!==(input.initialSync??'all')){value.syncScopeVersion=(existing.syncScopeVersion??0)+1;value.syncPolicyVersion=(existing.syncPolicyVersion??0)+1;if(value.status){const {coverage,...status}=value.status;value.status=status;}}
    const db=this.store.db,own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');
    // Source ownerRelation updates apply forward-only; existing Materials and
    // published Memories preserve the attribution under which they were created.
    try{authorize?.(existing);this.save(value,existing);
      if('ownerRelation' in patch&&patch.ownerRelation!==(existing.ownerRelation??null)){
        this.contexts.annotations.syncOwnerRelation('source',id,patch.ownerRelation??null);
      }
      authorize?.(value);if(own)db.exec('COMMIT');return this.present(value);
    }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
  }
  /** Host-only verified connector account identity; never accepted from public source APIs.
   * Applies forward-only so backfilling or updating connector account metadata does not
   * retroactively invalidate published memories, files, cards, or historical conversations. */
  updateOwnerAccount(id:string,ownerAccount:SourceOwnerAccount|undefined):SourceConnection {
    const parsed=ownerAccount===undefined?undefined:sourceOwnerAccountSchema.parse(ownerAccount);
    return this.control(()=>{
      const existing=this.getSource(id);
      if((existing.ownerAccount?.provider??undefined)===parsed?.provider&&(existing.ownerAccount?.name??undefined)===parsed?.name)return existing;
      const {ownerAccount:_,...rest}=existing;
      const value:SourceConnection={...rest,...(parsed?{ownerAccount:parsed}:{}),updatedAt:new Date().toISOString()};
      this.save(value,existing);
      return this.present(value);
    });
  }
  private present(value:SourceConnection):SourceConnection{return this.capabilities.has(value.kind)?{...value,capabilities:{...this.capabilities.describe(value),...(value.kind==='coding-agent'?{codingEvidenceFieldsVersion:1 as const}:{})}}:{...value,enabled:false,status:{...value.status,state:'error',code:'source_adapter_unavailable'}};}
  /** Notify consumers with frozen source selections in the source write transaction. */
  onAuthorizationChange(listener:(id:string)=>void){
    this.authorizationListeners.add(listener);
    return ()=>{this.authorizationListeners.delete(listener);};
  }
  /** Explicitly delete a registered source connection and retire dependent card/commitment context. */
  deleteSource(id:string):boolean{
    return this.control(()=>{
      const deleted=deleteSourceConnectionInTransaction(this.store.db,id)>0;
      if(deleted)bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,LIBRARY_REVISION,CONNECTIONS_REVISION);
      return deleted;
    });
  }
  private save(value:SourceConnection,previous?:SourceConnection){
    const {capabilities,...persisted}=value;
    upsertRegisteredSource(this.store.db,persisted as unknown as Record<string,unknown>);
    if(previous)onSourceConnectionChanged(this.store.db,value.id,previous,persisted);
    bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,LIBRARY_REVISION,CONNECTIONS_REVISION);
    if(previous&&(previous.enabled!==value.enabled||previous.retention!==value.retention||previous.syncScopeVersion!==value.syncScopeVersion||
      (previous.status?.state==='permission_required')!==(value.status?.state==='permission_required'))){
      for(const listener of this.authorizationListeners)listener(value.id);
    }
  }
  /** Read-only pin checked again inside each actual write, including queued intake. */
  assertSyncScope(id:string,expectedVersion:number){
    const value=this.getSource(id);if(!value.enabled||(value.syncScopeVersion??0)!==expectedVersion)throw new StoreError('Source synchronization scope changed',409);
    return value;
  }
  reportStatus(id:string,status:NonNullable<SourceConnection['status']>,expectedScopeVersion?:number){
    this.control(()=>{
      const value=expectedScopeVersion===undefined?this.getSource(id):this.assertSyncScope(id,expectedScopeVersion),input=sourceStatusSchema.parse(status),coverage=input.coverage??value.status?.coverage;
      const next={...value,status:{...input,...(coverage?{coverage}:{})},updatedAt:new Date().toISOString()};
      this.save(next,value);
    });
  }
  /** Explicit range/authorization changes withdraw coverage and advance the
   * durable generation even when no coverage has been published yet. */
  resetCoverage(id:string){
    this.control(()=>{
      const value=this.getSource(id),next={...value,syncScopeVersion:(value.syncScopeVersion??0)+1,updatedAt:new Date().toISOString()};
      if(value.status){const {coverage,...status}=value.status;next.status=status;}
      this.save(next,value);
    });
  }
  private item(c:CaptureRecord,current:boolean):SourceItemRecord {
    const p=c.provenance!;return {sourceId:p.sourceId,externalId:p.externalId,revision:p.revision,observedAt:c.capturedAt,modifiedAt:p.modifiedAt,title:c.windowTitle,text:p.layer==='reference'||p.deleted?'':c.ocrText,uri:p.uri,kind:c.source as SourceItem['kind'],layer:p.layer,calendar:p.calendar,mimeType:p.mimeType,deleted:p.deleted,metadata:p.metadata,document:p.document,captureId:c.id,receivedAt:c.receivedAt,current};
  }
  getItem(sourceId:string,externalId:string):SourceItemRecord|undefined {
    const head=this.store.db.prepare("SELECT content_text AS capture_id,updated_at AS observed_at,CASE WHEN current=0 THEN 1 ELSE 0 END AS deleted FROM connector_sync_state WHERE kind='source_head' AND item_id=? AND revision=?").get(sourceId,externalId) as Head|undefined;
    if(!head)return;const c=this.store.evidence([head.capture_id])[0];return c?{...this.item(c,true),deleted:Boolean(head.deleted)}:undefined;
  }
  history(sourceId:string,externalId:string):SourceItemRecord[] {
    const head=this.getItem(sourceId,externalId);
    const rows=this.store.db.prepare("SELECT content_text AS capture_id FROM connector_sync_state WHERE kind='source_version' AND item_id=? AND revision=? ORDER BY rowid DESC LIMIT 100").all(sourceId,externalId) as {capture_id:string}[];
    return this.store.evidence(rows.map(r=>r.capture_id)).map(c=>this.item(c,c.id===head?.captureId));
  }
  private async serialized<T>(sourceId:string,run:()=>Promise<T>):Promise<T> {
    const prior=this.pending.get(sourceId)??Promise.resolve();
    const task=prior.catch(()=>{}).then(run);this.pending.set(sourceId,task);
    try{return await task;}finally{if(this.pending.get(sourceId)===task)this.pending.delete(sourceId);}
  }
  async upsert(sourceId:string,raw:unknown,authorize?:()=>void,transaction?:(result:{id:string;duplicate:boolean})=>void) {
    return (await this.serialized(sourceId,()=>this.commitBatch(sourceId,[sourceItemSchema.parse(raw)],authorize,transaction))).receipts[0];
  }
  async upsertBatch(sourceId:string,raw:unknown,authorize?:()=>void,transaction?:(result:{id:string;duplicate:boolean},index:number)=>void) {
    const items=z.array(sourceItemSchema).min(1).parse(raw);
    const identities=new Set<string>();
    for(const item of items){const key=JSON.stringify([item.externalId,item.revision]);if(identities.has(key))throw new StoreError('Batch contains duplicate source revisions',409);identities.add(key);}
    return this.serialized(sourceId,()=>this.commitBatch(sourceId,items,authorize,transaction));
  }
  private async commitBatch(sourceId:string,items:SourceItem[],authorize?:()=>void,transaction?:(result:{id:string;duplicate:boolean},index:number)=>void) {
    const source=this.getSource(sourceId);
    const validate=()=>{authorize?.();const current=this.getSource(sourceId);if(!current.enabled)throw new StoreError('Source is paused',409);for(const item of items){
      if(Date.parse(item.observedAt)>Date.now()+86400000)throw new StoreError('Observation cannot be in the future');
      if(current.retention==='reference'&&item.layer!=='reference')throw new StoreError('This source accepts references only',409);
    }};validate();
    if(this.pipelines){
      const selected=this.pipelines.select(source);
      if(selected?.storage==='conversation'){
        if(transaction)throw new StoreError('Record transaction callbacks are unavailable for conversation sources',409);
        return (await this.pipelines.receiveAsync(source,items,validate))!;
      }
    }
    const plans=items.map(item=>{
      const {observedAt,...semantic}=item,hash=sha256(JSON.stringify(semantic));
      const prior=this.store.db.prepare("SELECT content_text AS capture_id,json_extract(metadata_json,'$.hash') AS hash FROM connector_sync_state WHERE kind='source_version' AND item_id=? AND revision=? AND json_extract(metadata_json,'$.revision')=?").get(sourceId,item.externalId,item.revision) as Version|undefined;
      if(prior&&prior.hash!==hash)throw new StoreError('Revision already has different content',409);
      const id=prior?.capture_id??uuid(JSON.stringify([sourceId,item.externalId,item.revision]));
      const existing=prior?this.store.db.prepare('SELECT payload_json AS json FROM items WHERE id=? AND fingerprint IS NOT NULL AND deleted_at IS NULL').get(id):undefined;
      if(prior&&!existing)throw new StoreError('This revision was removed from the archive',410);
      const provenance={sourceId,externalId:item.externalId,revision:item.revision,layer:item.layer,mimeType:item.mimeType,uri:item.uri,modifiedAt:item.modifiedAt,calendar:item.calendar,deleted:item.deleted,metadata:item.metadata,document:item.document};
      return {item,hash,id,prior,capture:existing?JSON.parse(String(existing.json)):{id,deviceId:source.deviceId,deviceName:source.name,platform:source.platform,capturedAt:observedAt,durationMs:0,appId:`mote.source.${source.kind}`,appName:source.name,windowTitle:item.title,ocrText:item.deleted||item.layer==='reference'?'':item.text,source:item.kind,provenance,privacy:{excluded:false,redacted:false,mode:'none'}}};
    });
    const receipts=await this.store.ingestBatch(plans.map(p=>p.capture),(ack,index)=>{
      const {id,item,hash,prior}=plans[index];
      if(!prior){
        const head=this.store.db.prepare("SELECT content_text AS capture_id,updated_at AS observed_at,CASE WHEN current=0 THEN 1 ELSE 0 END AS deleted FROM connector_sync_state WHERE kind='source_head' AND item_id=? AND revision=?").get(sourceId,item.externalId) as Head|undefined;
        const observedIso=new Date(item.observedAt).toISOString();
        this.store.db.prepare("INSERT INTO connector_sync_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'source_version',?,?,?,1,?,?)").run(sourceVersionId(sourceId,item.externalId,item.revision),sourceId,item.externalId,id,JSON.stringify({revision:item.revision,hash}),observedIso,observedIso);
        if(!ack.duplicate)this.memoryInputs?.receive({sourceId,inputKey:id,captureId:id},!item.deleted);
        if(!head||Date.parse(item.observedAt)>=Date.parse(head.observed_at)){
          this.store.db.prepare("INSERT INTO connector_sync_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'source_head',?,?,'{}',?,?,?) ON CONFLICT(id) DO UPDATE SET content_text=excluded.content_text,current=excluded.current,created_at=excluded.created_at,updated_at=excluded.updated_at").run(sourceHeadId(sourceId,item.externalId),sourceId,item.externalId,id,item.deleted?0:1,observedIso,observedIso);
          if(head){this.store.invalidateMemoryEvidence(head.capture_id);if(item.deleted){this.store.invalidateConversationAnswers(this.store.db.prepare("SELECT content_text AS capture_id FROM connector_sync_state WHERE kind='source_version' AND item_id=? AND revision=?").all(sourceId,item.externalId).map(row=>String(row.capture_id)),'retired');onSourceHeadMarkedDeleted(this.store.db,[head.capture_id,id]);}recordSupersedeChange(this.store.db,head.capture_id);}
        }
        bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,LIBRARY_REVISION);
      }
      transaction?.(ack,index);
    },validate);
    return {receipts:receipts.map((ack,index)=>({id:ack.id,sourceId,externalId:items[index].externalId,revision:items[index].revision,duplicate:ack.duplicate}))};
  }
  listItems(args:{sourceIds?:readonly string[];sourceId?:string;deviceId?:string;kind?:string;after?:string;before?:string;limit?:number;cursor?:string;includeDeleted?:boolean;collectedOrder?:boolean}={}) {
    const clauses=["h.kind='source_head'",'c.id=h.content_text','c.fingerprint IS NOT NULL','c.deleted_at IS NULL'],values:(string|number)[]=[];
    clauses.push("(EXISTS(SELECT 1 FROM file_control_state own WHERE own.id='fv:'||c.id AND own.kind='file_version') OR NOT EXISTS(SELECT 1 FROM evidence_links l JOIN file_control_state parent ON parent.id='fv:'||l.owner_id AND parent.kind='file_version' WHERE l.owner_type='file' AND l.target_type='item' AND l.target_id=c.id AND l.role='file_evidence'))");
    clauses.push(`(NOT EXISTS(SELECT 1 FROM file_control_state v WHERE v.id='fv:'||c.id AND v.kind='file_version') OR ${readableFileSql('c.id')})`);
    clauses.push(availableFileAttachmentSql(this.store.db,'c.id'));
    if(args.sourceId){clauses.push('h.item_id=?');values.push(args.sourceId);}
    if(args.sourceIds!==undefined){clauses.push('h.item_id IN (SELECT value FROM json_each(?))');values.push(JSON.stringify(args.sourceIds));}
    if(args.deviceId){clauses.push('c.device_id=?');values.push(args.deviceId);}
    if(!args.includeDeleted)clauses.push('h.current=1');
    if(args.kind){clauses.push("json_extract(c.payload_json,'$.source')=?");values.push(args.kind);}
    // context_at / context_end are resolved centrally via resolveCaptureEventTime (including calendar schedules and inferred dates).
    const sort=args.collectedOrder?"c.occurred_at":"c.context_at";
    const start=args.collectedOrder?sort:"c.context_at",end=args.collectedOrder?sort:"COALESCE(c.context_end,c.context_at)";
    if(args.after){clauses.push(`julianday(${end})>=julianday(?)`);values.push(args.after);}
    if(args.before){clauses.push(`julianday(${start})<julianday(?)`);values.push(args.before);}
    let position:{at:string;id:string}|undefined;
    if(args.cursor){try{position=z.object({at:z.string().datetime(),id:z.string().uuid()}).parse(JSON.parse(Buffer.from(args.cursor,'base64url').toString()));}catch{throw new StoreError('Invalid source cursor');}clauses.push(`(${sort}<? OR (${sort}=? AND c.id>?))`);values.push(position.at,position.at,position.id);}
    const limit=Math.max(1,Math.min(args.limit??50,200));
    const rows:{id:string;context_at:string;deleted:number}[]=[];
    for(const value of this.store.db.prepare(`SELECT c.id,${sort} AS context_at,CASE WHEN h.current=0 THEN 1 ELSE 0 END AS deleted,json_extract(v.metadata_json,'$.manifest.item.document.attachmentOf') AS attachment FROM items c JOIN connector_sync_state h ON c.id=h.content_text AND h.kind='source_head' LEFT JOIN file_control_state v ON v.id='fv:'||c.id AND v.kind='file_version' WHERE ${clauses.join(' AND ')} ORDER BY ${sort} DESC,c.id`).iterate(...values)){
      if(value.attachment&&!fileAttachmentAvailable(this.store,String(value.id)))continue;
      rows.push({id:String(value.id),context_at:String(value.context_at),deleted:Number(value.deleted)});if(rows.length>limit)break;
    }
    const items=rows.slice(0,limit).flatMap(r=>this.store.evidence([r.id]).map(c=>({...this.item(c,true),deleted:Boolean(r.deleted)})));
    const last=rows.slice(0,limit).at(-1);return {items,nextCursor:rows.length>limit&&last?Buffer.from(JSON.stringify({at:last.context_at,id:last.id})).toString('base64url'):null};
  }
  summary(){const layers=this.store.db.prepare("SELECT COALESCE(json_extract(payload_json,'$.provenance.layer'),'original') AS layer,COUNT(*) AS count FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL GROUP BY layer").all();return {sources:this.listSources().length,layers,originals:'Authored text and source snapshots are retained in SQLite; referenced remote originals are never fetched implicitly.',index:'FTS5 plus optional embeddings',history:'Immutable revisions with a current pointer; original source deletion is recorded separately.'};}
}
