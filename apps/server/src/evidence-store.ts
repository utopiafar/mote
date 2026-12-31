import {DatabaseError} from 'pg';
import {retireCardEvidence} from './assistant-card-storage.js';
import {retireCommitmentEvents} from './assistant-commitment-storage.js';
import {invalidateTaskEvidenceDb} from './task-evidence.js';
import {canonicalFingerprintJson} from '@mote/shared/fingerprints';
import { createHash } from 'node:crypto';
import {readdir,stat} from 'node:fs/promises';
import {lstatSync,realpathSync} from 'node:fs';
import { join } from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {isHistoricalContentBackfill} from '@mote/shared';
import {systemEventText,sourceContentTime,resolveCaptureEventTime,resolveFileRule,evidenceDependenciesSchema,capturePolicySchema,defaultCapturePolicy,resolveScreenImageProcessing,type FilePolicy} from '@mote/shared';
import { captureSchema, captureOcrState, type CapturePreview, type OcrState, type CaptureInput, type CaptureRecord, type Heartbeat, type DeviceRecord, type Activity } from '@mote/shared';
import {isStateExtension,samples as stateSamples} from '@mote/shared/state-series';
import {z} from 'zod';
import {inspectImageHeader} from './asset-work.js';
import {AssetStore,SMALL_BLOB_FAST_PATH_BYTES} from './assets.js';
import {captureLibraryVersion} from './capture-library-version.js';
import {CAPTURE_BATCH_MAX_BYTES} from './capture-limits.js';
import {captureSessionMembersSql} from './capture-session-members.js';
import {compressRawUiTree,hydrateRawUiTree,writeRawUiTree,type CompressedTree} from './cold-payloads.js';
import {retainConversationRoots} from './conversation-retention.js';
import {DeletionService} from './deletion-service.js';
import {yieldTurn} from './event-loop-yield.js';
import {EvidenceArchive,observationKey} from './evidence-archive.js';
import {retireAnchors} from './evidence-dependencies.js';
import {invalidateEvidenceHistory,insightRecord,readInsights} from './evidence-history.js';
import {captureRangeSql,historicalCaptureSql,visibleCaptureSql} from './file-access.js';
import {preferBrowserReading} from './browser-evidence-storage.js';
import {moteText} from './i18n.js';
import {InvalidationCoordinator} from './invalidation-coordinator.js';
import {LEXICAL_SCORE_TEXT_LIMIT,rankDocuments} from './lexical-bm25.js';
import {mediaActivity,type MediaActivityRange} from './media-activity.js';
import {revokeMemoryEvidence} from './memory-evidence-revocation.js';
import {prepareMemoryOriginalRelease,releasedOriginalIdsForScope,type ReleasedMemoryOriginal} from './memory-original-retention.js';
import {MobileLayoutQueue} from './mobile-layout-parsers/queue.js';
import {PgDatabase,type PgTransaction} from './pg-database.js';
import {broadenedTextSearch,textSearch} from './text-search.js';
import {dirtyObservationGroups,lockEvidence,PgParams,removeArtifacts,writeChanges} from './pg-evidence.js';
import {ManagedPostgresRuntime,type ManagedPostgresOptions} from './pg-runtime.js';
import {installPgEpoch8Schema,verifyVaultIdentity} from './pg-schema.js';
import {centralOcrState,centralOcrStatusSql} from './plugins/central-ocr-state.js';
import {privateDirectory} from './private-storage.js';
import {bumpDeviceContactRevision,bumpProjectionRevision,projectionFence,workspaceProjectionFence,
  LIBRARY_REVISION,IDEAS_BASE_REVISION,MEMORY_RESULTS_REVISION,CONNECTIONS_REVISION,PLUGIN_BUILDS_REVISION} from './projection-revisions.js';
import {StorageLedger,type StorageMeters} from './storage-ledger.js';
import {StoreError} from './store-error.js';
import {vaultStorageMeters} from './vault-storage-meters.js';

/** Exact provider-field projection. Original transport JSON stays immutable;
 * all textual readers share this surface and its stable quotation offsets.
 * Notification contents remain untrusted third-party evidence. */
function notificationEvidenceText(record:Pick<CaptureInput,'source'|'ocrText'|'metadata'>){
  if(record.source!=='notification'||!record.metadata?.notification)return record.ocrText;
  return JSON.stringify({notification:record.metadata.notification,...(record.ocrText?{capturedText:record.ocrText}:{})});
}
/** Human-readable notification text for semantic embeddings, excluding
 * activity-only notifications and raw transport identifiers. */
export function notificationEmbeddingText(record:Pick<CaptureInput,'source'|'privacy'|'metadata'>){
  if(record.source!=='notification'||record.privacy?.collection==='activity')return '';
  const n=record.metadata?.notification;
  if(!n||n.action==='removed')return '';
  return [n.title,n.text,n.bigText,n.subText,...(n.textLines??[])]
    .map(value=>typeof value==='string'?value.trim():'')
    .filter(Boolean)
    .join('\n');
}
export function hasIndexableCaptureText(record:Pick<CaptureInput,'source'|'ocrText'|'privacy'|'metadata'>){
  if(record.source==='activity')return false;
  return Boolean(record.ocrText?.trim()||notificationEmbeddingText(record));
}
const SUBSTANTIVE_TEXT=/[\p{L}\p{N}]{2,}/u;
const SYSTEM_DESKTOP_NOISE=/^(?:desktop|windows desktop|program manager|screen ?\d*|untitled|wallpaper|lock screen|screensaver|壁纸|桌面|任务栏|锁屏|屏保)$/iu;
/** High-signal gate for automatic vectorization. A vector over a body-less
 * timing fragment or a bare desktop label costs storage and returns noise. */
export function hasHighSignalVectorText(text:string){
  const body=text.replace(/\s+/g,' ').trim();
  if(!body||SYSTEM_DESKTOP_NOISE.test(body))return false;
  return SUBSTANTIVE_TEXT.test(body);
}
export {StoreError};
// Activity-only observations can carry timing, app identity and telemetry.
// The shared capture schema separately validates media and notification fields.
const activityMetadata=new Set([
 'version','observedAt','collector','device','state','observation','capture','captureObservation',
 'appVersionName','appVersionCode','activityName','screenWidth','screenHeight','densityDpi',
]);
export function assertActivityMetadata(input:CaptureInput){
  if(input.privacy.collection!=='activity')return;
  const metadata=input.metadata;
  if(Object.keys(metadata??{}).some(key=>!activityMetadata.has(key)&&
    !(key==='media'&&input.source==='media')&&!(key==='notification'&&input.source==='notification'))||
    Object.keys(metadata?.capture??{}).some(key=>key!=='intervalMs'))
    throw new StoreError('Activity collection cannot contain content metadata',400);
}
export const sha256 = (v:Buffer|string) => createHash('sha256').update(v).digest('hex');
export type Range = {capturedOrder?:boolean;sources?:CaptureInput['source'][];sourceIds?:readonly string[];sourceId?:string;projectKey?:string;repositoryKey?:string;provider?:string;sessionId?:string;includeTotal?:boolean;after?:string;before?:string;deviceId?:string;appId?:string;source?:CaptureInput['source'];collection?:'content'|'activity';limit?:number;cursor?:string;ocrStatus?:OcrState['status']};
type VerifiedBlob = {hash:string;bytes:number;mime:string};
// Android compares the version of the complete original. Compute it before
// taking the write lock so browsing a page never needs to inflate its trees.
function hotPayload(input:CaptureInput,blobHash:string|null){
  const {imageBase64:_,imageMime:__,...capture}=input;
  if(!capture.metadata?.rawUiTree)return {json:JSON.stringify(capture),deviceMetadata:capture.metadata};
  const {rawUiTree,...deviceMetadata}=capture.metadata;
  const rawUiTreeCold={libraryVersion:captureLibraryVersion(capture,blobHash),blobHash:blobHash??undefined};
  return {json:JSON.stringify({...capture,metadata:{...deviceMetadata,rawUiTreeCold}}),deviceMetadata};
}
type Prepared = {
  input:CaptureInput;
  payload:ReturnType<typeof hotPayload>;
  tree:CompressedTree;
  verifiedBlob?:VerifiedBlob;
  install?:(signal?:AbortSignal)=>Promise<{release:()=>Promise<void>}>;
  fingerprint:string;
  receivedAt?:string;
};
// Media evidence is searchable without rewriting the original screenshot OCR.
function searchText(record:Pick<CaptureInput,'appId'|'appName'|'windowTitle'|'ocrText'|'mood'|'metadata'>) {
  return [record.appId,record.appName,record.windowTitle,record.ocrText,record.mood,
    record.metadata?.noteOrigin?.text,record.metadata?.noteOrigin?.url,
    ...Object.values(record.metadata?.notification??{}).flat(), ...Object.values(record.metadata?.deviceEvent??{}),
    ...(record.metadata?.media?.sessions??[]).flatMap(s=>[s.appId,s.appName,s.title,s.artist,s.album,s.displaySubtitle,s.mediaId])].filter(Boolean).join('\n');
}
/** App identity leads the indexed text. It stays recallable, but relevance is
 * scored on the remaining body so one app label cannot outrank real content. */
function searchMetaText(record:Pick<CaptureInput,'appId'|'appName'>){
  return [record.appId,record.appName].filter(Boolean).join('\n');
}

type StoreOptions=Omit<ManagedPostgresOptions,'dataDir'>&{central?:boolean;embeddingEnabled?:boolean;maintenance?:boolean;backfillDays?:number};
async function captureSettings(tx:PgTransaction){
  const config=await tx.all<{key:string;value:string}>(`SELECT key,value FROM runtime_state WHERE key IN
    ('capture-policy-effective','perception-effective','image-file-policy-effective') FOR SHARE`);
  return new Map(config.map(r=>[r.key,JSON.parse(r.value)]));
}
type CaptureBatchMember={registered:boolean;settings:Awaited<ReturnType<typeof captureSettings>>;occurredAt?:string};
function notificationIdentity(input:CaptureInput){
  return input.platform==='ios'&&input.source==='notification'&&input.metadata?.notification?.action==='posted'
    ?input.metadata.notification.notificationKey:undefined;
}
function captureLocks(input:CaptureInput){
  const key=notificationIdentity(input);
  return key?[input.id,JSON.stringify([input.deviceId,key])]:[input.id];
}

export type CaptureFence={signal:AbortSignal;assertCurrent:()=>void};

// PostgreSQL text and jsonb cannot represent NUL or isolated surrogates.
// Inspect the parsed values, including JSON keys, before admitting any bytes.
export function checkCaptureText(value:unknown):void{
  if(typeof value==='string'){
    if(/[\u0000\ud800-\udfff]/u.test(value))throw new StoreError('Capture contains unsupported text',400);
  }else if(value&&typeof value==='object'){
    for(const [key,item] of Object.entries(value)){checkCaptureText(key);checkCaptureText(item);}
  }
}

type Ack={id:string;duplicate:boolean;blobHash:string|null;indexingStatus:string};
type MemoryPin={version?:number;fingerprint:string};
type CaptureRow={id:string;search_text:string;payload_json:CaptureInput;created_at:Date;asset_hash:string|null;mime:CaptureRecord['imageMime'];
  index_status:CaptureRecord['indexingStatus'];summary:string|null;fingerprint:string;original_fingerprint:string|null;
  deleted_at:Date|null;observation_key:string;ocr_result?:string;ocr_kind?:string;file_index?:string;central_ocr_status?:NonNullable<CaptureInput['ocr']>['status']};

export class EvidenceStore {
  private static readonly countedCapture='fingerprint IS NOT NULL AND deleted_at IS NULL AND NOT privacy_excluded';
  captureInputReceived?:(input:CaptureInput)=>void|Promise<void>;
  readonly archive:EvidenceArchive;
  readonly assets:AssetStore;
  private readonly ledger:StorageLedger;
  readonly deletion:DeletionService;
  readonly invalidation:InvalidationCoordinator;
  private readonly layouts:MobileLayoutQueue;
  private evidenceInvalidationListeners=new Set<(evidenceIds:readonly string[]|undefined,deleted:boolean|'retired'|undefined)=>void|Promise<void>>();
  onEvidenceInvalidated(listener:(evidenceIds:readonly string[]|undefined,deleted:boolean|'retired'|undefined)=>void|Promise<void>):()=>void{
    this.evidenceInvalidationListeners.add(listener);
    return ()=>{this.evidenceInvalidationListeners.delete(listener);};
  }

  private constructor(readonly directory:string,readonly db:PgDatabase,private readonly options:StoreOptions,
      private readonly runtime:ManagedPostgresRuntime,private readonly releaseCentral?:()=>Promise<void>){
    this.invalidation=new InvalidationCoordinator(db);
    this.assets=new AssetStore(this);
    this.ledger=new StorageLedger(db);
    this.ledger.registerAll(vaultStorageMeters);
    this.archive=new EvidenceArchive(this);
    this.layouts=new MobileLayoutQueue(db);
    this.deletion=new DeletionService(db,{invalidation:this.invalidation,beforeHide:async(ids,mode,preserveDialogue)=>{
      if(preserveDialogue)await retainConversationRoots(this,ids);
      const retained:Record<string,string>={};
      for(const id of ids){
        const receipt=await prepareMemoryOriginalRelease(this,id,mode);
        await revokeMemoryEvidence(db,[id],true,receipt);
        Object.assign(retained,receipt?.memoryFingerprints);
      }
      return retained;
    }});
    this.invalidation.subscribe('itemsDeleted',e=>this.signalInvalidation(e.captureIds,true));
    this.invalidation.subscribe('itemsForgotten',e=>this.signalInvalidation(e.captureIds,true));
  }
  static async open(directory:string,options:StoreOptions={}){
    for(const path of [join(directory,'files'),join(directory,'files','objects')]){
      const entry=lstatSync(path,{throwIfNoEntry:false});
      if(entry&&(!entry.isDirectory()||entry.uid!==process.getuid?.()))throw new StoreError('Asset storage requires an owned directory',409);
    }
    const runtime=new ManagedPostgresRuntime({...options,dataDir:directory});
    runtime.assertCleanStart();
    // External vaults must be provisioned. Never create or modify an external
    // database before verifying its binding under the schema lock.
    if(!runtime.databaseUrl)await runtime.start();
    const db=new PgDatabase(runtime.poolConfig);
    let releaseCentral;
    try{
      if(options.central&&runtime.databaseUrl)releaseCentral=await db.claimCentral();
      privateDirectory(directory);
      runtime.hasPgVector=await installPgEpoch8Schema(db,{directory,external:!!runtime.databaseUrl,hasPgVector:runtime.databaseUrl?undefined:runtime.hasPgVector});
      // Reopening interrupted installations must preserve the same observation
      // groups as ingest. Lock only the missing keys, in bounded pages.
      for(;;){
        const repaired=await db.transaction(async tx=>{
          const rows=await tx.all<{id:string;payload_json:CaptureInput}>(`SELECT id,payload_json FROM items
            WHERE fingerprint IS NOT NULL AND observation_key IS NULL AND deleted_at IS NULL AND payload_json->>'id'=id
            ORDER BY id LIMIT 256 FOR UPDATE`);
          if(!rows.length)return 0;
          return (await tx.run(`UPDATE items i SET observation_key=v.key
            FROM unnest($1::text[],$2::text[]) AS v(id,key) WHERE i.id=v.id`,
            [rows.map(r=>r.id),rows.map(r=>observationKey(r.payload_json))])).changes;
        });
        if(repaired<256)break;
      }
      // Recover stale export receipts after an interrupted Material removal.
      // The host must never remove the owner's external Markdown files.
      await db.run(`DELETE FROM outbound_exports e WHERE e.kind='outbound_export_item'
        AND NOT EXISTS (SELECT 1 FROM material_state m WHERE m.id='mh:'||e.item_id AND m.kind='material_head')`);
      return new EvidenceStore(directory,db,options,runtime,releaseCentral);
    }catch(error){
      try{await db.close();}finally{await releaseCentral?.();await runtime.stop();}
      throw error;
    }
  }
  async borrowForCentral(directory:string,databaseUrl?:string){
    this.assertOpen();
    if(realpathSync(directory)!==realpathSync(this.directory)||
        (databaseUrl!==undefined&&new ManagedPostgresRuntime({dataDir:directory,databaseUrl}).databaseUrl!==this.runtime.databaseUrl))
      throw Object.assign(new StoreError('Borrowed store does not match the configured vault',409),{code:'MOTE_PG_VAULT_MISMATCH'});
    await verifyVaultIdentity(this.db,directory);
    return this.runtime.databaseUrl?this.db.claimCentral():undefined;
  }
  get hasPgVector(){return this.runtime.hasPgVector;}
  private closing?:Promise<void>;
  assertOpen(){
    if(this.closing)throw new StoreError('Vault storage is unavailable',503);
  }
  close(){return this.closing??=this.shutdown();}
  private async shutdown(){
    try{await this.layouts.close();await this.ledger.drain();}
    finally{try{await this.db.close();}finally{await this.releaseCentral?.();await this.runtime.stop();}}
  }
  private signalInvalidation(ids:readonly string[]|undefined,deleted:boolean|'retired'){
    const publish=async()=>{for(const listener of this.evidenceInvalidationListeners)await listener(ids,deleted);};
    if(this.db.inTransaction)this.db.afterCommit(publish);
    else return publish();
  }
  private normalizeOcrOutput(kind:string,json:string):string|undefined {
    try {
      const value=JSON.parse(json) as Record<string,unknown>;
      if(kind==='perception_result')return JSON.stringify(value);
      if(kind!=='image_product'||value.kind!=='ocr')return undefined;
      const transcript=value.payload as {segments?:Array<{text?:unknown}>}|undefined;
      if(!transcript||!Array.isArray(transcript.segments))return undefined;
      const text=transcript.segments.map(segment=>typeof segment.text==='string'?segment.text:'').filter(Boolean).join('\n');
      const {payload:_,...metadata}=value;
      return JSON.stringify({...metadata,text,transcript});
    } catch {return undefined;}
  }
  private normalizeCapture(input:CaptureInput):CaptureInput {
    input.capturedAt=new Date(input.capturedAt).toISOString();
    assertActivityMetadata(input);
    if(input.metadata?.ownerDescription!==undefined)throw new StoreError('Owner descriptions must pass through the private ingress context boundary');
    if(input.metadata?.uiPage?.version===3){
      input.metadata.observedAt=new Date(input.metadata.observedAt).toISOString();
      input.metadata.uiPage.observations.firstAt=new Date(input.metadata.uiPage.observations.firstAt).toISOString();
      input.metadata.uiPage.observations.lastAt=input.capturedAt;
    }
    if(input.stateSeries)for(const sample of input.stateSeries.samples)sample.at=new Date(sample.at).toISOString();
    if(Date.parse(input.stateSeries?.samples.at(-1)?.at??input.capturedAt)>Date.now()+86_400_000)throw new StoreError('Capture timestamp is more than one day in the future');
    return input;
  }
  async prepare(raw:unknown):Promise<Prepared> {
    return this.prepareSyncCapture(captureSchema.parse(raw));
  }
  /** Private ingress supplies the already parsed capture fields. Sync's
   * image-presence rules ran on the wire item, including blobSha256. */
  async prepareSyncCapture(parsed:CaptureInput,blobSha256?:string):Promise<Prepared> {
    const input=this.normalizeCapture(parsed);
    const {imageBase64,...fields}=input;
    checkCaptureText(fields);
    const limit=8*1024*1024;
    if(blobSha256){
      if((await this.assets.get(blobSha256)).bytes>limit)throw new StoreError('Image exceeds 8 MiB',413);
      // The transport holds the pin until settlement. Verify the original
      // outside the write lock and pass only its reference into insert().
      const bytes=await this.assets.read(blobSha256);
      await inspectImageHeader(bytes,input.imageMime,true);
      return this.preparedCapture(input,{hash:blobSha256,bytes:bytes.length,mime:input.imageMime!});
    }
    if(!input.imageBase64)return this.preparedCapture(input);
    if(!/^[A-Za-z0-9+/]*={0,2}$/.test(input.imageBase64)||input.imageBase64.length%4!==0)throw new StoreError('Invalid base64 image');
    const bytes=Buffer.from(input.imageBase64,'base64');
    if(bytes.length>limit)throw new StoreError('Image exceeds 8 MiB',413);
    await inspectImageHeader(bytes,input.imageMime,true);
    const small=bytes.length<=SMALL_BLOB_FAST_PATH_BYTES?this.assets.prepareSmall(bytes,undefined,input.imageMime):undefined;
    const hash=small?.hash??sha256(bytes);
    const prepared=this.preparedCapture(input,{hash,bytes:bytes.length,mime:input.imageMime!});
    prepared.install=small?.install??(async()=>this.assets.putParts([bytes],bytes.length,hash));
    return prepared;
  }
  private preparedCapture(input:CaptureInput,verifiedBlob?:VerifiedBlob):Prepared {
    const {imageBase64:_,...original}=input,blobHash=verifiedBlob?.hash??null;
    // Fingerprints, intake observers and queue admission see the original input.
    return {input:original,verifiedBlob,fingerprint:sha256(canonicalFingerprintJson({...original,blobHash})),
      payload:hotPayload(original,blobHash),tree:compressRawUiTree(original.metadata?.rawUiTree)};
  }
  private async installOriginal(p:Prepared,releases:Array<()=>Promise<void>>,signal?:AbortSignal){
    if(!p.install)return;
    if(await this.db.get("SELECT 1 FROM items WHERE id=$1 UNION ALL SELECT 1 FROM changes WHERE id=$1 AND operation='delete' LIMIT 1",[p.input.id]))return;
    releases.push((await p.install(signal)).release);
    p.install=undefined;
  }
  async projectOriginalText<T>(raw:CaptureInput,admit:()=>T|Promise<T>){
    if(!this.db.inTransaction)throw new StoreError('Original text projection requires a transaction');
    const input=this.normalizeCapture(captureSchema.parse(raw));
    if(input.imageBase64||input.imageMime||!input.ocrText.trim())throw new StoreError('Expected original text without an image');
    return this.db.transaction(async tx=>{
      await this.insert(tx,this.preparedCapture(input),false);
      return admit();
    });
  }
  deferLayoutOutputs(){return this.layouts.pause();}
  flushLayoutOutputs(){return this.layouts.flushAsync();}
  flushLayoutOutputsAsync(){return this.layouts.flushAsync();}

  private async insert(tx:PgTransaction,p:Prepared,automatic=true,batch?:CaptureBatchMember):Promise<Ack>{
    const {input,verifiedBlob,fingerprint}=p,{id,source,deviceId,platform,appId,provenance:prov}=input;
    const notificationKey=notificationIdentity(input);
    if(!batch)await lockEvidence(tx,captureLocks(input));
    const prior=await tx.get<CaptureRow>('SELECT * FROM items WHERE id=$1 FOR UPDATE',[id]);
    if(prior?.deleted_at||(!prior&&await tx.get("SELECT 1 FROM changes WHERE id=$1 AND operation='delete'",[id])))
      throw new StoreError('This event was deleted; queued retries cannot restore it.',410);
    const hash=verifiedBlob?.hash??null;
    const time=resolveCaptureEventTime(input),key=observationKey(input),text=searchText(input);
    if(prior){
      const duplicate={id,duplicate:true,blobHash:prior.asset_hash,indexingStatus:prior.index_status};
      if(prior.fingerprint===fingerprint||prior.original_fingerprint===fingerprint)return duplicate;
      if(!prior.fingerprint)throw new StoreError('Item identity conflict',409);
      const original=await hydrateRawUiTree(tx,prior.payload_json);
      if(input.stateSeries){
        if(isStateExtension(original,input)){
          await tx.run(`UPDATE items SET payload_json=$2,fingerprint=$3,body_text=$4,content_text=$5,search_text=$5,
            context_at=$6,context_end=$7,occurred_end=$7,event_time_basis=$8,time_basis=$8,observation_key=$9,
            embedding=NULL,embedding_model=NULL,updated_at=now() WHERE id=$1`,
            [id,p.payload.json,fingerprint,input.ocrText,text,time.effectiveAt,time.effectiveEnd,time.basis,key]);
          await this.layouts.updatePendingFingerprint(id,prior.fingerprint,fingerprint);
          await this.changed(tx,id,[prior.observation_key,key]);
          return duplicate;
        }
        if(isStateExtension(input,original))return duplicate;
      }
      const immutable=({imageBase64:_,ocr:_ocr,ocrText:_text,...fields}:CaptureInput)=>fields;
      const previous=captureSchema.innerType().parse({...original,imageMime:prior.mime??undefined});
      if(input.ocr?.status!=='pending'||!['completed','failed'].includes(previous.ocr?.status??'')||
          hash!==prior.asset_hash||!isDeepStrictEqual(immutable(input),immutable(previous)))
        throw new StoreError('Event ID already exists with different content',409);
      await tx.run('UPDATE items SET original_fingerprint=coalesce(original_fingerprint,$2) WHERE id=$1',[id,fingerprint]);
      return duplicate;
    }
    if(notificationKey){
      const stored=await tx.get<CaptureRow>(`SELECT id,asset_hash,index_status FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL
        AND device_id=$1 AND platform='ios' AND capture_source='notification'
        AND payload_json#>>'{metadata,notification,notificationKey}'=$2 LIMIT 1`,[deviceId,notificationKey]);
      if(stored)return {id:stored.id,duplicate:true,blobHash:stored.asset_hash,indexingStatus:stored.index_status};
    }
    if(verifiedBlob&&(p.install||input.imageMime!==verifiedBlob.mime||
      !await tx.get('SELECT hash FROM assets WHERE hash=$1 AND bytes=$2 FOR SHARE',[hash,verifiedBlob.bytes])))
      throw new StoreError('Verified capture asset unavailable',409);
    const indexable=hasIndexableCaptureText(input),status=this.hasPgVector&&this.options.embeddingEnabled&&indexable?'pending':'text_ready';
    const at=p.receivedAt??new Date().toISOString(),deviceHash=sha256(JSON.stringify(deviceId));
    const settings=batch?.settings??await captureSettings(tx);
    const policy=capturePolicySchema.parse(settings.get('capture-policy-effective')??defaultCapturePolicy());
    const mode=resolveScreenImageProcessing(policy,{platform,appId});
    const saved=settings.get('image-file-policy-effective') as {revision:string;policy:FilePolicy}|undefined;
    const imageSource='screen:'+deviceHash,rule=saved&&resolveFileRule(saved.policy,imageSource,input.imageMime??'');
    const profile=saved?.policy.profiles.find(p=>p.id===rule?.profileId);
    const imagePolicy=saved&&profile?{revision:saved.revision,rule,profile,services:saved.policy.services.filter(s=>s.id===profile.serviceId||s.id===profile.modelServiceId)}:null;
    const central=source==='screen'&&hash?centralOcrState({state:'waiting'},settings.get('perception-effective')?.enabled!==false).status:null;
    let parent='';
    if(prov?.uri)try{
      const url=new URL(prov.uri);url.search='';url.hash='';url.pathname=url.pathname.slice(0,url.pathname.lastIndexOf('/')+1);parent=url.href;
    }catch{/* Opaque identifiers have no catalog parent. */}
    const fields={
      id,kind:'capture',modality:source==='note'?'document':source==='file'||hash?'blob':'event',
      source_id:prov?.sourceId,source_kind:prov?.providerMeta?.browser?'custom':source,device_id:deviceId,device_name:input.deviceName,platform,app_id:appId,
      external_id:prov?.externalId,revision:prov?.revision??'1',fingerprint,title:input.windowTitle??'',body_text:input.ocrText,
      content_text:text,search_text:text,uri:prov?.uri,asset_hash:hash,mime:input.imageMime,observed_at:input.capturedAt,
      modified_at:prov?.modifiedAt,occurred_at:input.capturedAt,occurred_end:time.effectiveEnd,context_at:time.effectiveAt,
      context_end:time.effectiveEnd,time_basis:time.basis,time_precision:time.precision,time_source:time.source,
      event_time_basis:time.basis,observation_key:key,payload_json:p.payload.json,provider_meta_json:prov?.providerMeta??{},capture_source:source,
      provenance_source_id:prov?.sourceId,content_role:prov?.document?.contentRole,privacy_collection:input.privacy.collection,
      privacy_excluded:input.privacy.excluded,index_status:status,created_at:at,updated_at:at,indexable_capture_text:indexable,
      ocr_status:captureOcrState(input).status,central_ocr_status:central,image_device_hash:deviceHash,
      screen_image_mode:mode,image_policy:imagePolicy,catalog_parent:parent,
      historical_followup:isHistoricalContentBackfill({contentAt:time.effectiveAt,ingestedAt:input.capturedAt,
        title:input.windowTitle,modifiedAt:prov?.modifiedAt,timeZone:input.metadata&&'deviceTimeZone' in input.metadata&&typeof input.metadata.deviceTimeZone==='string'?input.metadata.deviceTimeZone:undefined},(this.options.backfillDays??30)*86400000)
    };
    const columns=Object.keys(fields);
    await tx.query(`INSERT INTO items(${columns}) VALUES(${columns.map((_,i)=>'$'+(i+1))})`,Object.values(fields),batch?'capture_insert':undefined);
    await writeRawUiTree(tx,id,p.tree,at);
    await this.layouts.enqueue(input,fingerprint);
    await dirtyObservationGroups(tx,[key]);
    const obsolete=await tx.all<{id:string}>("SELECT id FROM item_outputs WHERE item_id=$1 AND kind='ctx_artifact'",[key]);
    if(obsolete.length)await revokeMemoryEvidence(this.db,await removeArtifacts(tx,obsolete.map(r=>r.id)),false);
    if(hash){
      const created=Math.floor(Date.now()/1000)*1000;
      if(source==='screen')await tx.run(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json)
        VALUES($1,$2,'perception_job','ocr','waiting',$3)`,['pjob:'+id+':ocr',id,{error:null,attempts:0,available_at:0,requested:0,auto_eligible:1,created_at:created}]);
      await tx.run(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json)
        VALUES($1,$2,'image_input',$3,$4,$5)`,['img_in:'+id,id,imageSource,hash,{capture_id:id,adapter:'mote.capture-image',
        source_id:imageSource,hash,mime:input.imageMime,revision:fingerprint,override_id:null,app_id:appId,platform,
        screen_mode:mode,auto_eligible:1,generation:0,reuse_allowed:1,semantic_withdrawn:0,created_at:created,
        understanding_enabled:Number(mode==='ocr_and_vlm'&&settings.get('perception-effective')?.understandingEnabled!==false),
        policy_json:imagePolicy?JSON.stringify(imagePolicy):null}]);
    }
    if(automatic)await this.captureInputReceived?.(input);
    if(!batch?.registered){
      const device={deviceId,deviceName:input.deviceName,platform,status:'offline',queueDepth:0,lastCaptureAt:input.capturedAt,
        lastSeenAt:at,metadata:p.payload.deviceMetadata};
      const registration=await tx.run('INSERT INTO devices(id,name,platform,json) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
        [deviceId,input.deviceName,platform,device]);
      if(registration.changes)await bumpProjectionRevision(this.db,'connections');
    }
    await writeChanges(tx,[id],'upsert');
    if(batch)batch.occurredAt=time.effectiveAt;
    else{
      await bumpProjectionRevision(this.db,'ideas-content','library');
      await this.invalidation.onContentChanged({occurredAt:[time.effectiveAt]});
    }
    return {id,duplicate:false,blobHash:hash,indexingStatus:status};
  }

  async exportArchive(maxBytes:number){
    const {exportArchive}=await import('./archive-transfer.js');
    return exportArchive(this,maxBytes);
  }
  async importArchive(raw:unknown){
    const {importArchive}=await import('./archive-transfer.js');
    return importArchive(this,raw,async(tx,item)=>{
      const releases:Array<()=>Promise<void>>=[];
      try{
        await this.installOriginal(item,releases);
        return await this.insert(tx,item,false);
      }finally{for(const release of releases)await release();}
    });
  }

  async ingest(raw:unknown,transaction?:(result:Ack)=>unknown,fence?:CaptureFence){
    return (await this.ingestBatch([raw],transaction,undefined,fence))[0]!;
  }
  private checkBatch(raw:unknown[]){
    if(!Array.isArray(raw)||!raw.length)throw new StoreError('Expected at least one observation',413);
    if(Buffer.byteLength(JSON.stringify(raw))>CAPTURE_BATCH_MAX_BYTES)throw new StoreError('Observation batch exceeds 32 MiB',413);
  }
  async ingestBatch(raw:unknown[],transaction?:(result:Ack,index:number)=>unknown,before?:()=>unknown,fence?:CaptureFence){
    this.checkBatch(raw);
    const prepared:Prepared[]=[];
    for(let i=0;i<raw.length;i+=4){
      prepared.push(...await Promise.all(raw.slice(i,i+4).map(item=>this.prepare(item))));
      if(i+4<raw.length)await yieldTurn();
    }
    this.checkBatch(prepared.map(p=>p.input));
    const results:Ack[]=[];
    for(let offset=0;offset<raw.length;offset+=25){
      const chunk=prepared.slice(offset,offset+25),releases:Array<()=>Promise<void>>=[];
      try{
        for(const item of chunk)await this.installOriginal(item,releases,fence?.signal);
        const committed=await this.db.transaction(async tx=>{
          if(fence)tx.assertAtCommit(fence.assertCurrent);
          if(!offset)await before?.();
          const batch:Ack[]=[];
          for(const item of chunk){
            const result=await this.insert(tx,item);
            await transaction?.(result,offset+batch.length);
            batch.push(result);
          }
          return batch;
        });
        results.push(...committed);
      }finally{for(const release of releases)await release();}
    }
    return results;
  }
  async ingestSettled(raw:CaptureInput[],authorize?:(start:number,end:number)=>unknown,transaction?:(result:Ack,index:number)=>unknown,
      prepareItem:(item:CaptureInput,index:number)=>Promise<Prepared>=item=>this.prepare(item),signal?:AbortSignal,assertCurrent?:()=>void){
    this.checkBatch(raw);
    type Outcome={id:string;result?:Ack;error?:unknown};
    const results:Outcome[]=[];
    for(let offset=0;offset<raw.length;offset+=25){
      const end=Math.min(offset+25,raw.length),releases:Array<()=>Promise<void>>=[];
      try{
        const prepared:PromiseSettledResult<Prepared>[]=[];
        for(let i=offset;i<end;i+=4){
          signal?.throwIfAborted();
          prepared.push(...await Promise.allSettled(raw.slice(i,Math.min(i+4,end)).map(async(item,j)=>{
            const p=await prepareItem(item,i+j);
            await this.installOriginal(p,releases,signal);
            return p;
          })));
        }
        const committed=await this.db.transaction(async tx=>{
          signal?.throwIfAborted();
          // Acquire the same identities in one stable order. Configuration
          // stays share-locked until this chunk commits or rolls back.
          await lockEvidence(tx,prepared.flatMap(p=>p.status==='fulfilled'?captureLocks(p.value.input):[]));
          signal?.throwIfAborted();
          await authorize?.(offset,end);
          if(signal)tx.assertAtCommit(signal);
          if(assertCurrent)tx.assertAtCommit(assertCurrent);
          const settings=await captureSettings(tx);
          const batch:Outcome[]=[],occurredAt:string[]=[],devices=new Map<string,boolean>();
          for(const [j,p] of prepared.entries()){
            const {id,deviceId}=raw[offset+j];
            if(p.status==='rejected'){batch.push({id,error:p.reason});continue;}
            try{
              const member:CaptureBatchMember={settings,registered:devices.get(deviceId)??false};
              const result=await this.db.transaction(async savepoint=>{
                const ack=await this.insert(savepoint,p.value,true,member);
                await transaction?.(ack,offset+j);
                return ack;
              });
              // Count registration only after a new member releases its savepoint.
              devices.set(deviceId,member.registered||Boolean(member.occurredAt));
              if(member.occurredAt)occurredAt.push(member.occurredAt);
              batch.push({id,result});
            }catch(error){
              // The savepoint contains an individual capture CHECK rejection.
              // Storage or processing-intent failures invalidate the whole chunk.
              if(error instanceof DatabaseError && !(error.table==='items'&&error.code==='23514'))throw error;
              if(error instanceof StoreError&&error.statusCode>=500)throw error;
              batch.push({id,error});
            }
          }
          for(const id of devices.keys())await this.captureReceived(id);
          if(occurredAt.length){
            await bumpProjectionRevision(this.db,'ideas-content','library');
            await this.invalidation.onContentChanged({occurredAt});
          }
          signal?.throwIfAborted();
          return batch;
        });
        results.push(...committed);
      }finally{for(const release of releases)await release();}
    }
    return results;
  }

  captureScope(range:Range,p:PgParams){return captureRangeSql(this.db,range,p);}
  private cursor(value?:string){
    if(!value)return;
    try{return z.object({t:z.string().datetime(),id:z.string().uuid()}).strict().parse(JSON.parse(Buffer.from(value,'base64url').toString()));}
    catch{throw new StoreError('Invalid capture cursor');}
  }
  private async records(ids:readonly string[],metadataOnly=false,history=false,ownerArchive=false):Promise<CaptureRecord[]>{
    if(!ids.length)return [];
    const rows=await this.db.all<CaptureRow>(`SELECT i.id,i.created_at,i.asset_hash,i.mime,i.index_status,${centralOcrStatusSql} AS central_ocr_status,
      ${metadataOnly?"(i.payload_json-'ocrText'-'summary')||jsonb_build_object('ocrText',CASE WHEN i.payload_json->>'ocrText'<>'' THEN 'x' ELSE '' END) AS payload_json,NULL AS summary":"i.payload_json,i.summary"},
      o.kind ocr_kind,${metadataOnly?"(o.metadata_json-ARRAY['text','transcript','payload'])":"o.metadata_json"}::text ocr_result,
      f.metadata_json::text file_index FROM items i
      LEFT JOIN LATERAL (SELECT kind,metadata_json FROM item_outputs WHERE item_id=i.id AND current AND
        ((kind='perception_result' AND revision='ocr') OR (kind='image_product' AND metadata_json->>'kind'='ocr'))
        ORDER BY kind='perception_result' DESC,updated_at DESC LIMIT 1) o ON true
      LEFT JOIN item_outputs f ON f.id='fsx:'||i.id AND f.kind='file_snapshot_index'
      WHERE i.id=ANY($1) AND ${history?historicalCaptureSql(this.db,ownerArchive):captureRangeSql(this.db,{},new PgParams(),true).where}`,[ids],
      `capture_records_${metadataOnly?'meta':'body'}_${history?ownerArchive?'archive':'history':'current'}`);
    const byId=new Map(rows.map(row=>[row.id,row]));
    return ids.flatMap(id=>{
      const row=byId.get(id);
      if(!row)return [];
      const original=row.payload_json;
      if(original.metadata&&'rawUiTreeCold' in original.metadata)delete original.metadata.rawUiTreeCold;
      if(row.file_index&&original.provenance?.document)original.provenance.document.fileIndex=JSON.parse(row.file_index);
      const normalized=row.ocr_kind&&row.ocr_result?this.normalizeOcrOutput(row.ocr_kind,row.ocr_result):undefined;
      const result=normalized?JSON.parse(normalized):undefined;
      const {transcript:_,text,...ocr}=result??{};
      return [{...original,ocrText:metadataOnly?'':result?text??'':notificationEvidenceText(original),
        ...(result?{ocr:{status:'completed' as const,updatedAt:result.generatedAt},perception:{results:[{kind:'ocr',...ocr,textLength:text?.length??0}],layers:['L1']}}:
          row.central_ocr_status&&captureOcrState(original).status==='disabled'?{ocr:{status:row.central_ocr_status}}:{}),
        receivedAt:row.created_at.toISOString(),blobHash:row.asset_hash,imageMime:row.mime,indexingStatus:row.index_status,
        ...(row.summary?{summary:row.summary}:{})}];
    });
  }
  // Only the owner archive may inspect originals after pausing a source or
  // switching it to reference-only intake. Historical model reads stay fenced.
  ownerArchiveEvidence(ids:readonly string[],metadataOnly=false){return this.records(ids,metadataOnly,true,true);}
  historicalEvidence(ids:readonly string[],metadataOnly=false){return this.records(ids,metadataOnly,true);}
  evidence(ids:readonly string[]){return this.records(ids);}
  /** Recheck scope for explicit layout reads, even when the caller holds
   * a hot record from before a deletion or a privacy change. */
  async layoutCapture(id:string){
    const row=await this.db.get<{payload_json:CaptureInput}>(`SELECT i.payload_json FROM items i
      WHERE i.id=$1 AND ${this.captureScope({},new PgParams()).where}`,[id]);
    return row&&hydrateRawUiTree(this.db,row.payload_json);
  }
  evidenceMetadata(ids:readonly string[]){return this.records(ids,true);}
  /** Exact dependency identities. A retained revision still needs its own
   * block binding, even if other anchors from the same Material are current. */
  async contextDependencyRows(selected:readonly string[],{materials,files,historical}:{materials:boolean;files:boolean;historical:boolean}){
    const encoded=JSON.stringify(selected),db=this.db;
    const anchors=materials?await db.all(`SELECT e.content_text AS id,e.item_id AS material_id,e.revision,(e.metadata_json#>>'{block_id}') AS block_id FROM jsonb_array_elements_text($1::jsonb) wanted
      JOIN material_state e ON e.id='me:'||wanted.value AND e.kind='material_evidence'
      JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head'
      JOIN material_state r ON r.id='mr:'||e.item_id||'@'||e.revision AND r.kind='material_revision'
      WHERE h.current AND ${historical?'TRUE':"CAST((r.metadata_json#>>'{sequence}') AS INTEGER)>=CAST(COALESCE((h.metadata_json#>>'{min_visible_sequence}'),'1') AS INTEGER)"} AND (
        EXISTS(SELECT 1 FROM material_state b WHERE b.kind='material_block' AND b.item_id=e.item_id AND b.revision=e.revision AND (b.metadata_json->>'block_id')=(e.metadata_json->>'block_id') AND (b.metadata_json->>'anchor_id')=e.content_text)
        OR EXISTS(SELECT 1 FROM material_state b WHERE b.kind='material_block_version' AND b.item_id=e.item_id AND b.revision=e.revision AND (b.metadata_json->>'block_id')=(e.metadata_json->>'block_id') AND (b.metadata_json->>'anchor_id')=e.content_text))`,[encoded]) as {id:string;material_id:string;revision:string;block_id:string}[]:[];
    const fileChunks=files?await db.all(`SELECT c.id,c.item_id AS capture_id FROM jsonb_array_elements_text($1::jsonb) wanted JOIN item_chunks c ON c.id=wanted.value
      JOIN item_outputs a ON a.id=(c.metadata_json#>>'{artifact_id}') AND a.kind='file_artifact'
      JOIN file_control_state v ON v.id='fv:'||c.item_id AND v.kind='file_version' WHERE a.current`,[encoded]) as {id:string;capture_id:string}[]:[];
    return {anchors,fileChunks};
  }
  async contextDerivedRows(ids:readonly string[]){
    const rows=await this.db.all<{id:string;json:unknown;card:boolean}>(`SELECT id,json,true AS card FROM memories WHERE id=ANY($1)
      UNION ALL SELECT id,NULL,false FROM item_outputs WHERE id=ANY($1) AND kind IN ('ctx_artifact','file_artifact')`,[ids]);
    return {derived:new Set(rows.map(row=>row.id)),cards:rows.filter(row=>row.card)};
  }
  async existingCaptureIds(ids:readonly string[]){
    return (await this.db.all<{id:string}>('SELECT id FROM items WHERE id=ANY($1) AND fingerprint IS NOT NULL AND deleted_at IS NULL',[ids])).map(r=>r.id);
  }
  async currentEvidenceIds(ids:readonly string[]){
    if(!ids.length)return new Set<string>();
    return new Set((await this.db.all<{id:string}>(`SELECT i.id FROM items i WHERE i.id=ANY($1) AND ${captureRangeSql(this.db,{},new PgParams(),true).where}`,[ids],'current_evidence_ids')).map(r=>r.id));
  }
  async isCurrentEvidence(id:string){return (await this.currentEvidenceIds([id])).has(id);}
  async list(range:Range&{preferBrowser?:boolean}={}){
    const p=new PgParams(),scope=this.captureScope(range,p),limit=Math.max(1,Math.min(200,range.limit??50));
    const order=scope.order,where=range.preferBrowser?scope.where+' AND '+preferBrowserReading(range,p):scope.where;
    const cursor=this.cursor(range.cursor);
    const seek=cursor?`<(${p.bind(cursor.t)},${p.bind(cursor.id)})`:'';
    const bound=p.bind(limit+1);
    // A cursor past the last visible row must still return the collection
    // size. Keep the index-ordered fast path when no count was requested.
    const page=`SELECT i.id,${order} at FROM items i WHERE ${where} ${seek?`AND (${order},i.id)${seek}`:''}
      ORDER BY ${order} DESC,i.id DESC LIMIT ${bound}`;
    const result=await this.db.all<{id:string|null;at:Date;total?:number}>(range.includeTotal===false?page:`
      WITH eligible AS MATERIALIZED (SELECT i.id,${order} at FROM items i WHERE ${where})
      SELECT totals.total,p.* FROM (SELECT count(*) total FROM eligible) totals LEFT JOIN (
        SELECT id,at FROM eligible ${seek?'WHERE (at,id)'+seek:''}
        ORDER BY at DESC,id DESC LIMIT ${bound}
      ) p ON true ORDER BY p.at DESC,p.id DESC`,p.values);
    const totalCount=result[0]?.total;
    const rows=result.filter((r):r is typeof r&{id:string}=>r.id!==null);
    const items=await this.records(rows.slice(0,limit).map(r=>r.id)),last=rows[limit-1];
    return {items,totalCount,nextCursor:rows.length>limit?Buffer.from(JSON.stringify({t:last.at.toISOString(),id:last.id})).toString('base64url'):null};
  }
  async searchPage(range:Range&{query?:string}){
    const retrieval={mode:'lexical' as const,degraded:false};
    if(!range.query?.trim())return {...await this.list(range),retrieval};
    const query=range.query,cursor=this.cursor(range.cursor),limit=Math.max(1,Math.min(200,range.limit??50));
    const scope=new PgParams(),{where}=this.captureScope(range,scope);
    const plan=(search:typeof textSearch)=>{
      const params=new PgParams();
      params.values.push(...scope.values);
      return search(query,{text:'i.search_text'},params);
    };
    const recall=async({terms,sql:predicate,values}:ReturnType<typeof textSearch>)=>{
      const params=new PgParams();
      params.values.push(...scope.values,...values);
      // Apply the identical lexical predicate to the preferred copy. A
      // Mac-only title or application hit must not disappear from search.
      const preferred=preferBrowserReading(range,params,{match:predicate.replaceAll('i.search_text','b.search_text')});
      const rows=await this.db.all<{id:string;at:Date;body:string;appId:string;appName:string;total:number;corpus:number}>(`
        WITH eligible AS MATERIALIZED (SELECT i.id FROM items i WHERE ${where})
        SELECT i.id,i.context_at at,left(i.search_text,${LEXICAL_SCORE_TEXT_LIMIT}) body,i.app_id AS "appId",
          i.payload_json->>'appName' AS "appName",(SELECT count(*) FROM eligible) corpus${range.includeTotal===false?'':',count(*) OVER() total'}
        FROM items i JOIN eligible e ON e.id=i.id WHERE (${predicate}) AND ${preferred}
        ORDER BY i.context_at DESC,i.id DESC LIMIT 4096`,params.values);
      if(!rows.length)return {ranked:[],total:0};
      const corpus=rows[0].corpus;
      const documents=rows.map(r=>{
        const meta=searchMetaText(r);
        return {id:r.id,at:r.at.toISOString(),meta,body:meta&&r.body.startsWith(meta)?r.body.slice(meta.length).trimStart():r.body};
      });
      return {ranked:rankDocuments(documents,terms,corpus),total:rows[0].total??rows.length};
    };
    const literal=plan(textSearch);
    let result=await recall(literal);
    if(!result.total){
      const fallback=plan(broadenedTextSearch);
      if(fallback.sql!==literal.sql||fallback.values.some((v,i)=>v!==literal.values[i]))result=await recall(fallback);
    }
    const start=cursor?result.ranked.findIndex(r=>r.id===cursor.id)+1:0;
    const selected=cursor&&!start?[]:result.ranked.slice(start,start+limit);
    const items=await this.records(selected.map(r=>r.id)),last=items.at(-1);
    return {items,totalCount:range.includeTotal===false?undefined:result.total,retrieval,
      nextCursor:result.ranked.length>start+limit&&last?Buffer.from(JSON.stringify({t:new Date(sourceContentTime(last)).toISOString(),id:last.id})).toString('base64url'):null};
  }
  async search(range:Range&{query?:string}){return (await this.searchPage({...range,includeTotal:false})).items;}
  vectorQuery(model:string,range:Range={}){
    const p=new PgParams(),{where}=this.captureScope(range,p),binding=p.bind(model);
    const preferred=preferBrowserReading(range,p,{match:`b.embedding_model=${binding} AND b.embedding IS NOT NULL`});
    return {sql:`SELECT i.id,i.embedding FROM items i WHERE ${where} AND i.embedding_model=${binding} AND i.embedding IS NOT NULL AND ${preferred}`,values:p.values};
  }
  async pending(limit=10){
    const ids=await this.db.all<{id:string}>(`SELECT i.id FROM items i WHERE ${this.captureScope({},new PgParams()).where}
      AND i.index_status='pending' AND i.indexable_capture_text AND NOT EXISTS(SELECT FROM file_control_state
        WHERE item_id=i.id AND kind='file_version') ORDER BY i.created_at,i.id LIMIT $1`,[limit]);
    return this.records(ids.map(r=>r.id));
  }
  async indexCounts(){
    return (await this.db.get<{pending:number;failed:number;indexed:number;textReady:number}>(`SELECT
      count(*) FILTER(WHERE index_status='pending') pending,count(*) FILTER(WHERE index_status='failed') failed,
      count(*) FILTER(WHERE index_status='indexed') indexed,count(*) FILTER(WHERE index_status='text_ready') AS "textReady"
      FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL`))!;
  }
  async skipVectorIndex(id:string){
    await this.db.run("UPDATE items SET index_status='text_ready',index_error=NULL WHERE id=$1 AND index_status='pending' AND deleted_at IS NULL",[id]);
  }
  async indexFailed(id:string,error:string){
    // A queue completion and a caller draining the same step may both
    // project its failure. An explicit retry resets the status to pending.
    await this.db.run(`UPDATE items SET index_status='failed',index_error=$2,attempts=attempts+1
      WHERE id=$1 AND deleted_at IS NULL AND (index_status,index_error) IS DISTINCT FROM ('failed',$2::text)`,[id,error.slice(0,500)]);
  }
  retryIndex(){
    return this.db.transaction(async tx=>{
      await tx.run("UPDATE item_chunks SET metadata_json=metadata_json-'index_error' WHERE index_error IS NOT NULL");
      return {queued:(await tx.run("UPDATE items SET index_status='pending' WHERE fingerprint IS NOT NULL AND indexable_capture_text AND deleted_at IS NULL AND NOT privacy_excluded")).changes};
    });
  }
  async indexed(id:string,embedding:number[],model:string,expectedText?:string){
    const result=await this.db.run(`UPDATE items i SET embedding=$2,embedding_model=$3,index_status='indexed',index_error=NULL
      WHERE i.id=$1 AND ${this.captureScope({},new PgParams()).where} AND ($4::text IS NULL OR i.search_text=$4)`,
      [id,this.runtime.hasPgVector?JSON.stringify(embedding):embedding,model,expectedText]);
    return result.changes>0;
  }
  async heartbeat(beat:Heartbeat){
    return this.db.transaction(async tx=>{
      const values=[beat.deviceId,beat.deviceName,beat.platform,{...beat,lastSeenAt:new Date().toISOString()}];
      // Compare against the row we actually update, including any new heartbeat fields.
      const contact=await tx.run(`UPDATE devices SET json=$4::jsonb,updated_at=now()
        WHERE id=$1 AND name=$2 AND platform=$3 AND (json-'lastSeenAt')=($4::jsonb-'lastSeenAt')`,values);
      if(contact.changes)await bumpDeviceContactRevision(this.db);
      else{
        await tx.run(`INSERT INTO devices(id,name,platform,json) VALUES($1,$2,$3,$4)
          ON CONFLICT(id) DO UPDATE SET name=excluded.name,platform=excluded.platform,json=excluded.json,updated_at=now()`,values);
        await bumpProjectionRevision(this.db,CONNECTIONS_REVISION);
      }
      return {ok:true};
    });
  }
  async captureReceived(deviceId:string){
    const result=await this.db.run("UPDATE devices SET json=json||jsonb_build_object('lastSeenAt',$2::text),updated_at=now() WHERE id=$1",[deviceId,new Date().toISOString()]);
    if(result.changes)await bumpProjectionRevision(this.db,'connections');
  }
  async captureTimes(ids:readonly string[]){
    const rows=await this.db.all<{context_at:Date}>(`SELECT context_at FROM items WHERE kind='capture'
      AND id=ANY($1::text[]) AND context_at IS NOT NULL AND deleted_at IS NULL AND NOT privacy_excluded`,[[...new Set(ids)]]);
    return rows.map(row=>row.context_at.toISOString());
  }
  async intakeOrigins(){
    return this.db.all<{deviceId:string;platform:CaptureRecord['platform'];source:string}>(`SELECT DISTINCT device_id AS "deviceId",platform,capture_source AS source
      FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL AND source_id IS NULL
      ORDER BY device_id,platform,capture_source LIMIT 500`);
  }
  async firstIntakeSequence(captureId:string){
    return (await this.db.get<{seq:number|null}>("SELECT MIN(seq) seq FROM changes WHERE id=$1 AND operation='upsert'",[captureId]))?.seq;
  }
  async hasArchivedVersion(id:string){
    return Boolean(await this.db.get("SELECT FROM file_control_state WHERE id=$1 AND kind='file_version'",['fv:'+id]));
  }
  async devices(){return (await this.db.all<{json:DeviceRecord}>('SELECT json FROM devices ORDER BY id')).map(r=>r.json);}
  async updates(cursor:number,limit=100){
    const rows=await this.db.all<{seq:number;id:string;operation:string;changed_at:Date}>('SELECT seq,id,operation,changed_at FROM changes WHERE seq>$1 ORDER BY seq LIMIT $2',[cursor,limit]);
    const byId=new Map((await this.evidence(rows.filter(r=>r.operation==='upsert').map(r=>r.id))).map(r=>[r.id,r]));
    return {items:rows.map(r=>({...r,changed_at:r.changed_at.toISOString(),record:r.operation==='upsert'?byId.get(r.id)??null:null})),nextCursor:rows.at(-1)?.seq??cursor};
  }
  async changeCursor(){return (await this.db.get<{value:number}>("SELECT value FROM change_sequences WHERE name='changes'"))?.value??0;}
  // Job progress alone cannot change an authorized context. Preserve every
  // content, visibility and plugin revision through response delivery.
  // A write in progress may see private changes that are unsafe to share
  // with any other workspace read. Only committed views get a revision.
  async publishedWorkspaceRevision(){
    if(this.db.inTransaction)return;
    return this.db.transaction(async()=>[await this.deletionRevision(),await workspaceProjectionFence(this.db)],
      {isolation:'repeatable read'});
  }
  async contextRevision(){
    return this.db.transaction(async()=>[await this.deletionRevision(),
      await projectionFence(this.db,[LIBRARY_REVISION,IDEAS_BASE_REVISION,MEMORY_RESULTS_REVISION,CONNECTIONS_REVISION,PLUGIN_BUILDS_REVISION])],{isolation:'repeatable read'});
  }
  async deletedSince(revision:number){
    const rows=await this.db.all<{id:string}>("SELECT id FROM changes WHERE seq>$1 AND operation='delete'",[revision]);
    return rows.map(row=>row.id);
  }
  async matchingMemoryPinIds(pins:ReadonlyMap<string,MemoryPin>,mode:'any'|'published'){
    const matching=new Set<string>();
    if(!pins.size)return matching;
    const rows=await this.db.all<{id:string;fingerprint:string;version:number}>(
      `SELECT id,fingerprint,(json->>'version')::integer AS version FROM memories WHERE id=ANY($1)
       ${mode==='published'?"AND status='published' AND superseded_by IS NULL":''}`,[[...pins.keys()]]);
    for(const row of rows){
      const pin=pins.get(row.id);
      if(pin&&pin.fingerprint===row.fingerprint&&(pin.version===undefined||row.version===pin.version))matching.add(row.id);
    }
    return matching;
  }
  async currentMemoryPins(pins:ReadonlyMap<string,MemoryPin>){
    return (await this.matchingMemoryPinIds(pins,'any')).size===pins.size;
  }
  async deletionRevision(){
    // Seek the head of each (operation, seq DESC) range, even with a long upsert history.
    return (await this.db.get<{n:number}>(`SELECT coalesce(greatest(
      (SELECT max(seq) FROM changes WHERE operation='delete'),
      (SELECT max(seq) FROM changes WHERE operation='supersede')
    ),0) AS n`))!.n;
  }
  private async changed(tx:PgTransaction,id:string,keys:string[]){
    await dirtyObservationGroups(tx,keys);
    const artifacts=await removeArtifacts(tx,[],[id]);
    await this.invalidateSemanticEvidence([id,...artifacts]);
    await writeChanges(tx,[id],'supersede');
    await writeChanges(tx,[id],'upsert');
    await bumpProjectionRevision(this.db,'library','ideas-content');
  }
  async invalidateConversationAnswers(ids?:string[],deleted:boolean|'retired'=false,retained?:Readonly<Record<string,string>>){
    await this.db.transaction(async()=>{
      if(deleted==='retired'&&ids)await retainConversationRoots(this,ids);
      await invalidateEvidenceHistory(this.db,ids,deleted,retained);
      await this.signalInvalidation(ids,deleted);
    });
  }
  async invalidateSemanticEvidence(evidence:string|readonly string[],deleted=false,preserveDialogue=false,released?:ReleasedMemoryOriginal){
    const ids=typeof evidence==='string'?[evidence]:evidence;
    if(!ids.length)return;
    await this.db.transaction(async()=>{
      const memories=await revokeMemoryEvidence(this.db,ids,deleted,released);
      const affected=[...ids,...memories],reason=deleted&&preserveDialogue?'retired':deleted;
      // Retire the projections in the same transaction as the superseding
      // source version. Historical cards keep their payload until erasure.
      await retireCardEvidence(this.db,affected,[],deleted);
      await retireCommitmentEvents(this.db,affected,[],deleted);
      await invalidateTaskEvidenceDb(this.db,affected,reason);
      await this.invalidateConversationAnswers(affected,reason,released?.memoryFingerprints);
    });
  }
  retireMaterialEvidenceRevisions(ids:string[]){return retireAnchors(this,ids);}
  async invalidateMemoryEvidence(id:string,deleted=false,preserveDialogue=false,retainPublishedMemory=false){
    await this.db.transaction(async()=>{
      if(!deleted)await retireAnchors(this,[id]);
      const receipt=deleted&&retainPublishedMemory?await prepareMemoryOriginalRelease(this,id):undefined;
      await this.invalidateSemanticEvidence(id,deleted,preserveDialogue,receipt);
    });
  }
  async revokeReleasedMemory(scope:{sourceId?:string;materialId?:string;file?:{sourceId:string;externalId:string}}){
    return this.db.transaction(async()=>{
      const ids=await releasedOriginalIdsForScope(this,scope);
      if(ids.length){
        const memories=await revokeMemoryEvidence(this.db,ids,true);
        await this.invalidateConversationAnswers([...ids,...memories],true);
      }
      return ids;
    });
  }
  async deleteInTransaction(id:string,preserveDialogue=false,retainPublishedMemory=false){
    if(!this.db.inTransaction)throw new StoreError('Evidence deletion requires a transaction');
    const r=await this.deletion.hardDeleteItem(id,{gcAssets:false,retireMemories:!retainPublishedMemory,preserveDialogue});
    return {deleted:r.deletedItemIds.length};
  }
  async delete(id:string,assertCurrent?:()=>unknown){
    return this.db.transaction(async tx=>{
      await lockEvidence(tx,[id]);
      await assertCurrent?.();
      const result=await this.deleteInTransaction(id,true,true);
      this.assets.scheduleSweep();
      return result;
    });
  }
  normalDelete(id:string){return this.deletion.normalDelete({captureIds:[id]});}
  async forget(id:string){
    return this.db.transaction(async tx=>{
      const result=await this.deletion.privacyForget({captureIds:[id]},{gcAssets:false});
      this.assets.scheduleSweep();
      return result;
    });
  }
  async releaseOriginal(id:string){
    return this.db.transaction(async tx=>{
      const result=await this.deletion.releaseOriginalAsset({captureIds:[id]},{gcAssets:false});
      this.assets.scheduleSweep();
      return result;
    });
  }
  async prune(before:string){
    const cutoff=z.string().datetime({offset:true}).parse(before);
    return this.db.transaction(async tx=>{
      const rows=await tx.all<{id:string}>(`SELECT id FROM items i WHERE i.fingerprint IS NOT NULL AND i.context_end<$1
        AND NOT EXISTS(SELECT FROM file_control_state f WHERE f.kind='file_version' AND f.item_id=i.id)
        ORDER BY i.id FOR UPDATE`,[cutoff]);
      if(rows.length)await this.deletion.hardDeleteItems(rows.map(r=>r.id),{gcAssets:false});
      const expired=await tx.all<{id:string}>('SELECT id FROM conversation_retired_roots WHERE expires_at<$1 ORDER BY id FOR UPDATE',[cutoff]);
      if(expired.length)await this.invalidateConversationAnswers(expired.map(r=>r.id),true);
      if(rows.length)this.assets.scheduleSweep();
      return rows.length;
    });
  }
  async saveInsight(result:unknown,id:string,expectedRevision?:number){
    const stored=z.record(z.unknown()).parse(result);
    const ids=new Set<string>();
    for(const key of ['evidenceDependencies','originalEvidenceDependencies']){
      if(stored[key]!==undefined)for(const ref of evidenceDependenciesSchema.parse(stored[key]).ids)ids.add(ref);
    }
    if(Array.isArray(stored.citations))for(const citation of stored.citations){
      if(typeof citation?.id==='string')ids.add(citation.id);
    }
    return this.db.transaction(async tx=>{
      const refs=[...ids];
      await lockEvidence(tx,refs);
      if(expectedRevision!==undefined&&expectedRevision!==await this.deletionRevision())throw new StoreError('Insight evidence changed',409);
      const blocked=await tx.get(`SELECT FROM unnest($1::text[]) r(id)
        WHERE EXISTS(SELECT FROM changes WHERE id=r.id AND operation='delete')
          OR EXISTS(SELECT FROM memory_provider_evidence_revocations v WHERE v.id=r.id AND v.json->>'deleted'='true')
          OR EXISTS(SELECT FROM items i WHERE i.id=r.id AND (i.deleted_at IS NOT NULL OR i.privacy_excluded
            OR i.canonical_item_id IS NOT NULL OR NOT ${visibleCaptureSql(this.db)})) LIMIT 1`,[refs]);
      if(blocked)throw new StoreError('Insight evidence changed',409);
      await tx.run('INSERT INTO insights(id,created_at,json) VALUES($1,$2,$3)',[id,new Date(),stored]);
    });
  }
  async insights(raw:unknown={}){
    const {limit,cursor}=z.object({limit:z.coerce.number().int().min(1).max(100).default(30),cursor:z.string().max(2048).optional()}).strict().parse(raw);
    let position:{at:string;id:string;revision:number}|undefined;
    if(cursor){
      try{position=z.object({at:z.string().datetime(),id:z.string().min(1).max(128),revision:z.number().int().nonnegative()})
        .strict().parse(JSON.parse(Buffer.from(cursor,'base64url').toString()));}
      catch{throw new StoreError('Invalid insight cursor');}
    }
    return this.db.transaction(async()=>readInsights(this.db,limit,await this.deletionRevision(),position),{isolation:'repeatable read'});
  }
  async insight(id:string){
    const row=await this.db.get<Parameters<typeof insightRecord>[0]>('SELECT id,created_at,json FROM insights WHERE id=$1',[id]);
    if(!row)throw new StoreError('Insight not found',404);
    return insightRecord(row);
  }
  async collectDeletedEvidence(){
    if(this.db.inTransaction)throw new StoreError('Evidence collection requires a committed transaction');
    await this.assets.sweep();
  }
  // A startup sweep still checks for unregistered content and orphaned
  // thumbnails, even when no asset metadata survived the previous process.
  async sweep(){return await this.assets.hasSweepCandidates()?this.assets.sweep():0;}
  imageReference(id:string){
    return this.db.get<{deviceId:string;blobHash:string|null;mime:string}>(`SELECT i.device_id "deviceId",i.asset_hash "blobHash",i.mime
      FROM items i WHERE i.id=$1 AND ${this.captureScope({},new PgParams()).where}`,[id]);
  }
  async hasRetainedBlob(hash:string){
    return !!await this.db.get(`SELECT FROM items i JOIN assets a ON i.asset_hash=a.hash WHERE a.hash=$1 AND ${this.captureScope({},new PgParams()).where} LIMIT 1`,[hash]);
  }
  async image(id:string){
    const r=await this.imageReference(id);
    if(!r?.blobHash)throw new StoreError('Image not found',404);
    const bytes=await this.assets.read(r.blobHash);
    if((await this.imageReference(id))?.blobHash!==r.blobHash)throw new StoreError('Image not found',404);
    return {bytes,mime:r.mime};
  }
  private async lockCapture(tx:PgTransaction,id:string){
    await lockEvidence(tx,[id]);
    const row=await tx.get<CaptureRow>(`SELECT i.* FROM items i WHERE i.id=$1 AND ${this.captureScope({},new PgParams()).where} FOR UPDATE OF i`,[id]);
    if(!row)throw new StoreError('Capture not found',404);
    return row;
  }
  async savePerception(id:string,kind:'ocr',result:{id:string;text:string;fingerprint:string;[key:string]:unknown},projectState=true){
    return this.db.transaction(async tx=>{
      const row=await this.lockCapture(tx,id);
      if(!row.asset_hash)throw new StoreError('Capture not found',404);
      if(result.inputHash!==undefined&&result.inputHash!==row.asset_hash)throw new StoreError('Perception input changed',409);
      const previous=(await this.evidence([id]))[0];
      await tx.run("UPDATE item_outputs SET current=false WHERE item_id=$1 AND kind='perception_result' AND revision=$2 AND current",[id,kind]);
      await tx.run(`INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json)
        VALUES($1,$2,'perception_result',$3,$4,$5)`,[result.id,id,kind,result.fingerprint,result]);
      if(projectState)await tx.run(`UPDATE pipeline_work_queue SET content_text='succeeded',metadata_json=metadata_json||'{"error":null}',updated_at=now()
        WHERE id=$1 AND kind='perception_job'`,['pjob:'+id+':'+kind]);
      const record=(await this.evidence([id]))[0];
      if(!record||!previous)throw new StoreError('Capture changed',409);
      const indexable=hasIndexableCaptureText(record);
      const text=[searchText(record),record.summary].filter(Boolean).join('\n');
      // An image product may already supply the new OCR during hydration.
      // Refresh the stored search projection without retiring that first publication.
      const changed=searchText(record)!==searchText(previous);
      if(changed||row.search_text!==text){
        await tx.run(`UPDATE items SET index_status=$2,embedding=NULL,embedding_model=NULL,content_text=$3,search_text=$3,
          indexable_capture_text=$4,index_error=NULL,attempts=0,central_ocr_status='completed',updated_at=now() WHERE id=$1`,
          [id,this.hasPgVector&&this.options.embeddingEnabled&&indexable?'pending':'text_ready',text,indexable]);
        if(changed)await this.changed(tx,id,[row.observation_key]);
      }else await tx.run("UPDATE items SET central_ocr_status='completed',updated_at=now() WHERE id=$1",[id]);
    });
  }
  async completeOcr(id:string,update:{status:'completed'|'failed';ocrText:string}){
    return this.db.transaction(async tx=>{
      const row=await this.lockCapture(tx,id),previous=row.payload_json;
      if(previous.source!=='screen'||!row.asset_hash)throw new StoreError('Only stored screenshots can receive OCR',409);
      if(previous.ocr?.status===update.status&&previous.ocrText===update.ocrText)return {id,ocr:previous.ocr,duplicate:true};
      if(!['pending','failed'].includes(previous.ocr?.status??''))throw new StoreError('OCR is not awaiting completion',409);
      if(update.status==='failed'&&update.ocrText)throw new StoreError('Failed OCR cannot contain recognized text');
      const ocr={status:update.status,updatedAt:new Date().toISOString()};
      const next=captureSchema.innerType().parse({...await hydrateRawUiTree(tx,previous),ocrText:update.ocrText,ocr,imageMime:row.mime});
      const fingerprint=sha256(canonicalFingerprintJson({...next,blobHash:row.asset_hash}));
      const indexable=hasIndexableCaptureText(next);
      const key=observationKey(next);
      await tx.run(`UPDATE items SET original_fingerprint=coalesce(original_fingerprint,fingerprint),payload_json=$2,fingerprint=$3,
        body_text=$4,content_text=$5,search_text=$5,index_status=$6,ocr_status=$7,observation_key=$8,indexable_capture_text=$9,
        embedding=NULL,embedding_model=NULL,summary=NULL,index_error=NULL,attempts=0,updated_at=now() WHERE id=$1`,
        [id,hotPayload(next,row.asset_hash).json,fingerprint,update.ocrText,searchText(next),
          this.hasPgVector&&this.options.embeddingEnabled&&indexable?'pending':'text_ready',ocr.status,key,indexable]);
      if(next.metadata?.rawUiTree)await this.layouts.updatePendingFingerprint(id,row.fingerprint,fingerprint);
      await this.changed(tx,id,[row.observation_key,key]);
      return {id,ocr,duplicate:false};
    });
  }
  async previews(range:Range={}){
    const page=await this.list(range),hashes=page.items.flatMap(r=>r.blobHash?[r.blobHash]:[]);
    const sizes=await this.db.all<{hash:string;bytes:number}>('SELECT hash,bytes FROM assets WHERE hash=ANY($1)',[hashes]);
    const bytes=new Map(sizes.map(r=>[r.hash,r.bytes]));
    return {...page,items:await Promise.all(page.items.map(r=>this.preview(r,bytes)))};
  }
  async sessionCaptureWindow(range:Range&{after:string;before:string},excludedSourceIds:readonly string[]){
    if(!range.after||!range.before)throw new StoreError('Capture sessions require a bounded range');
    const sources=(['activity','ui_page','screen'] as const).filter(s=>!range.sources||range.sources.includes(s));
    const p=new PgParams(),{where}=this.captureScope({...range,capturedOrder:true,sources},p),excluded=p.bind(excludedSourceIds);
    const rows=await this.db.all<{id:string}>(`SELECT i.id FROM items i WHERE ${where} AND NOT EXISTS(
      SELECT FROM unnest(${excluded}::text[]) x WHERE x=i.source_id OR x='device:'||i.device_id)
      ORDER BY i.occurred_at DESC,i.id DESC LIMIT 10001`,p.values);
    return {ids:rows.slice(0,10000).map(r=>r.id).reverse(),scanTruncated:rows.length>10000};
  }
  captureBrowseScope(range:Range,p=new PgParams()){
    const {after,before,...rest}=range;
    if(!after||!before)throw new StoreError('Timeline requires a bounded range');
    const {where}=this.captureScope(rest,p),lo=p.bind(after),hi=p.bind(before);
    return {where:`${where} AND ((i.occurred_at>=${lo} AND i.occurred_at<${hi}) OR
      (i.payload_json ? 'stateSeries' AND EXISTS(
      SELECT FROM jsonb_array_elements(i.payload_json#>'{stateSeries,samples}') o
      WHERE (o->>'at')::timestamptz>=${lo} AND (o->>'at')::timestamptz<${hi})))`,values:p.values};
  }
  async preview(record:CaptureRecord,blobBytes?:ReadonlyMap<string,number>):Promise<CapturePreview> {return {id:record.id,deviceId:record.deviceId,deviceName:record.deviceName,platform:record.platform,
      capturedAt:record.capturedAt,source:record.source,appId:record.appId,appName:record.appName,windowTitle:record.windowTitle.slice(0,300),
      ...(record.stateSeries?{stateSummary:{count:record.stateSeries.samples.length,lastAt:record.stateSeries.samples.at(-1)!.at}}:{}),durationMs:record.durationMs,hasImage:Boolean(record.blobHash),ocr:captureOcrState(record),
      sizeBytes:Buffer.byteLength(record.ocrText)+(record.blobHash?(blobBytes?blobBytes.get(record.blobHash)??0:Number((await this.db.get<{bytes:number}>('SELECT bytes FROM assets WHERE hash=$1',[record.blobHash]))?.bytes??0)):Number(record.provenance?.metadata?.file?.sizeBytes??0)),
      ...(record.metadata?.media?{media:record.metadata.media}:{}),
      textPreview:(record.source==='media'?(record.metadata?.media?.sessions.map(s=>[s.title,s.artist,s.appName].filter(Boolean).join(' · ')).join(' / ')||({available:moteText("未观察到媒体会话"),disabled:moteText("媒体采集已关闭"),permission_required:moteText("媒体权限未授予"),unavailable:moteText("媒体信息暂不可用")}[record.metadata?.media?.status??'unavailable'])):record.source==='notification'||record.source==='device_event'?systemEventText(record.metadata):record.ocrText).slice(0,160)};}
  async activity(range:Range={},onContributor?:(id:string)=>void):Promise<Activity> {
    // Assign overlapping sample intervals once per device before applying content/app filters.
    // A filtered query must not reassign another app's already measured interval to its own samples.
    const extended:Range={deviceId:range.deviceId,sourceIds:range.sourceIds,after:range.after?new Date(Date.parse(range.after)-21600000).toISOString():undefined,before:range.before?new Date(Date.parse(range.before)+300000).toISOString():undefined};
    const p=new PgParams(),{where}=this.captureScope({...extended,sources:['screen','activity']},p);
    const rows=await this.db.all<{id:string}>(`SELECT i.id FROM items i WHERE ${where} ORDER BY i.occurred_at,i.id`,p.values);
    type Counts={durationMs:number;captures:number;activityEvents:number;contentCaptures:number};
    const apps=new Map<string,Counts&{appId:string;appName:string}>(),devices=new Map<string,Counts&{deviceId:string;deviceName:string}>(),ends=new Map<string,number>();
    const lower=range.after?Date.parse(range.after):-Infinity,upper=range.before?Date.parse(range.before):Infinity;
    let totalDurationMs=0,captures=0,activityEvents=0,contentCaptures=0;
    const observations=(await this.evidenceMetadata(rows.map(r=>r.id))).flatMap(c=>stateSamples(c).map(s=>({...c,capturedAt:s.at,durationMs:s.durationMs}))).sort((a,b)=>a.capturedAt.localeCompare(b.capturedAt)||a.id.localeCompare(b.id));
    for(const c of observations) {
      if(c.source!=='screen'&&c.source!=='activity')continue;
      const t=Date.parse(c.capturedAt),end=Math.min(t,upper),start=Math.max(t-c.durationMs,lower,ends.get(c.deviceId)??-Infinity),durationMs=Math.max(0,end-start);
      if((t<lower||t>=upper)&&!durationMs)continue;
      if(durationMs>0){
        ends.set(c.deviceId,Math.max(ends.get(c.deviceId)??-Infinity,end));
        // Earlier samples can clip a later selected app even when this sample
        // is excluded by the requested app/source/collection filter.
        onContributor?.(c.id);
      }
      const activity=c.source==='activity';
      if(range.source&&c.source!==range.source||range.appId!==undefined&&c.appId!==range.appId||range.collection==='activity'&&!activity||range.collection==='content'&&(activity||c.privacy.collection==='activity'))continue;
      onContributor?.(c.id);
      const appKey=JSON.stringify(c.appId?['id',c.appId]:['name',c.appName]);
      const app=apps.get(appKey)??{appId:c.appId,appName:c.appName||moteText("未识别应用"),durationMs:0,captures:0,activityEvents:0,contentCaptures:0};
      const d=devices.get(c.deviceId)??{deviceId:c.deviceId,deviceName:c.deviceName,durationMs:0,captures:0,activityEvents:0,contentCaptures:0};
      for(const bucket of [app,d]){bucket.durationMs+=durationMs;bucket.captures++;if(activity)bucket.activityEvents++;else bucket.contentCaptures++;}
      apps.set(appKey,app);devices.set(c.deviceId,d);totalDurationMs+=durationMs;captures++;if(activity)activityEvents++;else contentCaptures++;
    }
    return {apps:[...apps.values()].sort((a,b)=>b.durationMs-a.durationMs),devices:[...devices.values()],totalDurationMs,captures,activityEvents,contentCaptures};
  }
  async mediaActivity(range:MediaActivityRange&Pick<Range,'sourceIds'>={},onContributor?:(id:string)=>void) {
    const p=new PgParams(),{where}=this.captureScope({deviceId:range.deviceId,sourceIds:range.sourceIds,source:'media',
      after:range.after,before:range.before?new Date(Date.parse(range.before)+60000).toISOString():undefined},p);
    const rows=await this.db.all<{id:string}>(`SELECT i.id FROM items i WHERE ${where}
      ORDER BY extract(epoch FROM i.occurred_at)*1000-(i.payload_json->>'durationMs')::bigint,i.occurred_at,i.id`,p.values);
    return mediaActivity(await this.evidenceMetadata(rows.map(r=>r.id)),range,onContributor);
  }
  async gallery(range:{after:string;before:string;deviceId?:string;appId?:string;cursor?:string;limit:number},albums:boolean){
    return this.screenGroups(range,albums?'albums':'images');
  }
  async sessions(range:{after:string;before:string;deviceId?:string;cursor?:string;limit:number;sessionId?:string}){
    return this.screenGroups(range,range.sessionId?'members':'sessions');
  }
  private async screenGroups(range:Range&{limit:number},kind:'albums'|'images'|'sessions'|'members'){
    const {sessionId,cursor,limit,...scope}=range,p=new PgParams();
    const where=this.captureScope({...scope,source:'screen',capturedOrder:true},p).where;
    const albums=kind==='albums',sessions=kind==='sessions';
    const cte=captureSessionMembersSql(where)+`, selected AS (SELECT *,
      date_bin(interval '15 minutes',captured_at,timestamptz 'epoch') bucket FROM members
      ${kind==='members'?'WHERE session_id='+p.bind(sessionId):''})`;
    const group=albums?'bucket,device_id,app_id':'session_id,device_id,app_id';
    const sql=cte+(albums||sessions?`, page AS (
      SELECT ${albums?'(array_agg(id ORDER BY captured_at DESC,id DESC))[1]':'session_id'} id,device_id "deviceId",app_id "appId",
        (array_agg(app_name ORDER BY captured_at DESC,id DESC))[1] "appName",min(captured_at) "firstAt",max(captured_at) "capturedAt",
        ${albums?'bucket':'min(captured_at)'} AS after,count(*) count,count(*) FILTER(WHERE has_image) "imageCount"
      FROM selected GROUP BY ${group})`:`, page AS (
      SELECT id,device_id "deviceId",app_id "appId",app_name "appName",captured_at "capturedAt",has_image "hasImage",
        'screen' AS source FROM selected)`);
    const counts=await this.db.get<{total:number;groups:number}>(`${sql} SELECT (SELECT count(*) FROM selected) total,count(*) groups FROM page`,p.values);
    if(kind==='members'&&!counts!.total)throw new StoreError('Session changed or is no longer available; refresh the session list',404);
    let seek='';
    if(cursor)try{
      const raw=JSON.parse(Buffer.from(cursor,'base64url').toString());
      if(albums){
        const pos=z.object({after:z.string().datetime(),deviceId:z.string(),appId:z.string()}).strict().parse(raw);
        const at=p.bind(pos.after);
        seek=`WHERE after<${at} OR (after=${at} AND ("deviceId","appId")>(${p.bind(pos.deviceId)},${p.bind(pos.appId)}))`;
      }else{
        const pos=z.object({at:z.string().datetime(),id:z.string().uuid()}).strict().parse(raw);
        const at=p.bind(pos.at),id=p.bind(pos.id);
        seek=sessions?`WHERE after<${at} OR (after=${at} AND id>${id})`:`WHERE ("capturedAt",id)<(${at},${id})`;
      }
    }catch{throw new StoreError('Invalid gallery or session cursor');}
    const order=albums?'after DESC,"deviceId","appId"':sessions?'after DESC,id':'"capturedAt" DESC,id DESC';
    type Screen={id:string;deviceId:string;appId:string;appName:string;capturedAt:Date;firstAt?:Date;after?:Date;hasImage?:boolean;count?:number;imageCount?:number};
    const rows=await this.db.all<Screen>(`${sql} SELECT * FROM page ${seek} ORDER BY ${order} LIMIT ${p.bind(limit+1)}`,p.values);
    const items=rows.slice(0,limit).map(({capturedAt,firstAt,after,...r})=>({...r,capturedAt:capturedAt.toISOString(),
      ...(after&&firstAt?{firstAt:firstAt.toISOString(),after:after.toISOString(),before:new Date(albums?after.getTime()+900000:capturedAt.getTime()+1).toISOString()}:{})}));
    const last=items.at(-1);
    return {items,totalCount:counts!.total,...(albums?{albumCount:counts!.groups}:sessions?{sessionCount:counts!.groups,gapMs:300000}:{}),
      nextCursor:rows.length>limit&&last?Buffer.from(JSON.stringify(albums?{after:last.after,deviceId:last.deviceId,appId:last.appId}:
        {at:sessions?last.firstAt:last.capturedAt,id:last.id})).toString('base64url'):null};
  }
  logicalBytes(options?:{maxAgeMs?:number}){return this.ledger.bytes(options);}
  tableBytes(name:string,options?:{maxAgeMs?:number}){return this.ledger.tableBytes(name,options);}
  registerStorage(plugin:string,meters:StorageMeters){this.ledger.register(plugin,meters);}
  storageBreakdown(){return this.ledger.breakdown();}
  measureLogicalStorageAsync(){return this.ledger.measureAllAsync();}
  async latestCaptureAt(){
    const row=await this.db.get<{latest:Date|null}>(`SELECT max(occurred_at) latest FROM items WHERE ${EvidenceStore.countedCapture}`);
    return row?.latest?.toISOString()??null;
  }
  async stats(options?:{maxAgeMs?:number}){
    const counts=await this.db.get<{captures:number;imageCaptures:number;activityEvents:number;mediaEvents:number;first:Date|null;last:Date|null;
      blobs:number;imageBytes:number;fileBytes:number;assetBytes:number;indexing:{status:string;count:number}[]}>(`
      WITH visible_items AS MATERIALIZED (SELECT occurred_at,asset_hash,capture_source,index_status FROM items
        WHERE ${EvidenceStore.countedCapture}),
      images AS (SELECT bytes FROM assets WHERE hash IN (SELECT asset_hash FROM visible_items))
      SELECT count(*) captures,count(*) FILTER(WHERE asset_hash IS NOT NULL) "imageCaptures",
        count(*) FILTER(WHERE capture_source='activity') "activityEvents",count(*) FILTER(WHERE capture_source='media') "mediaEvents",
        min(occurred_at) first,max(occurred_at) last,(SELECT count(*) FROM images) blobs,
        (SELECT coalesce(sum(bytes),0)::bigint FROM images) "imageBytes",
        (SELECT coalesce(sum(bytes),0)::bigint FROM assets WHERE hash IN (SELECT asset_hash FROM items WHERE kind='archived_file')) "fileBytes",
        (SELECT coalesce(sum(bytes),0)::bigint FROM assets) "assetBytes",
        coalesce((SELECT jsonb_agg(idx) FROM (SELECT index_status status,count(*) count FROM visible_items GROUP BY index_status) idx),'[]') indexing
      FROM visible_items`);
    const physical=await this.db.get<{value:string}>("SELECT value FROM runtime_state WHERE key='physical-storage-snapshot'");
    const snapshot:{bytes:number;asOf:string|null}=physical?JSON.parse(physical.value):{bytes:0,asOf:null};
    const {first,last,...totals}=counts!;
    return {...totals,firstCaptureAt:first?.toISOString()??null,lastCaptureAt:last?.toISOString()??null,...snapshot,
      physicalPending:!snapshot.asOf,logicalBytes:await this.logicalBytes(options)};
  }
  measurePhysicalStorage(){return this.measurePhysicalStorageAsync();}
  async measurePhysicalStorageAsync(){
    let bytes=(await this.db.get<{n:number}>(`SELECT coalesce(sum(pg_total_relation_size(oid)),0)::bigint n
      FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relkind='r'`))!.n;
    const visit=async(path:string)=>{
      try{
        for(const entry of await readdir(path,{withFileTypes:true})){
          const child=join(path,entry.name);
          if(entry.isDirectory())await visit(child);
          else if(entry.isFile())try{bytes+=(await stat(child)).size;}
          catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
        }
      }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    };
    for(const name of ['files','blobs','source-archive'])await visit(join(this.directory,name));
    const snapshot={bytes,asOf:new Date().toISOString()};
    await this.db.run(`INSERT INTO runtime_state(key,value) VALUES('physical-storage-snapshot',$1)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()`,[JSON.stringify(snapshot)]);
    return snapshot;
  }
}
