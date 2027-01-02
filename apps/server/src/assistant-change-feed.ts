import {asyncMap,asyncFlatMap} from './async-collections.js';
import {bumpProjectionRevision,FOLLOWUP_REVISION} from './projection-revisions.js';
import {isDeepStrictEqual} from 'node:util';
import {allocateSequence} from './pg-database.js';
import {lockEvidence} from './pg-evidence.js';
import {readyFrom,readyOrder,readyCandidates,parseWork,type WorkRow,type AssistantReadySqlFilter} from './assistant-discovery.js';
export type {AssistantReadySqlFilter} from './assistant-discovery.js';
import type {SourceDocument} from '@mote/shared';
import {yieldTurn} from './event-loop-yield.js';
import {sourceModelIdentity} from './model-authorization-host.js';
import {materialId,type MaterialRecord,type MaterialStore} from './materials.js';
import {BackgroundModelAuthorization} from './background-model-authorization.js';
import {BatchProcessing,type BatchRequest} from './batch-processing.js';
import {TaskRecords,type AssertTaskCurrent,type TaskRecord} from './task-records.js';
import {retireTaskRecordsByIds} from './task-evidence.js';
import {assistantChangeWorkId,sourceCaptureCurrentSql,sourceHeadId} from './unified-storage.js';
import {sha256,StoreError,type EvidenceStore as Store} from './evidence-store.js';

type ChangeRow={seq:number;kind:'original'|'material'|'feedback';identity:string;source_id:string|null;object_id:string|null;previous_revision:string|null;at:number};
const saveWork=async(db:Store['db'],row:WorkRow)=>{
 const nowIso=new Date().toISOString();
 await db.run(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
  VALUES($1,$2,'assistant_change_work',$3,$4,$5,$6,$7,$8)
  ON CONFLICT(id) DO UPDATE SET item_id=excluded.item_id,revision=excluded.revision,content_text=excluded.content_text,metadata_json=excluded.metadata_json,current=excluded.current,updated_at=excluded.updated_at`,[assistantChangeWorkId(row.key),row.task_id,row.started_batch??'',row.source_id,JSON.stringify(row),!row.needs_review,nowIso,nowIso]);
 await bumpProjectionRevision(db,FOLLOWUP_REVISION);
};
type ReadyChange={task:TaskRecord;input:AssistantChangeInput;backfill?:boolean};
type Candidate={taskId:string;sourceId:string;sourceKind:string|null;materialId:string|null;captureId:string|null;blocked:boolean;lastAt:number;firstAt:number;contentAt:string;ingestedAt:string;titleHint?:string;modifiedAt?:string;deviceTimeZone?:string};
type MaterialState=Pick<MaterialRecord,'ref'|'coverage'>&{artifacts:Pick<NonNullable<MaterialRecord['artifacts']>[number],'key'|'state'|'reason'>[]};
export type AssistantChangeInput={root:string;sourceId:string;captureId?:string;observedAt?:string;sourceRevision?:string;document?:SourceDocument;
  material?:MaterialState;readiness:'pending'|'ready'|'partial';evidenceIds:string[]};

const DEFERRED_SETTINGS_KEY='assistant-change-deferred';
const REPAIR_KEY='assistant-material-repair-v1';
const REPAIR_PAGE=8;

// A reference-only connection still admits references. Keep the receipt of
// a current original until its content grant returns, without reading its body.
const pausedReceiptSql=`(NOT s.enabled OR s.excluded OR (s.config_json->>'retention'='reference' AND
 (j.identity LIKE 'source:%' OR EXISTS(SELECT FROM items i WHERE i.id=substring(j.identity FROM 9)
  AND i.source_id=s.id AND i.deleted_at IS NULL AND NOT i.privacy_excluded AND i.canonical_item_id IS NULL
  AND i.payload_json#>>'{provenance,layer}' IS DISTINCT FROM 'reference' AND ${sourceCaptureCurrentSql('i.id')}))))`;

async function readDeferred(db:Store['db']):Promise<Map<number,number>>{
 const raw=(await db.get('SELECT value FROM runtime_state WHERE key=$1',[DEFERRED_SETTINGS_KEY]))?.value;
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

async function writeDeferred(db:Store['db'],deferred:ReadonlyMap<number,number>){
 if(!deferred.size)await db.run('DELETE FROM runtime_state WHERE key=$1',[DEFERRED_SETTINGS_KEY]);
 else await db.run('INSERT INTO runtime_state(key,value,updated_at) VALUES($1,$2,$3) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at',[DEFERRED_SETTINGS_KEY,JSON.stringify([...deferred.entries()]),new Date().toISOString()]);
}

/** Durable input catalog. It contains no source body and cannot itself
 * authorize or send a model request. Task records own private frozen inputs;
 * the existing batch adapter remains the model execution path. */
export class AssistantChangeFeed {
 private readonly tasks:TaskRecords;
 // Cache task revisions whose frozen input is still pending so repeated polls
 // avoid decrypting and snapshotting unchanged waiting rows until revision moves.
 private readonly pendingRevision=new Map<string,number>();
 private repairComplete=false;
 constructor(private readonly store:Store,private readonly materials:MaterialStore,private readonly control:BackgroundModelAuthorization,
  private readonly assertCurrent:AssertTaskCurrent,private readonly now=Date.now,private readonly settleMs=15000,private readonly maximumWaitMs=60000){
  if(!Number.isSafeInteger(settleMs)||settleMs<0||!Number.isSafeInteger(maximumWaitMs)||maximumWaitMs<settleMs)throw Error('Invalid assistant change settling interval');
  this.tasks=new TaskRecords(store);
  }
 async initialize(){
  const {db}=this.store,control=this.control;
  // Existing data is coverage, not evidence of a newly arrived original.
  await db.run(`INSERT INTO assistant_change_state
   SELECT 1,0,(SELECT count(*) FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL),count(*),
    count(*) FILTER (WHERE (r.metadata_json#>>'{manifest,coverage,state}')='complete'),
    count(*) FILTER (WHERE (r.metadata_json#>>'{manifest,coverage,state}')='partial'),
    count(*) FILTER (WHERE (r.metadata_json#>>'{manifest,coverage,state}')='pending'),$1
   FROM material_state h JOIN material_state r ON r.id='mr:'||h.item_id||'@'||h.revision AND r.kind='material_revision' WHERE h.kind='material_head' AND h.current ON CONFLICT(id) DO NOTHING`,[new Date(this.now()).toISOString()]);
  // Freeze a finite range of existing heads once. New intake has its own
  // journal and must never reset this checkpoint, including on restart.
  await db.run(`INSERT INTO runtime_state(key,value)
   SELECT $1,COALESCE((SELECT json_build_object('after','mh:','through',id)::text
     FROM material_state WHERE kind='material_head' AND id>'mh:' AND id<'mi:' ORDER BY id DESC LIMIT 1),'done')
   WHERE NOT EXISTS(SELECT FROM runtime_state WHERE key=$1) ON CONFLICT DO NOTHING`,[REPAIR_KEY]);
  control.onReceive('assistant-change-feed',async(identity,disclosure,eligible)=>{
   const isSource=identity.startsWith('source:');
   const checkpoint=isSource?(()=>{try{const parsed=JSON.parse(identity.slice(7));return Array.isArray(parsed)?String(parsed[1]??''):undefined;}catch{return undefined;}})():undefined;
   if(eligible&&(identity.startsWith('capture:')||isSource)){
    const objectId=isSource&&checkpoint?(await db.get("SELECT external_id AS group_hash FROM items WHERE external_id LIKE 'coding-session:%' AND source_id=$1 AND revision=$2 LIMIT 1",[disclosure.sourceId,checkpoint]))?.group_hash??null:null;
    const previousRevision=isSource&&checkpoint?(await db.get("SELECT h.revision FROM material_state h JOIN items g ON g.external_id LIKE 'coding-session:%' AND g.source_id=h.content_text AND (g.metadata_json#>>'{codingSession,group}')=(h.metadata_json#>>'{external_id}') WHERE h.kind='material_head' AND g.source_id=$1 AND g.revision=$2 LIMIT 1",[disclosure.sourceId,checkpoint]))?.revision??null:null;
    // Receive runs inside the original member's transaction. The change and
    // its sequence must roll back with that member, including in a sync batch.
    const seq=await allocateSequence(db,'assistant_change_log');
    await db.run(`INSERT INTO assistant_change_log(seq,kind,identity,source_id,object_id,previous_revision,at)
     SELECT $1,'original',$2,$3,$4,$5,clock_timestamp()
     WHERE NOT EXISTS (SELECT 1 FROM assistant_change_log WHERE kind='original' AND identity=$2)`,
     [seq,identity,disclosure.sourceId,objectId,previousRevision]);
   }
   if(isSource&&checkpoint){
    const materialIds=(await db.all("SELECT h.item_id AS id FROM material_state h JOIN items g ON g.external_id LIKE 'coding-session:%' AND g.source_id=h.content_text AND (g.metadata_json#>>'{codingSession,group}')=(h.metadata_json#>>'{external_id}') WHERE h.kind='material_head' AND g.source_id=$1 AND g.revision=$2",[disclosure.sourceId,checkpoint])).map(r=>String(r.id));
    if(materialIds.length){
     const idsJson=JSON.stringify(materialIds);
     const taskRows=await db.all("SELECT item_id AS task_id,NULLIF(revision,'') AS started_batch FROM pipeline_work_queue WHERE kind='assistant_change_work' AND (metadata_json#>>'{root}')!=$1 AND (metadata_json#>>'{material_id}') IN (SELECT jsonb_array_elements_text($2::jsonb))",[identity,idsJson]) as {task_id:string;started_batch:string|null}[];
     const retire=new Set<string>();
     for(const item of taskRows){
      retire.add(item.task_id);
      if(item.started_batch){
       retire.add(item.started_batch);
       // A tool-only append can replace the checkpoint without changing
       // evidence anchors. Retire its unfinished review with the batch so
       // the consumer can release surviving claims under the stop fence.
       const review=await db.get<{id:string}>(`SELECT f.id FROM task_records b
        JOIN task_records f ON f.operation_id=b.operation_id AND f.kind='assistant.followup'
        WHERE b.id=$1 AND b.state<>'cancelled' AND f.state IN ('waiting','running')
         AND f.input_json->>'batchId'=$1 AND f.input_json#>>'{admission,kind}'='automatic' FOR UPDATE OF f`,[item.started_batch]);
       if(review)retire.add(review.id);
       for(const step of await db.all("SELECT (input#>>'{itemId}') AS id FROM jobs WHERE kind='batch.item' AND (input#>>'{batchId}')=$1",[item.started_batch]))if(step.id)retire.add(String(step.id));
      }
     }
     if(retire.size)await retireTaskRecordsByIds(db,[...retire]);
    }
   }
  });
 }
 private async transaction<T>(fn:()=>Promise<T>):Promise<T>{
  return await this.store.db.transaction(async tx=>{
   await lockEvidence(tx,['assistant:change-feed']);
   return await fn();
  });
 }
 private async snapshot(root:string,sourceId:string,captureId:string|null,materialIdValue:string|null,previousRevision:string|null):Promise<AssistantChangeInput|undefined>{
  if(!captureId){const checkpoint=JSON.parse(root.slice('source:'.length)) as [string,string];
   if(!await this.store.db.get("SELECT 1 FROM items WHERE external_id LIKE 'coding-session:%' AND source_id=$1 AND revision=$2",[sourceId,checkpoint[1]]))return;}
  const capture=captureId?(await this.store.evidence([captureId]))[0]:undefined;
  if(captureId&&(!capture||!await this.store.isCurrentEvidence(captureId)||capture.provenance?.deleted||capture.provenance?.layer==='derived'))return;
  let material=materialIdValue?await this.materials.get(materialIdValue):undefined;
  if(material&&captureId&&!await this.store.db.get("SELECT 1 FROM evidence_links WHERE owner_type='material_rev' AND owner_id=$1||'@'||$2 AND target_type='capture' AND target_id=$3",[material.id,material.revision,'capture:'+captureId]))material=undefined;
  if(material&&!captureId){
   const checkpoint=JSON.parse(root.slice('source:'.length)) as [string,string];
   const base=await this.materials.codingBase(material.id);
   if(!base||base.archiveCheckpoint!==checkpoint[1])material=undefined;
  }
  const artifacts=(material?.artifacts??[]).map(({key,state,reason})=>({key,state,...(reason?{reason}:{})}));
  const extracted=artifacts.find(item=>item.key==='extracted-text');
  // Deterministically decoded documents already have a body. If an extraction
  // stage exists it remains authoritative, even when a preview is available.
  const fileReady=extracted?extracted.state==='ready':artifacts.some(item=>item.key==='source-body'&&item.state==='ready');
  const waiting=Boolean(capture?.source==='file'&&capture.provenance?.layer!=='reference'&&(!material||!fileReady||material.coverage.state==='pending')||!capture&&(!material||material.coverage.state==='pending'||material.revision===previousRevision));
  const partial=Boolean(material&&(material.coverage.state==='partial'||extracted?.state==='failed'||extracted?.state==='unavailable'));
  const ids=captureId?[captureId]:material?await this.materials.evidenceIds(material.ref):[];
  return {root,sourceId,...(captureId?{captureId}:{}),...(capture?{observedAt:capture.capturedAt}:{}),
   ...(capture?.provenance?.revision?{sourceRevision:capture.provenance.revision}:{}),...(capture?.provenance?.document?{document:capture.provenance.document}:{}),
   ...(material?{material:{ref:material.ref,coverage:material.coverage,artifacts}}:{}),readiness:waiting?'pending':partial?'partial':'ready',evidenceIds:ids};
 }
 private async saveOriginal(row:ChangeRow,repairMaterialId?:string){
  const root=row.identity,sourceId=row.source_id!;let captureId:string|null=null,materialIdValue:string|null=null,key:string;
  const checkPaused=async()=>{
   if(await this.store.db.get(`SELECT FROM assistant_change_log j JOIN sources s ON s.id=j.source_id
    WHERE j.seq=$1 AND ${pausedReceiptSql}`,[row.seq]))
    throw new StoreError('Assistant source is paused',409);
  };
  if(root.startsWith('capture:')){
   captureId=root.slice(8);const capture=(await this.store.evidenceMetadata([captureId]))[0];
   if(!capture||!await this.store.isCurrentEvidence(captureId)){await checkPaused();return;}
   if(capture.provenance?.deleted||capture.provenance?.layer==='derived')return;
   if(capture.provenance&&!capture.provenance.document?.coding){
    key=sha256(JSON.stringify(['source',capture.provenance.sourceId,capture.provenance.externalId]));
    materialIdValue=materialId(capture.provenance.sourceId,capture.provenance.externalId);
   }else key=sha256(JSON.stringify(['capture',captureId]));
  }else{
   if(!row.object_id)return;
   const group=await this.store.db.get("SELECT (metadata_json#>>'{codingSession,group}') AS group_key,revision AS checkpoint FROM items WHERE source_id=$1 AND external_id=$2 AND external_id LIKE 'coding-session:%'",[sourceId,row.object_id]);
   if(!group||sourceModelIdentity(sourceId,String(group.checkpoint))!==root)return;
   await checkPaused();
   key=sha256(JSON.stringify(['archive',sourceId,row.object_id]));materialIdValue=materialId(sourceId,String(group.group_key));
  }
  const prevRow=await this.store.db.get("SELECT metadata_json FROM pipeline_work_queue WHERE id=$1 AND kind='assistant_change_work'",[assistantChangeWorkId(key)]);
  const previous=prevRow?parseWork(prevRow.metadata_json):undefined;
  const requestId='assistant-change:'+row.seq;
  if(repairMaterialId){
   if(materialIdValue&&materialIdValue!==repairMaterialId)return;
   materialIdValue=repairMaterialId;
   if(previous?.root===root){
    if(previous.started_batch||previous.needs_review)return;
    const task=await this.tasks.get(previous.task_id);
    if(task.state!=='waiting')return;
    const prior=await this.tasks.input<AssistantChangeInput>(task.id,task.revision,this.assertCurrent);
    const input=await this.snapshot(root,sourceId,captureId,materialIdValue,row.previous_revision);
    if(!input?.material||isDeepStrictEqual(prior,input))return;
    await this.tasks.replaceWaitingInput(task.id,task.revision,input,{version:1,complete:true,ids:input.evidenceIds},this.assertCurrent);
    await saveWork(this.store.db,{...previous,material_id:materialIdValue});
    return;
   }
   // The operation spans revisions. Only a decision on this exact receipt
   // survives detachment, including earlier capture-based repair requests.
   if(await this.store.db.get(`SELECT 1 FROM task_records WHERE kind='assistant.change' AND operation_id=$1
    AND (request_id IN ($2,$3) OR input_json->>'root'=$4) LIMIT 1`,
    ['assistant-change:'+key,requestId,captureId?REPAIR_KEY+':'+captureId:null,root]))return;
  }else if(previous?.root===root)return;
  const input=await this.snapshot(root,sourceId,captureId,materialIdValue,row.previous_revision);if(!input)return;
  if(repairMaterialId&&!input.material)return;
  if(previous&&!previous.started_batch){const old=await this.tasks.get(previous.task_id);if(!['stale','cancelled','succeeded','skipped'].includes(old.state))await this.tasks.setState(old.id,old.revision,'stale');}
  const task=await this.tasks.create({operationId:'assistant-change:'+key,kind:'assistant.change',requestId,input,
   evidenceDependencies:{version:1,complete:true,ids:input.evidenceIds}},this.assertCurrent);
  const at=this.now(),first=previous&&!previous.started_batch?previous.first_at:at;
  await saveWork(this.store.db,{key,root,source_id:sourceId,capture_id:captureId,material_id:materialIdValue,previous_revision:row.previous_revision,task_id:task.id,first_at:first,last_at:at,started_batch:null,needs_review:0});
 }
 private async refreshMaterial(row:ChangeRow){
  const material=await this.materials.get(row.identity);if(!material)return;
  // Direct capture-derived materials are linked by their existing member, never
  // by text, hash similarity or the model's opinion.
  const captures=(await this.store.db.all("SELECT target_id AS ref FROM evidence_links WHERE owner_type='material_rev' AND owner_id=$1||'@'||$2 AND target_type='capture'",[material.id,material.revision])).map(value=>String(value.ref).replace(/^capture:/,''));
  const work=(await this.store.db.all(`SELECT metadata_json FROM pipeline_work_queue WHERE kind='assistant_change_work' AND ((metadata_json#>>'{material_id}')=$1 OR ((metadata_json#>>'{material_id}') IS NULL AND (metadata_json#>>'{capture_id}') IN (SELECT jsonb_array_elements_text($2::jsonb))))`,[material.id,JSON.stringify(captures)])).map(r=>parseWork(r.metadata_json));
  for(const item of work){
   if(item.started_batch)continue;
   const input=await this.snapshot(item.root,item.source_id,item.capture_id,material.id,item.previous_revision);if(!input)continue;
   const old=await this.tasks.get(item.task_id);let prior:AssistantChangeInput|undefined;
   try{prior=await this.tasks.input<AssistantChangeInput>(old.id,old.revision,this.assertCurrent);}catch{}
   if(prior&&isDeepStrictEqual(prior,input))continue;
   if(old.state==='stale'){
    // The extractor can invalidate the previous projection while the same
    // original remains current. Keep its unclaimed root and replace only the
    // invalidated task input; no receipt or model authorization is minted.
    const task=await this.tasks.create({operationId:'assistant-change:'+item.key,kind:'assistant.change',requestId:'assistant-change-refresh:'+row.seq+':'+item.key,input,
     evidenceDependencies:{version:1,complete:true,ids:input.evidenceIds}},this.assertCurrent);
    await saveWork(this.store.db,{...item,material_id:material.id,task_id:task.id});
   }else if(old.state==='waiting'||old.state==='blocked'){
    const task=old.state==='blocked'?await this.tasks.setState(old.id,old.revision,'waiting'):old;
    await this.tasks.replaceWaitingInput(task.id,task.revision,input,{version:1,complete:true,ids:input.evidenceIds},this.assertCurrent);
    await saveWork(this.store.db,{...item,material_id:material.id});
   }
  }
 }
 /** Reconcile only a material's own current original. A projection, attachment
  * or shared member cannot manufacture a new trigger. Like live intake this
  * stores private work only. readyInput and submit still check live grants. */
 private async repairPage(limit:number){
  await this.transaction(async()=>{
   const db=this.store.db;
   const state=await db.get<{value:string}>('SELECT value FROM runtime_state WHERE key=$1',[REPAIR_KEY]);
   if(!state||state.value==='done')return;
   // Keep one deferred cursor per paused source, never a list of its captures.
   const page=JSON.parse(state.value) as {after:string;through:string;source?:string;paused?:string[];member?:{head:string;seq:number}};
   const paused=new Set(page.paused);
   if(page.after===page.through){
    const resumed=await db.get<{id:string}>(`SELECT id FROM sources WHERE id=ANY($1::text[]) AND enabled AND NOT excluded
     AND config_json->>'retention' IS DISTINCT FROM 'reference' ORDER BY id LIMIT 1`,[[...paused]]);
    if(!resumed)return;
    paused.delete(resumed.id);page.source=resumed.id;page.after='mh:';
   }
   const heads=await db.all<{id:string;item_id:string;revision:string;source:string;external:string;checkpoint:string|null}>(`
    SELECT id,item_id,revision,content_text AS source,metadata_json->>'external_id' AS external,
     (SELECT cs.metadata_json->>'archive_checkpoint' FROM material_state cs
      WHERE cs.id='mat_cs:'||h.item_id||':'||h.revision AND cs.kind='material_coding_snapshot') AS checkpoint
    FROM material_state h WHERE kind='material_head' AND current AND id>$1 AND id<=$2
     AND ($4::text IS NULL OR content_text=$4)
     AND (metadata_json->>'sequence')::bigint>=COALESCE((metadata_json->>'min_visible_sequence')::bigint,1)
    ORDER BY id LIMIT $3`,[page.after,page.through,limit,page.source??null]);
   let remaining=limit;
   for(const head of heads){
    // A portable restore may have perfect material membership but deliberately
    // has no receipt. Require a consumed original from the actual source.
    type Receipt=ChangeRow&{paused:boolean};
    const originals=head.checkpoint?await db.all<Receipt>(`
     SELECT j.*, ${pausedReceiptSql} AS paused FROM assistant_change_log j
     JOIN sources s ON s.id=j.source_id
     WHERE j.kind='original' AND j.identity=$1 AND j.source_id=$2 AND j.object_id IS NOT NULL
       AND j.seq<=(SELECT cursor FROM assistant_change_state WHERE id=1)
       AND j.previous_revision IS DISTINCT FROM $3 LIMIT 1`,
     [sourceModelIdentity(head.source,head.checkpoint),head.source,head.revision]):await db.all<Receipt>(`
     SELECT j.*, ${pausedReceiptSql} AS paused
     FROM evidence_links l JOIN items c ON c.id=substring(l.target_id FROM 9) AND l.target_id='capture:'||c.id
     JOIN assistant_change_log j ON j.kind='original' AND j.identity=l.target_id
       AND j.source_id=COALESCE(c.source_id,'device:'||c.device_id)
       AND j.seq>$6 AND j.seq<=(SELECT cursor FROM assistant_change_state WHERE id=1)
     LEFT JOIN sources s ON s.id=c.source_id
     WHERE l.owner_type='material_rev' AND l.owner_id=$4 AND l.target_type='capture'
      AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL AND NOT c.privacy_excluded AND c.canonical_item_id IS NULL
      AND ((c.source_id=$3 AND c.external_id=$2 AND c.payload_json#>>'{provenance,layer}' IN ('original','snapshot')
        AND c.id=(SELECT content_text FROM connector_sync_state WHERE id=$1 AND kind='source_head' AND current)
        AND c.payload_json#>'{provenance,document,coding}' IS NULL)
       OR (c.source_id IS NULL AND EXISTS(SELECT FROM pipeline_work_queue m
        WHERE m.kind='mo_input' AND m.current AND m.item_id=c.id AND m.metadata_json->>'material_id'=$5
         AND m.revision IN ('mote.authored-record','mote.capture-event','mote.state-series','mote.media-intervals'))))
     ORDER BY j.seq LIMIT $7`,
     [sourceHeadId(head.source,head.external),head.external,head.source,head.item_id+'@'+head.revision,head.item_id,
      page.member?.head===head.id?page.member.seq:0,remaining+1]);
    for(const original of originals.slice(0,remaining)){
     if(original.paused){paused.add(original.source_id!);continue;}
     try{
      await db.transaction(()=>this.saveOriginal(original,head.item_id));
     }catch(error){
      // An inaccessible or withdrawn member must not block unrelated sources.
      if(!(error instanceof StoreError&&[404,409].includes(error.statusCode)))throw error;
     }
    }
    // A media interval can have many independently received members.
    if(originals.length>remaining){page.member={head:head.id,seq:originals[remaining-1]!.seq};break;}
    delete page.member;
    page.after=head.id;
    remaining-=Math.max(1,originals.length);
    if(!remaining)break;
   }
   if(!heads.length||heads.length<limit&&page.after===heads.at(-1)!.id)page.after=page.through;
   const value=page.after===page.through&&!paused.size?'done':JSON.stringify({...page,paused:[...paused]});
   await db.run('UPDATE runtime_state SET value=$2,updated_at=now() WHERE key=$1',[REPAIR_KEY,value]);
  });
 }
 /** Process each event in its own transaction. Cursor and task input move
  * together, so a failed item cannot acknowledge a half-created task. Full
  * storage leaves the event pending for a later poll, including at startup. */
 async tick(limit=100){
  if(!Number.isSafeInteger(limit)||limit<1||limit>1000)throw Error('Invalid assistant change page');
  const process=async(row:ChangeRow)=>{
   if(row.kind==='original')await this.saveOriginal(row);else if(row.kind==='material')await this.refreshMaterial(row);
  };
  // An unavailable input is not allowed to stall unrelated sources. Its
  // original log row stays durable and is retried on later existing polls,
  // including across restarts via the durable deferred list in settings.
  const pending=[...(await readDeferred(this.store.db))].sort((a,b)=>a[1]-b[1]||a[0]-b[0]);
  // Paused receipts keep their journal positions without taking retry slots
  // or opening writer transactions until the source is available again.
  const deferred=pending.length?await this.store.db.all<{seq:number}>(`SELECT d.seq
   FROM unnest($1::bigint[]) WITH ORDINALITY d(seq,ord)
   WHERE NOT EXISTS(SELECT FROM assistant_change_log j JOIN sources s ON s.id=j.source_id
    WHERE j.seq=d.seq AND j.kind='original' AND ${pausedReceiptSql})
   ORDER BY d.ord LIMIT $2`,[pending.map(([seq])=>seq),limit]):[];
  for(const {seq} of deferred)try{
   await this.transaction(async()=>{
    const live=await readDeferred(this.store.db);
    if(!live.has(seq))return;
    const row=await this.store.db.get('SELECT * FROM assistant_change_log WHERE seq=$1',[seq]) as ChangeRow|undefined;
    if(row)await process(row);
    live.delete(seq);
    await writeDeferred(this.store.db,live);
   });
  }catch(error){
   if(error instanceof StoreError&&error.statusCode===507)return 0;
   if(!(error instanceof StoreError&&error.statusCode===409))throw error;
   try{
    await this.transaction(async()=>{
     const live=await readDeferred(this.store.db);
     const current=live.get(seq);
     if(current===undefined)return;
     live.set(seq,current+1);
     await writeDeferred(this.store.db,live);
    });
   }catch(writeError){
    if(writeError instanceof StoreError&&writeError.statusCode===507)return 0;
    throw writeError;
   }
  }
  const nextChange=async ()=>await this.store.db.get<ChangeRow>('SELECT * FROM assistant_change_log WHERE seq>(SELECT cursor FROM assistant_change_state WHERE id=1) ORDER BY seq LIMIT 1');
  if(!this.repairComplete)this.repairComplete=!await this.store.db.get("SELECT 1 FROM runtime_state WHERE key=$1 AND value<>'done'",[REPAIR_KEY]);
  const live=await nextChange();
  if(!live&&this.repairComplete)return 0;
  // Reserve a small share for recovery under continuous intake. A single
  // available slot always belongs to the live journal first.
  const liveLimit=this.repairComplete||limit===1?limit:limit-Math.min(REPAIR_PAGE,Math.ceil(limit/10));
  let count=0;
  for(;live&&count<liveLimit;count++){
   let row:ChangeRow|undefined;
   try{const processed=await this.transaction(async()=>{
    // Select only after writer admission: waiting on another process must not
    // replay its old event or move the shared cursor backwards.
    row=await nextChange() as ChangeRow|undefined;
    if(!row)return false;
    await process(row);await this.store.db.run('UPDATE assistant_change_state SET cursor=$1 WHERE id=1',[row.seq]);return true;
   });if(!processed)break;}
   catch(error){
    if(error instanceof StoreError&&error.statusCode===507)return count;
    if(!(error instanceof StoreError&&error.statusCode===409))throw error;
    const seq=row!.seq;
    try{await this.transaction(async()=>{
     if(!await this.store.db.get('SELECT 1 FROM assistant_change_log WHERE seq=$1 AND seq>(SELECT cursor FROM assistant_change_state WHERE id=1)',[seq]))return;
     await this.store.db.run('UPDATE assistant_change_state SET cursor=$1 WHERE id=1',[seq]);
     const live=await readDeferred(this.store.db);
     if(!live.has(seq)){live.set(seq,0);await writeDeferred(this.store.db,live);}
    });}
    catch(error){if(error instanceof StoreError&&error.statusCode===507)return count;throw error;}
   }
  }
  if(!this.repairComplete&&count<limit)try{await this.repairPage(Math.min(REPAIR_PAGE,limit-count));}
  catch(error){if(!(error instanceof StoreError&&error.statusCode===507))throw error;}
  return count;
 }
 async coverage(){return (await this.store.db.get('SELECT cursor,initial_captures,initial_materials,initial_complete,initial_partial,initial_pending,to_char(initial_at AT TIME ZONE \'UTC\',\'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"\') AS initial_at FROM assistant_change_state WHERE id=1'))!;}
 /** No handler means no model request. A later consumer can use this list after it has
  * built its actual scoped request; unready roots remain here across restart. */
 async ready(taskIds?:readonly string[]):Promise<ReadyChange[]>{
  const at=this.now(),result:ReadyChange[]=[];
  const work=await this.store.db.all(`SELECT w.metadata_json ${readyFrom}
   WHERE w.kind='assistant_change_work' AND w.revision='' AND w.current
    AND ($1::text[] IS NULL OR w.item_id=ANY($1)) ORDER BY ${readyOrder}`,[taskIds??null]);
  for(const row of work){const ready=await this.readyInput(parseWork(row.metadata_json),at);if(ready)result.push(ready);}
  return result;
 }
 private async readyInput(row:WorkRow,at:number,accept?:(input:AssistantChangeInput)=>boolean|Promise<boolean>):Promise<ReadyChange|undefined>{
  if(at<Math.min(row.last_at+this.settleMs,row.first_at+this.maximumWaitMs))return;
  const cachedPending=this.pendingRevision.get(row.task_id);
  let task:TaskRecord|undefined;
  if(cachedPending!==undefined){
   try{task=await this.tasks.get(row.task_id);}catch{this.pendingRevision.delete(row.task_id);return;}
   if(task.revision===cachedPending)return;
   this.pendingRevision.delete(row.task_id);
  }
  const auth=await this.control.view();
  if(auth.state!=='on'||auth.excludedSourceIds.includes(row.source_id))return;
  let input:AssistantChangeInput;
  try{
   task??=await this.tasks.get(row.task_id);
   if(!['waiting','blocked'].includes(task.state))return;
   input=await this.tasks.input<AssistantChangeInput>(task.id,task.revision,this.assertCurrent);
   if(input.readiness==='pending'||!input.evidenceIds.length){
    if(this.pendingRevision.size>=10000)this.pendingRevision.clear();
    this.pendingRevision.set(task.id,task.revision);
    return;
   }
  }catch{return;}
  // A policy rejection on the permission-checked frozen input needs no
  // Material hydration. Positive decisions still require an exact live match.
  if(accept&&!await accept(input))return;
  try{
   const current=await this.snapshot(row.root,row.source_id,row.capture_id,row.material_id,row.previous_revision);
   if(!current||!isDeepStrictEqual(current,input))return;
   await this.assertCurrent(input.evidenceIds);
   const live=await this.control.view();
   if(live.revision===auth.revision&&live.state==='on'&&!live.excludedSourceIds.includes(row.source_id))return {task,input};
  }catch{}
 }
 /** Discover one page at a time. All grants and exact inputs are rechecked
  * by readyInput and again inside the submission transaction. */
 async selectReady(
  limit:number,
  accept:(input:AssistantChangeInput)=>boolean|Promise<boolean>,
  assertActive:()=>void=()=>{},
  acceptRow?:(row:Candidate)=>boolean|Promise<boolean>,
  options?:AssistantReadySqlFilter,
  priority?:{historyFirst:boolean;minContentAt:string;maxBackfillAgeMs:number;historical:(row:Candidate)=>Promise<boolean>},
 ):Promise<ReadyChange[]>{
  if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw Error('Invalid assistant ready group');
  assertActive();
  const now=this.now();
  if(!priority)return this.readReady(now,limit,accept,assertActive,acceptRow,options);
  const select=async(backfill:boolean)=>{
   const filter=backfill?{...options,preferBefore:priority.minContentAt}
    :{...options,minContentAt:priority.minContentAt,maxBackfillAgeMs:priority.maxBackfillAgeMs};
   const selected=await this.readReady(now,limit,accept,assertActive,async row=>
    await priority.historical(row)===backfill&&(!acceptRow||await acceptRow(row)),filter,!backfill);
   return backfill?selected.map(item=>({...item,backfill})):selected;
  };
  const first=await select(priority.historyFirst);
  return first.length?first:select(!priority.historyFirst);
 }
 private async readReady(now:number,limit:number,accept:(input:AssistantChangeInput)=>boolean|Promise<boolean>,assertActive:()=>void,
  acceptRow?: (row:Candidate)=>boolean|Promise<boolean>,options?:AssistantReadySqlFilter,fresh=false):Promise<ReadyChange[]>{
  const selected:ReadyChange[]=[];let skipped=0;
  const historyAfter=options?.preferBefore?String((await this.store.db.get("SELECT value FROM runtime_state WHERE key='assistant-history-after'"))?.value??''):undefined;
  const freshAfter=fresh?String((await this.store.db.get("SELECT value FROM runtime_state WHERE key='assistant-fresh-after'"))?.value??''):undefined;
  for(let offset=0;;offset+=64){
   const query={options,offset,historyAfter,quietBefore:now-this.settleMs,forcedBefore:now-this.maximumWaitMs};
   // While continuing past rejected rows, reserve the first five slots
   // for the newest arrivals. Both reads together examine at most one page.
   const newest=freshAfter?await readyCandidates(this.store.db,{...query,size:5}):[];
   const page=await readyCandidates(this.store.db,{...query,freshAfter,size:64-newest.length});
   const rows=newest.length?[...newest,...page.filter(row=>!newest.some(head=>head.task_id===row.task_id))]:page;
   assertActive();
   for(const row of rows){
    assertActive();
    if(acceptRow&&!await acceptRow({taskId:row.task_id,sourceId:row.source_id,sourceKind:row.source_kind,materialId:row.material_id,captureId:row.capture_id,blocked:Boolean(row.blocked),lastAt:row.last_at,firstAt:row.first_at,contentAt:row.content_at,ingestedAt:row.ingested_at,titleHint:row.title_hint||undefined,modifiedAt:row.modified_at||undefined,deviceTimeZone:row.device_time_zone||undefined})){
     if(++skipped%32===0){await yieldTurn();assertActive();}
     continue;
    }
    const wasPending=this.pendingRevision.has(row.task_id);
    const bounded=fresh||historyAfter!==undefined;
    const ready=await this.readyInput(row,this.now(),bounded?accept:undefined);
    if(ready&&(bounded||await accept(ready.input)))selected.push(ready);
    if(!ready&&wasPending&&this.pendingRevision.has(row.task_id)){
     if(++skipped%32===0){await yieldTurn();assertActive();}
    }else{
     await yieldTurn();assertActive();
    }
    if(selected.length===limit)return selected;
   }
   if(fresh){
    const last=page.at(-1);
    const next=last&&page.length+newest.length===64?JSON.stringify([!!last.blocked,last.content_at||null,last.last_at,last.key]):'';
    if(next!==freshAfter)await this.store.db.run(`INSERT INTO runtime_state(key,value) VALUES('assistant-fresh-after',$1)
     ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()`,[next]);
    break;
   }
   if(historyAfter!==undefined||rows.length<64)break;
  }
  return selected;
 }
 /** A due review can already include another current Material as context.
  * Coalesce its exact ready input too, even while its quiet timer is settling;
  * that timer must not create a second review of the same inspected version. */
 async covered(refs:readonly string[]):Promise<ReadyChange[]>{
  const selected=new Map(await asyncMap(refs,async ref=>{const material=await this.materials.get(ref);if(!material)throw new StoreError('Assistant material changed',409);return [material.id,ref] as const;}));
  return await asyncFlatMap((await this.store.db.all("SELECT metadata_json FROM pipeline_work_queue WHERE kind='assistant_change_work' AND (metadata_json#>>'{material_id}') IN (SELECT jsonb_array_elements_text($1::jsonb)) AND revision='' AND current",[JSON.stringify([...selected.keys()])])),async r=>{const row=parseWork(r.metadata_json),ready=await this.readyInput(row,Number.MAX_SAFE_INTEGER);return ready&&ready.input.material?.ref===selected.get(row.material_id!)?[ready]:[];});
 }
 /** A preparation failure consumes no original receipt. Keep the frozen input
  * retryable, behind untouched work, rather than blocking the whole catalog. */
 async defer(taskId:string){
  return await this.transaction(async()=>{
   const row=await this.store.db.get("SELECT NULLIF(revision,'') AS started_batch FROM pipeline_work_queue WHERE kind='assistant_change_work' AND item_id=$1",[taskId]);
   if(!row||row.started_batch)return;
   const task=await this.tasks.get(taskId);if(!['waiting','blocked'].includes(task.state))return;
   await this.tasks.setState(task.id,task.revision,'blocked');
  });
 }
 /** Submit the actual consumer's request through batch processing. Receipt claim, batch task,
  * execution steps and this work pointer commit or roll back together. */
 async submit(taskId:string,request:BatchRequest,batch:BatchProcessing,context:{evidenceIds:readonly string[];taskIds:readonly string[];authorizationRevision?:number}={evidenceIds:[],taskIds:[]}){
  return await this.transaction(async()=>{
   const rawRow=await this.store.db.get("SELECT metadata_json FROM pipeline_work_queue WHERE kind='assistant_change_work' AND item_id=$1",[taskId]);
   const row=rawRow?parseWork(rawRow.metadata_json):undefined;
   if(!row)throw new StoreError('Assistant change is not ready',409);
   if(row.started_batch){
    const roots=(await this.store.db.all("SELECT (metadata_json#>>'{root}') AS root FROM pipeline_work_queue WHERE kind='assistant_change_work' AND revision=$1 ORDER BY root",[row.started_batch])).map(value=>String(value.root));
    const prior=await batch.submit(request,{kind:'automatic',purpose:'assistant',roots});
    if(prior.id!==row.started_batch)throw new StoreError('Assistant change was already submitted',409);
    return prior;
   }
   const taskIds=[...new Set([taskId,...context.taskIds])],ready=await this.ready([taskId]);
   const coveredIds=new Set([...context.evidenceIds,...request.items.flatMap(item=>item.evidenceIds)]);
   // The first input must be due. Additional inputs are already included in
   // the host's frozen context; validate their current version and full lineage
   // without waiting to analyze that same context again after its quiet timer.
   for(const id of taskIds.slice(1)){
    const extraRaw=await this.store.db.get("SELECT metadata_json FROM pipeline_work_queue WHERE kind='assistant_change_work' AND item_id=$1 AND revision='' AND current",[id]);
    const row=extraRaw?parseWork(extraRaw.metadata_json):undefined;
    const covered=row&&await this.readyInput(row,Number.MAX_SAFE_INTEGER);
    if(covered&&covered.input.evidenceIds.every(id=>coveredIds.has(id)))ready.push(covered);
   }
   const selected=taskIds.map(id=>ready.find(candidate=>candidate.task.id===id));
   if(selected.some(candidate=>!candidate))throw new StoreError('Assistant change is not ready',409);
   await this.assertCurrent(context.evidenceIds);
   const allowed=new Set([...selected.flatMap(candidate=>candidate!.input.evidenceIds),...context.evidenceIds]);
   if(request.items.some(item=>!item.evidenceIds.length||item.evidenceIds.some(id=>!allowed.has(id))))throw new StoreError('Assistant batch exceeds its frozen input',409);
   const result=await batch.submit(request,{kind:'automatic',purpose:'assistant',roots:selected.map(candidate=>candidate!.input.root)});
   const nowIso=new Date().toISOString();
   for(const candidate of selected){const {task}=candidate!;
    await this.tasks.setState(task.id,task.revision,'running');
    // Invalidation erases the private review. Keep the stop fence with its claim.
    await this.store.db.run(`UPDATE pipeline_work_queue SET revision=$1,metadata_json=metadata_json||
     jsonb_build_object('started_batch',$1::text,'authorization_revision',$2::int),updated_at=$3
     WHERE kind='assistant_change_work' AND item_id=$4`,[result.id,context.authorizationRevision??null,nowIso,task.id]);
   }
   return result;
  });
 }
 /** A page carries the exact work claimed by each batch so that the consumer
  * never reconstructs membership from an unrelated later read. Mutating a
  * claim still requires the live batch revision in complete/releaseForSplit. */
 async pendingFollowups(after:[string,string]){
  const rows=await this.store.db.all<{id:string;batchId:string;workIds:string[]}>(`SELECT f.id,b.id AS "batchId",
    array_agg(DISTINCT w.item_id) AS "workIds"
    FROM pipeline_work_queue w JOIN task_records c ON c.id=w.item_id
    JOIN task_records b ON b.id=w.revision AND w.revision!='' JOIN task_records f ON f.operation_id=b.operation_id
    WHERE w.kind='assistant_change_work' AND c.state IN ('running','blocked') AND f.kind='assistant.followup'
      AND (f.id,b.id)>($1,$2)
    GROUP BY f.id,b.id ORDER BY f.id,b.id LIMIT 64`,after);
  const last=rows.length===64?rows.at(-1):undefined;
  return {rows,next:last?[last.id,last.batchId] as [string,string]:undefined};
 }
 async complete(batchId:string,result:{cardIds:string[];commitmentIds:string[]}){
  await this.transaction(async()=>{
   const nowIso=new Date().toISOString();
   for(const row of await this.store.db.all("SELECT item_id AS task_id FROM pipeline_work_queue WHERE kind='assistant_change_work' AND revision=$1",[batchId])){
    const task=await this.tasks.get(String(row.task_id));if(task.state!=='running')continue;
    const input=await this.tasks.input<AssistantChangeInput>(task.id,task.revision,this.assertCurrent);
    await this.tasks.saveResult(task.id,task.revision,result,{version:1,complete:true,ids:input.evidenceIds},this.assertCurrent);
    await this.store.db.run("UPDATE pipeline_work_queue SET current=true,metadata_json=jsonb_set(metadata_json,'{needs_review}','0'),updated_at=$1 WHERE kind='assistant_change_work' AND item_id=$2",[nowIso,task.id]);
   }
  });
 }
 /** Settle an unclaimed automatic change item directly with an empty result when
  * host inspection confirms it has no readable content or prior cards to review. */
 async settleEmpty(taskId:string,result:{cardIds:string[];commitmentIds:string[]}={cardIds:[],commitmentIds:[]},
  guard?:{revision:number;check:()=>Promise<boolean>}){
  return await this.transaction(async()=>{
   const row=await this.store.db.get("SELECT NULLIF(revision,'') AS started_batch FROM pipeline_work_queue WHERE kind='assistant_change_work' AND item_id=$1",[taskId]);
   if(!row||row.started_batch)return false;
   const task=await this.tasks.get(taskId);
   if(!['waiting','blocked'].includes(task.state))return false;
   if(guard&&(guard.revision!==task.revision||!(await this.ready([taskId])).length||!await guard.check()))return false;
   const input=await this.tasks.input<AssistantChangeInput>(task.id,task.revision,this.assertCurrent);
   await this.tasks.saveResult(task.id,task.revision,result,{version:1,complete:true,ids:input.evidenceIds},this.assertCurrent);
   await this.store.db.run("UPDATE pipeline_work_queue SET current=true,metadata_json=jsonb_set(metadata_json,'{needs_review}','0'),updated_at=$1 WHERE kind='assistant_change_work' AND item_id=$2",[new Date().toISOString(),task.id]);
   return true;
  });
 }
 /** Explicit owner retry resumes the already claimed work. It creates no new
  * receipt, trigger or batch, and rechecks the frozen input before projection. */
 async resume(batchId:string){
  await this.transaction(async()=>{
   for(const row of await this.store.db.all("SELECT item_id AS task_id FROM pipeline_work_queue WHERE kind='assistant_change_work' AND revision=$1",[batchId])){
    const task=await this.tasks.get(String(row.task_id));
    if(task.state!=='blocked'&&task.state!=='running')throw new StoreError('Assistant change is not retryable',409);
    await this.tasks.input<AssistantChangeInput>(task.id,task.revision,this.assertCurrent);
    if(task.state==='blocked')await this.tasks.setState(task.id,task.revision,'running');
   }
  });
 }
 async settle(batchId:string,state:'blocked'|'cancelled'|'stale'){
  await this.transaction(async()=>{
   for(const row of await this.store.db.all("SELECT item_id AS task_id FROM pipeline_work_queue WHERE kind='assistant_change_work' AND revision=$1",[batchId])){
    const task=await this.tasks.get(String(row.task_id));
    if(task.state==='running'||task.state==='blocked'&&state!=='blocked')await this.tasks.setState(task.id,task.revision,state);
   }
  });
 }
 /** When a coalesced multi-item batch fails processing, release its work items
  * back to unclaimed deferred state so they can be retried individually without
  * one failing item permanently blocking sibling items. Single-item batches
  * remain claimed for owner retry unless the composed grant was revoked.
  * Unclaimed blocked rows require an isolated review, even after restart. */
 async releaseForSplit(batchId:string,onRelease?:()=>void|Promise<void>,reason:'failure'|'revoked'|'invalidated'='failure'):Promise<string[]>{
  const workId='batch:'+batchId;
  if(this.control.isAutomaticWorkActive(workId))return [];
  const released=await this.transaction(async()=>{
   const rows=await this.store.db.all<{task_id:string;current:boolean}>("SELECT item_id AS task_id,current FROM pipeline_work_queue WHERE kind='assistant_change_work' AND revision=$1",[batchId]);
   if(rows.length<=1&&reason==='failure')return [];
   const ids:string[]=[],nowIso=new Date().toISOString();
   for(const row of rows){
    const task=await this.tasks.get(row.task_id);
    if(reason==='invalidated'&&(!row.current||task.state!=='running'))continue;
    if(task.state!=='running'&&task.state!=='blocked')continue;
    if(task.state==='running')await this.tasks.setState(task.id,task.revision,'blocked');
    await this.store.db.run("UPDATE pipeline_work_queue SET revision='',metadata_json=jsonb_set(metadata_json,'{started_batch}','null'),updated_at=$1 WHERE kind='assistant_change_work' AND item_id=$2 AND revision=$3",[nowIso,task.id,batchId]);
    ids.push(task.id);
   }
   if(ids.length)await onRelease?.();
   return ids;
  });
  // Release in-memory automatic root claims only after the outer transaction commits.
  if(released.length)this.store.db.afterCommit(()=>this.control.releaseAutomaticClaim(workId));
  return released;
 }
 /** Explicit owner recovery for a blocked claimed batch (single-item or multi-item).
  * Detaches every member atomically while superseding the old batch, requeuing
  * only eligible members into waiting state and keeping ineligible siblings blocked. */
 async releaseBlockedBatch(batchId:string,onRelease?:()=>void|Promise<void>,eligible?:()=>Promise<ReadonlySet<string>>):Promise<string[]>{
  const workId='batch:'+batchId;
  if(this.control.isAutomaticWorkActive(workId))return [];
  let changed=false;
  const released=await this.transaction(async()=>{
   const rows=(await this.store.db.all("SELECT metadata_json FROM pipeline_work_queue WHERE kind='assistant_change_work' AND revision=$1",[batchId])).map(r=>parseWork(r.metadata_json));
   if(!rows.length)return [];
   // Re-read scope, task membership and blocked state on this writer. An
   // earlier page is only a candidate list, never permission to release it.
   const eligibleTaskIds=await eligible?.();
   if(eligibleTaskIds&&!eligibleTaskIds.size)return [];
   const ids:string[]=[],nowIso=new Date().toISOString();
   for(const row of rows){
    const task=await this.tasks.get(row.task_id);
    if(task.state!=='blocked'&&task.state!=='running')continue;
    changed=true;
    await this.store.db.run("UPDATE pipeline_work_queue SET revision='',metadata_json=jsonb_set(metadata_json,'{started_batch}','null'),updated_at=$1 WHERE kind='assistant_change_work' AND item_id=$2 AND revision=$3",[nowIso,task.id,batchId]);
    if(eligibleTaskIds&&!eligibleTaskIds.has(task.id)){
     if(task.state==='running')await this.tasks.setState(task.id,task.revision,'blocked');
     continue;
    }
    if(await this.requeueTask(row,task))ids.push(task.id);
   }
   if(changed)await onRelease?.();
   return ids;
  });
  if(changed)this.store.db.afterCommit(()=>this.control.releaseAutomaticClaim(workId));
  return released;
 }
 /** Explicit owner recovery for unclaimed deferred blocked work items. */
 async requeueBlockedWork(taskIds:readonly string[],eligible?:()=>Promise<ReadonlySet<string>>):Promise<string[]>{
  if(!taskIds.length)return [];
  return await this.transaction(async()=>{
   const eligibleTaskIds=await eligible?.();
   const ids:string[]=[];
   for(const taskId of taskIds){
    if(eligibleTaskIds&&!eligibleTaskIds.has(taskId))continue;
    const rawRow=await this.store.db.get("SELECT metadata_json FROM pipeline_work_queue WHERE kind='assistant_change_work' AND item_id=$1 AND revision=''",[taskId]);
    const row=rawRow?parseWork(rawRow.metadata_json):undefined;
    if(!row)continue;
    const task=await this.tasks.get(row.task_id);
    if(task.state!=='blocked')continue;
    if(await this.requeueTask(row,task))ids.push(task.id);
   }
   return ids;
  });
 }
 private async requeueTask(row:WorkRow,task:TaskRecord):Promise<boolean>{
  const input=await this.snapshot(row.root,row.source_id,row.capture_id,row.material_id,row.previous_revision);
  if(!input){
   await this.tasks.setState(task.id,task.revision,'stale');
   return false;
  }
  try{
   const waiting=await this.tasks.setState(task.id,task.revision,'waiting');
   await this.tasks.replaceWaitingInput(waiting.id,waiting.revision,input,{version:1,complete:true,ids:input.evidenceIds},this.assertCurrent);
   this.pendingRevision.delete(task.id);
   return true;
  }catch(error){
   if(error instanceof StoreError&&(error.statusCode===404||error.statusCode===409)){
    const current=await this.tasks.get(task.id);
    if(!['stale','cancelled','succeeded','skipped'].includes(current.state))await this.tasks.setState(current.id,current.revision,'stale');
    return false;
   }
   throw error;
  }
 }
}
