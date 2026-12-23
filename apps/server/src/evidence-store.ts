import {revokeMemoryEvidence} from './memory-evidence-revocation.js';
import {retainConversationRoots,retainedConversationResult} from './conversation-retention.js';
import {captureSessionMembersSql} from './capture-session-members.js';
import {installVaultSchema,vaultStorageLedgerInstallations} from './vault-schema-installation.js';
import {centralOcrState} from './plugins/central-ocr-state.js';
import {CAPTURE_BATCH_MAX_BYTES} from './capture-limits.js';
import {scheduleNextTick,yieldTurn} from './event-loop-yield.js';
import {AssetStore} from './assets.js';
import {archivedTodoSchema} from './todos.js';
import {EvidenceArchive,observationKey} from './evidence-archive.js';
import {StorageLedger,type StorageMeterBreakdown,type StorageMeters} from './storage-ledger.js';
import {vaultStorageMeters} from './vault-storage-meters.js';
import {isStateExtension,samples as stateSamples} from '@mote/shared/state-series';
import { moteText } from './i18n.js';
import {textSearch,broadenedTextSearch} from './text-search.js';
import {encodeVector} from './vector-codec.js';
import {LEXICAL_SCORE_TEXT_LIMIT,literalTerms,broadenedTerms,rankDocuments,type LexicalDocument,type RankedDocument} from './lexical-bm25.js';
import {availableFileAttachmentSql,readableFileSql} from './file-access.js';
import {systemEventText,sourceContentTime,resolveCaptureEventTime,resolveFileRule,evidenceDependenciesSchema,capturePolicySchema,defaultCapturePolicy,resolveScreenImageProcessing,type FilePolicy} from '@mote/shared';
import {exportMemoryDeletions,restoreMemoryDeletions} from './plugins/memory-deletions.js';
import {exportPortableMaterials,preparePortableMaterials,restorePortableMaterials,portableMaterialEstimate} from './material-portable.js';
import {CAPTURE_ITEM_SQL,captureItemSql,CAPTURE_ROW_COLS,captureRowCols,deleteItemFts,insertItemFts,isV2ExternalContentFts,SOURCE_REGISTERED_SQL,sourceCaptureCurrentSql,sourceHeadId,sourceVersionId,upsertRegisteredSource} from './unified-storage.js';
import {DeletionService} from './deletion-service.js';
import {captureLayoutInput,defaultAppLayoutParserRegistry} from './mobile-layout-parsers/registry.js';
import {publishMobileLayoutOutputs} from './mobile-layout-parsers/outputs.js';
import {captureDailyProjectionSnapshot,prepareDailyEvidenceStatsForWrites,recordDailyCaptureInserted,recordDailyCapturesInserted,recordDailyCaptureRemoved,recordDailyCaptureUpdated} from './daily-evidence-stats.js';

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
import {memorySchema} from './memory-schema.js';
import type { DatabaseSync } from 'node:sqlite';
import {StoreDatabase} from './sqlite-database.js';
import { createHash } from 'node:crypto';
import { readFileSync, existsSync, unlinkSync, readdirSync, statSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import sharp, { type Metadata } from 'sharp';
import {z} from 'zod';
import { sourceConnectionSchema, sourceItemSchema, captureSchema, captureOcrState, type CapturePreview, type OcrState, type CaptureInput, type CaptureRecord, type Heartbeat, type DeviceRecord, type Activity, type AppLayoutParseInput, type AppLayoutParseResult } from '@mote/shared';
import {LEGACY_ENCRYPTION_ERROR,privateDirectory,privateSqliteFile} from './private-storage.js';
import {hasLegacyEncryptedSqliteState} from './legacy-encryption-check.mjs';
import {mediaActivity,type MediaActivityRange} from './media-activity.js';
import {ArchivedFileStore} from './archived-files.js';
import {installTaskRecords} from './task-records.js';
import {invalidateTaskEvidence} from './task-evidence.js';
import {installAssistantCards,invalidateAssistantCardEvidence} from './assistant-card-storage.js';
import {installAssistantCommitments,invalidateAssistantCommitmentEvidence} from './assistant-commitment-storage.js';
import {memoryWithOriginalAvailability,prepareMemoryOriginalRelease,releasedOriginalIdsForScope,releasedMemoryOriginal,releasedMemoryOriginalsSchema,type ReleasedMemoryOriginal} from './memory-original-retention.js';
import {purgeThumbnailCache} from './thumbnail-cache-purge.js';
import {InvalidationCoordinator} from './invalidation-coordinator.js';
import {ASSISTANT_REVISION,IDEAS_BASE_REVISION,IDEAS_CONTENT_REVISION,LIBRARY_REVISION,bumpProjectionRevision} from './projection-revisions.js';
import {EVIDENCE_LINK_OWNER,EVIDENCE_LINK_ROLE,EVIDENCE_LINK_TARGET,addEvidenceLinks,hasEvidenceLinksTable} from './evidence-links.js';
import {insertMemoryRow} from './memory-storage-schema.js';
import {recordConversationLifecycleEvent,recordMemoryLifecycleEvent} from './memory-lifecycle-events.js';
import {retireOwnerQuestionsForEvidence} from './owner-questions-schema.js';
import {deleteMemoryDeletionsByIds,markDependentMemoriesStale,onCaptureInserted,onCapturesInserted,onCaptureJsonUpdated,onSourceHeadMarkedDeleted,recordSupersedeChange,recordUpsertChange} from './retirement-hooks.js';

export class StoreError extends Error { constructor(message:string, public statusCode=400, options?:ErrorOptions) {super(message,options);} }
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
type Prepared = {input:CaptureInput;bytes?:Buffer;hash:string|null;fingerprint:string;receivedAt?:string};
/** Per-chunk ingest accumulation: cross-item projections, hooks and device
 * registration run once per transaction instead of once per item. */
type InsertBatch = {
  statsIds:Set<string>;
  hookIds:string[];
  devices:Map<string,Heartbeat>;
  layoutJobs:{id:string;input:AppLayoutParseInput;result:AppLayoutParseResult;receivedAt:string;promote:boolean}[];
  freshCount:number;
};
type Row = {id:string;json:string;received_at:string;blob_hash:string|null;mime:string|null;index_status:CaptureRecord['indexingStatus'];summary:string|null};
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
const CAPTURE_SEARCH_TEXT_SQL="(mote_search_text(items.payload_json) || ' ' || coalesce(items.summary,'') || ' ' || coalesce((SELECT group_concat(json_extract(metadata_json,'$.text'),' ') FROM item_outputs WHERE item_id=items.id AND kind='perception_result' AND revision='ocr' AND current=1),''))";
const LEXICAL_POOL_LIMIT=4096;
export class EvidenceStore {
  /** Trusted intake observers run in the receive transaction, never on replay. */
  captureInputReceived?: (input:CaptureInput)=>void;
  db:DatabaseSync;
  readonly archive:EvidenceArchive;
  readonly assets:AssetStore;
  readonly deletion:DeletionService;
  readonly invalidation=new InvalidationCoordinator();
  /** Mobile layout outputs are derived after the ingest transaction commits, so
   * parser work never blocks the receive path. `flushLayoutOutputs` drains
   * deterministically for tests and shutdown. */
  private layoutQueue:{id:string;input:AppLayoutParseInput;result:AppLayoutParseResult;receivedAt:string;promote:boolean}[]=[];
  private layoutDrainScheduled=false;
  private layoutDrainCancel?:()=>void;
  private ledger!:StorageLedger;
  private corpusCounts=new Map<string,{watermark:string;count:number}>();
  private evidenceInvalidationListeners=new Set<(evidenceIds:readonly string[]|undefined,deleted:boolean|'retired'|undefined)=>void>();
  onEvidenceInvalidated(listener:(evidenceIds:readonly string[]|undefined,deleted:boolean|'retired'|undefined)=>void):()=>void{
    this.evidenceInvalidationListeners.add(listener);
    return ()=>{this.evidenceInvalidationListeners.delete(listener);};
  }
  constructor(public directory:string, private options:{embeddingEnabled?:boolean;maintenance?:boolean}={}) {
    privateDirectory(directory);
    privateSqliteFile(join(directory,'mote.sqlite'),true);
    for(const suffix of ['-wal','-shm','-journal'])privateSqliteFile(join(directory,`mote.sqlite${suffix}`));
    this.db=new StoreDatabase(join(directory,'mote.sqlite'));
    this.invalidation.attachDatabase(this.db);
    try {
    // Initial schema reads can contend with another process recovering the WAL.
    // Install the existing wait policy before any access to the vault schema.
    this.db.exec('PRAGMA busy_timeout=5000');
    this.db.function('mote_image_device_hash',{deterministic:true},value=>sha256(JSON.stringify(String(value))));
    this.db.function('mote_screen_image_mode',{deterministic:true},(raw,platform,appId)=>{
      try{
        const policy=raw===null?defaultCapturePolicy():capturePolicySchema.parse(JSON.parse(String(raw)));
        return resolveScreenImageProcessing(policy,{platform:String(platform??''),appId:String(appId??'')});
      }catch{
        return defaultCapturePolicy().defaultScreenProcessing;
      }
    });
    this.db.function('mote_image_policy',{deterministic:true},(raw,sourceId,mime,override)=>{
      if(raw===null)return null;
      const saved=JSON.parse(String(raw)) as {revision:string;policy:FilePolicy},rule=override?{sourceId:String(sourceId),type:String(mime),profileId:String(override)}:resolveFileRule(saved.policy,String(sourceId),String(mime)),profile=saved.policy.profiles.find(p=>p.id===rule.profileId);
      if(!profile)return null;
      return JSON.stringify({revision:saved.revision,rule,profile,services:saved.policy.services.filter(s=>s.id===profile.serviceId||s.id===profile.modelServiceId)});
    });
    // Backend epoch 7 is a deliberate vault cutover. Never infer that an old
    // populated schema has the new archive and visibility semantics.
    const priorTable=this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 1").get();
    if(priorTable){
      const stateTable=this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_state'").get();
      const epoch=stateTable?this.db.prepare("SELECT value FROM runtime_state WHERE key='backend_epoch'").get()?.value:undefined;
      if(epoch!=='7'){
        throw new StoreError('Unsupported Mote vault epoch. Backend epoch 7 requires a new empty data directory; existing data is retained.',409);
      }
      if(hasLegacyEncryptedSqliteState(this.db)){
        throw new StoreError(LEGACY_ENCRYPTION_ERROR,409);
      }
    }
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA wal_autocheckpoint=4000; PRAGMA cache_size=-65536; PRAGMA mmap_size=268435456; PRAGMA temp_store=MEMORY; PRAGMA foreign_keys=ON');
    // A failed first installation must not leave a populated, epoch-less vault.
    // Closing this connection rolls back its own unfinished schema transaction.
    if(!priorTable)this.db.exec('BEGIN IMMEDIATE');
    this.db.function('mote_central_ocr_status',{deterministic:true},(state,error,enabled)=>centralOcrState({state:String(state),error:error===null?null:String(error)},enabled!==0).status);
    this.db.function('mote_ocr_status',{deterministic:true},json=>captureOcrState(JSON.parse(String(json))).status);
    this.db.function('mote_context_end',{deterministic:true},json=>resolveCaptureEventTime(JSON.parse(String(json))).effectiveEnd);
    this.db.function('mote_context_time',{deterministic:true},json=>resolveCaptureEventTime(JSON.parse(String(json))).effectiveAt);
    this.db.function('mote_event_time_basis',{deterministic:true},json=>resolveCaptureEventTime(JSON.parse(String(json))).basis);
    this.db.function('mote_search_text',{deterministic:true},json=>searchText(JSON.parse(String(json))));
    this.db.function('mote_indexable_capture_text',{deterministic:true},json=>hasIndexableCaptureText(JSON.parse(String(json)))?1:0);
    // Register before installVaultSchema so ALTER TABLE migrations on existing vaults can re-parse items FTS triggers.
    this.db.function('mote_observation_key',{deterministic:true},json=>observationKey(JSON.parse(String(json))));
    installVaultSchema(this.db);
    this.repairSearchIndex();
    this.db.prepare("INSERT OR IGNORE INTO runtime_state(key,value) VALUES('backend_epoch','7')").run();
    this.db.exec('PRAGMA user_version=7');
    this.deletion=new DeletionService(this.db,{invalidation:this.invalidation,beforeHide:ids=>{
      const linked=this.db.prepare(`SELECT DISTINCT target_id FROM evidence_links
        WHERE owner_type IN ('memory','memory_deletion') AND target_type IN ('item','capture') AND role='evidence'
          AND target_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids));
      for(const row of linked){
        const id=String(row.target_id),receipt=prepareMemoryOriginalRelease(this,id,'hide');
        if(receipt)revokeMemoryEvidence(this.db,[id],true,receipt);
      }
    }});
    this.assets=new AssetStore(this);
    this.archive=new EvidenceArchive(this);
    this.ledger=new StorageLedger(this.db,['assets'],vaultStorageLedgerInstallations);
    this.ledger.registerAll(vaultStorageMeters);
    installTaskRecords(this);
    installAssistantCards(this);
    installAssistantCommitments(this);
    // Complete the metering schema for every vault-owned table before exposing
    // the new store. Reopening must not install triggers omitted on first use.
    this.ledger.bytes();
    if(!priorTable)this.db.exec('COMMIT');
    // Remove only orphan content-addressed files left by interrupted writes/transactions.
    if(!options.maintenance)this.sweep();
    } catch(error) {
      try { this.close(); }
      catch(cleanup) { throw new AggregateError([error,cleanup],'Vault initialization and cleanup failed',{cause:error}); }
      throw error;
    }
  }
  /** Older vaults can retain orphan Coding rows and pre-OCR capture bodies.
   * Commit the marker with the repair so an interrupted upgrade retries. */
  private repairSearchIndex(){
    const db=this.db,key='fts-coding-and-ocr-v1';
    if(db.prepare('SELECT 1 FROM runtime_state WHERE key=?').get(key)||isV2ExternalContentFts(db))return;
    const own=!db.isTransaction;
    if(own)db.exec('BEGIN IMMEDIATE');
    try{
      if(db.prepare('INSERT OR IGNORE INTO runtime_state(key,value) VALUES(?,?)').run(key,'1').changes){
        db.exec(`DELETE FROM items_fts WHERE kind='coding-agent' AND NOT EXISTS(SELECT 1 FROM items i WHERE i.id=items_fts.item_id AND i.deleted_at IS NULL);
          DELETE FROM items_fts_keys WHERE kind='coding-agent' AND NOT EXISTS(SELECT 1 FROM items i WHERE i.id=items_fts_keys.item_id AND i.deleted_at IS NULL)`);
        const rows=db.prepare(`SELECT DISTINCT o.item_id FROM item_outputs o JOIN items i ON i.id=o.item_id
          WHERE o.kind='perception_result' AND o.revision='ocr' AND o.current=1 AND i.fingerprint IS NOT NULL AND i.deleted_at IS NULL`);
        for(const row of rows.iterate()){
          const record=this.evidence([String(row.item_id)])[0];
          if(record)this.refreshCaptureFts(record);
        }
      }
      if(own)db.exec('COMMIT');
    }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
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
  private assembleRecord(row:Row,metadataOnly:boolean,ocrJson:string|undefined,jobs:Array<{kind:unknown;state:unknown;error:unknown}>,snapshotIndexJson:string|undefined,perceptionEnabled:boolean):CaptureRecord {
    const ocr=ocrJson?JSON.parse(ocrJson):undefined;
    const original=JSON.parse(row.json);
    original.ocrText=notificationEvidenceText(original);
    if(snapshotIndexJson&&original.provenance?.document)original.provenance.document.fileIndex=JSON.parse(snapshotIndexJson);
    const ocrJob=!original.ocrText&&captureOcrState(original).status==='disabled'?jobs.find(j=>j.kind==='ocr'):undefined;
    const {transcript:_,text:ocrText,...ocrMetadata}=ocr??{};
    return {...original,...(ocr?{ocrText:ocr.text??'',ocr:{status:'completed',updatedAt:ocr.generatedAt}}:ocrJob?{ocr:centralOcrState({state:String(ocrJob.state),error:ocrJob.error===null?null:String(ocrJob.error)},perceptionEnabled)}:{}),...(ocr?{perception:{results:[{kind:'ocr',...ocrMetadata,textLength:typeof ocrText==='string'?ocrText.length:0}],layers:['L1']}}:{}),...(row.blob_hash?{perceptionJobs:jobs}:{}),receivedAt:row.received_at,blobHash:row.blob_hash,imageMime:row.mime,indexingStatus:row.index_status,...(row.summary?{summary:row.summary}:{}),...(metadataOnly?{ocrText:''}:{})};
  }
  private perceptionEnabled():boolean {
    return this.db.prepare("SELECT json_extract(value,'$.enabled') AS enabled FROM runtime_state WHERE key='perception-effective'").get()?.enabled!==0;
  }
  private record(row:Row,metadataOnly=false,enabled?:boolean):CaptureRecord {
    const ocrRow=this.db.prepare(`SELECT kind,${metadataOnly?"json_remove(metadata_json,'$.text','$.transcript','$.payload')":"metadata_json"} json FROM item_outputs WHERE item_id=? AND current=1 AND ((kind='perception_result' AND revision='ocr') OR (kind='image_product' AND json_extract(metadata_json,'$.kind')='ocr')) ORDER BY CASE kind WHEN 'perception_result' THEN 0 ELSE 1 END LIMIT 1`).get(row.id) as {kind:string;json:string}|undefined;
    const jobs=row.blob_hash?this.db.prepare("SELECT revision AS kind,content_text AS state,json_extract(metadata_json,'$.error') AS error FROM pipeline_work_queue WHERE item_id=? AND kind='perception_job' AND revision='ocr'").all(row.id).map(job=>({kind:job.kind,state:job.state,error:job.error})):[];
    const snapshotIndex=this.db.prepare("SELECT metadata_json AS json FROM item_outputs WHERE id=? AND kind='file_snapshot_index'").get(`fsx:${row.id}`);
    return this.assembleRecord(row,metadataOnly,ocrRow?this.normalizeOcrOutput(ocrRow.kind,ocrRow.json):undefined,jobs,snapshotIndex?String(snapshotIndex.json):undefined,enabled??this.perceptionEnabled());
  }
  private records(rows:readonly Row[],metadataOnly=false):CaptureRecord[] {
    if(!rows.length)return [];
    const enabled=this.perceptionEnabled();
    if(rows.length===1)return [this.record(rows[0],metadataOnly,enabled)];
    const ocrById=new Map<string,string>();
    const jobsById=new Map<string,Array<{kind:unknown;state:unknown;error:unknown}>>();
    const snapshotById=new Map<string,string>();
    const uniqueIds=[...new Set(rows.map(row=>row.id))];
    const blobRowIds=[...new Set(rows.filter(row=>Boolean(row.blob_hash)).map(row=>row.id))];
    const ocrStmt=this.db.prepare(`SELECT item_id AS capture_id,kind,${metadataOnly?"json_remove(metadata_json,'$.text','$.transcript','$.payload')":"metadata_json"} json FROM item_outputs WHERE item_id IN (SELECT value FROM json_each(?)) AND current=1 AND ((kind='perception_result' AND revision='ocr') OR (kind='image_product' AND json_extract(metadata_json,'$.kind')='ocr')) ORDER BY CASE kind WHEN 'perception_result' THEN 0 ELSE 1 END`);
    const snapshotStmt=this.db.prepare("SELECT item_id AS capture_id,metadata_json AS json FROM item_outputs WHERE item_id IN (SELECT value FROM json_each(?)) AND kind='file_snapshot_index'");
    for(let offset=0;offset<uniqueIds.length;offset+=500){
      const chunk=JSON.stringify(uniqueIds.slice(offset,offset+500));
      for(const row of ocrStmt.all(chunk) as Array<{capture_id:string;kind:string;json:string}>){
        if(ocrById.has(String(row.capture_id)))continue;
        const normalized=this.normalizeOcrOutput(String(row.kind),String(row.json));
        if(normalized)ocrById.set(String(row.capture_id),normalized);
      }
      for(const row of snapshotStmt.all(chunk))snapshotById.set(String(row.capture_id),String(row.json));
    }
    if(blobRowIds.length){
      const jobsStmt=this.db.prepare("SELECT item_id AS capture_id,revision AS kind,content_text AS state,json_extract(metadata_json,'$.error') AS error FROM pipeline_work_queue WHERE item_id IN (SELECT value FROM json_each(?)) AND kind='perception_job' AND revision='ocr'");
      for(let offset=0;offset<blobRowIds.length;offset+=500){
        const chunk=JSON.stringify(blobRowIds.slice(offset,offset+500));
        for(const row of jobsStmt.all(chunk)){
          const id=String(row.capture_id);
          let list=jobsById.get(id);if(!list){list=[];jobsById.set(id,list);}
          list.push({kind:row.kind,state:row.state,error:row.error});
        }
      }
    }
    return rows.map(row=>this.assembleRecord(row,metadataOnly,ocrById.get(row.id),row.blob_hash?jobsById.get(row.id)??[]:[],snapshotById.get(row.id),enabled));
  }
  private clauses(range:Range={}) {
    const clauses:string[]=[captureItemSql('items'),`(${sourceCaptureCurrentSql('items.id')} OR id IN (SELECT item_id FROM file_control_state WHERE kind='file_head'))`]; const values:(string|number)[]=[];
    clauses.push(`(NOT EXISTS(SELECT 1 FROM file_control_state v WHERE v.id='fv:'||items.id AND v.kind='file_version') OR ${readableFileSql('items.id')})`);
    clauses.push(availableFileAttachmentSql(this.db,'items.id'));
    // An excerpt created to cite a range is not another discovered file.
    clauses.push(`(EXISTS(SELECT 1 FROM file_control_state own WHERE own.id='fv:'||items.id AND own.kind='file_version') OR NOT EXISTS(SELECT 1 FROM evidence_links l JOIN file_control_state parent ON parent.id='fv:'||l.owner_id AND parent.kind='file_version' WHERE l.owner_type='file' AND l.target_type='item' AND l.target_id=items.id AND l.role='file_evidence'))`);
    if(range.after) {clauses.push(range.capturedOrder?'occurred_at >= ?':'context_end >= ?');values.push(new Date(range.after).toISOString());}
    if(range.before) {clauses.push(range.capturedOrder?'occurred_at < ?':'context_at < ?');values.push(new Date(range.before).toISOString());}
    if(range.deviceId) {clauses.push('device_id = ?');values.push(range.deviceId);}
    if(range.sourceIds!==undefined){clauses.push("provenance_source_id IN (SELECT value FROM json_each(?))");values.push(JSON.stringify(range.sourceIds));}
    if(range.sourceId){clauses.push('provenance_source_id = ?');values.push(range.sourceId);}
    for(const [key,path] of [['projectKey','document.coding.projectKey'],['repositoryKey','document.coding.repositoryKey'],['provider','document.coding.provider'],['sessionId','document.coding.sessionId']] as const)if(range[key]){clauses.push("json_extract(payload_json,'$.provenance."+path+"') = ?");values.push(range[key]!);}

    if(range.appId!==undefined) {
      clauses.push("((capture_source != 'media' AND json_extract(payload_json,'$.appId') = ?) OR (capture_source = 'media' AND EXISTS (SELECT 1 FROM json_each(items.payload_json,'$.metadata.media.sessions') AS session WHERE json_extract(session.value,'$.appId') = ?)))");
      values.push(range.appId,range.appId);
    }
    if(range.sources){clauses.push("capture_source IN (SELECT value FROM json_each(?))");values.push(JSON.stringify(range.sources));}
    if(range.source) {clauses.push("capture_source = ?");values.push(range.source);}
    if(range.ocrStatus) {
      clauses.push("(CASE WHEN EXISTS (SELECT 1 FROM item_outputs pr WHERE pr.item_id=items.id AND pr.current=1 AND ((pr.kind='perception_result' AND pr.revision='ocr') OR (pr.kind='image_product' AND json_extract(pr.metadata_json,'$.kind')='ocr'))) THEN 'completed' WHEN mote_ocr_status(payload_json)='disabled' AND json_extract(payload_json,'$.ocrText')='' AND EXISTS (SELECT 1 FROM pipeline_work_queue pj WHERE pj.item_id=items.id AND pj.kind='perception_job' AND pj.revision='ocr') THEN (SELECT mote_central_ocr_status(pj.content_text,json_extract(pj.metadata_json,'$.error'),COALESCE((SELECT json_extract(value,'$.enabled') FROM runtime_state WHERE key='perception-effective'),1)) FROM pipeline_work_queue pj WHERE pj.item_id=items.id AND pj.kind='perception_job' AND pj.revision='ocr') ELSE mote_ocr_status(payload_json) END) = ?");
      values.push(range.ocrStatus);
    }
    if(range.collection==='activity')clauses.push("privacy_collection = 'activity'");
    if(range.collection==='content')clauses.push("capture_source != 'activity' AND COALESCE(privacy_collection,'content') = 'content'");
    if(range.cursor) {
      try {const c=JSON.parse(Buffer.from(range.cursor,'base64url').toString());if(typeof c.t!=='string'||typeof c.id!=='string')throw Error();clauses.push('(context_at < ? OR (context_at = ? AND id < ?))');values.push(c.t,c.t,c.id);}catch {throw new StoreError('Invalid pagination cursor');}
    }
    return {where:clauses.length?' WHERE '+clauses.join(' AND '):'',values};
  }
  private captureInput(raw:unknown):CaptureInput {
    const input=captureSchema.parse(raw); input.capturedAt=new Date(input.capturedAt).toISOString();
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
    const input=this.captureInput(raw);
    let bytes:Buffer|undefined; let hash:string|null=null;
    if(input.imageBase64) {
      if(!/^[A-Za-z0-9+/]*={0,2}$/.test(input.imageBase64)||input.imageBase64.length%4!==0)throw new StoreError('Invalid base64 image');
      bytes=Buffer.from(input.imageBase64,'base64');
      if(bytes.length>8*1024*1024)throw new StoreError('Image exceeds 8 MiB',413);
      let meta:Metadata;
      try {meta=await sharp(bytes,{limitInputPixels:24_000_000}).metadata();}catch {throw new StoreError('Unreadable or oversized image');}
      const mime=({jpeg:'image/jpeg',png:'image/png',webp:'image/webp'} as Record<string,string>)[meta.format??''];
      if(mime!==input.imageMime || !meta.width || !meta.height || (meta.pages??1)>1)throw new StoreError('Image content does not match supported single-frame MIME');
      hash=sha256(bytes);
    }
    return this.preparedCapture(input,hash,bytes);
  }
  /** Sync batch path: a capture references bytes already admitted through the
   * content-addressed blob store instead of inline base64. The same image
   * policy applies; the digest and pixel checks match the inline path. */
  async prepareCaptureBlob(raw:unknown,blobSha256:string):Promise<Prepared> {
    const input=this.captureInput(raw);
    if(!/^[a-f0-9]{64}$/.test(blobSha256))throw new StoreError('Invalid blob reference');
    const bytes=this.assets.read(blobSha256);
    if(bytes.length>8*1024*1024)throw new StoreError('Image exceeds 8 MiB',413);
    let meta:Metadata;
    try {meta=await sharp(bytes,{limitInputPixels:24_000_000}).metadata();}catch {throw new StoreError('Unreadable or oversized image');}
    const mime=({jpeg:'image/jpeg',png:'image/png',webp:'image/webp'} as Record<string,string>)[meta.format??''];
    if(mime!==input.imageMime || !meta.width || !meta.height || (meta.pages??1)>1)throw new StoreError('Image content does not match supported single-frame MIME');
    return this.preparedCapture(input,blobSha256,bytes);
  }
  private preparedCapture(input:CaptureInput,hash:string|null,bytes?:Buffer):Prepared {
    const {imageBase64:_,...metadata}=input;
    return {input,bytes,hash,fingerprint:sha256(JSON.stringify({...metadata,blobHash:hash}))};
  }
  /** A host-owned text projection shares the original's authority without
   * creating a second automatic intake receipt. */
  projectOriginalText<T>(raw:CaptureInput,admit:()=>T) {
    if(!this.db.isTransaction)throw new StoreError('Original text projection requires a transaction');
    const input=this.captureInput(raw);
    if(input.imageBase64||input.imageMime||!input.ocrText.trim())throw new StoreError('Expected original text without an image');
    this.db.exec('SAVEPOINT original_text_projection');
    try{
      this.insert(this.preparedCapture(input,null),false);
      const result=admit();
      this.db.exec('RELEASE original_text_projection');
      return result;
    }catch(error){
      if(this.db.isTransaction)this.db.exec('ROLLBACK TO original_text_projection; RELEASE original_text_projection');
      throw error;
    }
  }
  private writeBlob(hash:string,bytes:Buffer) {this.assets.putParts([bytes],bytes.length,hash).release();}
  /** The daily-stats self-heal check runs once per ingest request (per chunk for
   * multi-chunk requests), never once per item. */
  private beginInsertBatch():InsertBatch {
    prepareDailyEvidenceStatsForWrites(this.db);
    return {statsIds:new Set(),hookIds:[],devices:new Map(),layoutJobs:[],freshCount:0};
  }
  /** Runs inside the chunk transaction: batched projections, retirement hooks,
   * device registration and the projection bump for every fresh insert. */
  private finishInsertBatch(batch:InsertBatch,afterStats?:()=>void):void {
    if(batch.statsIds.size)recordDailyCapturesInserted(this.db,batch.statsIds);
    // Single-capture callbacks can publish a Memory, which checks whether the
    // daily projection needs rebuilding. Include the new original first so a
    // rebuild cannot count it a second time. Both writes still roll back together.
    afterStats?.();
    if(batch.hookIds.length)onCapturesInserted(this.db,batch.hookIds);
    if(batch.devices.size){
      const ids=[...batch.devices.keys()];
      const placeholders=ids.map(()=>'?').join(',');
      const known=new Set((this.db.prepare(`SELECT id FROM devices WHERE id IN (${placeholders})`).all(...ids) as {id:string}[]).map(row=>row.id));
      for(const device of batch.devices.values())if(!known.has(device.deviceId))this.heartbeat(device);
    }
    if(batch.freshCount>0)bumpProjectionRevision(this.db,IDEAS_CONTENT_REVISION,LIBRARY_REVISION);
    if(batch.layoutJobs.length)this.layoutQueue.push(...batch.layoutJobs);
  }
  private scheduleLayoutDrain():void {
    if(this.layoutDrainScheduled||this.layoutQueue.length===0)return;
    this.layoutDrainScheduled=true;
    this.layoutDrainCancel=scheduleNextTick(()=>{void this.drainLayoutQueue();});
  }
  private async drainLayoutQueue():Promise<void> {
    try{await this.publishQueuedLayouts();}
    finally{this.layoutDrainScheduled=false;this.layoutDrainCancel=undefined;}
  }
  private async publishQueuedLayouts():Promise<void> {
    while(this.layoutQueue.length){
      const job=this.layoutQueue.shift()!;
      if(this.db.isOpen&&this.db.prepare('SELECT 1 FROM items WHERE id=? AND fingerprint IS NOT NULL').get(job.id))
        publishMobileLayoutOutputs(this.db,job.id,job.input,job.result,job.receivedAt,job.promote);
      if(this.layoutQueue.length)await yieldTurn();
    }
  }
  /** Deterministic drain for tests and server close; supersedes any scheduled
   * background drain. */
  flushLayoutOutputs():void {
    this.layoutDrainCancel?.();this.layoutDrainCancel=undefined;this.layoutDrainScheduled=false;
    while(this.layoutQueue.length){
      const job=this.layoutQueue.shift()!;
      if(this.db.isOpen&&this.db.prepare('SELECT 1 FROM items WHERE id=? AND fingerprint IS NOT NULL').get(job.id))
        publishMobileLayoutOutputs(this.db,job.id,job.input,job.result,job.receivedAt,job.promote);
    }
  }
  /** Ingest callers observe derived layout outputs synchronously after their
   * await resolves; the drain yields between jobs so large batches stay
   * responsive instead of blocking the event loop. */
  async flushLayoutOutputsAsync():Promise<void> {
    this.layoutDrainCancel?.();this.layoutDrainCancel=undefined;this.layoutDrainScheduled=false;
    await this.publishQueuedLayouts();
  }
  private insert(p:Prepared,automatic=true,batch?:InsertBatch) {
    if(!batch)prepareDailyEvidenceStatsForWrites(this.db);
    const prior=this.db.prepare('SELECT fingerprint,asset_hash AS blob_hash,index_status,payload_json AS json,mime,deleted_at FROM items WHERE id=? AND fingerprint IS NOT NULL').get(p.input.id) as {fingerprint:string;blob_hash:string|null;index_status:string;json:string;mime:string|null;deleted_at:string|null}|undefined;
    if(prior) {
      if(prior.deleted_at!==null)throw new StoreError('This event was deleted; queued retries cannot restore it. Import into a fresh vault or create a new explicitly authorized event.',410);
      if(p.input.stateSeries){const previous=JSON.parse(prior.json) as CaptureInput;
        if(isStateExtension(previous,p.input)){
          const json=JSON.stringify(p.input);
          const prevObs=observationKey(previous),dailyBefore=captureDailyProjectionSnapshot(this.db,p.input.id),nextProv=p.input.provenance;
          this.db.prepare('UPDATE items SET payload_json=?,fingerprint=?,body_text=?,content_text=?,capture_source=?,provenance_source_id=?,content_role=?,privacy_collection=?,privacy_excluded=?,updated_at=? WHERE id=?')
            .run(json,p.fingerprint,p.input.ocrText,searchText(p.input),p.input.source,nextProv?.sourceId??null,nextProv?.document?.contentRole??null,p.input.privacy?.collection??null,p.input.privacy?.excluded?1:0,new Date().toISOString(),p.input.id);
          if(json!==prior.json){
            onCaptureJsonUpdated(this.db,p.input.id,prevObs);markDependentMemoriesStale(this.db,[p.input.id]);
            bumpProjectionRevision(this.db,IDEAS_CONTENT_REVISION,LIBRARY_REVISION);
            recordDailyCaptureUpdated(this.db,p.input.id,dailyBefore);
          }
          return {id:p.input.id,duplicate:true,blobHash:null,indexingStatus:prior.index_status};
        }
        if(isStateExtension(p.input,previous))return {id:p.input.id,duplicate:true,blobHash:null,indexingStatus:prior.index_status};
      }
      const original=this.db.prepare('SELECT original_fingerprint FROM items WHERE id=?').get(p.input.id) as {original_fingerprint:string|null}|undefined;
      if(prior.fingerprint!==p.fingerprint && original?.original_fingerprint!==p.fingerprint){
        const previous=captureSchema.innerType().parse({...JSON.parse(prior.json),imageMime:prior.mime??undefined});
        const immutable=(input:CaptureInput)=>{const {imageBase64:_,ocr:_ocr,ocrText:_text,...fields}=input;return JSON.stringify(fields);};
        // A portable archive contains the latest OCR, while a restored client may
        // still hold its original pending delivery. Only unchanged screenshot facts
        // and image bytes may replay; the completed text is never overwritten.
        const restoredPending=p.input.ocr?.status==='pending' && ['completed','failed'].includes(previous.ocr?.status??'')
          && p.hash===prior.blob_hash && immutable(p.input)===immutable(previous);
        if(!restoredPending)throw new StoreError('Event ID already exists with different content',409);
        this.db.prepare('UPDATE items SET original_fingerprint=COALESCE(original_fingerprint,?) WHERE id=?').run(p.fingerprint,p.input.id);
      }
      return {id:p.input.id,duplicate:true,blobHash:prior.blob_hash,indexingStatus:prior.index_status};
    }
    if(this.db.prepare("SELECT seq FROM changes WHERE id=? AND operation='delete' LIMIT 1").get(p.input.id))throw new StoreError('This event was deleted; queued retries cannot restore it. Import into a fresh vault or create a new explicitly authorized event.',410);
    // iOS has no system notification identity; Shortcuts derives one from the
    // content. Identical deliveries on one device acknowledge the stored record
    // instead of adding another copy.
    const notificationKey=p.input.platform==='ios'&&p.input.source==='notification'&&p.input.metadata?.notification?.action==='posted'?p.input.metadata.notification.notificationKey:undefined;
    if(notificationKey){
      const stored=this.db.prepare("SELECT id,asset_hash AS blob_hash,index_status FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL AND device_id=? AND platform='ios' AND capture_source='notification' AND json_extract(payload_json,'$.metadata.notification.notificationKey')=? LIMIT 1").get(p.input.deviceId,notificationKey) as {id:string;blob_hash:string|null;index_status:CaptureRecord['indexingStatus']}|undefined;
      if(stored)return {id:stored.id,duplicate:true,blobHash:stored.blob_hash,indexingStatus:stored.index_status};
    }
    const {imageBase64:_,imageMime,...metadata}=p.input;
    const json=JSON.stringify(metadata);
    if(p.hash&&p.bytes) {
      this.writeBlob(p.hash,p.bytes);
      this.db.prepare("INSERT INTO assets(hash,bytes,parts,format,mime,metadata_json,created_at) VALUES(?,?,1,'blob',?,'{}',?) ON CONFLICT(hash) DO UPDATE SET mime=excluded.mime").run(p.hash,p.bytes.length,imageMime!,new Date().toISOString());
    }
    const status=this.options.embeddingEnabled&&hasIndexableCaptureText(p.input)?'pending':'text_ready';
    const receivedAt=p.receivedAt??new Date().toISOString();
    const prov=p.input.provenance;
    const modality=p.input.source==='note'?'document':p.input.source==='file'||Boolean(p.hash)?'blob':'event';
    const eventTime=resolveCaptureEventTime(p.input);
    const obsKey=observationKey(p.input);
    const body=p.input.ocrText??'';
    this.db.prepare(`INSERT INTO items(
      id,kind,modality,source_id,source_kind,device_id,device_name,platform,
      external_id,revision,fingerprint,title,body_text,content_text,uri,
      asset_hash,mime,observed_at,modified_at,occurred_at,occurred_end,
      context_at,context_end,time_basis,event_time_basis,observation_key,
      payload_json,capture_source,provenance_source_id,content_role,privacy_collection,index_status,privacy_excluded,created_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      p.input.id,'capture',modality,prov?.sourceId??null,p.input.source,p.input.deviceId,p.input.deviceName,p.input.platform,
      prov?.externalId??null,prov?.revision??'1',p.fingerprint,p.input.windowTitle??'',body,searchText(p.input),prov?.uri??null,
      p.hash,imageMime??null,p.input.capturedAt,prov?.modifiedAt??null,p.input.capturedAt,eventTime.effectiveEnd,
      eventTime.effectiveAt,eventTime.effectiveEnd,eventTime.basis,eventTime.basis,obsKey,
      json,p.input.source,prov?.sourceId??null,prov?.document?.contentRole??null,p.input.privacy?.collection??null,status,p.input.privacy?.excluded?1:0,receivedAt,receivedAt,
    );
    const layoutInput=captureLayoutInput(p.input);
    if(layoutInput){
      const result=defaultAppLayoutParserRegistry.parse(layoutInput);
      const promote=['screen','ui_page'].includes(p.input.source);
      if(batch)batch.layoutJobs.push({id:p.input.id,input:layoutInput,result,receivedAt,promote});
      else publishMobileLayoutOutputs(this.db,p.input.id,layoutInput,result,receivedAt,promote);
    }
    if(batch)batch.hookIds.push(p.input.id);else onCaptureInserted(this.db,p.input.id);
    if(batch)batch.statsIds.add(p.input.id);
    else{bumpProjectionRevision(this.db,IDEAS_CONTENT_REVISION,LIBRARY_REVISION);recordDailyCaptureInserted(this.db,p.input.id);}
    if(automatic)this.captureInputReceived?.(p.input);
    this.db.prepare('INSERT INTO changes(id,operation,changed_at) VALUES(?,?,?)').run(p.input.id,'upsert',new Date().toISOString());
    if(batch){
      batch.freshCount++;
      batch.devices.set(p.input.deviceId,{deviceId:p.input.deviceId,deviceName:p.input.deviceName,platform:p.input.platform,status:'offline',queueDepth:0,lastCaptureAt:p.input.capturedAt,...(p.input.metadata?{metadata:p.input.metadata}:{})});
    }else{
      const device=this.db.prepare('SELECT json FROM devices WHERE id=?').get(p.input.deviceId) as {json:string}|undefined;
      if(!device)this.heartbeat({deviceId:p.input.deviceId,deviceName:p.input.deviceName,platform:p.input.platform,status:'offline',queueDepth:0,lastCaptureAt:p.input.capturedAt,...(p.input.metadata?{metadata:p.input.metadata}:{})});
    }
    return {id:p.input.id,duplicate:false,blobHash:p.hash,indexingStatus:status};
  }
  async ingest(raw:unknown,transaction?:(result:{id:string;duplicate:boolean})=>void) {
    return (await this.ingestChunks([raw],{afterStats:transaction}))[0];
  }
  /** Validation and image decoding happen before bounded durable commits.
   * No await is allowed inside a transaction. A failed item acknowledges nothing. */
  async ingestBatch(raw:unknown[],transaction?:(result:{id:string;duplicate:boolean},index:number)=>void,before?:()=>void) {
    return this.ingestChunks(raw,{transaction,before});
  }
  private async ingestChunks(raw:unknown[],{transaction,before,afterStats}:{
    transaction?:(result:{id:string;duplicate:boolean},index:number)=>void;
    before?:()=>void;
    afterStats?:(result:{id:string;duplicate:boolean})=>void;
  }) {
    if(!Array.isArray(raw)||!raw.length)throw new StoreError('Expected at least one observation',413);
    if(Buffer.byteLength(JSON.stringify(raw))>CAPTURE_BATCH_MAX_BYTES)throw new StoreError('Observation batch exceeds 32 MiB',413);
    const prepared:Prepared[]=[];
    // Bound decoder memory independently of caller batch size.
    for(let i=0;i<raw.length;i+=4){
      prepared.push(...await Promise.all(raw.slice(i,i+4).map(item=>this.prepare(item))));
      if(i+4<raw.length)await yieldTurn();
    }
    const size=prepared.reduce((n,p)=>n+Buffer.byteLength(JSON.stringify(p.input)),0);
    if(size>CAPTURE_BATCH_MAX_BYTES)throw new StoreError('Observation batch exceeds 32 MiB',413);
    const results:Array<{id:string;duplicate:boolean;blobHash:string|null;indexingStatus:string}>=[];
    const chunkSize=25;
    for(let offset=0;offset<prepared.length;offset+=chunkSize){
      const end=Math.min(offset+chunkSize,prepared.length);
      this.db.exec('BEGIN IMMEDIATE');
      try {
        if(offset===0)before?.();
        const batch=this.beginInsertBatch();
        for(let i=offset;i<end;i++){
          const result=this.insert(prepared[i]!,true,batch);transaction?.(result,i);results.push(result);
        }
        this.finishInsertBatch(batch,afterStats ? ()=>afterStats(results[offset]!) : undefined);
        this.db.exec('COMMIT');
      }catch(e){if(this.db.isTransaction)this.db.exec('ROLLBACK');throw e;}
      this.scheduleLayoutDrain();
      const occurredAt=prepared.slice(offset,end).filter((_,index)=>!results[offset+index]?.duplicate).map(p=>resolveCaptureEventTime(p.input).effectiveAt);
      if(occurredAt.length)this.invalidation.onContentChanged({occurredAt});
      if(end<prepared.length)await yieldTurn();
    }
    await this.flushLayoutOutputsAsync();
    return results;
  }
  async ingestSettled(raw:CaptureInput[],authorize?:()=>void,transaction?:(result:{id:string;duplicate:boolean},index:number)=>void,prepareItem:(item:CaptureInput)=>Promise<Prepared>=item=>this.prepare(item)) {
    if(!raw.length)throw new StoreError('Expected at least one observation',413);
    if(Buffer.byteLength(JSON.stringify(raw))>CAPTURE_BATCH_MAX_BYTES)throw new StoreError('Observation batch exceeds 32 MiB',413);
    const prepared:PromiseSettledResult<Prepared>[]=[];
    for(let i=0;i<raw.length;i+=4){
      prepared.push(...await Promise.allSettled(raw.slice(i,i+4).map(item=>prepareItem(item))));
      if(i+4<raw.length)await yieldTurn();
    }
    type InsertResult={id:string;duplicate:boolean;blobHash:string|null;indexingStatus:string};
    const results:Array<{id:string;result?:InsertResult;error?:unknown}>=[];
    const chunkSize=25;
    for(let offset=0;offset<prepared.length;offset+=chunkSize){
      const end=Math.min(offset+chunkSize,prepared.length);
      this.db.exec('BEGIN IMMEDIATE');
      try {
        authorize?.();
        const batch=this.beginInsertBatch();
        const receivedDevices=new Set<string>();
        for(let i=offset;i<end;i++){
          const p=prepared[i]!;
          if(p.status==='rejected'){results.push({id:raw[i]!.id,error:p.reason as unknown});continue;}
          this.db.exec('SAVEPOINT capture_member');
          try{
            const result=this.insert(p.value,true,batch);transaction?.(result,i);receivedDevices.add(p.value.input.deviceId);
            this.db.exec('RELEASE capture_member');results.push({id:raw[i]!.id,result});
          }
          catch(error){if(!this.db.isTransaction)throw error;this.db.exec('ROLLBACK TO capture_member; RELEASE capture_member');results.push({id:raw[i]!.id,error});}
        }
        for(const deviceId of receivedDevices)this.captureReceived(deviceId);
        this.finishInsertBatch(batch);
        this.db.exec('COMMIT');
      }catch(error){if(this.db.isTransaction)this.db.exec('ROLLBACK');throw error;}
      this.scheduleLayoutDrain();
      const occurredAt=prepared.slice(offset,end).flatMap((p,index)=>{
        const result=results[offset+index]?.result;
        return p.status==='fulfilled'&&result&&!result.duplicate?[resolveCaptureEventTime(p.value.input).effectiveAt]:[];
      });
      if(occurredAt.length)this.invalidation.onContentChanged({occurredAt});
      if(end<prepared.length)await yieldTurn();
    }
    await this.flushLayoutOutputsAsync();
    return results;
  }
  async importArchive(raw:unknown) {
    const archive=raw as {version?:number;captures?:unknown[];sources?:unknown[];sourceHeads?:unknown[];sourceVersions?:unknown[];memories?:unknown[];memoryDeletions?:unknown[];memoryOriginalReleases?:unknown[];files?:unknown[];captureFiles?:unknown[];perceptionResults?:unknown[];todos?:unknown[];materials?:unknown};
    if(archive?.version!==2||!Array.isArray(archive.captures)||archive.captures.length>20000)throw new StoreError('Expected Mote archive version 2 (maximum 20,000 records per import)');
    for(const key of ['sources','sourceHeads','sourceVersions','memories','memoryDeletions','memoryOriginalReleases','files','captureFiles','perceptionResults','todos'] as const)if(!Array.isArray(archive[key]))throw new StoreError('Archive v2 requires all canonical sections');
    const connections=(archive.sources??[]).map(v=>{const {createdAt,updatedAt,status,...fields}=v as Record<string,unknown>;const value=sourceConnectionSchema.parse(fields);return {...value,createdAt:z.string().datetime({offset:true}).parse(createdAt),updatedAt:z.string().datetime({offset:true}).parse(updatedAt)};});
    const prepared:Prepared[]=[];
    for(const entry of archive.captures) {
      if(!entry||typeof entry!=='object'||Array.isArray(entry))throw new StoreError('Archive entries must be capture objects');
      const {blobHash,receivedAt,...capture}=entry as CaptureInput & {blobHash?:string|null;receivedAt?:string};
      const p=await this.prepare(capture);
      if(receivedAt!==undefined) {if(typeof receivedAt!=='string'||!Number.isFinite(Date.parse(receivedAt)))throw new StoreError('Invalid archive receivedAt timestamp');p.receivedAt=new Date(receivedAt).toISOString();}
      if(blobHash!==undefined&&blobHash!==p.hash)throw new StoreError('Archive image checksum mismatch');
      prepared.push(p);
    }
    const todoEntries=z.array(archivedTodoSchema).max(100000).parse(archive.todos??[]);
    const memoryEntries=z.array(memorySchema).parse(archive.memories??[]);
    const releases=releasedMemoryOriginalsSchema.parse(archive.memoryOriginalReleases);
    if(new Set(releases.map(value=>value.id)).size!==releases.length||releases.some(value=>value.id!==value.release.record.id))throw new StoreError('Invalid released original identity');
    const portableMaterials=preparePortableMaterials(archive.materials);
    const archivedFiles=new ArchivedFileStore(this),portableFiles=archivedFiles.preparePortable(archive.files??[]);
    const fileLinks=z.array(z.object({captureId:z.string().uuid(),fileId:z.string().uuid()}).strict()).max(100000).parse(archive.captureFiles??[]);
    const captureIds=new Set(prepared.map(p=>p.input.id)),fileIds=new Set(portableFiles.map(p=>p.file.id));
    const knownFile=(id:string)=>fileIds.has(id)||Boolean(this.db.prepare("SELECT id FROM items WHERE id=? AND kind='archived_file'").get(id));
    for(const link of fileLinks)if((!captureIds.has(link.captureId)&&!this.evidence([link.captureId]).length)||!knownFile(link.fileId))throw new StoreError('Portable attachment references a missing capture or file');
    if(archive.files!==undefined)for(const record of prepared){const document=record.input.provenance?.document;for(const id of [document?.fileId,...(document?.attachments??[]).map(a=>a.id)].filter((id):id is string=>Boolean(id))){if(!knownFile(id))throw new StoreError('Portable document references a missing original file');fileLinks.push({captureId:record.input.id,fileId:id});}}
    this.db.exec('BEGIN IMMEDIATE');
    try {
      let imported=0,duplicates=0;
      archivedFiles.restorePortable(portableFiles);
      const batch=this.beginInsertBatch();
      const restored:string[]=[];for(const p of prepared){if(this.insert(p,false,batch).duplicate)duplicates++;else{imported++;restored.push(p.input.id);}}
      this.finishInsertBatch(batch);
      for(const link of fileLinks)archivedFiles.attach(link.captureId,[link.fileId]);
      for(const id of restored){this.db.prepare("UPDATE pipeline_work_queue SET current=0,metadata_json=json_set(metadata_json,'$.auto_eligible',0) WHERE id=? AND kind='image_input'").run(`img_in:${id}`);this.db.prepare("UPDATE pipeline_work_queue SET content_text='cancelled' WHERE item_id=? AND kind='image_attachment_intent'").run(id);}
      for(const c of connections){const prior=this.db.prepare(`SELECT config_json AS json FROM sources WHERE id=? AND ${SOURCE_REGISTERED_SQL}`).get(c.id) as {json:string}|undefined;if(prior){const original=JSON.parse(prior.json);if(original.deviceId!==c.deviceId||original.kind!==c.kind)throw new StoreError('Source identity conflict',409);}else upsertRegisteredSource(this.db,{...c,enabled:false});}
      for(const rawVersion of archive.sourceVersions??[]){const v=rawVersion as Record<string,unknown>;if(typeof v.capture_id!=='string'||typeof v.source_id!=='string'||typeof v.external_id!=='string'||typeof v.revision!=='string'||typeof v.hash!=='string'||!(/^[a-f0-9]{64}$/.test(v.hash)))throw new StoreError('Invalid source revision');const e=this.evidence([v.capture_id])[0];if(!e?.provenance||e.provenance.sourceId!==v.source_id||e.provenance.externalId!==v.external_id||e.provenance.revision!==v.revision||!this.db.prepare(`SELECT id FROM sources WHERE id=? AND ${SOURCE_REGISTERED_SQL}`).get(v.source_id))throw new StoreError('Source revision evidence mismatch');const p=e.provenance;const {observedAt:_,...semantic}=sourceItemSchema.parse({externalId:p.externalId,revision:p.revision,observedAt:e.capturedAt,modifiedAt:p.modifiedAt,title:e.windowTitle,text:p.deleted||p.layer==='reference'?'':e.ocrText,uri:p.uri,kind:e.source,layer:p.layer,mimeType:p.mimeType,calendar:p.calendar,deleted:p.deleted,metadata:p.metadata,document:p.document});if(sha256(JSON.stringify(semantic))!==v.hash)throw new StoreError('Source revision checksum mismatch');const observedIso=new Date(e.capturedAt).toISOString();this.db.prepare("INSERT OR IGNORE INTO connector_sync_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'source_version',?,?,?,1,?,?)").run(sourceVersionId(v.source_id,v.external_id,v.revision),v.source_id,v.external_id,v.capture_id,JSON.stringify({revision:v.revision,hash:v.hash}),observedIso,observedIso);}
      for(const rawHead of archive.sourceHeads??[]){const h=rawHead as Record<string,unknown>;if(typeof h.capture_id!=='string'||typeof h.source_id!=='string'||typeof h.external_id!=='string'||typeof h.observed_at!=='string'||!Number.isFinite(Date.parse(h.observed_at))||![0,1].includes(Number(h.deleted)))throw new StoreError('Invalid source pointer');const v=this.db.prepare("SELECT content_text AS capture_id FROM connector_sync_state WHERE kind='source_version' AND item_id=? AND revision=? AND content_text=?").get(h.source_id,h.external_id,h.capture_id);if(!v)throw new StoreError('Source pointer has no revision');const e=this.evidence([h.capture_id])[0];if(!e||Date.parse(h.observed_at)!==Date.parse(e.capturedAt)||Number(h.deleted)!==Number(e.provenance?.deleted))throw new StoreError('Source pointer metadata mismatch');const priorHead=this.db.prepare("SELECT content_text AS capture_id,updated_at AS observed_at FROM connector_sync_state WHERE kind='source_head' AND item_id=? AND revision=?").get(h.source_id,h.external_id) as {capture_id:string;observed_at:string}|undefined;if(priorHead&&Date.parse(priorHead.observed_at)===Date.parse(h.observed_at)&&priorHead.capture_id!==h.capture_id)throw new StoreError('Equal observation times contain conflicting source heads',409);const observedIso=new Date(h.observed_at).toISOString();const moved=this.db.prepare("INSERT INTO connector_sync_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'source_head',?,?,'{}',?,?,?) ON CONFLICT(id) DO UPDATE SET content_text=excluded.content_text,current=excluded.current,created_at=excluded.created_at,updated_at=excluded.updated_at WHERE excluded.updated_at>connector_sync_state.updated_at").run(sourceHeadId(h.source_id,h.external_id),h.source_id,h.external_id,h.capture_id,Number(h.deleted)?0:1,observedIso,observedIso);if(moved.changes&&priorHead&&priorHead.capture_id!==h.capture_id){this.invalidateMemoryEvidence(priorHead.capture_id);if(h.deleted){this.invalidateConversationAnswers(this.db.prepare("SELECT content_text AS capture_id FROM connector_sync_state WHERE kind='source_version' AND item_id=? AND revision=?").all(h.source_id,h.external_id).map(row=>String(row.capture_id)),'retired');onSourceHeadMarkedDeleted(this.db,[priorHead.capture_id,h.capture_id]);}recordSupersedeChange(this.db,priorHead.capture_id);}}
      const perceptionRows=z.array(z.object({capture_id:z.string().uuid(),kind:z.literal('ocr'),json:z.string().max(2000000),current:z.number().int().min(0).max(1)})).max(100000).parse(archive.perceptionResults??[]);
      for(const row of perceptionRows){
        const result=z.object({id:z.string().uuid(),fingerprint:z.string().regex(/^[a-f0-9]{64}$/),text:z.string().max(100000),inputHash:z.string(),engine:z.string().max(100),engineVersion:z.string().max(100),configRevision:z.string().max(128),generatedAt:z.string().datetime(),transcript:z.unknown()}).parse(JSON.parse(row.json));
        if(this.imageReference(row.capture_id)?.blobHash!==result.inputHash)throw new StoreError('Perception input mismatch');
        const existing=this.db.prepare("SELECT metadata_json AS json FROM item_outputs WHERE id=? AND kind='perception_result'").get(result.id);
        if(existing&&Object.entries(result).some(([key,value])=>JSON.stringify(JSON.parse(String(existing.json))[key])!==JSON.stringify(value)))throw new StoreError('Perception version conflict',409);
        const current=row.current&&!this.db.prepare("SELECT 1 FROM item_outputs WHERE item_id=? AND kind='perception_result' AND revision=? AND current=1").get(row.capture_id,row.kind)?1:0;
        const nowIso=new Date().toISOString();
        this.db.prepare("INSERT OR IGNORE INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'perception_result',?,?,?,?,?,?)").run(result.id,row.capture_id,row.kind,result.fingerprint,JSON.stringify(result),current,nowIso,nowIso);
        if(current){
          this.db.prepare("UPDATE pipeline_work_queue SET content_text='succeeded' WHERE id=? AND kind='perception_job'").run(`pjob:${row.capture_id}:${row.kind}`);
          const record=this.evidence([row.capture_id])[0];
          deleteItemFts(this.db,row.capture_id,'capture');
          insertItemFts(this.db,row.capture_id,'capture','',searchText(record)+'\n'+(record.summary??''));
        }
      }
      const materials=restorePortableMaterials(this,portableMaterials,connections);
      for(const {id,release} of releases){
        if(this.evidence([id]).length||materials?.evidence([id]).length)throw new StoreError('Released original archive conflicts with retained original evidence',409);
        for(const [memoryId,fingerprint] of Object.entries(release.memoryFingerprints))if(!memoryEntries.some(memory=>memory.id===memoryId&&memory.fingerprint===fingerprint))throw new StoreError('Released original archive is missing its published Memory');
        this.db.prepare("INSERT OR IGNORE INTO memory_provider_evidence_revocations VALUES(?,1,?,'acknowledged')").run(id,JSON.stringify({evidenceId:id,deleted:true,memoryIds:[],releasedOriginal:{...release,restoredArchive:true}}));
      }
      const readEvidence=(ids:string[])=>[...this.evidence(ids),...(materials?.evidence(ids,true)??[])];
      for(const m of memoryEntries){
        if(m.evidenceIds.some(id=>!readEvidence([id]).length&&releasedMemoryOriginal(this,id)?.memoryFingerprints[m.id]!==m.fingerprint))throw new StoreError('Memory archive is missing supporting evidence');
        for(const e of m.evidence??[]){const record=readEvidence([e.id])[0];if(!m.evidenceIds.includes(e.id)||!record&&releasedMemoryOriginal(this,e.id)?.memoryFingerprints[m.id]!==m.fingerprint||record&&e.quote!==undefined&&(e.offset===undefined||e.length!==e.quote.length||record.ocrText.slice(e.offset,e.offset+e.length)!==e.quote))throw new StoreError('Memory archive evidence quote mismatch');}
        const json=JSON.stringify({...m,status:'stale',staleReason:'restored_archive'}),prior=this.db.prepare('SELECT json FROM memories WHERE id=?').get(m.id);
        const canonical=(value:unknown):unknown=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([key,item])=>[key,canonical(item)])):value;
        const proof=(value:Record<string,unknown>)=>{const {status:_,staleReason:__,updatedAt:___,...fields}=value;return JSON.stringify(canonical(fields));};
        if(prior&&proof(JSON.parse(String(prior.json)))!==proof(m))throw new StoreError('Memory archive conflicts with an existing version',409);
        const inserted=insertMemoryRow(this.db,m.id,m.createdAt,json,{ignore:true});
        if(inserted.changes>0)recordMemoryLifecycleEvent(this.db,m.id,inserted.tier,m.createdAt);
        const depIds=[...new Set(m.evidenceIds.flatMap(id=>[id,...(releasedMemoryOriginal(this,id)?.identity.origins??[])]))];
        addEvidenceLinks(this.db,EVIDENCE_LINK_OWNER.memory,m.id,EVIDENCE_LINK_TARGET.item,depIds,EVIDENCE_LINK_ROLE.evidence,{ignore:true,createdAt:m.createdAt});
      }
      if(archive.memoryDeletions!==undefined)restoreMemoryDeletions(this,{read:ids=>readEvidence([...ids])},archive.memoryDeletions);
      for(const {requestHash,...task} of todoEntries){
        const prior=this.db.prepare('SELECT json,request_hash FROM todos WHERE id=?').get(task.id);
        if(prior){if(prior.request_hash!==requestHash||!Object.entries(task).every(([key,value])=>JSON.stringify(JSON.parse(String(prior.json))[key])===JSON.stringify(value)))throw new StoreError('Archived task conflicts with an existing task',409);continue;}
        const json=JSON.stringify(task);this.db.prepare('INSERT INTO todos VALUES(?,?,?,?,?,?)').run(task.id,task.createdAt,task.status,task.version,requestHash,json);
      }
      this.db.exec('COMMIT');this.flushLayoutOutputs();return {imported,duplicates};
    }catch(e){if(this.db.isTransaction){this.db.exec('ROLLBACK');}this.sweep();archivedFiles.sweepOrphans();throw e;}
  }
  list(range:Range={}) {
    const {cursor:_cursor,...scope}=range;const {where,values}=this.clauses(scope);const limit=Math.min(200,Math.max(1,range.limit??50));
    let position:{t:string;id:string}|undefined;
    if(range.cursor){try{position=z.object({t:z.string().datetime(),id:z.string().uuid()}).strict().parse(JSON.parse(Buffer.from(range.cursor,'base64url').toString()));}catch{throw new StoreError('Invalid capture cursor');}}
    const time=range.capturedOrder?'occurred_at':'context_at';
    const seek=position?`${where?' AND ':' WHERE '}(${time}<? OR (${time}=? AND id<?))`:'';
    const rows=this.db.prepare(`SELECT ${CAPTURE_ROW_COLS} FROM items${where}${seek} ORDER BY ${time} DESC,id DESC LIMIT ?`).all(...values,...(position?[position.t,position.t,position.id]:[]),limit+1) as unknown as Row[];
    const totalScope=this.clauses(scope);
    const totalCount=range.includeTotal===false?undefined:Number((this.db.prepare(`SELECT COUNT(*) AS count FROM items${totalScope.where}`).get(...totalScope.values) as {count:number}).count);
    const more=rows.length>limit;const items=this.records(rows.slice(0,limit));const last=items.at(-1);
    return {items,nextCursor:more&&last?Buffer.from(JSON.stringify({t:new Date(range.capturedOrder?last.capturedAt:sourceContentTime(last)).toISOString(),id:last.id})).toString('base64url'):null,totalCount};
  }
  evidence(ids:string[]) {
    if(!ids.length)return [];
    const rows=this.db.prepare(`SELECT ${CAPTURE_ROW_COLS} FROM items WHERE ${CAPTURE_ITEM_SQL} AND id IN (SELECT value FROM json_each(?))`).all(JSON.stringify([...new Set(ids)])) as Row[];
    const byId=new Map(rows.map(row=>[row.id,row]));
    return this.records(ids.map(id=>byId.get(id)).filter((row):row is Row=>Boolean(row)));
  }
  /** Resolve existing original identities without reading their bodies. */
  existingCaptureIds(ids:readonly string[]):string[] {
    if(!ids.length)return [];
    return this.db.prepare(`SELECT id FROM items WHERE ${CAPTURE_ITEM_SQL} AND id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(ids)).map(row=>String(row.id));
  }
  /** Host authorization only. Preserve permission/processing metadata without
   * copying original or derived bodies into repeated dependency fences. */
  evidenceMetadata(ids:readonly string[]) {
    const rows=this.db.prepare(`SELECT c.id,c.created_at AS received_at,c.asset_hash AS blob_hash,c.mime,c.index_status,NULL summary,
      json_set(json_remove(c.payload_json,'$.ocrText','$.summary'),'$.ocrText',CASE WHEN length(json_extract(c.payload_json,'$.ocrText'))>0 THEN 'x' ELSE '' END) json
      FROM items c JOIN json_each(?) selected ON selected.value=c.id WHERE ${captureItemSql('c')}`).all(JSON.stringify([...new Set(ids)])) as Row[];
    return this.records(rows,true);
  }
  isCurrentEvidence(id:string):boolean {
    return Boolean(this.db.prepare(`SELECT id FROM items WHERE id=? AND ${CAPTURE_ITEM_SQL} AND ${sourceCaptureCurrentSql('items.id')}`).get(id));
  }
  currentEvidenceIds(ids:readonly string[]):Set<string> {
    if(!ids.length)return new Set();
    const unique=[...new Set(ids)],found=new Set<string>();
    const stmt=this.db.prepare(`SELECT id FROM items WHERE ${CAPTURE_ITEM_SQL} AND id IN (SELECT value FROM json_each(?)) AND ${sourceCaptureCurrentSql('items.id')}`);
    for(let i=0;i<unique.length;i+=500){
      for(const row of stmt.all(JSON.stringify(unique.slice(i,i+500))))found.add(String(row.id));
    }
    return found;
  }
  /** Called inside the evidence mutation transaction so in-flight extraction cannot revive old claims. */
  invalidateMemoryEvidence(id:string,deleted=false,preserveDialogue=false,retainPublishedMemory=false) {
    const released=deleted&&retainPublishedMemory?prepareMemoryOriginalRelease(this,id):undefined;
    if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='material_state'").get()){
      const inv=this.db.prepare("UPDATE material_state SET current=0 WHERE id=? AND kind='material_evidence' AND current=1").run(`me:${id}`);
      if(inv.changes){
        retireOwnerQuestionsForEvidence(this.db,[id],true);
        bumpProjectionRevision(this.db,IDEAS_BASE_REVISION,LIBRARY_REVISION);
      }
      const derived=this.db.prepare(`SELECT e.content_text AS id FROM evidence_links d JOIN material_state e ON e.id='me:'||d.owner_id AND e.kind='material_evidence'
        WHERE d.owner_type='material_anchor' AND d.target_type='item' AND d.target_id=? AND d.role='evidence' AND (e.current=1 OR ?)`).all(id,Number(deleted));
      for(const anchor of derived)this.invalidateMemoryEvidence(String(anchor.id),deleted,preserveDialogue,retainPublishedMemory);
    }
    if(deleted&&retainPublishedMemory)for(const chunk of this.db.prepare('SELECT id FROM item_chunks WHERE item_id=?').all(id))this.invalidateMemoryEvidence(String(chunk.id),true,preserveDialogue,true);
    const excerpts=this.db.prepare("SELECT target_id AS capture_id FROM evidence_links WHERE owner_type='file' AND owner_id=? AND target_type='item' AND role='file_evidence'").all(id) as {capture_id:string}[];
    this.db.prepare("DELETE FROM evidence_links WHERE owner_type='file' AND owner_id=? AND target_type='item' AND role='file_evidence'").run(id);
    for(const excerpt of excerpts){this.invalidateMemoryEvidence(excerpt.capture_id,deleted,preserveDialogue,retainPublishedMemory);this.db.prepare("UPDATE connector_sync_state SET current=0 WHERE kind='source_head' AND content_text=?").run(excerpt.capture_id);if(deleted)this.deletion.purgeItemsInTransaction([excerpt.capture_id]);}

    // Ordinary revisions and ordinary single-record deletions preserve unrelated
    // insight reports. Explicit privacy erasure removes only reports referencing id.
    if(deleted&&!preserveDialogue){
      this.db.prepare(`DELETE FROM insights WHERE
        EXISTS(SELECT 1 FROM json_each(insights.json,'$.citations') c WHERE json_extract(c.value,'$.id')=?)
        OR EXISTS(SELECT 1 FROM json_each(insights.json,'$.evidenceDependencies.ids') d WHERE d.value=?)
        OR EXISTS(SELECT 1 FROM json_each(insights.json,'$.originalEvidenceDependencies.ids') d WHERE d.value=?)`).run(id,id,id);
    }
    this.invalidateSemanticEvidence(id,deleted,preserveDialogue,released);
  }
  /** Retire replaced Material evidence inside the caller's revision transaction.
   * Descendants can still be current when an original anchor was retired earlier. */
  retireMaterialEvidenceRevisions(ids:string[]) {
    if(!ids.length)return;
    const db=this.db;
    const due=db.prepare(`WITH RECURSIVE selected(id) AS (
      SELECT value FROM json_each(?)
      UNION SELECT e.content_text FROM selected s JOIN evidence_links d ON d.owner_type='material_anchor' AND d.target_type='item' AND d.target_id=s.id AND d.role='evidence'
       JOIN material_state e ON e.id='me:'||d.owner_id AND e.kind='material_evidence' WHERE e.current=1
    )
    SELECT e.content_text AS id,EXISTS(SELECT 1 FROM evidence_links l WHERE l.owner_type='file' AND l.owner_id=e.content_text AND l.target_type='item' AND l.role='file_evidence') linked
      FROM selected s JOIN material_state e ON e.id='me:'||s.id AND e.kind='material_evidence'
      WHERE e.current=1 OR NOT EXISTS(SELECT 1 FROM memory_provider_evidence_revocations r WHERE r.id=e.content_text)`);
    const selection=JSON.stringify(ids);
    let pending=due.all(selection);
    // A capture can share an anchor ID. Preserve the individual path for its
    // attachment descendants, which are outside the Material anchor graph.
    const linked=pending.filter(row=>row.linked);
    if(linked.length){
      const hasAttachment=db.prepare("SELECT 1 FROM evidence_links WHERE owner_type='file' AND owner_id=? AND target_type='item' AND role='file_evidence' LIMIT 1");
      for(const row of linked)if(hasAttachment.get(row.id))this.invalidateMemoryEvidence(String(row.id));
      pending=due.all(selection);
    }
    if(!pending.length)return;
    const retired=pending.map(row=>String(row.id));
    db.prepare("UPDATE material_state SET current=0 WHERE +kind='material_evidence' AND current=1 AND id IN (SELECT 'me:'||value FROM json_each(?))").run(JSON.stringify(retired));
    retireOwnerQuestionsForEvidence(db,retired,true);
    this.invalidateSemanticEvidence(retired);
  }
  /** Changes interpretation without retiring original bytes, text, quote anchors, or linked excerpts. */
  invalidateSemanticEvidence(evidence:string|string[],deleted=false,preserveDialogue=false,releasedOriginal?:ReleasedMemoryOriginal) {
    const ids=typeof evidence==='string'?[evidence]:evidence;
    if(!ids.length)return;
    this.invalidateConversationAnswers(ids,deleted&&preserveDialogue?'retired':deleted,releasedOriginal?.memoryFingerprints);
    revokeMemoryEvidence(this.db,ids,deleted,releasedOriginal);
  }
  /** Scope revocation still resolves released originals without their bodies. */
  revokeReleasedMemory(scope:{sourceId?:string;materialId?:string;file?:{sourceId:string;externalId:string}}){
    const own=!this.db.isTransaction;if(own)this.db.exec('BEGIN IMMEDIATE');try{
    for(const id of releasedOriginalIdsForScope(this,scope)){
      if(hasEvidenceLinksTable(this.db)&&this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='memory_deletions'").get()){
        const deletionIds=this.db.prepare("SELECT owner_id FROM evidence_links WHERE owner_type='memory_deletion' AND target_type='item' AND target_id=?").all(id).map(r=>String(r.owner_id));
        if(deletionIds.length)deleteMemoryDeletionsByIds(this.db,deletionIds);
      }
      this.invalidateMemoryEvidence(id,true);
    }
    if(own)this.db.exec('COMMIT');}catch(error){if(own&&this.db.isTransaction)this.db.exec('ROLLBACK');throw error;}
  }
  previews(range:Range={}) {
    const page=this.list(range);
    const hashes=[...new Set(page.items.map(record=>record.blobHash).filter((hash):hash is string=>Boolean(hash)))];
    const blobBytes=new Map<string,number>();
    if(hashes.length){
      const stmt=this.db.prepare('SELECT hash,bytes FROM assets WHERE hash IN (SELECT value FROM json_each(?))');
      for(const row of stmt.all(JSON.stringify(hashes)))blobBytes.set(String(row.hash),Number(row.bytes??0));
    }
    const items=page.items.map(record=>this.preview(record,blobBytes));
    return {...page,items};
  }
  /** The most recent bounded set of visible device observations, oldest first. */
  sessionCaptureWindow(range:Range&{after:string;before:string},excludedSourceIds:readonly string[]){
    if(!range.after||!range.before)throw new StoreError('Capture sessions require a bounded range');
    const limit=10_000;
    const sources=(['activity','ui_page','screen'] as const).filter(source=>!range.sources||range.sources.includes(source));
    const {where,values}=this.clauses({...range,cursor:undefined,capturedOrder:true,sources});
    const excluded=excludedSourceIds.length?` AND NOT EXISTS (
      SELECT 1 FROM json_each(?) x WHERE x.value=items.source_id OR x.value='device:'||items.device_id)`:'';
    // Only live device captures have these three modalities. Keep the scan on
    // the capture clock and fetch bodies (including current OCR) in batches.
    const ids=this.db.prepare(`SELECT id FROM items${where} AND canonical_item_id IS NULL AND privacy_excluded=0${excluded}
      ORDER BY occurred_at DESC,id DESC LIMIT ?`)
      .all(...values,...(excluded?[JSON.stringify(excludedSourceIds)]:[]),limit+1).map(row=>String(row.id));
    const scanTruncated=ids.length>limit;
    if(scanTruncated)ids.pop();
    return {ids:ids.reverse(),scanTruncated};
  }
  /** Shared existing raw-browse visibility and filters for a read-only projection. */
  captureBrowseScope(range:Range){
    const {cursor:_,after,before,...scope}=range,base=this.clauses({...scope,capturedOrder:true});
    if(!after||!before)throw new StoreError('Timeline requires a bounded range');
    const start=new Date(after).toISOString(),end=new Date(before).toISOString();
    return {where:base.where+` AND items.id IN (SELECT id FROM items WHERE ${CAPTURE_ITEM_SQL} AND occurred_at>=? AND occurred_at<? UNION SELECT id FROM items WHERE ${CAPTURE_ITEM_SQL} AND json_extract(payload_json,'$.stateSeries.samples') IS NOT NULL AND EXISTS(SELECT 1 FROM json_each(items.payload_json,'$.stateSeries.samples') observation WHERE unixepoch(json_extract(observation.value,'$.at'),'subsec')>=unixepoch(?,'subsec') AND unixepoch(json_extract(observation.value,'$.at'),'subsec')<unixepoch(?,'subsec')))`,values:[...base.values,start,end,start,end]};
  }
  preview(record:CaptureRecord,blobBytes?:ReadonlyMap<string,number>):CapturePreview {return {id:record.id,deviceId:record.deviceId,deviceName:record.deviceName,platform:record.platform,
      capturedAt:record.capturedAt,source:record.source,appId:record.appId,appName:record.appName,windowTitle:record.windowTitle.slice(0,300),
      ...(record.stateSeries?{stateSummary:{count:record.stateSeries.samples.length,lastAt:record.stateSeries.samples.at(-1)!.at}}:{}),durationMs:record.durationMs,hasImage:Boolean(record.blobHash),ocr:captureOcrState(record),
      sizeBytes:Buffer.byteLength(record.ocrText)+(record.blobHash?(blobBytes?blobBytes.get(record.blobHash)??0:Number(this.db.prepare('SELECT bytes FROM assets WHERE hash=?').get(record.blobHash)?.bytes??0)):Number(record.provenance?.metadata?.file?.sizeBytes??0)),
      ...(record.metadata?.media?{media:record.metadata.media}:{}),
      textPreview:(record.source==='media'?(record.metadata?.media?.sessions.map(s=>[s.title,s.artist,s.appName].filter(Boolean).join(' · ')).join(' / ')||({available:moteText("未观察到媒体会话"),disabled:moteText("媒体采集已关闭"),permission_required:moteText("媒体权限未授予"),unavailable:moteText("媒体信息暂不可用")}[record.metadata?.media?.status??'unavailable'])):record.source==='notification'||record.source==='device_event'?systemEventText(record.metadata):record.ocrText).slice(0,160)};}
  gallery(range:{after:string;before:string;deviceId?:string;appId?:string;cursor?:string;limit:number}, albums:boolean) {
    const filters=[CAPTURE_ITEM_SQL,"capture_source='screen'",'occurred_at>=?','occurred_at<?',`(${sourceCaptureCurrentSql('items.id')} OR id IN (SELECT item_id FROM file_control_state WHERE kind='file_head'))`];const args:(string|number)[]=[new Date(range.after).toISOString(),new Date(range.before).toISOString()];
    if(range.deviceId){filters.push('device_id=?');args.push(range.deviceId);}
    if(range.appId!==undefined){filters.push("COALESCE(json_extract(payload_json,'$.appId'),'')=?");args.push(range.appId);}
    let cursor: {at:string;id:string}|{after:string;deviceId:string;appId:string}|undefined;
    if(range.cursor){
      try{cursor=(albums?z.object({after:z.string().datetime(),deviceId:z.string(),appId:z.string()}):z.object({at:z.string().datetime(),id:z.string().uuid()})).strict().parse(JSON.parse(Buffer.from(range.cursor,'base64url').toString()));}
      catch{throw new StoreError('Invalid album cursor');}
    }
    const scope=`FROM items WHERE ${filters.join(' AND ')}`;
    const totalCount=Number(this.db.prepare(`SELECT COUNT(*) AS n ${scope}`).get(...args)!.n);
    if(!albums){
      const position=cursor as {at:string;id:string}|undefined;
      const seek=position?' AND (occurred_at<? OR (occurred_at=? AND id<?))':'';
      const rows=this.db.prepare(`SELECT id,device_id AS deviceId,occurred_at AS capturedAt,COALESCE(json_extract(payload_json,'$.appId'),'') AS appId,COALESCE(json_extract(payload_json,'$.appName'),'') AS appName,asset_hash IS NOT NULL AS hasImage ${scope}${seek} ORDER BY occurred_at DESC,id DESC LIMIT ?`).all(...args,...(position?[position.at,position.at,position.id]:[]),range.limit+1);
      const items=rows.slice(0,range.limit).map(row=>({...row,source:'screen',hasImage:Boolean(row.hasImage)}));
      const last=items.at(-1) as {capturedAt:string;id:string}|undefined;
      return {items,totalCount,nextCursor:rows.length>range.limit&&last?Buffer.from(JSON.stringify({at:last.capturedAt,id:last.id})).toString('base64url'):null};
    }
    const bucket="CAST(strftime('%s',occurred_at) AS INTEGER)/900";
    const appExpr="COALESCE(json_extract(payload_json,'$.appId'),'')";
    const group=`${scope} GROUP BY device_id,${appExpr},${bucket}`;
    const albumCount=Number(this.db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 ${group})`).get(...args)!.n);
    const position=cursor as {after:string;deviceId:string;appId:string}|undefined;
    const seek=position?` HAVING (${bucket}<? OR (${bucket}=? AND (device_id>? OR (device_id=? AND ${appExpr}>?))))`:'';
    const boundary=position?Math.floor(Date.parse(position.after)/900000):0;
    const rows=this.db.prepare(`SELECT id,device_id AS deviceId,${appExpr} AS appId,COALESCE(json_extract(payload_json,'$.appName'),'') AS appName,MIN(occurred_at) AS firstAt,MAX(occurred_at) AS capturedAt,COUNT(*) AS count,SUM(asset_hash IS NOT NULL) AS imageCount ${group}${seek} ORDER BY ${bucket} DESC,device_id,${appExpr} LIMIT ?`).all(...args,...(position?[boundary,boundary,position.deviceId,position.deviceId,position.appId]:[]),range.limit+1);
    const items=rows.slice(0,range.limit).map(row=>{const start=Math.floor(Date.parse(String(row.capturedAt))/900000)*900000;return {...row,after:new Date(start).toISOString(),before:new Date(start+900000).toISOString()};});
    const last=items.at(-1) as {after:string;deviceId:string;appId:string}|undefined;
    return {items,totalCount,albumCount,nextCursor:rows.length>range.limit&&last?Buffer.from(JSON.stringify({after:last.after,deviceId:last.deviceId,appId:last.appId})).toString('base64url'):null};
  }
  sessions(range:{after:string;before:string;deviceId?:string;cursor?:string;limit:number;sessionId?:string}) {
    const args:(string|number)[]=[new Date(range.after).toISOString(),new Date(range.before).toISOString()];
    if(range.deviceId)args.push(range.deviceId);
    // Partition before pagination. App switches remain boundaries even if the user
    // subsequently opens only one app's session; overlapping devices never mix.
    const cte=captureSessionMembersSql(range.deviceId);
    let position:{at:string;id:string}|undefined;
    if(range.cursor){try{position=z.object({at:z.string().datetime(),id:z.string().uuid()}).strict().parse(JSON.parse(Buffer.from(range.cursor,'base64url').toString()));}catch{throw new StoreError('Invalid session cursor');}}
    if(range.sessionId){
      const totalCount=Number(this.db.prepare(`${cte} SELECT COUNT(*) AS n FROM members WHERE session_id=?`).get(...args,range.sessionId)!.n);
      if(!totalCount)throw new StoreError('Session changed or is no longer available; refresh the session list',404);
      const rows=this.db.prepare(`${cte} SELECT id,device_id AS deviceId,captured_at AS capturedAt,app_id AS appId,app_name AS appName,has_image AS hasImage FROM members WHERE session_id=? ${position?'AND (captured_at<? OR (captured_at=? AND id<?))':''} ORDER BY captured_at DESC,id DESC LIMIT ?`).all(...args,range.sessionId,...(position?[position.at,position.at,position.id]:[]),range.limit+1);
      const items=rows.slice(0,range.limit).map(row=>({...row,source:'screen',hasImage:Boolean(row.hasImage)})),last=rows.slice(0,range.limit).at(-1);
      return {items,totalCount,nextCursor:rows.length>range.limit&&last?Buffer.from(JSON.stringify({at:last.capturedAt,id:last.id})).toString('base64url'):null};
    }
    const grouped=`, grouped AS (SELECT session_id AS id,device_id AS deviceId,app_id AS appId,app_name AS appName,MIN(captured_at) AS firstAt,MAX(captured_at) AS capturedAt,COUNT(*) AS count,SUM(has_image) AS imageCount FROM members GROUP BY device_id,segment)`;
    const counts=this.db.prepare(`${cte}${grouped} SELECT COUNT(*) AS sessionCount,COALESCE(SUM(count),0) AS totalCount FROM grouped`).get(...args)!;
    const rows=this.db.prepare(`${cte}${grouped} SELECT * FROM grouped ${position?'WHERE firstAt<? OR (firstAt=? AND id>?)':''} ORDER BY firstAt DESC,id LIMIT ?`).all(...args,...(position?[position.at,position.at,position.id]:[]),range.limit+1);
    const items=rows.slice(0,range.limit).map(row=>({...row,after:row.firstAt,before:new Date(Date.parse(String(row.capturedAt))+1).toISOString()})),last=rows.slice(0,range.limit).at(-1);
    return {items,...counts,gapMs:300000,nextCursor:rows.length>range.limit&&last?Buffer.from(JSON.stringify({at:last.firstAt,id:last.id})).toString('base64url'):null};
  }
  imageReference(id:string) {
    return this.db.prepare(`SELECT device_id AS deviceId,asset_hash AS blobHash FROM items WHERE id=? AND ${CAPTURE_ITEM_SQL}`).get(id) as {deviceId:string;blobHash:string|null}|undefined;
  }
  private captureFtsBody(record:CaptureRecord){return searchText(record)+'\n'+(record.summary??'');}
  private refreshCaptureFts(record:CaptureRecord){
    // The current image product can already expose the new OCR by this point.
    // Compare the actual indexed body, not two reads of that same product.
    const body=this.captureFtsBody(record);
    const prior=this.db.prepare(`SELECT f.body FROM items_fts_keys k JOIN items_fts f ON f.rowid=k.fts_rowid
      WHERE k.kind='capture' AND k.item_id=?`).get(record.id);
    if(prior?.body===body)return false;
    deleteItemFts(this.db,record.id,'capture');
    insertItemFts(this.db,record.id,'capture','',body);
    return true;
  }
  savePerception(id:string,kind:'ocr',result:{id:string;text:string;fingerprint:string;[key:string]:unknown},projectState=true) {
    if(!this.imageReference(id)?.blobHash)throw new StoreError('Capture not found',404);
    const own=!this.db.isTransaction;if(own)this.db.exec('BEGIN IMMEDIATE');
    try {
      const previousText=this.captureFtsBody(this.evidence([id])[0]);
      const nowIso=new Date().toISOString();
      this.db.prepare("UPDATE item_outputs SET current=0 WHERE item_id=? AND kind='perception_result' AND revision=?").run(id,kind);
      this.db.prepare("INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'perception_result',?,?,?,1,?,?)").run(result.id,id,kind,result.fingerprint,JSON.stringify(result),nowIso,nowIso);
      if(projectState)this.db.prepare("UPDATE pipeline_work_queue SET content_text='succeeded',metadata_json=json_set(metadata_json,'$.error',NULL) WHERE id=? AND kind='perception_job'").run(`pjob:${id}:${kind}`);
      const record=this.evidence([id])[0];
      // Publishing an image product already signals its arrival. Repairing
      // its index alone must not retire the newly published context segments.
      const changed=this.captureFtsBody(record)!==previousText;
      if(this.refreshCaptureFts(record)||changed){
        this.db.prepare("UPDATE items SET index_status=?,embedding=NULL,embedding_model=NULL,updated_at=? WHERE id=?").run(this.options.embeddingEnabled&&record.ocrText.trim()?'pending':'text_ready',nowIso,id);
      }
      if(changed){
        this.invalidateMemoryEvidence(id);
        recordSupersedeChange(this.db,id);
        recordUpsertChange(this.db,id);
      }
      if(own)this.db.exec('COMMIT');
    }catch(e){if(own){if(this.db.isTransaction){this.db.exec('ROLLBACK');}}throw e;}
  }
  completeOcr(id:string,update:{status:'completed'|'failed';ocrText:string}) {
    const row=this.db.prepare(`SELECT ${CAPTURE_ROW_COLS} FROM items WHERE id=? AND ${CAPTURE_ITEM_SQL}`).get(id) as (Row&{fingerprint:string})|undefined;
    if(!row)throw new StoreError('Capture not found',404);
    const previous=JSON.parse(row.json) as CaptureInput;
    if(previous.source!=='screen'||!row.blob_hash)throw new StoreError('Only stored screenshots can receive OCR',409);
    if(previous.ocr?.status===update.status && previous.ocrText===update.ocrText) return {id,ocr:previous.ocr,duplicate:true};
    if(!['pending','failed'].includes(previous.ocr?.status??''))throw new StoreError('OCR is not awaiting completion',409);
    if(update.status==='failed'&&update.ocrText)throw new StoreError('Failed OCR cannot contain recognized text');
    const ocr={status:update.status,updatedAt:new Date().toISOString()};
    const next={...previous,ocrText:update.ocrText,ocr};
    const json=JSON.stringify(next);
    // Use the input schema's field order, matching prepare(), without needing to
    // decode the unchanged image again. Original ingest retries retain their receipt.
    const metadata=captureSchema.innerType().parse({...next,imageMime:row.mime});
    const fingerprint=sha256(JSON.stringify({...metadata,blobHash:row.blob_hash}));
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const prevObs=(()=>{try{return observationKey(JSON.parse(row.json));}catch{return null;}})();
      this.db.prepare('UPDATE items SET original_fingerprint=COALESCE(original_fingerprint,?) WHERE id=?').run(row.fingerprint,id);
      this.db.prepare('UPDATE items SET payload_json=?,fingerprint=?,body_text=?,content_text=?,index_status=?,embedding=NULL,embedding_model=NULL,summary=NULL,index_error=NULL,attempts=0,updated_at=? WHERE id=?')
        .run(json,fingerprint,update.ocrText,searchText(next),this.options.embeddingEnabled&&update.ocrText.trim()?'pending':'text_ready',ocr.updatedAt,id);
      if(json!==row.json){onCaptureJsonUpdated(this.db,id,prevObs);markDependentMemoriesStale(this.db,[id]);}
      this.invalidateMemoryEvidence(id);
      recordSupersedeChange(this.db,id,ocr.updatedAt);
      this.db.exec('COMMIT');return {id,ocr,duplicate:false};
    } catch(error){if(this.db.isTransaction){this.db.exec('ROLLBACK');}throw error;}
  }
  /** Bounded lexical recall, then BM25 relevance over the recalled pool. The
   * literal AND plan is always tried first so an explicit query keeps its exact
   * match set; only a phrase with no literal match broadens to CJK n-grams. */
  private rankedSearchPool(where:string,values:(string|number)[],conjunction:string,query:string){
    const index={id:'items.id',text:CAPTURE_SEARCH_TEXT_SQL,trigrams:'items_fts',kind:'capture'} as const;
    const recall=(lexical:{sql:string;values:string[]})=>this.db.prepare(`WITH matches AS MATERIALIZED (
      SELECT items.id,COALESCE(items.context_at,items.occurred_at) AS context_at FROM items${where}${conjunction}${lexical.sql}
    ) SELECT id,context_at FROM matches ORDER BY context_at DESC,id DESC LIMIT ?`)
      .all(...values,...lexical.values,LEXICAL_POOL_LIMIT) as Array<{id:string;context_at:string}>;
    let lexical=textSearch(query,index),pool=recall(lexical),terms=literalTerms(query);
    if(!pool.length){
      const broadened=broadenedTextSearch(query,index);
      if(broadened.sql!==lexical.sql){lexical=broadened;pool=recall(lexical);terms=broadenedTerms(query);}
    }
    if(!pool.length)return {ranked:[] as RankedDocument[],lexical};
    const rows=this.db.prepare(`SELECT items.id,substr(${CAPTURE_SEARCH_TEXT_SQL},1,${LEXICAL_SCORE_TEXT_LIMIT}) AS search_text,
      COALESCE(json_extract(items.payload_json,'$.appId'),'') AS app_id,COALESCE(json_extract(items.payload_json,'$.appName'),'') AS app_name
      FROM items WHERE items.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(pool.map(row=>row.id))) as Array<{id:string;search_text:string;app_id:string;app_name:string}>;
    const textById=new Map(rows.map(row=>[row.id,row]));
    const documents:LexicalDocument[]=pool.flatMap(row=>{
      const value=textById.get(row.id);if(!value)return [];
      const meta=searchMetaText({appId:value.app_id,appName:value.app_name});
      const body=meta&&value.search_text.startsWith(meta)?value.search_text.slice(meta.length).replace(/^\n/,''):value.search_text;
      return [{id:row.id,at:row.context_at,body,meta}];
    });
    return {ranked:rankDocuments(documents,terms,this.corpusSize(where,values)),lexical};
  }
  /** BM25 measures IDF over the authorized collection, not the recalled pool.
   * That count is a full visibility scan, so it is cached per scope until a
   * write changes the collection. The bare item count is index-only and catches
   * same-connection inserts and deletes, which `PRAGMA data_version` does not. */
  private corpusSize(where:string,values:(string|number)[]){
    const key=JSON.stringify([where,values]);
    const watermark=[this.changeCursor(),this.db.prepare('PRAGMA data_version').get()?.data_version??0,
      this.db.prepare('SELECT COUNT(*) AS count FROM items').get()!.count].join('|');
    const hit=this.corpusCounts.get(key);
    if(hit&&hit.watermark===watermark){this.corpusCounts.delete(key);this.corpusCounts.set(key,hit);return hit.count;}
    const count=Number(this.db.prepare(`SELECT COUNT(*) AS count FROM items${where}`).get(...values)!.count);
    this.corpusCounts.set(key,{watermark,count});
    while(this.corpusCounts.size>16)this.corpusCounts.delete(this.corpusCounts.keys().next().value!);
    return count;
  }
  searchPage(range:Range&{query?:string;includeTotal?:boolean}) {
    if(!range.query?.trim()){const page=this.list(range);return {...page,retrieval:{mode:'lexical' as const,degraded:false}};}
    const {cursor:_cursor,...scope}=range;
    const {where,values}=this.clauses(scope); const conjunction=where?' AND ':' WHERE ';
    let position:{t:string;id:string}|undefined;
    if(range.cursor){try{position=z.object({t:z.string().datetime(),id:z.string().uuid()}).strict().parse(JSON.parse(Buffer.from(range.cursor,'base64url').toString()));}catch{throw new StoreError('Invalid search cursor');}}
    const {ranked,lexical}=this.rankedSearchPool(where,values,conjunction,range.query);
    const limit=Math.min(range.limit??50,200);
    // The cursor names the last delivered record. Resuming by identity keeps
    // relevance order stable across pages and across caller page sizes.
    const start=position?ranked.findIndex(row=>row.id===position.id)+1:0;
    const selected=position&&start===0?[]:ranked.slice(start,start+limit);
    const rows=selected.length?this.db.prepare(`SELECT ${captureRowCols('items')} FROM items WHERE items.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(selected.map(row=>row.id))) as unknown as Row[]:[];
    const byId=new Map(rows.map(row=>[row.id,row]));
    const items=this.records(selected.map(row=>byId.get(row.id)).filter((row):row is Row=>Boolean(row))),last=items.at(-1);
    const totalScope=this.clauses(scope);
    const totalCount=range.includeTotal===false?undefined:Number(this.db.prepare(`SELECT COUNT(*) AS count FROM items${totalScope.where}${totalScope.where?' AND ':' WHERE '}${lexical.sql}`).get(...totalScope.values,...lexical.values)!.count);
    return {items,totalCount,nextCursor:ranked.length>start+limit&&last?Buffer.from(JSON.stringify({t:new Date(sourceContentTime(last)).toISOString(),id:last.id})).toString('base64url'):null,retrieval:{mode:'lexical' as const,degraded:false}};
  }
  search(range:Range&{query?:string}) {
    return this.searchPage({...range,includeTotal:false}).items;
  }
  vectorQuery(model:string,range:Range={}) {
    const {where,values}=this.clauses(range);
    return {sql:`SELECT items.id,embedding FROM items${where}${where?' AND ':' WHERE '}embedding_model=? AND embedding IS NOT NULL`,values:[...values,model]};
  }

  image(id:string) {
    const row=this.db.prepare(`SELECT asset_hash AS blob_hash,mime FROM items WHERE id=? AND ${CAPTURE_ITEM_SQL}`).get(id) as {blob_hash:string|null;mime:string}|undefined;
    if(!row?.blob_hash)throw new StoreError('Image not found',404);
    return {bytes:this.readBlob(row.blob_hash),mime:row.mime};
  }
  private readBlob(hash:string) {return this.assets.read(hash);}
  heartbeat(beat:Heartbeat) {
    const record:DeviceRecord={...beat,lastSeenAt:new Date().toISOString()};
    this.db.prepare('INSERT INTO devices(id,json) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json').run(beat.deviceId,JSON.stringify(record));return {ok:true};
  }
  captureReceived(deviceId:string) {
    // Receipt proves contact now, not that the screen is currently being captured.
    this.db.prepare("UPDATE devices SET json=json_set(json,'$.lastSeenAt',?) WHERE id=?").run(new Date().toISOString(),deviceId);
  }
  devices():DeviceRecord[] {return (this.db.prepare('SELECT json FROM devices').all() as {json:string}[]).map(r=>JSON.parse(r.json));}
  activity(range:Range={},onContributor?:(id:string)=>void):Activity {
    // Assign overlapping sample intervals once per device before applying content/app filters.
    // A filtered query must not reassign another app's already measured interval to its own samples.
    const extended:Range={deviceId:range.deviceId,sourceIds:range.sourceIds,after:range.after?new Date(Date.parse(range.after)-21600000).toISOString():undefined,before:range.before?new Date(Date.parse(range.before)+300000).toISOString():undefined};
    const {where,values}=this.clauses(extended);
    const sourceWhere=where?`${where} AND capture_source IN ('screen','activity')`:" WHERE capture_source IN ('screen','activity')";
    const rows=this.db.prepare(`SELECT ${CAPTURE_ROW_COLS} FROM items${sourceWhere} ORDER BY occurred_at ASC,id ASC`).all(...values) as unknown as Row[];
    type Counts={durationMs:number;captures:number;activityEvents:number;contentCaptures:number};
    const apps=new Map<string,Counts&{appId:string;appName:string}>(),devices=new Map<string,Counts&{deviceId:string;deviceName:string}>(),ends=new Map<string,number>();
    const lower=range.after?Date.parse(range.after):-Infinity,upper=range.before?Date.parse(range.before):Infinity;
    let totalDurationMs=0,captures=0,activityEvents=0,contentCaptures=0;
    const observations=this.records(rows).flatMap(c=>stateSamples(c).map(s=>({...c,capturedAt:s.at,durationMs:s.durationMs}))).sort((a,b)=>a.capturedAt.localeCompare(b.capturedAt)||a.id.localeCompare(b.id));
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
  mediaActivity(range:MediaActivityRange&Pick<Range,'sourceIds'>={},onContributor?:(id:string)=>void) {
    // Intervals end at capturedAt and can overlap the exclusive upper bound.
    // Snapshot metadata on screen/activity events never participates in media accounting.
    const {where,values}=this.clauses({deviceId:range.deviceId,sourceIds:range.sourceIds,source:'media',after:range.after,before:range.before?new Date(Date.parse(range.before)+60000).toISOString():undefined});
    // SQLite sorts interval starts before streaming; rich session metadata is parsed one row at a time.
    const rows=this.db.prepare(`SELECT ${CAPTURE_ROW_COLS} FROM items${where} ORDER BY unixepoch(occurred_at,'subsec')*1000-json_extract(payload_json,'$.durationMs') ASC,occurred_at ASC,id ASC`).iterate(...values);
    const enabled=this.perceptionEnabled();
    const record=(row:Row)=>this.record(row,false,enabled);
    return mediaActivity((function*(){for(const row of rows)yield record(row as unknown as Row);})(),range,onContributor);
  }
  logicalBytes(options?:{maxAgeMs?:number}) { return this.ledger.bytes(options); }
  tableBytes(name:string,options?:{maxAgeMs?:number}) { return this.ledger.tableBytes(name,options); }
  /** Non-blocking periodic logical-byte refresh for the in-process maintenance loop. */
  measureLogicalStorageAsync() { return this.ledger.measureAllAsync(); }
  /** A domain plugin declares the durable tables it owns; registrations persist
   * outside the activating process so retained rows stay counted. */
  registerStorage(plugin:string,meters:StorageMeters){this.ledger.register(plugin,meters);}
  storageBreakdown():StorageMeterBreakdown{return this.ledger.breakdown();}
  stats(options?:{maxAgeMs?:number}) {
    const counts={
      captures:Number((this.db.prepare(`SELECT COUNT(*) n FROM items WHERE ${CAPTURE_ITEM_SQL}`).get() as {n:number}).n),
      imageCaptures:Number((this.db.prepare(`SELECT COUNT(*) n FROM items WHERE ${CAPTURE_ITEM_SQL} AND asset_hash IS NOT NULL`).get() as {n:number}).n),
      activityEvents:Number((this.db.prepare(`SELECT COUNT(*) n FROM items WHERE ${CAPTURE_ITEM_SQL} AND capture_source='activity'`).get() as {n:number}).n),
      mediaEvents:Number((this.db.prepare(`SELECT COUNT(*) n FROM items WHERE ${CAPTURE_ITEM_SQL} AND capture_source='media'`).get() as {n:number}).n),
    };
    const times={firstCaptureAt:this.db.prepare(`SELECT occurred_at AS captured_at FROM items WHERE ${CAPTURE_ITEM_SQL} ORDER BY occurred_at LIMIT 1`).get()?.captured_at??null,lastCaptureAt:this.db.prepare(`SELECT occurred_at AS captured_at FROM items WHERE ${CAPTURE_ITEM_SQL} ORDER BY occurred_at DESC LIMIT 1`).get()?.captured_at??null};
    const blob=this.db.prepare(`SELECT COUNT(*) blobs,COALESCE(SUM(bytes),0) imageBytes FROM assets WHERE hash IN (SELECT DISTINCT asset_hash FROM items WHERE ${CAPTURE_ITEM_SQL} AND asset_hash IS NOT NULL)`).get() as {blobs:number;imageBytes:number};
    const indexing=this.db.prepare(`SELECT index_status status,COUNT(*) count FROM items WHERE ${CAPTURE_ITEM_SQL} GROUP BY index_status HAVING COUNT(*)>0`).all();
    const physical=this.db.prepare("SELECT value FROM runtime_state WHERE key='physical-storage-snapshot'").get();
    const snapshot=physical?JSON.parse(String(physical.value)):{bytes:0,asOf:null};
    const logicalBytes=this.logicalBytes(options);
    const assetBytes=this.ledger.tableBytes('assets',options),fileBytes=Number(this.db.prepare("SELECT COALESCE(SUM(a.bytes),0) AS n FROM assets a WHERE a.hash IN (SELECT DISTINCT asset_hash FROM items WHERE kind='archived_file' AND asset_hash IS NOT NULL)").get()!.n);
    return {...counts,...times,...blob,fileBytes,assetBytes,bytes:snapshot.bytes,asOf:snapshot.asOf,physicalPending:!snapshot.asOf,logicalBytes,indexing};
  }
  /** Measure physical disk usage synchronously (tests/CLI). */
  measurePhysicalStorage(){
    this.ledger.invalidate();
    let bytes=0;const visit=(path:string)=>{if(!existsSync(path))return;for(const entry of readdirSync(path,{withFileTypes:true})){const child=join(path,entry.name);if(entry.isDirectory())visit(child);else if(entry.isFile())try{bytes+=statSync(child).size;}catch{/* concurrent retention */}}};
    visit(join(this.directory,'files'));visit(join(this.directory,'source-archive'));
    for(const name of ['mote.sqlite','mote.sqlite-wal'])try{bytes+=statSync(join(this.directory,name)).size;}catch{}
    const snapshot={bytes,asOf:new Date().toISOString()};
    this.db.prepare("INSERT INTO runtime_state(key,value) VALUES('physical-storage-snapshot',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(snapshot));return snapshot;
  }
  /** Non-blocking physical disk scan for the in-process maintenance loop. */
  async measurePhysicalStorageAsync(){
    let bytes=0;
    const visit=async(path:string)=>{
      let entries;
      try{entries=await readdir(path,{withFileTypes:true});}catch{return;}
      for(const entry of entries){
        const child=join(path,entry.name);
        if(entry.isDirectory())await visit(child);
        else if(entry.isFile())try{bytes+=(await stat(child)).size;}catch{/* concurrent retention */}
      }
    };
    await visit(join(this.directory,'files'));
    await visit(join(this.directory,'source-archive'));
    for(const name of ['mote.sqlite','mote.sqlite-wal'])try{bytes+=(await stat(join(this.directory,name))).size;}catch{}
    const snapshot={bytes,asOf:new Date().toISOString()};
    if(this.db.isOpen)this.db.prepare("INSERT INTO runtime_state(key,value) VALUES('physical-storage-snapshot',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(snapshot));
    return snapshot;
  }
  exportArchive(maxBytes:number) {
    if(this.db.prepare("SELECT 1 FROM item_outputs WHERE kind='image_product' LIMIT 1").get())throw new StoreError(moteText('图片处理成果用 npm run backup 完整备份。JSON 导出不包含图片理解版本。'),409);
    if(this.db.prepare("SELECT 1 FROM file_control_state WHERE kind='file_version' LIMIT 1").get())throw new StoreError(moteText("文件归档用 npm run backup 完整备份。JSON 导出不包含文件原件和转写。"),409);
    if(this.db.prepare("SELECT 1 FROM connector_sync_state WHERE kind='source_pipeline_binding' LIMIT 1").get())throw new StoreError('Source archives require a complete backup; portable JSON excludes them',409);
    const stats=this.stats() as {logicalBytes:number;captures:number};
    const archivedFiles=new ArchivedFileStore(this);
    // Portable v1 embeds a blob for EACH observation. Account for expanded repetitions before allocation.
    const estimated=Number((this.db.prepare(`SELECT COALESCE(SUM(length(CAST(c.payload_json AS BLOB)) + 4 * ((COALESCE(b.bytes,0) + 2) / 3) + 240),0) AS n FROM items c LEFT JOIN assets b ON b.hash=c.asset_hash WHERE ${captureItemSql('c')}`).get() as {n:number}).n)+archivedFiles.portableEstimate()+portableMaterialEstimate(this)+200;
    if(estimated>maxBytes||stats.captures>20000)throw new StoreError('Archive too large for HTTP export; use npm run backup for a consistent database backup',413);
    const rows=this.db.prepare(`SELECT ${CAPTURE_ROW_COLS} FROM items WHERE ${CAPTURE_ITEM_SQL} ORDER BY occurred_at,id`).all() as unknown as Row[];
    const captures=rows.map(row=>{const c=JSON.parse(row.json);return {...c,receivedAt:row.received_at,...(row.blob_hash?{imageMime:row.mime,imageBase64:this.readBlob(row.blob_hash).toString('base64')}:{}),blobHash:row.blob_hash};});
    const memoryDeletions=this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='memory_deletions'").get()?exportMemoryDeletions(this,{read:ids=>this.evidence([...ids])}):[];
    const memoryOriginalReleases=releasedMemoryOriginalsSchema.parse(this.db.prepare("SELECT id,json FROM memory_provider_evidence_revocations WHERE json_type(json,'$.releasedOriginal')='object'").all().map(row=>({id:String(row.id),release:JSON.parse(String(row.json)).releasedOriginal})));
    const archive={materials:exportPortableMaterials(this),memoryDeletions,memoryOriginalReleases,todos:this.db.prepare('SELECT json,request_hash FROM todos ORDER BY id').all().map(row=>({...JSON.parse(String(row.json)),requestHash:row.request_hash})),perceptionResults:this.db.prepare("SELECT item_id AS capture_id,revision AS kind,metadata_json AS json,current FROM item_outputs WHERE kind='perception_result' AND revision='ocr'").all(),version:2,exportedAt:new Date().toISOString(),captures,sources:(this.db.prepare(`SELECT config_json AS json FROM sources WHERE ${SOURCE_REGISTERED_SQL}`).all() as {json:string}[]).map(r=>JSON.parse(r.json)),sourceVersions:this.db.prepare(`SELECT item_id AS source_id,revision AS external_id,json_extract(metadata_json,'$.revision') AS revision,content_text AS capture_id,json_extract(metadata_json,'$.hash') AS hash FROM connector_sync_state WHERE kind='source_version' AND content_text IN (SELECT id FROM items WHERE ${CAPTURE_ITEM_SQL})`).all(),sourceHeads:this.db.prepare(`SELECT item_id AS source_id,revision AS external_id,content_text AS capture_id,updated_at AS observed_at,CASE WHEN current=0 THEN 1 ELSE 0 END AS deleted FROM connector_sync_state WHERE kind='source_head' AND content_text IN (SELECT id FROM items WHERE ${CAPTURE_ITEM_SQL})`).all(),memories:(this.db.prepare('SELECT json FROM memories').all() as {json:string}[]).map(r=>memoryWithOriginalAvailability(this,JSON.parse(r.json))),files:archivedFiles.exportPortable(),captureFiles:this.db.prepare("SELECT item_id AS captureId,content_text AS fileId FROM file_control_state WHERE kind='capture_file' ORDER BY item_id,content_text").all()};
    if(Buffer.byteLength(JSON.stringify(archive))>maxBytes)throw new StoreError('Expanded archive exceeds the export limit; use npm run backup',413);
    return archive;
  }
  /** SQL-only participant in the caller's deletion transaction. All visibility,
   * lineage and provider revocation outbox changes commit or roll back together. */
  deleteInTransaction(id:string,preserveDialogue=false,retainPublishedMemory=false) {
    if(!this.db.isTransaction)throw new StoreError('Evidence deletion requires a transaction');
    const dailyBefore=captureDailyProjectionSnapshot(this.db,id);
    // Resolve every anchor of a Material removed by the capture cascade before
    // its original identities disappear, including other members of that Material.
    if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='material_state'").get())for(const anchor of this.db.prepare("SELECT DISTINCT e.content_text AS id FROM material_state e JOIN evidence_links m ON m.owner_type='material_rev' AND json_extract(m.metadata_json,'$.material_id')=e.item_id WHERE e.kind='material_evidence' AND m.target_type='capture' AND m.target_id=?").all('capture:'+id))this.invalidateMemoryEvidence(String(anchor.id),true,preserveDialogue,retainPublishedMemory);
    // Resolve lineage before item deletion erases its formal anchors.
    if(this.db.prepare(`SELECT 1 FROM items WHERE id=? AND fingerprint IS NOT NULL`).get(id))this.invalidateMemoryEvidence(id,true,preserveDialogue,retainPublishedMemory);
    const {deletedIds}=this.deletion.purgeItemsInTransaction([id],{
      removeQuestionLinks:!preserveDialogue&&!retainPublishedMemory,
      removeExports:!retainPublishedMemory,
      removeAllTargetLinks:!retainPublishedMemory,
      removeAnnotations:!retainPublishedMemory,
      gcAssets:false,
    });
    if(deletedIds.length)recordDailyCaptureRemoved(this.db,dailyBefore);
    return {deleted:deletedIds.length};
  }
  /** Physical reclamation is allowed only after the deletion transaction commits. */
  collectDeletedEvidence() {
    if(this.db.isTransaction)throw new StoreError('Evidence collection requires a committed transaction');
    this.sweep();this.archive.collect();
  }
  releaseOriginal(id:string) {
    const result=this.deletion.releaseOriginalAsset({itemIds:[id],captureIds:[id]},{gcAssets:false});
    this.sweep();
    return result;
  }
  normalDelete(id:string) {
    const dailyBefore=captureDailyProjectionSnapshot(this.db,id),result=this.deletion.normalDelete({itemIds:[id],captureIds:[id]});
    if(result.hiddenCaptureIds.length)recordDailyCaptureRemoved(this.db,dailyBefore);
    return result;
  }
  forget(id:string) {
    const dailyBefore=captureDailyProjectionSnapshot(this.db,id);
    this.db.exec('BEGIN IMMEDIATE');
    let result:ReturnType<DeletionService['privacyForget']>;
    try{
      if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='material_state'").get()){
        for(const anchor of this.db.prepare("SELECT DISTINCT e.content_text AS id FROM material_state e JOIN evidence_links m ON m.owner_type='material_rev' AND json_extract(m.metadata_json,'$.material_id')=e.item_id WHERE e.kind='material_evidence' AND m.target_type='capture' AND m.target_id=?").all('capture:'+id)){
          this.invalidateMemoryEvidence(String(anchor.id),true,false,false);
        }
      }
      if(this.db.prepare('SELECT 1 FROM items WHERE id=?').get(id))this.invalidateMemoryEvidence(id,true,false,false);
      result=this.deletion.privacyForget({itemIds:[id],captureIds:[id]},{gcAssets:false});
      this.db.exec('COMMIT');
    }catch(error){if(this.db.isTransaction)this.db.exec('ROLLBACK');throw error;}
    if(result.deletedItemIds.length||result.forgottenCaptureIds.length){recordDailyCaptureRemoved(this.db,dailyBefore);this.invalidation.onItemsForgotten({captureIds:[id]});}
    this.collectDeletedEvidence();
    return result;
  }
  delete(id:string,assertCurrent?:()=>void) {
    this.db.exec('BEGIN IMMEDIATE');
    let result:{deleted:number};
    try{assertCurrent?.();result=this.deleteInTransaction(id,true,true);this.db.exec('COMMIT');}
    catch(error){if(this.db.isTransaction)this.db.exec('ROLLBACK');throw error;}
    if(result.deleted>0)this.invalidation.onItemsDeleted({captureIds:[id]});
    this.collectDeletedEvidence();return result;
  }
  prune(before:string) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const removed=this.db.prepare(`SELECT id FROM items WHERE ${CAPTURE_ITEM_SQL} AND context_end < ? AND id NOT IN (SELECT item_id FROM file_control_state WHERE kind='file_version')`).all(before) as {id:string}[];
      const dailyBefore=new Map(removed.map(row=>[row.id,captureDailyProjectionSnapshot(this.db,row.id)]));
      // Journal/count the selected set before invalidation can delete excerpts
      // through their parent. The whole operation remains one transaction.
      for(const row of removed)this.invalidateMemoryEvidence(row.id,true);
      const expiredHistory=this.db.prepare('SELECT id FROM conversation_retired_roots WHERE expires_at<?').all(before).map(row=>String(row.id));
      if(expiredHistory.length)this.invalidateConversationAnswers(expiredHistory,true);
      this.deletion.purgeItemsInTransaction(removed.map(r=>r.id),{removeQuestionLinks:true,removeExports:true,removeAllTargetLinks:true,removeAnnotations:true,gcAssets:false});
      if(removed.length){this.db.exec(`UPDATE connector_sync_state SET current=0 WHERE kind='source_head' AND content_text NOT IN (SELECT id FROM items WHERE ${CAPTURE_ITEM_SQL})`);onSourceHeadMarkedDeleted(this.db,removed.map(r=>r.id));bumpProjectionRevision(this.db,IDEAS_BASE_REVISION,LIBRARY_REVISION,ASSISTANT_REVISION);for(const row of removed)recordDailyCaptureRemoved(this.db,dailyBefore.get(row.id));}
      this.db.exec('COMMIT');if(removed.length)this.invalidation.onItemsDeleted({captureIds:removed.map(r=>r.id)});this.sweep();this.archive.collect();return removed.length;
    }catch(e){if(this.db.isTransaction){this.db.exec('ROLLBACK');}throw e;}
  }
  /** Context-history invalidation now runs explicitly inside
   * `onContextArtifactsDeleted` (zero triggers). Drop any retired trigger. */
  installContextHistoryInvalidation() {
    this.db.exec('DROP TRIGGER IF EXISTS context_history_invalidation;');
  }
  /** Ordinary revisions preserve dialogue. Destructive deletion/revocation
   * must opt in, including previously stale generations and their summaries. */
  invalidateConversationAnswers(evidenceIds?:string[],deleted:boolean|'retired'=false,retainedMemory?:Readonly<Record<string,string>>) {
    if(deleted==='retired'){
      if(!evidenceIds)throw new StoreError('Ordinary retirement requires exact evidence IDs');
      // Formal anchors of this exact original keep the same ordinary-deletion
      // reason before a later organizer retires its now-unavailable material.
      if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='material_state'").get())evidenceIds=[...new Set([...evidenceIds,...this.db.prepare("SELECT DISTINCT e.content_text AS id FROM evidence_links m JOIN material_state e ON e.kind='material_evidence' AND e.item_id=json_extract(m.metadata_json,'$.material_id') WHERE m.owner_type='material_rev' AND m.target_type='capture' AND m.target_id IN (SELECT 'capture:'||value FROM json_each(?))").all(JSON.stringify(evidenceIds)).map(row=>String(row.id))])];
      retainConversationRoots(this,evidenceIds);
    }
    if(deleted===true){if(evidenceIds)this.db.prepare('DELETE FROM conversation_retired_roots WHERE id IN (SELECT value FROM json_each(?))').run(JSON.stringify(evidenceIds));else this.db.exec('DELETE FROM conversation_retired_roots');}
    invalidateTaskEvidence(this,evidenceIds,deleted);
    invalidateAssistantCardEvidence(this,evidenceIds,deleted);
    invalidateAssistantCommitmentEvidence(this,evidenceIds,deleted);
    for(const listener of this.evidenceInvalidationListeners)listener(evidenceIds,deleted);
    const affectedCol=(path:string,table:string,col='json')=>evidenceIds
      ?(deleted===false
        ?`EXISTS(SELECT 1 FROM json_each(${table}.${col},'${path}.ids') d JOIN json_each(?) removed ON removed.value=d.value)`
        :`(coalesce(json_extract(${table}.${col},'${path}.version'),0)!=1 OR coalesce(json_extract(${table}.${col},'${path}.complete'),0)!=1 OR EXISTS(SELECT 1 FROM json_each(${table}.${col},'${path}.ids') d JOIN json_each(?) removed ON removed.value=d.value))`)
      :'1';
    const affected=(path:string,table:string)=>affectedCol(path,table,'json');
    const parameters=evidenceIds?[JSON.stringify(evidenceIds)]:[];
    if(deleted===true||evidenceIds===undefined)this.db.prepare("DELETE FROM runtime_state WHERE key LIKE 'wm:%' AND "+affectedCol('$.evidenceDependencies','runtime_state','value')).run(...parameters);
    if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='query_runs'").get()){
      for(const row of this.db.prepare('SELECT id,json FROM query_runs WHERE '+affected('$.evidenceDependencies','query_runs')).all(...parameters) as {id:string;json:string}[]){
        const run=JSON.parse(row.json);run.events=run.events.map(({message:_,...event}: {message?:string;[key:string]:unknown})=>event);
        this.db.prepare('UPDATE query_runs SET json=? WHERE id=?').run(JSON.stringify(run),row.id);
      }
    }
    // Recorded disclosure is broader than citations: uncited reads and derived
    // ancestors can affect prose. Legacy/aggregate reads remain conservative.
    if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='conversation_turns'").get()){
      let condition=`coalesce(json_extract(json,'$.evidenceDeleted'),0)!=1 AND json_extract(json,'$.result') IS NOT NULL AND ${affected('$.result.evidenceDependencies','conversation_turns')}`;
      const conversationParameters=[...parameters];
      if(deleted&&retainedMemory&&Object.keys(retainedMemory).length){
        // Ordinary byte release does not remove an answer derived only from
        // cards retained by that transaction. Positive Host original roles and
        // current published identities are required; raw, image and unknown
        // receipts keep the existing history-erasure policy. This is disposal
        // accounting, not permission to replay prose: readers still recheck it.
        const current=this.db.prepare("SELECT id,json_extract(json,'$.fingerprint') fingerprint FROM memories WHERE id IN (SELECT value FROM json_each(?)) AND json_extract(json,'$.status')='published' AND json_extract(json,'$.supersededBy') IS NULL"),preserved:string[]=[];
        for(const row of this.db.prepare(`SELECT id,json_extract(json,'$.status') status,json_extract(json,'$.result.originalEvidenceDependencies') originals,json_extract(json,'$.historyEvidenceDependencies') history,coalesce(json_array_length(json,'$.result.citations'),0) citations,coalesce(json_array_length(json,'$.result.imageReadReceipts'),0) images FROM conversation_turns WHERE ${condition}`).all(...parameters)){
          const originals=evidenceDependenciesSchema.safeParse(JSON.parse(String(row.originals??'null'))),history=evidenceDependenciesSchema.safeParse(JSON.parse(String(row.history??'null')));
          if(row.status!=='completed'||row.citations!==0||row.images!==0||!originals.success||!originals.data.complete||originals.data.ids.length||!history.success||!history.data.complete||!history.data.ids.length)continue;
          const ids=[...new Set(history.data.ids)],cards=current.all(JSON.stringify(ids));
          if(cards.length===ids.length&&cards.some(card=>retainedMemory[String(card.id)]===card.fingerprint))preserved.push(String(row.id));
        }
        if(preserved.length){condition+=' AND id NOT IN (SELECT value FROM json_each(?))';conversationParameters.push(JSON.stringify(preserved));}
      }
      const conversations=this.db.prepare('SELECT DISTINCT conversation_id FROM conversation_turns WHERE '+condition).all(...conversationParameters);
      if(deleted===true)this.db.prepare(`UPDATE conversation_turns SET json=json_set(json_remove(json,'$.evidenceStale','$.evidenceUnavailable','$.historyEvidenceDependencies'),'$.evidenceDeleted',json('true'),'$.result',json_object('answer',?,'citations',json('[]'),'trace',json('[]'),'runId',coalesce(json_extract(json,'$.result.runId'),''))) WHERE ${condition}`).run(moteText("原始资料已删除或到期，这条历史回答已清除。你可以继续提问，重新检索现有资料。"),...conversationParameters);
      else if(deleted==='retired')for(const row of this.db.prepare(`SELECT id,json FROM conversation_turns WHERE ${condition}`).all(...conversationParameters)){
        const turn=JSON.parse(String(row.json));turn.evidenceStale=true;turn.evidenceUnavailable=true;turn.result=retainedConversationResult(turn.result);
        this.db.prepare('UPDATE conversation_turns SET json=? WHERE id=?').run(JSON.stringify(turn),row.id);
      }
      else this.db.prepare(`UPDATE conversation_turns SET json=json_set(json,'$.evidenceStale',json('true')) WHERE ${condition}`).run(...conversationParameters);
      for(const row of conversations){
        const cid=String(row.conversation_id);
        this.db.prepare("UPDATE conversations SET json=json_set(json,'$.revision',coalesce(json_extract(json,'$.revision'),0)+1) WHERE id=?").run(cid);
        recordConversationLifecycleEvent(this.db,cid);
      }
    }
  }
  hasRetainedBlob(hash:string):boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM assets WHERE hash=?').get(hash)&&this.db.prepare(`SELECT 1 FROM items WHERE ${CAPTURE_ITEM_SQL} AND asset_hash=? LIMIT 1`).get(hash));
  }
  sweep() {
    this.assets.sweep();
    const liveBlobs=new Set((this.db.prepare(`SELECT DISTINCT asset_hash AS hash FROM items WHERE ${CAPTURE_ITEM_SQL} AND asset_hash IS NOT NULL`).all() as {hash:string}[]).map(row=>row.hash));
    purgeThumbnailCache(join(this.directory,'cache','thumbnails'),'b',liveBlobs);
  }
  pending(limit=10) {return this.records(this.db.prepare(`SELECT ${CAPTURE_ROW_COLS} FROM items WHERE ${CAPTURE_ITEM_SQL} AND index_status='pending' AND id NOT IN (SELECT item_id FROM file_control_state WHERE kind='file_version') AND capture_source!='activity' ORDER BY created_at LIMIT ?`).all(limit) as unknown as Row[]);}
  indexCounts() {
    const result={pending:0,failed:0,indexed:0,textReady:0};
    for(const row of this.db.prepare(`SELECT index_status AS status,COUNT(*) AS count FROM items WHERE ${CAPTURE_ITEM_SQL} GROUP BY index_status`).all() as {status:string;count:number}[]) {
      if(row.status==='pending')result.pending=row.count;else if(row.status==='failed')result.failed=row.count;else if(row.status==='indexed')result.indexed=row.count;else if(row.status==='text_ready')result.textReady=row.count;
    }
    return result;
  }
  indexed(id:string,embedding:number[],model:string) {this.db.prepare("UPDATE items SET embedding=?,embedding_model=?,index_status='indexed',index_error=NULL WHERE id=?").run(encodeVector(embedding),model,id);}
  /** A pending row without high-signal text leaves the vector queue instead of
   * starving it: body-less timing fragments and desktop noise never get a vector. */
  skipVectorIndex(id:string) {this.db.prepare("UPDATE items SET index_status='text_ready',index_error=NULL WHERE id=? AND index_status='pending'").run(id);}
  indexFailed(id:string,error:string) {this.db.prepare("UPDATE items SET index_status='failed',index_error=?,attempts=attempts+1 WHERE id=?").run(error.slice(0,500),id);}
  retryIndex() {this.db.exec("UPDATE item_chunks SET metadata_json=json_set(metadata_json,'$.index_error',null) WHERE json_extract(metadata_json,'$.artifact_id') IS NOT NULL");return {queued:Number(this.db.prepare(`UPDATE items SET index_status='pending' WHERE ${CAPTURE_ITEM_SQL} AND mote_indexable_capture_text(payload_json)=1`).run().changes)};}
  updates(cursor:number,limit=100) {
    const rows=this.db.prepare('SELECT seq,id,operation,changed_at FROM changes WHERE seq>? ORDER BY seq LIMIT ?').all(cursor,limit) as {seq:number;id:string;operation:string;changed_at:string}[];
    return {items:rows.map(r=>({...r,record:r.operation==='upsert'?this.evidence([r.id])[0]??null:null})),nextCursor:rows.at(-1)?.seq??cursor};
  }
  /** O(1) change journal position. Sync cursors (perception, notifications) share
   * this one logical event stream today; clients keep two consumer positions. */
  changeCursor(){return Number((this.db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM changes').get() as {n:number}).n);}
  deletionRevision() {return Number((this.db.prepare("SELECT COALESCE(MAX(seq),0) AS n FROM changes WHERE operation IN ('delete','supersede')").get() as {n:number}).n);}
  saveInsight(result:unknown,id:string) {this.db.prepare('INSERT INTO insights(id,created_at,json) VALUES(?,?,?)').run(id,new Date().toISOString(),JSON.stringify(result));}
  insights(raw:unknown={}) {
    const {limit,cursor}=z.object({limit:z.coerce.number().int().min(1).max(100).default(30),cursor:z.string().max(2048).optional()}).strict().parse(raw);
    const revision=this.deletionRevision();let position:{at:string;id:string;revision:number}|undefined;
    if(cursor){
      try{position=z.object({at:z.string().datetime(),id:z.string().min(1).max(128),revision:z.number().int().nonnegative()}).strict().parse(JSON.parse(Buffer.from(cursor,'base64url').toString()));}
      catch{throw new StoreError('Invalid insight cursor');}
      if(position.revision!==revision)throw new StoreError('Insight history changed; restart browsing',409);
    }
    const rows=(position?this.db.prepare('SELECT id,created_at,json FROM insights WHERE created_at<? OR (created_at=? AND id<?) ORDER BY created_at DESC,id DESC LIMIT ?').all(position.at,position.at,position.id,limit+1):this.db.prepare('SELECT id,created_at,json FROM insights ORDER BY created_at DESC,id DESC LIMIT ?').all(limit+1)) as {id:string;created_at:string;json:string}[];
    const page=rows.slice(0,limit),last=page.at(-1);
    return {items:page.map(row=>({...JSON.parse(row.json),id:row.id,createdAt:row.created_at})),nextCursor:rows.length>limit&&last?Buffer.from(JSON.stringify({at:last.created_at,id:last.id,revision})).toString('base64url'):null};
  }
  insight(id:string) {
    const row=this.db.prepare('SELECT id,created_at,json FROM insights WHERE id=?').get(id) as {id:string;created_at:string;json:string}|undefined;
    if(!row)throw new StoreError('Insight not found',404);
    return {...JSON.parse(row.json),id:row.id,createdAt:row.created_at};
  }
  close() {this.flushLayoutOutputs();if(this.db.isOpen)this.db.close();}
}
