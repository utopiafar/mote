import type {SourceDocument} from '@mote/shared';
import {setImmediate as yieldTurn} from 'node:timers/promises';
import {sourceModelIdentity} from './model-authorization-host.js';
import {materialId,type MaterialRecord,type MaterialStore} from './materials.js';
import {BackgroundModelAuthorization} from './background-model-authorization.js';
import {BatchProcessing,type BatchRequest} from './batch-processing.js';
import {TaskRecords,type AssertTaskCurrent,type TaskRecord} from './task-records.js';
import {retireTaskRecordsSql} from './task-evidence.js';
import {installV2CoreOverlay} from './unified-storage.js';
import {sha256,StoreError,type EvidenceStore as Store} from './evidence-store.js';

type ChangeRow={seq:number;kind:'original'|'material'|'feedback';identity:string;source_id:string|null;object_id:string|null;previous_revision:string|null;at:number};
type WorkRow={key:string;root:string;source_id:string;capture_id:string|null;material_id:string|null;previous_revision:string|null;task_id:string;first_at:number;last_at:number;started_batch:string|null;needs_review:number};
type ReadyChange={task:TaskRecord;input:AssistantChangeInput};
type ReadyRow=WorkRow&{blocked:number;content_at:string;ingested_at:string;source_kind:string|null;title_hint:string|null;modified_at:string|null;device_time_zone:string|null};
const contentTimeSql="COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ',COALESCE(h.last_at,c.context_at,c.captured_at)),'')";
const ingestedTimeSql="COALESCE(c.captured_at,h.created_at,'')";
const readyFrom=`FROM assistant_change_work w JOIN task_records t ON t.id=w.task_id
 LEFT JOIN material_heads h ON h.id=w.material_id
 LEFT JOIN captures c ON c.id=w.capture_id
 LEFT JOIN source_connections s ON s.id=w.source_id`;
const readyOrder=`t.state='blocked' ASC,${contentTimeSql} DESC,w.last_at DESC,w.key ASC`;
type MaterialState=Pick<MaterialRecord,'ref'|'coverage'>&{artifacts:Pick<NonNullable<MaterialRecord['artifacts']>[number],'key'|'state'|'reason'>[]};
export type AssistantReadySqlFilter={requireMaterial?:boolean;excludeSourceKinds?:readonly string[];excludeSourceIds?:readonly string[];maxBackfillAgeMs?:number};
export type AssistantChangeInput={root:string;sourceId:string;captureId?:string;observedAt?:string;sourceRevision?:string;document?:SourceDocument;
  material?:MaterialState;readiness:'pending'|'ready'|'partial';evidenceIds:string[]};

const LEGACY_CHANGE_TRIGGERS=['assistant_change_feedback','assistant_change_feedback_forget','assistant_change_card_review','assistant_change_memory_review'] as const;
const LEGACY_CHANGE_TABLES=['assistant_change_feedback_tasks','assistant_change_deferred'] as const;
const DEFERRED_SETTINGS_KEY='assistant-change-deferred';

function readDeferred(db:Store['db']):Map<number,number>{
 const raw=db.prepare('SELECT value FROM settings WHERE key=?').get(DEFERRED_SETTINGS_KEY)?.value;
 if(typeof raw!=='string')return new Map();
 try{
  const parsed=JSON.parse(raw);
  if(!Array.isArray(parsed))return new Map();
  const deferred=new Map<number,number>();
  for(const entry of parsed){
   if(Array.isArray(entry)&&Number.isSafeInteger(entry[0])&&Number.isSafeInteger(entry[1])&&entry[1]>=0)deferred.set(entry[0],entry[1]);
  }
  return deferred;
 }catch{return new Map();}
}

function writeDeferred(db:Store['db'],deferred:ReadonlyMap<number,number>){
 if(!deferred.size)db.prepare('DELETE FROM settings WHERE key=?').run(DEFERRED_SETTINGS_KEY);
 else db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(DEFERRED_SETTINGS_KEY,JSON.stringify([...deferred.entries()]));
}

/** Idempotently retire dead feedback-task, review-flag, and deferred-queue state on upgrade. */
export function retireLegacyAssistantChangeState(store:Store){
 const db=store.db;
 const triggerNames=JSON.stringify(LEGACY_CHANGE_TRIGGERS),tableNames=JSON.stringify(LEGACY_CHANGE_TABLES);
 const inspect=()=>{
  const triggers=db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name IN (SELECT value FROM json_each(?))").all(triggerNames).map(row=>String(row.name));
  const tables=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN (SELECT value FROM json_each(?))").all(tableNames).map(row=>String(row.name)));
  const hasMeters=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='storage_ledger_meters'").get())
   &&Boolean(db.prepare('SELECT 1 FROM storage_ledger_meters WHERE name IN (SELECT value FROM json_each(?)) LIMIT 1').get(tableNames));
  const hasFeedbackLog=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assistant_change_log'").get())
   &&Boolean(db.prepare("SELECT 1 FROM assistant_change_log WHERE kind='feedback' LIMIT 1").get());
  const hasStuckReview=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assistant_change_work'").get())
   &&Boolean(db.prepare('SELECT 1 FROM assistant_change_work WHERE needs_review!=0 LIMIT 1').get());
  const hasFeedbackTasks=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_records'").get())
   &&Boolean(db.prepare("SELECT 1 FROM task_records WHERE kind='assistant.feedback' AND (state!='stale' OR input_json IS NOT NULL OR result_json IS NOT NULL) LIMIT 1").get());
  return {triggers,tables,hasMeters,hasFeedbackLog,hasStuckReview,hasFeedbackTasks};
 };
 const initial=inspect();
 if(!initial.triggers.length&&!initial.tables.size&&!initial.hasMeters&&!initial.hasFeedbackLog&&!initial.hasStuckReview&&!initial.hasFeedbackTasks)return;
 const own=!db.isTransaction,needSecureDelete=(initial.tables.size>0||initial.hasFeedbackTasks)&&own;
 const previousSecureDelete=needSecureDelete?Number((db.prepare('PRAGMA secure_delete').get() as {secure_delete?:number}|undefined)?.secure_delete??0):1;
 try{
  if(needSecureDelete&&!previousSecureDelete)db.exec('PRAGMA secure_delete=ON');
  if(own)db.exec('BEGIN IMMEDIATE');
  // Re-check under the writer lock so concurrent vault opens remain idempotent.
  const live=inspect();
  for(const name of live.triggers)db.exec(`DROP TRIGGER IF EXISTS main.${name}`);
  if(live.tables.has('assistant_change_deferred')&&db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='settings'").get()){
   const deferred=readDeferred(db);
   let merged=false;
   for(const row of db.prepare('SELECT seq,attempts FROM assistant_change_deferred').all()){
    const seq=Number(row.seq),attempts=Number(row.attempts);
    if(Number.isSafeInteger(seq)&&!deferred.has(seq)){deferred.set(seq,Number.isSafeInteger(attempts)&&attempts>=0?attempts:0);merged=true;}
   }
   if(merged)writeDeferred(db,deferred);
  }
  for(const table of LEGACY_CHANGE_TABLES){
   if(!live.tables.has(table))continue;
   db.exec(`DELETE FROM ${table}`);
   db.exec(`DROP TABLE IF EXISTS ${table}`);
  }
  if(live.hasMeters)db.prepare('DELETE FROM storage_ledger_meters WHERE name IN (SELECT value FROM json_each(?))').run(tableNames);
  if(live.hasFeedbackLog)db.exec("DELETE FROM assistant_change_log WHERE kind='feedback'");
  if(live.hasStuckReview)db.exec('UPDATE assistant_change_work SET needs_review=0 WHERE needs_review!=0');
  if(live.hasFeedbackTasks){
   db.exec(retireTaskRecordsSql("SELECT id FROM task_records WHERE kind='assistant.feedback'"));
   db.exec("UPDATE task_records SET input_json=NULL,result_json=NULL WHERE kind='assistant.feedback' AND (input_json IS NOT NULL OR result_json IS NOT NULL)");
  }
  if(own)db.exec('COMMIT');
 }catch(error){
  if(own&&db.isTransaction)db.exec('ROLLBACK');
  throw error;
 }finally{
  if(needSecureDelete&&!previousSecureDelete)db.exec('PRAGMA secure_delete=OFF');
 }
}

/** Durable input catalog. It contains no source body and cannot itself
 * authorize or send a model request. Task records own private frozen inputs;
 * the existing batch adapter remains the model execution path. */
export class AssistantChangeFeed {
 private readonly tasks:TaskRecords;
 // Cache task revisions whose frozen input is still pending so repeated polls
 // avoid decrypting and snapshotting unchanged waiting rows until revision moves.
 private readonly pendingRevision=new Map<string,number>();
 constructor(private readonly store:Store,private readonly materials:MaterialStore,private readonly control:BackgroundModelAuthorization,
  private readonly assertCurrent:AssertTaskCurrent,private readonly now=Date.now,private readonly settleMs=15000,private readonly maximumWaitMs=60000){
  if(!Number.isSafeInteger(settleMs)||settleMs<0||!Number.isSafeInteger(maximumWaitMs)||maximumWaitMs<settleMs)throw Error('Invalid assistant change settling interval');
  this.tasks=new TaskRecords(store);
  const db=store.db;
  installV2CoreOverlay(db);
  db.exec(`CREATE TABLE IF NOT EXISTS assistant_change_log(
   seq INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT NOT NULL,identity TEXT NOT NULL,source_id TEXT,object_id TEXT,previous_revision TEXT,at INTEGER NOT NULL);
   CREATE INDEX IF NOT EXISTS assistant_change_log_identity ON assistant_change_log(kind,identity);
   CREATE TABLE IF NOT EXISTS assistant_change_state(id INTEGER PRIMARY KEY CHECK(id=1),cursor INTEGER NOT NULL,initial_captures INTEGER NOT NULL,initial_materials INTEGER NOT NULL,
    initial_complete INTEGER NOT NULL,initial_partial INTEGER NOT NULL,initial_pending INTEGER NOT NULL,initial_at TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS assistant_change_work(
    key TEXT PRIMARY KEY,root TEXT NOT NULL,source_id TEXT NOT NULL,capture_id TEXT,material_id TEXT,previous_revision TEXT,task_id TEXT NOT NULL REFERENCES task_records(id),
    first_at INTEGER NOT NULL,last_at INTEGER NOT NULL,started_batch TEXT,needs_review INTEGER NOT NULL DEFAULT 0);
   CREATE INDEX IF NOT EXISTS assistant_change_work_material ON assistant_change_work(material_id);
   CREATE INDEX IF NOT EXISTS assistant_change_work_capture ON assistant_change_work(capture_id);
   CREATE INDEX IF NOT EXISTS assistant_change_work_task ON assistant_change_work(task_id);
   CREATE INDEX IF NOT EXISTS assistant_change_work_started ON assistant_change_work(started_batch) WHERE started_batch IS NOT NULL;
   CREATE INDEX IF NOT EXISTS assistant_change_work_unclaimed ON assistant_change_work(last_at DESC,key) WHERE started_batch IS NULL AND needs_review=0;
   CREATE INDEX IF NOT EXISTS assistant_change_work_unstarted ON assistant_change_work(source_id,material_id) WHERE started_batch IS NULL AND needs_review=0;
   DROP TRIGGER IF EXISTS assistant_change_original;
   DROP TRIGGER IF EXISTS assistant_change_archive_supersede;
   CREATE TRIGGER IF NOT EXISTS assistant_change_material AFTER UPDATE OF revision,retired,min_visible_sequence ON material_heads
    WHEN new.sequence>0 AND (new.revision IS NOT old.revision OR new.retired IS NOT old.retired OR new.min_visible_sequence IS NOT old.min_visible_sequence) BEGIN
     INSERT INTO assistant_change_log(kind,identity,source_id,object_id,at)
      VALUES('material',new.id,new.source_id,NULL,CAST((julianday('now')-2440587.5)*86400000 AS INTEGER));
     ${retireTaskRecordsSql("SELECT task_id FROM assistant_change_work WHERE material_id=new.id AND (new.retired=1 OR new.min_visible_sequence>new.sequence)")}
     DELETE FROM assistant_change_work WHERE material_id=new.id AND (new.retired=1 OR new.min_visible_sequence>new.sequence);
   END;
   CREATE TRIGGER IF NOT EXISTS assistant_change_material_forget BEFORE DELETE ON material_heads BEGIN
    ${retireTaskRecordsSql('SELECT task_id FROM assistant_change_work WHERE material_id=old.id')}
    ${retireTaskRecordsSql('SELECT started_batch FROM assistant_change_work WHERE material_id=old.id AND started_batch IS NOT NULL')}
    ${retireTaskRecordsSql("SELECT json_extract(e.input,'$.itemId') FROM jobs e WHERE e.kind='batch.item' AND json_extract(e.input,'$.batchId') IN (SELECT started_batch FROM assistant_change_work WHERE material_id=old.id AND started_batch IS NOT NULL)")}
    DELETE FROM assistant_change_work WHERE material_id=old.id;
    DELETE FROM assistant_change_log WHERE kind='material' AND identity=old.id;
   END;
   CREATE TRIGGER IF NOT EXISTS assistant_change_capture_forget BEFORE DELETE ON captures BEGIN
    DELETE FROM assistant_change_work WHERE capture_id=old.id;
    DELETE FROM assistant_change_log WHERE kind='original' AND identity='capture:'||old.id;
   END;
   DROP TRIGGER IF EXISTS assistant_change_archive_forget;
   CREATE TRIGGER assistant_change_archive_forget BEFORE DELETE ON items WHEN old.external_id LIKE 'coding-session:%' BEGIN
    ${retireTaskRecordsSql("SELECT task_id FROM assistant_change_work WHERE root IN (SELECT identity FROM assistant_change_log WHERE kind='original' AND source_id=old.source_id AND object_id=old.external_id)")}
    ${retireTaskRecordsSql("SELECT started_batch FROM assistant_change_work WHERE root IN (SELECT identity FROM assistant_change_log WHERE kind='original' AND source_id=old.source_id AND object_id=old.external_id) AND started_batch IS NOT NULL")}
    ${retireTaskRecordsSql("SELECT json_extract(e.input,'$.itemId') FROM jobs e WHERE e.kind='batch.item' AND json_extract(e.input,'$.batchId') IN (SELECT started_batch FROM assistant_change_work WHERE root IN (SELECT identity FROM assistant_change_log WHERE kind='original' AND source_id=old.source_id AND object_id=old.external_id) AND started_batch IS NOT NULL)")}
    DELETE FROM assistant_change_work WHERE root IN (SELECT identity FROM assistant_change_log WHERE kind='original' AND source_id=old.source_id AND object_id=old.external_id);
    DELETE FROM assistant_change_log WHERE kind='original' AND source_id=old.source_id AND object_id=old.external_id;
   END;
   CREATE TRIGGER IF NOT EXISTS assistant_change_source_forget BEFORE DELETE ON source_connections BEGIN
    ${retireTaskRecordsSql('SELECT task_id FROM assistant_change_work WHERE source_id=old.id')}
    ${retireTaskRecordsSql('SELECT started_batch FROM assistant_change_work WHERE source_id=old.id AND started_batch IS NOT NULL')}
    ${retireTaskRecordsSql("SELECT json_extract(e.input,'$.itemId') FROM jobs e WHERE e.kind='batch.item' AND json_extract(e.input,'$.batchId') IN (SELECT started_batch FROM assistant_change_work WHERE source_id=old.id AND started_batch IS NOT NULL)")}
    DELETE FROM assistant_change_work WHERE source_id=old.id;
    DELETE FROM assistant_change_log WHERE source_id=old.id;
   END;
   CREATE TRIGGER IF NOT EXISTS assistant_change_source_deleted AFTER UPDATE OF deleted ON source_heads WHEN new.deleted=1 BEGIN
    ${retireTaskRecordsSql('SELECT task_id FROM assistant_change_work WHERE capture_id=old.capture_id OR capture_id=new.capture_id')}
    DELETE FROM assistant_change_work WHERE capture_id=old.capture_id OR capture_id=new.capture_id;
   END;`);
  retireLegacyAssistantChangeState(store);
  // Existing data is coverage, not evidence of a newly arrived original.
  db.prepare(`INSERT OR IGNORE INTO assistant_change_state
   SELECT 1,0,(SELECT count(*) FROM captures),count(*),
    count(*) FILTER (WHERE json_extract(r.manifest,'$.coverage.state')='complete'),
    count(*) FILTER (WHERE json_extract(r.manifest,'$.coverage.state')='partial'),
    count(*) FILTER (WHERE json_extract(r.manifest,'$.coverage.state')='pending'),?
   FROM material_heads h JOIN material_revisions r ON r.material_id=h.id AND r.revision=h.revision WHERE h.retired=0`).run(new Date(now()).toISOString());
  control.onReceive('assistant-change-feed',(identity,disclosure,eligible)=>{
   const isSource=identity.startsWith('source:');
   const checkpoint=isSource?(()=>{try{const parsed=JSON.parse(identity.slice(7));return Array.isArray(parsed)?String(parsed[1]??''):undefined;}catch{return undefined;}})():undefined;
   if(eligible&&(identity.startsWith('capture:')||isSource)){
    const objectId=isSource&&checkpoint?db.prepare("SELECT external_id AS group_hash FROM items WHERE external_id LIKE 'coding-session:%' AND source_id=? AND revision=? LIMIT 1").get(disclosure.sourceId,checkpoint)?.group_hash??null:null;
    const previousRevision=isSource&&checkpoint?db.prepare("SELECT h.revision FROM material_heads h JOIN items g ON g.external_id LIKE 'coding-session:%' AND g.source_id=h.source_id AND json_extract(g.metadata_json,'$.codingSession.group')=h.external_id WHERE g.source_id=? AND g.revision=? LIMIT 1").get(disclosure.sourceId,checkpoint)?.revision??null:null;
    db.prepare(`INSERT INTO assistant_change_log(kind,identity,source_id,object_id,previous_revision,at)
     SELECT 'original',?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM assistant_change_log WHERE kind='original' AND identity=?)`)
     .run(identity,disclosure.sourceId,objectId,previousRevision,Date.now(),identity);
   }
   if(isSource&&checkpoint){
    const materialIds=db.prepare("SELECT h.id FROM material_heads h JOIN items g ON g.external_id LIKE 'coding-session:%' AND g.source_id=h.source_id AND json_extract(g.metadata_json,'$.codingSession.group')=h.external_id WHERE g.source_id=? AND g.revision=?").all(disclosure.sourceId,checkpoint).map(r=>String(r.id));
    if(materialIds.length){
     const idsJson=JSON.stringify(materialIds);
     const taskRows=db.prepare('SELECT task_id,started_batch FROM assistant_change_work WHERE root!=? AND material_id IN (SELECT value FROM json_each(?))').all(identity,idsJson) as {task_id:string;started_batch:string|null}[];
     const retire=new Set<string>();
     for(const item of taskRows){
      retire.add(item.task_id);
      if(item.started_batch){
       retire.add(item.started_batch);
       for(const step of db.prepare("SELECT json_extract(input,'$.itemId') AS id FROM jobs WHERE kind='batch.item' AND json_extract(input,'$.batchId')=?").all(item.started_batch))if(step.id)retire.add(String(step.id));
      }
     }
     if(retire.size)db.prepare(retireTaskRecordsSql('SELECT value FROM json_each(?)')).run(JSON.stringify([...retire]));
    }
   }
  });
  store.registerStorage('assistant-change-feed',{
   assistant_change_log:'length(CAST(identity AS BLOB))+coalesce(length(CAST(source_id AS BLOB)),0)+coalesce(length(CAST(object_id AS BLOB)),0)+coalesce(length(CAST(previous_revision AS BLOB)),0)+96',
   assistant_change_state:'128',
   assistant_change_work:'length(CAST(key AS BLOB))+length(CAST(root AS BLOB))+length(CAST(source_id AS BLOB))+coalesce(length(CAST(capture_id AS BLOB)),0)+coalesce(length(CAST(material_id AS BLOB)),0)+coalesce(length(CAST(previous_revision AS BLOB)),0)+length(CAST(task_id AS BLOB))+coalesce(length(CAST(started_batch AS BLOB)),0)+192',
  });
 }
 // Reserve the writer before reading an input snapshot. A top-level savepoint
 // is deferred and cannot upgrade after another Central commits in WAL mode.
 private transaction<T>(fn:()=>T):T{
  const db=this.store.db,own=!db.isTransaction;
  db.exec(own?'BEGIN IMMEDIATE':'SAVEPOINT assistant_change_write');
  try{const result=fn();db.exec(own?'COMMIT':'RELEASE assistant_change_write');return result;}
  catch(error){if(own){if(db.isTransaction)db.exec('ROLLBACK');}else {if(db.isTransaction){db.exec('ROLLBACK TO assistant_change_write; RELEASE assistant_change_write');}}throw error;}
 }
 private snapshot(root:string,sourceId:string,captureId:string|null,materialIdValue:string|null,previousRevision:string|null):AssistantChangeInput|undefined{
  if(!captureId){const checkpoint=JSON.parse(root.slice('source:'.length)) as [string,string];
   if(!this.store.db.prepare("SELECT 1 FROM items WHERE external_id LIKE 'coding-session:%' AND source_id=? AND revision=?").get(sourceId,checkpoint[1]))return;}
  const capture=captureId?this.store.evidence([captureId])[0]:undefined;
  if(captureId&&(!capture||!this.store.isCurrentEvidence(captureId)||capture.provenance?.deleted||capture.provenance?.layer==='derived'))return;
  let material=materialIdValue?this.materials.get(materialIdValue):undefined;
  if(material&&captureId&&!this.store.db.prepare("SELECT 1 FROM material_members WHERE material_id=? AND revision=? AND kind='capture' AND ref=?").get(material.id,material.revision,'capture:'+captureId))material=undefined;
  if(material&&!captureId){
   const checkpoint=JSON.parse(root.slice('source:'.length)) as [string,string];
   const base=this.materials.codingBase(material.id);
   if(!base||base.archiveCheckpoint!==checkpoint[1])material=undefined;
  }
  const artifacts=(material?.artifacts??[]).map(({key,state,reason})=>({key,state,...(reason?{reason}:{})}));
  const extracted=artifacts.find(item=>item.key==='extracted-text');
  const waiting=Boolean(capture?.source==='file'&&capture.provenance?.layer!=='reference'&&(!material||extracted?.state!=='ready'||material.coverage.state==='pending')||!capture&&(!material||material.coverage.state==='pending'||material.revision===previousRevision));
  const partial=Boolean(material&&(material.coverage.state==='partial'||extracted?.state==='failed'||extracted?.state==='unavailable'));
  const ids=captureId?[captureId]:material?this.materials.evidenceIds(material.ref):[];
  return {root,sourceId,...(captureId?{captureId}:{}),...(capture?{observedAt:capture.capturedAt}:{}),
   ...(capture?.provenance?.revision?{sourceRevision:capture.provenance.revision}:{}),...(capture?.provenance?.document?{document:capture.provenance.document}:{}),
   ...(material?{material:{ref:material.ref,coverage:material.coverage,artifacts}}:{}),readiness:waiting?'pending':partial?'partial':'ready',evidenceIds:ids};
 }
 private saveOriginal(row:ChangeRow){
  const root=row.identity,sourceId=row.source_id!;let captureId:string|null=null,materialIdValue:string|null=null,key:string;
  if(root.startsWith('capture:')){
   captureId=root.slice(8);const capture=this.store.evidence([captureId])[0];
   if(!capture||!this.store.isCurrentEvidence(captureId)||capture.provenance?.deleted||capture.provenance?.layer==='derived')return;
   if(capture.provenance&&!capture.provenance.document?.coding){
    key=sha256(JSON.stringify(['source',capture.provenance.sourceId,capture.provenance.externalId]));
    materialIdValue=materialId(capture.provenance.sourceId,capture.provenance.externalId);
   }else key=sha256(JSON.stringify(['capture',captureId]));
  }else{
   if(!row.object_id)return;
   const group=this.store.db.prepare("SELECT json_extract(metadata_json,'$.codingSession.group') AS group_key,revision AS checkpoint FROM items WHERE source_id=? AND external_id=? AND external_id LIKE 'coding-session:%'").get(sourceId,row.object_id);
   if(!group||sourceModelIdentity(sourceId,String(group.checkpoint))!==root)return;
   key=sha256(JSON.stringify(['archive',sourceId,row.object_id]));materialIdValue=materialId(sourceId,String(group.group_key));
  }
  const previous=this.store.db.prepare('SELECT * FROM assistant_change_work WHERE key=?').get(key) as WorkRow|undefined;
  if(previous?.root===root)return;
  const input=this.snapshot(root,sourceId,captureId,materialIdValue,row.previous_revision);if(!input)return;
  if(previous&&!previous.started_batch){const old=this.tasks.get(previous.task_id);if(!['stale','cancelled','succeeded','skipped'].includes(old.state))this.tasks.setState(old.id,old.revision,'stale');}
  const task=this.tasks.create({operationId:'assistant-change:'+key,kind:'assistant.change',requestId:'assistant-change:'+row.seq,input,
   evidenceDependencies:{version:1,complete:true,ids:input.evidenceIds}},this.assertCurrent);
  const at=this.now(),first=previous&&!previous.started_batch?previous.first_at:at;
  this.store.db.prepare(`INSERT INTO assistant_change_work VALUES(?,?,?,?,?,?,?,?,?,NULL,0)
   ON CONFLICT(key) DO UPDATE SET root=excluded.root,source_id=excluded.source_id,capture_id=excluded.capture_id,material_id=excluded.material_id,task_id=excluded.task_id,
    previous_revision=excluded.previous_revision,first_at=excluded.first_at,last_at=excluded.last_at,started_batch=NULL,needs_review=0`).run(key,root,sourceId,captureId,materialIdValue,row.previous_revision,task.id,first,at);
 }
 private refreshMaterial(row:ChangeRow){
  const material=this.materials.get(row.identity);if(!material)return;
  // Direct capture-derived materials are linked by their existing member, never
  // by text, hash similarity or the model's opinion.
  const captures=this.store.db.prepare("SELECT ref FROM material_members WHERE material_id=? AND revision=? AND kind='capture'").all(material.id,material.revision).map(value=>String(value.ref).replace(/^capture:/,''));
  const work=this.store.db.prepare(`SELECT * FROM assistant_change_work WHERE material_id=? OR (material_id IS NULL AND capture_id IN (SELECT value FROM json_each(?)))`).all(material.id,JSON.stringify(captures)) as WorkRow[];
  for(const item of work){
   if(item.started_batch)continue;
   const input=this.snapshot(item.root,item.source_id,item.capture_id,material.id,item.previous_revision);if(!input)continue;
   const old=this.tasks.get(item.task_id);let prior:AssistantChangeInput|undefined;
   try{prior=this.tasks.input<AssistantChangeInput>(old.id,old.revision,this.assertCurrent);}catch{}
   if(prior&&JSON.stringify(prior)===JSON.stringify(input))continue;
   if(old.state==='stale'){
    // The extractor can invalidate the previous projection while the same
    // original remains current. Keep its unclaimed root and replace only the
    // invalidated task input; no receipt or model authorization is minted.
    const task=this.tasks.create({operationId:'assistant-change:'+item.key,kind:'assistant.change',requestId:'assistant-change-refresh:'+row.seq+':'+item.key,input,
     evidenceDependencies:{version:1,complete:true,ids:input.evidenceIds}},this.assertCurrent);
    this.store.db.prepare('UPDATE assistant_change_work SET material_id=?,task_id=? WHERE key=?').run(material.id,task.id,item.key);
   }else if(old.state==='waiting'||old.state==='blocked'){
    const task=old.state==='blocked'?this.tasks.setState(old.id,old.revision,'waiting'):old;
    this.tasks.replaceWaitingInput(task.id,task.revision,input,{version:1,complete:true,ids:input.evidenceIds},this.assertCurrent);
    this.store.db.prepare('UPDATE assistant_change_work SET material_id=? WHERE key=?').run(material.id,item.key);
   }
  }
 }
 /** Process each event in its own transaction. Cursor and task input move
  * together, so a failed item cannot acknowledge a half-created task. Full
  * storage leaves the event pending for a later poll, including at startup. */
 tick(limit=100){
  if(!Number.isSafeInteger(limit)||limit<1||limit>1000)throw Error('Invalid assistant change page');
  const process=(row:ChangeRow)=>{
   if(row.kind==='original')this.saveOriginal(row);else if(row.kind==='material')this.refreshMaterial(row);
  };
  // An unavailable input is not allowed to stall unrelated sources. Its
  // original log row stays durable and is retried on later existing polls,
  // including across restarts via the durable deferred list in settings.
  const deferred=[...readDeferred(this.store.db).entries()].sort((a,b)=>a[1]-b[1]||a[0]-b[0]).slice(0,limit);
  for(const [seq] of deferred)try{
   this.transaction(()=>{
    const live=readDeferred(this.store.db);
    if(!live.has(seq))return;
    const row=this.store.db.prepare('SELECT * FROM assistant_change_log WHERE seq=?').get(seq) as ChangeRow|undefined;
    if(row)process(row);
    live.delete(seq);
    writeDeferred(this.store.db,live);
   });
  }catch(error){
   if(error instanceof StoreError&&error.statusCode===507)return 0;
   if(!(error instanceof StoreError&&error.statusCode===409))throw error;
   try{
    this.transaction(()=>{
     const live=readDeferred(this.store.db);
     const current=live.get(seq);
     if(current===undefined)return;
     live.set(seq,current+1);
     writeDeferred(this.store.db,live);
    });
   }catch(writeError){
    if(writeError instanceof StoreError&&writeError.statusCode===507)return 0;
    throw writeError;
   }
  }
  const nextChange=this.store.db.prepare('SELECT * FROM assistant_change_log WHERE seq>(SELECT cursor FROM assistant_change_state WHERE id=1) ORDER BY seq LIMIT 1');
  if(!nextChange.get())return 0;
  let count=0;
  for(;count<limit;count++){
   let row:ChangeRow|undefined;
   try{const processed=this.transaction(()=>{
    // Select only after writer admission: waiting on another process must not
    // replay its old event or move the shared cursor backwards.
    row=nextChange.get() as ChangeRow|undefined;
    if(!row)return false;
    process(row);this.store.db.prepare('UPDATE assistant_change_state SET cursor=? WHERE id=1').run(row.seq);return true;
   });if(!processed)break;}
   catch(error){
    if(error instanceof StoreError&&error.statusCode===507)return count;
    if(!(error instanceof StoreError&&error.statusCode===409))throw error;
    const seq=row!.seq;
    try{this.transaction(()=>{
     if(!this.store.db.prepare('SELECT 1 FROM assistant_change_log WHERE seq=? AND seq>(SELECT cursor FROM assistant_change_state WHERE id=1)').get(seq))return;
     this.store.db.prepare('UPDATE assistant_change_state SET cursor=? WHERE id=1').run(seq);
     const live=readDeferred(this.store.db);
     if(!live.has(seq)){live.set(seq,0);writeDeferred(this.store.db,live);}
    });}
    catch(error){if(error instanceof StoreError&&error.statusCode===507)return count;throw error;}
   }
  }
  return count;
 }
 coverage(){return this.store.db.prepare('SELECT cursor,initial_captures,initial_materials,initial_complete,initial_partial,initial_pending,initial_at FROM assistant_change_state WHERE id=1').get()!;}
 /** No handler means no model request. A later consumer can use this list after it has
  * built its actual scoped request; unready roots remain here across restart. */
 ready(taskIds?:readonly string[]):ReadyChange[]{
  const at=this.now();return (this.store.db.prepare(`SELECT w.* ${readyFrom}
   WHERE w.started_batch IS NULL AND w.needs_review=0
   ${taskIds?'AND w.task_id IN (SELECT value FROM json_each(?))':''}
   ORDER BY ${readyOrder}`).all(...(taskIds?[JSON.stringify(taskIds)]:[])) as WorkRow[]).flatMap(row=>{const ready=this.readyInput(row,at);return ready?[ready]:[];});
 }
 private readyInput(row:WorkRow,at:number):ReadyChange|undefined{
  if(at<Math.min(row.last_at+this.settleMs,row.first_at+this.maximumWaitMs))return;
  const cachedPending=this.pendingRevision.get(row.task_id);
  let task:TaskRecord|undefined;
  if(cachedPending!==undefined){
   try{task=this.tasks.get(row.task_id);}catch{this.pendingRevision.delete(row.task_id);return;}
   if(task.revision===cachedPending)return;
   this.pendingRevision.delete(row.task_id);
  }
  const auth=this.control.view();
  if(auth.state!=='on'||auth.excludedSourceIds.includes(row.source_id))return;
  try{
   task??=this.tasks.get(row.task_id);
   if(!['waiting','blocked'].includes(task.state))return;
   const input=this.tasks.input<AssistantChangeInput>(task.id,task.revision,this.assertCurrent);
   if(input.readiness==='pending'||!input.evidenceIds.length){
    if(this.pendingRevision.size>=10000)this.pendingRevision.clear();
    this.pendingRevision.set(task.id,task.revision);
    return;
   }
   const current=this.snapshot(row.root,row.source_id,row.capture_id,row.material_id,row.previous_revision);
   if(current&&JSON.stringify(current)===JSON.stringify(input))return {task,input};
  }catch{}
 }
 /** The background consumer needs only its next group. Read unclaimed
  * metadata once in retry order (avoiding O(N^2/32) repeated expression sorts
  * when leading rows are skipped), validate each complete input and yield
  * outside any read transaction. Rejected/unready rows stay durable for later
  * polls; submission revalidates the selected IDs under its existing writer
  * transaction. */
 async selectReady(
  limit:number,
  accept:(input:AssistantChangeInput)=>boolean,
  assertActive:()=>void=()=>{},
  acceptRow?:(row:{taskId:string;sourceId:string;sourceKind:string|null;materialId:string|null;captureId:string|null;blocked:boolean;lastAt:number;firstAt:number;contentAt:string;ingestedAt:string;titleHint?:string;modifiedAt?:string;deviceTimeZone?:string})=>boolean,
  options?:AssistantReadySqlFilter,
 ):Promise<ReadyChange[]>{
  if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw Error('Invalid assistant ready group');
  assertActive();
  const clauses:string[]=['w.started_batch IS NULL','w.needs_review=0'];
  const filterParams:(string|number)[]=[];
  if(options?.requireMaterial)clauses.push('w.material_id IS NOT NULL');
  if(options?.excludeSourceKinds?.length){
   clauses.push("COALESCE(json_extract(s.json,'$.kind'),'') NOT IN (SELECT value FROM json_each(?))");
   filterParams.push(JSON.stringify([...new Set(options.excludeSourceKinds)]));
  }
  if(options?.excludeSourceIds?.length){
   clauses.push('w.source_id NOT IN (SELECT value FROM json_each(?))');
   filterParams.push(JSON.stringify([...new Set(options.excludeSourceIds)]));
  }
  if(options?.maxBackfillAgeMs!==undefined&&Number.isFinite(options.maxBackfillAgeMs)&&options.maxBackfillAgeMs>=0){
   // Conservative SQL pushdown (+0.001 day ≈ 86s) skips obvious historical backfills
   // inside SQLite while leaving exact millisecond boundary checks to acceptRow.
   clauses.push(`(${contentTimeSql}='' OR ${ingestedTimeSql}='' OR julianday(${ingestedTimeSql}) IS NULL OR julianday(${contentTimeSql}) IS NULL OR (julianday(${ingestedTimeSql})-julianday(${contentTimeSql}))<=?)`);
   filterParams.push(options.maxBackfillAgeMs/86_400_000+0.001);
  }
  const rows=this.store.db.prepare(`SELECT w.*,t.state='blocked' blocked,${contentTimeSql} content_at,${ingestedTimeSql} ingested_at,json_extract(s.json,'$.kind') source_kind,
   COALESCE(json_extract(c.json,'$.windowTitle'),h.external_id,'') title_hint,
   COALESCE(json_extract(c.json,'$.provenance.modifiedAt'),'') modified_at,
   COALESCE(json_extract(c.json,'$.provenance.metadata.file.deviceTimeZone'),'') device_time_zone
   ${readyFrom} WHERE ${clauses.join(' AND ')}
   ORDER BY ${readyOrder}`)
   .all(...filterParams) as ReadyRow[];
  const selected:ReadyChange[]=[];let skipped=0;
  for(const row of rows){
   assertActive();
   if(acceptRow&&!acceptRow({taskId:row.task_id,sourceId:row.source_id,sourceKind:row.source_kind,materialId:row.material_id,captureId:row.capture_id,blocked:Boolean(row.blocked),lastAt:row.last_at,firstAt:row.first_at,contentAt:row.content_at,ingestedAt:row.ingested_at,titleHint:row.title_hint||undefined,modifiedAt:row.modified_at||undefined,deviceTimeZone:row.device_time_zone||undefined})){
    if(++skipped%32===0){await yieldTurn();assertActive();}
    continue;
   }
   const wasPending=this.pendingRevision.has(row.task_id);
   const ready=this.readyInput(row,this.now());
   if(ready&&accept(ready.input))selected.push(ready);
   if(!ready&&wasPending&&this.pendingRevision.has(row.task_id)){
    if(++skipped%32===0){await yieldTurn();assertActive();}
   }else{
    await yieldTurn();assertActive();
   }
   if(selected.length===limit)return selected;
  }
  return selected;
 }
 /** A due review can already include another current Material as context.
  * Coalesce its exact ready input too, even while its quiet timer is settling;
  * that timer must not create a second review of the same inspected version. */
 covered(refs:readonly string[]):ReadyChange[]{
  const selected=new Map(refs.map(ref=>{const material=this.materials.get(ref);if(!material)throw new StoreError('Assistant material changed',409);return [material.id,ref];}));
  return (this.store.db.prepare('SELECT * FROM assistant_change_work WHERE material_id IN (SELECT value FROM json_each(?)) AND started_batch IS NULL AND needs_review=0').all(JSON.stringify([...selected.keys()])) as WorkRow[])
   .flatMap(row=>{const ready=this.readyInput(row,Number.MAX_SAFE_INTEGER);return ready&&ready.input.material?.ref===selected.get(row.material_id!)?[ready]:[];});
 }
 /** A preparation failure consumes no original receipt. Keep the frozen input
  * retryable, behind untouched work, rather than blocking the whole catalog. */
 defer(taskId:string){
  return this.transaction(()=>{
   const row=this.store.db.prepare('SELECT started_batch FROM assistant_change_work WHERE task_id=?').get(taskId);
   if(!row||row.started_batch)return;
   const task=this.tasks.get(taskId);if(!['waiting','blocked'].includes(task.state))return;
   this.tasks.setState(task.id,task.revision,'blocked');
  });
 }
 /** Submit the actual consumer's request through batch processing. Receipt claim, batch task,
  * execution steps and this work pointer commit or roll back together. */
 submit(taskId:string,request:BatchRequest,batch:BatchProcessing,context:{evidenceIds:readonly string[];taskIds:readonly string[]}={evidenceIds:[],taskIds:[]}){
  return this.transaction(()=>{
   const row=this.store.db.prepare('SELECT * FROM assistant_change_work WHERE task_id=?').get(taskId) as WorkRow|undefined;
   if(!row)throw new StoreError('Assistant change is not ready',409);
   if(row.started_batch){
    const roots=this.store.db.prepare('SELECT root FROM assistant_change_work WHERE started_batch=? ORDER BY root').all(row.started_batch).map(value=>String(value.root));
    const prior=batch.submit(request,{kind:'automatic',purpose:'assistant',roots});
    if(prior.id!==row.started_batch)throw new StoreError('Assistant change was already submitted',409);
    return prior;
   }
   const taskIds=[...new Set([taskId,...context.taskIds])],ready=this.ready([taskId]);
   const coveredIds=new Set([...context.evidenceIds,...request.items.flatMap(item=>item.evidenceIds)]);
   // The first input must be due. Additional inputs are already included in
   // the host's frozen context; validate their current version and full lineage
   // without waiting to analyze that same context again after its quiet timer.
   for(const id of taskIds.slice(1)){
    const row=this.store.db.prepare('SELECT * FROM assistant_change_work WHERE task_id=? AND started_batch IS NULL AND needs_review=0').get(id) as WorkRow|undefined;
    const covered=row&&this.readyInput(row,Number.MAX_SAFE_INTEGER);
    if(covered&&covered.input.evidenceIds.every(id=>coveredIds.has(id)))ready.push(covered);
   }
   const selected=taskIds.map(id=>ready.find(candidate=>candidate.task.id===id));
   if(selected.some(candidate=>!candidate))throw new StoreError('Assistant change is not ready',409);
   this.assertCurrent(context.evidenceIds);
   const allowed=new Set([...selected.flatMap(candidate=>candidate!.input.evidenceIds),...context.evidenceIds]);
   if(request.items.some(item=>!item.evidenceIds.length||item.evidenceIds.some(id=>!allowed.has(id))))throw new StoreError('Assistant batch exceeds its frozen input',409);
   const result=batch.submit(request,{kind:'automatic',purpose:'assistant',roots:selected.map(candidate=>candidate!.input.root)});
   for(const candidate of selected){const {task}=candidate!;
    this.tasks.setState(task.id,task.revision,'running');
    this.store.db.prepare('UPDATE assistant_change_work SET started_batch=? WHERE task_id=?').run(result.id,task.id);
   }
   return result;
  });
 }
 complete(batchId:string,result:{cardIds:string[];commitmentIds:string[]}){
  this.transaction(()=>{
   for(const row of this.store.db.prepare('SELECT task_id FROM assistant_change_work WHERE started_batch=?').all(batchId)){
    const task=this.tasks.get(String(row.task_id));if(task.state!=='running')continue;
    const input=this.tasks.input<AssistantChangeInput>(task.id,task.revision,this.assertCurrent);
    this.tasks.saveResult(task.id,task.revision,result,{version:1,complete:true,ids:input.evidenceIds},this.assertCurrent);
    this.store.db.prepare('UPDATE assistant_change_work SET needs_review=0 WHERE task_id=?').run(task.id);
   }
  });
 }
 /** Settle an unclaimed automatic change item directly with an empty result when
  * host inspection confirms it has no readable content or prior cards to review. */
 settleEmpty(taskId:string,result:{cardIds:string[];commitmentIds:string[]}={cardIds:[],commitmentIds:[]}){
  return this.transaction(()=>{
   const row=this.store.db.prepare('SELECT started_batch FROM assistant_change_work WHERE task_id=?').get(taskId);
   if(!row||row.started_batch)return false;
   const task=this.tasks.get(taskId);
   if(!['waiting','blocked'].includes(task.state))return false;
   const input=this.tasks.input<AssistantChangeInput>(task.id,task.revision,this.assertCurrent);
   this.tasks.saveResult(task.id,task.revision,result,{version:1,complete:true,ids:input.evidenceIds},this.assertCurrent);
   this.store.db.prepare('UPDATE assistant_change_work SET needs_review=0 WHERE task_id=?').run(task.id);
   return true;
  });
 }
 /** Explicit owner retry resumes the already claimed work. It creates no new
  * receipt, trigger or batch, and rechecks the frozen input before projection. */
 resume(batchId:string){
  this.transaction(()=>{
   for(const row of this.store.db.prepare('SELECT task_id FROM assistant_change_work WHERE started_batch=?').all(batchId)){
    const task=this.tasks.get(String(row.task_id));
    if(task.state!=='blocked'&&task.state!=='running')throw new StoreError('Assistant change is not retryable',409);
    this.tasks.input<AssistantChangeInput>(task.id,task.revision,this.assertCurrent);
    if(task.state==='blocked')this.tasks.setState(task.id,task.revision,'running');
   }
  });
 }
 settle(batchId:string,state:'blocked'|'cancelled'|'stale'){
  this.transaction(()=>{
   for(const row of this.store.db.prepare('SELECT task_id FROM assistant_change_work WHERE started_batch=?').all(batchId)){
    const task=this.tasks.get(String(row.task_id));
    if(task.state==='running'||task.state==='blocked'&&state!=='blocked')this.tasks.setState(task.id,task.revision,state);
   }
  });
 }
 /** When a coalesced multi-item batch fails processing, release its work items
  * back to unclaimed deferred state so they can be retried individually without
  * one failing item permanently blocking sibling items. Single-item batches
  * remain claimed and blocked for explicit owner retry. */
 releaseForSplit(batchId:string,onRelease?:()=>void):string[]{
  const workId='batch:'+batchId;
  if(this.control.isAutomaticWorkActive(workId))return [];
  const released=this.transaction(()=>{
   const rows=this.store.db.prepare('SELECT task_id FROM assistant_change_work WHERE started_batch=?').all(batchId) as {task_id:string}[];
   if(rows.length<=1)return [];
   const ids:string[]=[];
   for(const row of rows){
    const task=this.tasks.get(row.task_id);
    if(task.state!=='running'&&task.state!=='blocked')continue;
    if(task.state==='running')this.tasks.setState(task.id,task.revision,'blocked');
    this.store.db.prepare('UPDATE assistant_change_work SET started_batch=NULL WHERE task_id=? AND started_batch=?').run(task.id,batchId);
    ids.push(task.id);
   }
   if(ids.length)onRelease?.();
   return ids;
  });
  // Release in-memory automatic root claims only after the SQLite transaction commits.
  if(released.length)this.control.releaseAutomaticClaim(workId);
  return released;
 }
 /** Explicit owner recovery for a blocked claimed batch (single-item or multi-item).
  * Detaches every member atomically while superseding the old batch, requeuing
  * only eligible members into waiting state and keeping ineligible siblings blocked. */
 releaseBlockedBatch(batchId:string,onRelease?:()=>void,eligibleTaskIds?:ReadonlySet<string>):string[]{
  const workId='batch:'+batchId;
  if(this.control.isAutomaticWorkActive(workId))return [];
  let changed=false;
  const released=this.transaction(()=>{
   const rows=this.store.db.prepare('SELECT * FROM assistant_change_work WHERE started_batch=?').all(batchId) as WorkRow[];
   if(!rows.length)return [];
   const ids:string[]=[];
   for(const row of rows){
    const task=this.tasks.get(row.task_id);
    if(task.state!=='blocked'&&task.state!=='running')continue;
    changed=true;
    this.store.db.prepare('UPDATE assistant_change_work SET started_batch=NULL WHERE task_id=? AND started_batch=?').run(task.id,batchId);
    if(eligibleTaskIds&&!eligibleTaskIds.has(task.id)){
     if(task.state==='running')this.tasks.setState(task.id,task.revision,'blocked');
     continue;
    }
    if(this.requeueTask(row,task))ids.push(task.id);
   }
   if(changed)onRelease?.();
   return ids;
  });
  if(changed)this.control.releaseAutomaticClaim(workId);
  return released;
 }
 /** Explicit owner recovery for unclaimed deferred blocked work items. */
 requeueBlockedWork(taskIds:readonly string[]):string[]{
  if(!taskIds.length)return [];
  return this.transaction(()=>{
   const ids:string[]=[];
   for(const taskId of taskIds){
    const row=this.store.db.prepare('SELECT * FROM assistant_change_work WHERE task_id=? AND started_batch IS NULL').get(taskId) as WorkRow|undefined;
    if(!row)continue;
    const task=this.tasks.get(row.task_id);
    if(task.state!=='blocked')continue;
    if(this.requeueTask(row,task))ids.push(task.id);
   }
   return ids;
  });
 }
 private requeueTask(row:WorkRow,task:TaskRecord):boolean{
  const input=this.snapshot(row.root,row.source_id,row.capture_id,row.material_id,row.previous_revision);
  if(!input){
   this.tasks.setState(task.id,task.revision,'stale');
   return false;
  }
  try{
   const waiting=this.tasks.setState(task.id,task.revision,'waiting');
   this.tasks.replaceWaitingInput(waiting.id,waiting.revision,input,{version:1,complete:true,ids:input.evidenceIds},this.assertCurrent);
   this.pendingRevision.delete(task.id);
   return true;
  }catch(error){
   if(error instanceof StoreError&&(error.statusCode===404||error.statusCode===409)){
    const current=this.tasks.get(task.id);
    if(!['stale','cancelled','succeeded','skipped'].includes(current.state))this.tasks.setState(current.id,current.revision,'stale');
    return false;
   }
   throw error;
  }
 }
}
