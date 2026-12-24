import {PgDatabase,type PgTransaction} from './pg-database.js';
import {openManagedPostgres,type ManagedPostgresRuntime,type ManagedPostgresOptions} from './pg-runtime.js';
import {installPgEpoch8Schema} from './pg-schema.js';
import {dirtyObservationGroups,lockEvidence,PgParams,removeArtifacts,substringPattern,writeChanges} from './pg-evidence.js';
import {visibleCaptureSql} from './file-access.js';
import {isHistoricalContentBackfill} from '@mote/shared';
import {privateDirectory} from './private-storage.js';
import {isDeepStrictEqual} from 'node:util';
import {StoreError} from './store-error.js';
import {revokeMemoryEvidence} from './memory-evidence-revocation.js';
import {compressRawUiTree,hydrateRawUiTree,writeRawUiTree,type CompressedTree} from './cold-payloads.js';
import {captureLibraryVersion} from './capture-library-version.js';
import {centralOcrState} from './plugins/central-ocr-state.js';
import {CAPTURE_BATCH_MAX_BYTES} from './capture-limits.js';
import {yieldTurn} from './event-loop-yield.js';
import {AssetStore,SMALL_BLOB_FAST_PATH_BYTES} from './assets.js';
import {inspectImageHeader} from './asset-work.js';
import {EvidenceArchive,observationKey} from './evidence-archive.js';
import {isStateExtension,samples as stateSamples} from '@mote/shared/state-series';
import {LEXICAL_SCORE_TEXT_LIMIT,literalTerms,broadenedTerms,rankDocuments,type LexicalDocument,type RankedDocument} from './lexical-bm25.js';
import {systemEventText,sourceContentTime,resolveCaptureEventTime,resolveFileRule,evidenceDependenciesSchema,capturePolicySchema,defaultCapturePolicy,resolveScreenImageProcessing,type FilePolicy} from '@mote/shared';
import {DeletionService} from './deletion-service.js';
import {MobileLayoutQueue} from './mobile-layout-parsers/queue.js';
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
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {z} from 'zod';
import { sourceConnectionSchema, sourceItemSchema, captureSchema, captureOcrState, type CapturePreview, type OcrState, type CaptureInput, type CaptureRecord, type Heartbeat, type DeviceRecord, type Activity } from '@mote/shared';
import {InvalidationCoordinator} from './invalidation-coordinator.js';
import {ASSISTANT_REVISION,CONNECTIONS_REVISION,IDEAS_BASE_REVISION,IDEAS_CONTENT_REVISION,LIBRARY_REVISION,bumpProjectionRevision} from './projection-revisions.js';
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

type StoreOptions=Omit<ManagedPostgresOptions,'dataDir'>&{embeddingEnabled?:boolean;maintenance?:boolean;backfillDays?:number};
type Ack={id:string;duplicate:boolean;blobHash:string|null;indexingStatus:string};
type CaptureRow={id:string;payload_json:CaptureInput;created_at:Date;asset_hash:string|null;mime:CaptureRecord['imageMime'];
  index_status:CaptureRecord['indexingStatus'];summary:string|null;fingerprint:string;original_fingerprint:string|null;
  deleted_at:Date|null;observation_key:string;ocr_result?:string;ocr_kind?:string;file_index?:string;central_ocr_status?:NonNullable<CaptureInput['ocr']>['status']};

export class EvidenceStore {
  captureInputReceived?:(input:CaptureInput)=>void|Promise<void>;
  readonly archive:EvidenceArchive;
  readonly assets:AssetStore;
  readonly deletion:DeletionService;
  readonly invalidation:InvalidationCoordinator;
  private readonly layouts:MobileLayoutQueue;
  private evidenceInvalidationListeners=new Set<(evidenceIds:readonly string[]|undefined,deleted:boolean|'retired'|undefined)=>void>();
  onEvidenceInvalidated(listener:(evidenceIds:readonly string[]|undefined,deleted:boolean|'retired'|undefined)=>void):()=>void{
    this.evidenceInvalidationListeners.add(listener);
    return ()=>{this.evidenceInvalidationListeners.delete(listener);};
  }

  private constructor(readonly directory:string,readonly db:PgDatabase,private readonly options:StoreOptions,
      private readonly runtime:ManagedPostgresRuntime){
    this.invalidation=new InvalidationCoordinator(db);
    this.assets=new AssetStore(this);
    this.archive=new EvidenceArchive(this);
    this.layouts=new MobileLayoutQueue(db);
    this.deletion=new DeletionService(db,{invalidation:this.invalidation});
    this.invalidation.subscribe('itemsDeleted',e=>this.signalInvalidation(e.captureIds,true));
    this.invalidation.subscribe('itemsForgotten',e=>this.signalInvalidation(e.captureIds,true));
  }
  static async open(directory:string,options:StoreOptions={}){
    const runtime=await openManagedPostgres({...options,dataDir:directory});
    const db=new PgDatabase(runtime.poolConfig);
    try{
      privateDirectory(directory);
      await installPgEpoch8Schema(db,{hasPgVector:runtime.hasPgVector});
      return new EvidenceStore(directory,db,options,runtime);
    }catch(error){
      await db.close();
      await runtime.stop();
      throw error;
    }
  }
  private closing?:Promise<void>;
  close(){return this.closing??=this.shutdown();}
  private async shutdown(){
    try{await this.layouts.close();}
    finally{try{await this.db.close();}finally{await this.runtime.stop();}}
  }
  private signalInvalidation(ids:readonly string[]|undefined,deleted:boolean|'retired'){
    this.db.afterCommit(()=>{for(const listener of this.evidenceInvalidationListeners)listener(ids,deleted);});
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
    return {input:original,verifiedBlob,fingerprint:sha256(JSON.stringify({...original,blobHash})),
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

  private async insert(tx:PgTransaction,p:Prepared,automatic=true):Promise<Ack>{
    const {input,verifiedBlob,fingerprint}=p,{id,source,deviceId,platform,appId,provenance:prov}=input;
    const notificationKey=platform==='ios'&&source==='notification'&&input.metadata?.notification?.action==='posted'
      ?input.metadata.notification.notificationKey:undefined;
    await lockEvidence(tx,[id,...(notificationKey?[JSON.stringify([deviceId,notificationKey])]:[])]);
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
    const indexable=hasIndexableCaptureText(input),status=this.options.embeddingEnabled&&indexable?'pending':'text_ready';
    const at=p.receivedAt??new Date().toISOString(),deviceHash=sha256(JSON.stringify(deviceId));
    const config=await tx.all<{key:string;value:string}>(`SELECT key,value FROM runtime_state WHERE key IN
      ('capture-policy-effective','perception-effective','image-file-policy-effective') FOR SHARE`);
    const settings=new Map(config.map(r=>[r.key,JSON.parse(r.value)]));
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
      source_id:prov?.sourceId,source_kind:source,device_id:deviceId,device_name:input.deviceName,platform,app_id:appId,
      external_id:prov?.externalId,revision:prov?.revision??'1',fingerprint,title:input.windowTitle??'',body_text:input.ocrText,
      content_text:text,search_text:text,uri:prov?.uri,asset_hash:hash,mime:input.imageMime,observed_at:input.capturedAt,
      modified_at:prov?.modifiedAt,occurred_at:input.capturedAt,occurred_end:time.effectiveEnd,context_at:time.effectiveAt,
      context_end:time.effectiveEnd,time_basis:time.basis,time_precision:time.precision,time_source:time.source,
      event_time_basis:time.basis,observation_key:key,payload_json:p.payload.json,capture_source:source,
      provenance_source_id:prov?.sourceId,content_role:prov?.document?.contentRole,privacy_collection:input.privacy.collection,
      privacy_excluded:input.privacy.excluded,index_status:status,created_at:at,updated_at:at,indexable_capture_text:indexable,
      ocr_status:captureOcrState(input).status,central_ocr_status:central,image_device_hash:deviceHash,
      screen_image_mode:mode,image_policy:imagePolicy,catalog_parent:parent,
      historical_followup:isHistoricalContentBackfill({contentAt:time.effectiveAt,ingestedAt:input.capturedAt,
        title:input.windowTitle,modifiedAt:prov?.modifiedAt,timeZone:input.metadata&&'deviceTimeZone' in input.metadata&&typeof input.metadata.deviceTimeZone==='string'?input.metadata.deviceTimeZone:undefined},(this.options.backfillDays??30)*86400000)
    };
    const columns=Object.keys(fields);
    await tx.run(`INSERT INTO items(${columns}) VALUES(${columns.map((_,i)=>'$'+(i+1))})`,Object.values(fields));
    await writeRawUiTree(tx,id,p.tree,at);
    await this.layouts.enqueue(input,fingerprint);
    await dirtyObservationGroups(tx,[key]);
    const obsolete=await tx.all<{id:string}>("SELECT id FROM item_outputs WHERE item_id=$1 AND kind='ctx_artifact'",[key]);
    if(obsolete.length)await removeArtifacts(tx,obsolete.map(r=>r.id));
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
    const device={deviceId,deviceName:input.deviceName,platform,status:'offline',queueDepth:0,lastCaptureAt:input.capturedAt,
      lastSeenAt:at,metadata:p.payload.deviceMetadata};
    const registration=await tx.run('INSERT INTO devices(id,name,platform,json) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
      [deviceId,input.deviceName,platform,device]);
    if(registration.changes)await bumpProjectionRevision(this.db,'connections');
    await writeChanges(tx,[id],'upsert');
    await bumpProjectionRevision(this.db,'ideas-content','library');
    await this.invalidation.onContentChanged({occurredAt:[time.effectiveAt]});
    return {id,duplicate:false,blobHash:hash,indexingStatus:status};
  }

  async ingest(raw:unknown,transaction?:(result:Ack)=>unknown){
    return (await this.ingestBatch([raw],transaction))[0]!;
  }
  private checkBatch(raw:unknown[]){
    if(!Array.isArray(raw)||!raw.length)throw new StoreError('Expected at least one observation',413);
    if(Buffer.byteLength(JSON.stringify(raw))>CAPTURE_BATCH_MAX_BYTES)throw new StoreError('Observation batch exceeds 32 MiB',413);
  }
  async ingestBatch(raw:unknown[],transaction?:(result:Ack,index:number)=>unknown,before?:()=>unknown){
    this.checkBatch(raw);
    const prepared:Prepared[]=[];
    for(let i=0;i<raw.length;i+=4)prepared.push(...await Promise.all(raw.slice(i,i+4).map(item=>this.prepare(item))));
    this.checkBatch(prepared.map(p=>p.input));
    const results:Ack[]=[];
    for(let offset=0;offset<raw.length;offset+=25){
      const chunk=prepared.slice(offset,offset+25),releases:Array<()=>Promise<void>>=[];
      try{
        for(const item of chunk)await this.installOriginal(item,releases);
        const committed=await this.db.transaction(async tx=>{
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
      prepareItem:(item:CaptureInput,index:number)=>Promise<Prepared>=item=>this.prepare(item),signal?:AbortSignal){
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
        const committed=await this.db.transaction(async()=>{
          signal?.throwIfAborted();
          await authorize?.(offset,end);
          const batch:Outcome[]=[];
          for(const [j,p] of prepared.entries()){
            const {id,deviceId}=raw[offset+j];
            if(p.status==='rejected'){batch.push({id,error:p.reason});continue;}
            try{
              const result=await this.db.transaction(async tx=>{
                const ack=await this.insert(tx,p.value);
                await transaction?.(ack,offset+j);
                await this.captureReceived(deviceId);
                return ack;
              });
              batch.push({id,result});
            }catch(error){batch.push({id,error});}
          }
          signal?.throwIfAborted();
          return batch;
        });
        results.push(...committed);
      }finally{for(const release of releases)await release();}
    }
    return results;
  }

  captureScope(range:Range,p:PgParams){
    const clauses=['i.fingerprint IS NOT NULL','i.deleted_at IS NULL','NOT i.privacy_excluded','i.canonical_item_id IS NULL',visibleCaptureSql(this.db)];
    const order=range.capturedOrder?'i.occurred_at':'i.context_at';
    if(range.after)clauses.push((range.capturedOrder?order:'i.context_end')+'>='+p.bind(range.after));
    if(range.before)clauses.push(order+'<'+p.bind(range.before));
    for(const [field,value] of [['i.device_id',range.deviceId],['i.provenance_source_id',range.sourceId],['i.capture_source',range.source]] as const)
      if(value!==undefined)clauses.push(field+'='+p.bind(value));
    if(range.sourceIds)clauses.push('i.provenance_source_id=ANY('+p.bind(range.sourceIds)+')');
    if(range.sources)clauses.push('i.capture_source=ANY('+p.bind(range.sources)+')');
    for(const key of ['projectKey','repositoryKey','provider','sessionId'] as const)
      if(range[key])clauses.push(`i.payload_json#>>'{provenance,document,coding,${key}}'=${p.bind(range[key])}`);
    if(range.collection==='activity')clauses.push("i.privacy_collection='activity'");
    if(range.collection==='content')clauses.push("i.privacy_collection IS DISTINCT FROM 'activity' AND i.capture_source<>'activity'");
    if(range.appId!==undefined){
      const app=p.bind(range.appId);
      clauses.push(`(CASE WHEN i.capture_source='media' THEN EXISTS(SELECT FROM jsonb_array_elements(i.payload_json#>'{metadata,media,sessions}') v WHERE v->>'appId'=${app}) ELSE i.app_id=${app} END)`);
    }
    if(range.ocrStatus)clauses.push(`(CASE WHEN i.ocr_status='disabled' THEN coalesce(i.central_ocr_status,i.ocr_status) ELSE i.ocr_status END)=${p.bind(range.ocrStatus)}`);
    return {where:clauses.join(' AND '),order};
  }
  private cursor(value?:string){
    if(!value)return;
    try{return z.object({t:z.string().datetime(),id:z.string().uuid()}).strict().parse(JSON.parse(Buffer.from(value,'base64url').toString()));}
    catch{throw new StoreError('Invalid capture cursor');}
  }
  private async records(ids:readonly string[],metadataOnly=false,history=false):Promise<CaptureRecord[]>{
    if(!ids.length)return [];
    const rows=await this.db.all<CaptureRow>(`SELECT i.id,i.created_at,i.asset_hash,i.mime,i.index_status,i.central_ocr_status,
      ${metadataOnly?"(i.payload_json-'ocrText'-'summary')||jsonb_build_object('ocrText',CASE WHEN i.payload_json->>'ocrText'<>'' THEN 'x' ELSE '' END) AS payload_json,NULL AS summary":"i.payload_json,i.summary"},
      o.kind ocr_kind,${metadataOnly?"(o.metadata_json-ARRAY['text','transcript','payload'])":"o.metadata_json"}::text ocr_result,
      f.metadata_json::text file_index FROM items i
      LEFT JOIN LATERAL (SELECT kind,metadata_json FROM item_outputs WHERE item_id=i.id AND current AND
        ((kind='perception_result' AND revision='ocr') OR (kind='image_product' AND metadata_json->>'kind'='ocr'))
        ORDER BY kind='perception_result' DESC,updated_at DESC LIMIT 1) o ON true
      LEFT JOIN item_outputs f ON f.id='fsx:'||i.id AND f.kind='file_snapshot_index'
      WHERE i.id=ANY($1) AND ${history?"i.deleted_at IS NULL AND NOT i.privacy_excluded AND i.fingerprint IS NOT NULL AND EXISTS(SELECT 1 FROM sources s WHERE s.id=i.source_id AND s.enabled AND NOT s.excluded)":this.captureScope({},new PgParams()).where}`,[ids]);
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
  historicalEvidence(ids:readonly string[]){return this.records(ids,false,true);}
  evidence(ids:readonly string[]){return this.records(ids);}
  evidenceMetadata(ids:readonly string[]){return this.records(ids,true);}
  async existingCaptureIds(ids:readonly string[]){
    return (await this.db.all<{id:string}>('SELECT id FROM items WHERE id=ANY($1) AND fingerprint IS NOT NULL AND deleted_at IS NULL',[ids])).map(r=>r.id);
  }
  async currentEvidenceIds(ids:readonly string[]){
    return new Set((await this.db.all<{id:string}>(`SELECT i.id FROM items i WHERE i.id=ANY($1) AND ${this.captureScope({},new PgParams()).where}`,[ids])).map(r=>r.id));
  }
  async isCurrentEvidence(id:string){return (await this.currentEvidenceIds([id])).has(id);}
  async list(range:Range={}){
    const p=new PgParams(),{where,order}=this.captureScope(range,p),limit=Math.max(1,Math.min(200,range.limit??50));
    const cursor=this.cursor(range.cursor);
    const totalCount=range.includeTotal===false?undefined:(await this.db.get<{n:number}>(`SELECT count(*) n FROM items i WHERE ${where}`,p.values))!.n;
    const seek=cursor?`AND (${order},i.id)<(${p.bind(cursor.t)},${p.bind(cursor.id)})`:'';
    const rows=await this.db.all<{id:string;at:Date}>(`SELECT i.id,${order} at FROM items i WHERE ${where} ${seek}
      ORDER BY ${order} DESC,i.id DESC LIMIT ${p.bind(limit+1)}`,p.values);
    const items=await this.records(rows.slice(0,limit).map(r=>r.id)),last=rows[limit-1];
    return {items,totalCount,nextCursor:rows.length>limit?Buffer.from(JSON.stringify({t:last.at.toISOString(),id:last.id})).toString('base64url'):null};
  }
  async searchPage(range:Range&{query?:string}){
    const retrieval={mode:'lexical' as const,degraded:false};
    if(!range.query?.trim())return {...await this.list(range),retrieval};
    const query=range.query,cursor=this.cursor(range.cursor),limit=Math.max(1,Math.min(200,range.limit??50));
    const recall=async(broaden:boolean)=>{
      const p=new PgParams(),{where}=this.captureScope(range,p);
      const terms=broaden?broadenedTerms(query):literalTerms(query);
      const corpus=(await this.db.get<{n:number}>(`SELECT count(*) n FROM items i WHERE ${where}`,p.values))!.n;
      const predicate=terms.map(t=>'i.search_text ILIKE '+p.bind(substringPattern(t.text))).join(broaden?' OR ':' AND ');
      const rows=await this.db.all<{id:string;at:Date;body:string;appId:string;appName:string;total:number}>(`
        SELECT i.id,i.context_at at,left(i.search_text,${LEXICAL_SCORE_TEXT_LIMIT}) body,i.app_id AS "appId",
          i.payload_json->>'appName' AS "appName",count(*) OVER() total FROM items i WHERE ${where} AND (${predicate||'false'})
        ORDER BY i.context_at DESC,i.id DESC LIMIT 4096`,p.values);
      const documents=rows.map(r=>{
        const meta=searchMetaText(r);
        return {id:r.id,at:r.at.toISOString(),meta,body:meta&&r.body.startsWith(meta)?r.body.slice(meta.length).trimStart():r.body};
      });
      return {ranked:rankDocuments(documents,terms,corpus),total:rows[0]?.total??0};
    };
    let result=await recall(false);
    if(!result.total)result=await recall(true);
    const start=cursor?result.ranked.findIndex(r=>r.id===cursor.id)+1:0;
    const selected=cursor&&!start?[]:result.ranked.slice(start,start+limit);
    const items=await this.records(selected.map(r=>r.id)),last=items.at(-1);
    return {items,totalCount:range.includeTotal===false?undefined:result.total,retrieval,
      nextCursor:result.ranked.length>start+limit&&last?Buffer.from(JSON.stringify({t:new Date(sourceContentTime(last)).toISOString(),id:last.id})).toString('base64url'):null};
  }
  async search(range:Range&{query?:string}){return (await this.searchPage({...range,includeTotal:false})).items;}
  vectorQuery(model:string,range:Range={}){
    const p=new PgParams(),{where}=this.captureScope(range,p);
    return {sql:`SELECT i.id,i.embedding FROM items i WHERE ${where} AND i.embedding_model=${p.bind(model)} AND i.embedding IS NOT NULL`,values:p.values};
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
    await this.db.run("UPDATE items SET index_status='failed',index_error=$2,attempts=attempts+1 WHERE id=$1 AND deleted_at IS NULL",[id,error.slice(0,500)]);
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
      await tx.run(`INSERT INTO devices(id,name,platform,json) VALUES($1,$2,$3,$4)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name,platform=excluded.platform,json=excluded.json,updated_at=now()`,
        [beat.deviceId,beat.deviceName,beat.platform,{...beat,lastSeenAt:new Date().toISOString()}]);
      await bumpProjectionRevision(this.db,'connections');
      return {ok:true};
    });
  }
  async captureReceived(deviceId:string){
    const result=await this.db.run("UPDATE devices SET json=json||jsonb_build_object('lastSeenAt',now()),updated_at=now() WHERE id=$1",[deviceId]);
    if(result.changes)await bumpProjectionRevision(this.db,'connections');
  }
  async devices(){return (await this.db.all<{json:DeviceRecord}>('SELECT json FROM devices')).map(r=>r.json);}
  async updates(cursor:number,limit=100){
    const rows=await this.db.all<{seq:number;id:string;operation:string;changed_at:Date}>('SELECT seq,id,operation,changed_at FROM changes WHERE seq>$1 ORDER BY seq LIMIT $2',[cursor,limit]);
    const byId=new Map((await this.evidence(rows.filter(r=>r.operation==='upsert').map(r=>r.id))).map(r=>[r.id,r]));
    return {items:rows.map(r=>({...r,changed_at:r.changed_at.toISOString(),record:r.operation==='upsert'?byId.get(r.id)??null:null})),nextCursor:rows.at(-1)?.seq??cursor};
  }
  async changeCursor(){return (await this.db.get<{value:number}>("SELECT value FROM change_sequences WHERE name='changes'"))?.value??0;}
  async deletionRevision(){return (await this.db.get<{n:number}>("SELECT coalesce(max(seq),0) n FROM changes WHERE operation IN ('delete','supersede')"))!.n;}
  private async changed(tx:PgTransaction,id:string,keys:string[]){
    await dirtyObservationGroups(tx,keys);
    const artifacts=await removeArtifacts(tx,[],[id]);
    await revokeMemoryEvidence(this.db,[id,...artifacts],false);
    await writeChanges(tx,[id],'supersede');
    await writeChanges(tx,[id],'upsert');
    await bumpProjectionRevision(this.db,'library','ideas-content');
    this.signalInvalidation([id],false);
  }
  async invalidateMemoryEvidence(id:string,deleted=false){
    await this.db.transaction(async()=>{
      await revokeMemoryEvidence(this.db,[id],deleted);
      this.signalInvalidation([id],deleted);
    });
  }
  async deleteInTransaction(id:string,preserveDialogue=false,retainPublishedMemory=false){
    if(!this.db.inTransaction)throw new StoreError('Evidence deletion requires a transaction');
    const r=await this.deletion.hardDeleteItem(id,{gcAssets:false,retireMemories:!retainPublishedMemory});
    return {deleted:r.deletedItemIds.length};
  }
  async delete(id:string,assertCurrent?:()=>unknown){
    return this.db.transaction(async tx=>{
      await lockEvidence(tx,[id]);
      await assertCurrent?.();
      const result=await this.deleteInTransaction(id,true);
      tx.afterCommit(()=>this.collectDeletedEvidence());
      return result;
    });
  }
  normalDelete(id:string){return this.deletion.normalDelete({captureIds:[id]});}
  async forget(id:string){
    return this.db.transaction(async tx=>{
      const result=await this.deletion.privacyForget({captureIds:[id]},{gcAssets:false});
      tx.afterCommit(()=>this.collectDeletedEvidence());
      return result;
    });
  }
  async releaseOriginal(id:string){
    return this.db.transaction(async tx=>{
      const result=await this.deletion.releaseOriginalAsset({captureIds:[id]},{gcAssets:false});
      tx.afterCommit(()=>this.collectDeletedEvidence());
      return result;
    });
  }
  async collectDeletedEvidence(){await this.assets.sweep();}
  sweep(){return this.assets.sweep();}
}
