import type {PgDatabase} from './pg-database.js';
import {isHistoricalContentBackfill,type FeedFollowupStatus} from '@mote/shared';
import {lockEvidence} from './pg-evidence.js';
import type {Memory} from './memory-schema.js';
import type {FileObservation} from './file-observations.js';
import {readyFrom} from './assistant-discovery.js';
import {visibleCaptureSql} from './file-access.js';

export type FollowupPolicy={
  autoOn:boolean;
  excludedSourceIds:readonly string[];
  timeZone?:string;
  maxAgeMs:number;
};

type Work={
  id:string;state:string;followup:string|null;content_at:Date|null;ingested_at:Date;
  title:string|null;modified_at:string|null;zone:string|null;
};

/** Filter on live material and capture state before disclosing counts or
 * retrying work. Use the shared owner-local date rules for history. */
async function eligible(db:PgDatabase,policy:FollowupPolicy,selection:{tasks:string[]}|{batch:string;followup:string}|{deferred:string[]}){
  const filter='batch' in selection?`w.revision=$1 AND EXISTS(
      SELECT 1 FROM task_records f WHERE f.operation_id=b.operation_id AND f.id=$3
      AND f.kind='assistant.followup' AND (t.state='blocked' OR f.state='blocked'))`:"t.id=ANY($1::text[])"+('deferred' in selection?" AND w.revision=''":'');
  const rows=await db.all<Work>(`SELECT DISTINCT ON(t.id) t.id,t.state,
    (SELECT f.state FROM task_records f WHERE f.kind='assistant.followup' AND f.operation_id=b.operation_id
      ORDER BY f.created_at DESC,f.id DESC LIMIT 1) followup,
    COALESCE((h.metadata_json->>'last_at')::timestamptz,c.context_at,c.occurred_at) content_at,
    COALESCE(c.occurred_at,h.created_at) ingested_at,
    COALESCE(c.payload_json->>'windowTitle',h.metadata_json->>'external_id') title,
    c.payload_json#>>'{provenance,modifiedAt}' modified_at,
    COALESCE(c.payload_json#>>'{metadata,deviceTimeZone}',c.payload_json#>>'{provenance,metadata,file,deviceTimeZone}') zone
    ${readyFrom} LEFT JOIN task_records b ON b.id=w.revision AND w.revision<>''
    WHERE ${filter} AND w.kind='assistant_change_work' AND w.current
      AND t.kind='assistant.change' AND t.state IN ('waiting','running','blocked')
      AND h.current AND (h.metadata_json->>'sequence')::bigint >= COALESCE((h.metadata_json->>'min_visible_sequence')::bigint,1)
      AND (s.id IS NULL OR (s.enabled AND NOT s.excluded))
      AND (w.metadata_json->>'capture_id' IS NULL OR (c.id IS NOT NULL AND NOT c.privacy_excluded
        AND c.canonical_item_id IS NULL AND ${visibleCaptureSql(db,'c',true)}
        AND NOT COALESCE((c.payload_json#>>'{privacy,excluded}')::boolean,false)))
      AND w.content_text<>ALL($2::text[])
    ORDER BY t.id,w.id`,['batch' in selection?selection.batch:'tasks' in selection?selection.tasks:selection.deferred,policy.excludedSourceIds,...('batch' in selection?[selection.followup]:[])]);
  // The recent-work counter need not enumerate an entire imported archive.
  // Once a review starts, its progress and explicit retry remain visible.
  return rows.filter(row=>row.state!=='waiting'||row.followup==='blocked'||!isHistoricalContentBackfill({contentAt:row.content_at?.toISOString(),ingestedAt:row.ingested_at.toISOString(),
    title:row.title??undefined,modifiedAt:row.modified_at??undefined,timeZone:row.zone??policy.timeZone},policy.maxAgeMs));
}


/** Durable links and publication for automatic and manual Follow-up.
 * Callers supply domain decisions and receive identities, never raw rows. */
export class AssistantFollowupStorage {
 private readonly db:PgDatabase;
 constructor(store:{db:PgDatabase}){this.db=store.db;}

 async historyDue(){
  return Number((await this.db.get("SELECT value FROM runtime_state WHERE key='assistant-recent-batches'"))?.value??0)>=7;
 }
 /** Read only admission metadata when the batch's private context has been
  * withdrawn. Original change receipts survive retirement of a batch. */
 async admission(taskId:string,batchId:string){
  const task=await this.db.get<{revision:number|null;sources:string[]}>(`SELECT COALESCE((input_json->>'authorizationRevision')::int,
   (SELECT min((metadata_json->>'authorization_revision')::int) FROM pipeline_work_queue
     WHERE kind='assistant_change_work' AND revision=$2 AND current)) AS revision,
   ARRAY(SELECT content_text FROM pipeline_work_queue WHERE kind='assistant_change_work' AND revision=$2 AND current) AS sources
   FROM task_records WHERE id=$1 AND kind='assistant.followup'
    AND (input_json->'admission'->>'kind'='automatic' OR state='stale')`,[taskId,batchId]);
  if(task)return {revision:task.revision??undefined,sources:task.sources};
 }
 async recordTurn(history:boolean){
  await this.db.run(`INSERT INTO runtime_state(key,value) VALUES('assistant-recent-batches',$1)
   ON CONFLICT(key) DO UPDATE SET value=CASE WHEN excluded.value='0' THEN '0'
    ELSE least(runtime_state.value::int+1,7)::text END,updated_at=now()`,[history?'0':'1']);
 }

 async retryPage({claimed,after}:{claimed:boolean;after:string}){
  const sql=claimed?`SELECT b.id,f.id AS followup FROM pipeline_work_queue w
    JOIN task_records c ON c.id=w.item_id
    JOIN task_records b ON b.id=w.revision AND w.revision!=''
    JOIN task_records f ON f.operation_id=b.operation_id
    WHERE w.kind='assistant_change_work' AND w.current AND f.kind='assistant.followup'
     AND (c.state='blocked' OR f.state='blocked') AND b.id>$1
    GROUP BY b.id,f.id ORDER BY b.id LIMIT 64`:
    `SELECT t.id,NULL AS followup FROM task_records t JOIN pipeline_work_queue w ON w.item_id=t.id
      WHERE t.kind='assistant.change' AND t.state IN ('waiting','running','blocked') AND t.state='blocked'
        AND t.id>$1 AND w.kind='assistant_change_work' AND w.revision='' AND w.current
      ORDER BY t.id LIMIT 64`;
  const rows=await this.db.all<{id:string;followup:string|null}>(sql,[after]);
  return {rows,next:rows.length===64?rows.at(-1)?.id:undefined};
 }

 async retryableChanges(policy:FollowupPolicy,selection:{batch:string;followup:string}|{deferred:string[]}){
   return new Set((await eligible(this.db,policy,selection)).filter(row=>row.state==='blocked'||row.followup==='blocked').map(row=>row.id));
 }

 async status(policy:FollowupPolicy):Promise<FeedFollowupStatus>{
   let after='',pendingCount=0,blockedCount=0;
   for(;;){
     const page=await this.db.all<{id:string}>(`SELECT id FROM task_records WHERE kind='assistant.change'
       AND state IN ('waiting','running','blocked') AND id>$1 ORDER BY id LIMIT 256`,[after]);
     if(!page.length)break;
     for(const row of await eligible(this.db,policy,{tasks:page.map(task=>task.id)})){
       if(row.state==='blocked'||row.followup==='blocked')blockedCount++;
       else if((row.state==='running'||policy.autoOn)&&!['stale','cancelled','succeeded'].includes(row.followup??''))pendingCount++;
     }
     if(page.length<256)break;
     after=page.at(-1)!.id;
   }
   return {pendingCount,blockedCount,canRetry:policy.autoOn&&blockedCount>0};
 }

 private static readonly SETTLED_PRUNE_KEY='assistant-followup-prune-v1';
 /** Slim persisted payloads and redundant task_evidence on settled automatic
  * assistant-followup operations (keeping head rows + tiny summary result).
  * Never touches user-initiated assistant.task, manual followups, or active/blocked work. */
 async pruneSettled(operationId:string){
  if(!operationId.startsWith('assistant-followup:'))return;
  await this.db.transaction(async tx=>{
   const head=await tx.get<{id:string;state:string;input_json:Record<string,unknown>|null}>(
    "SELECT id,state,input_json FROM task_records WHERE operation_id=$1 AND kind='assistant.followup' FOR UPDATE",[operationId]);
   if(!head||!['succeeded','cancelled','stale'].includes(head.state))return;
   const parsed=head.input_json;
   if(parsed&&(parsed.admission as {kind?:unknown}|undefined)?.kind!=='automatic')return;
   await tx.run("UPDATE task_records SET input_json=NULL,result_json=NULL WHERE operation_id=$1 AND kind IN ('batch','batch.item') AND (input_json IS NOT NULL OR result_json IS NOT NULL)",[operationId]);
   if(head.state==='succeeded'&&parsed&&!parsed.settled&&parsed.input&&parsed.admission&&typeof parsed.batchId==='string'){
    const compact=JSON.stringify({settled:true,input:parsed.input,admission:parsed.admission,batchId:parsed.batchId});
    await tx.run('UPDATE task_records SET input_json=$1 WHERE id=$2',[compact,head.id]);
   }else if(head.state!=='succeeded'){
    await tx.run('UPDATE task_records SET input_json=NULL,result_json=NULL WHERE id=$1 AND (input_json IS NOT NULL OR result_json IS NOT NULL)',[head.id]);
   }
   await tx.run("DELETE FROM evidence_links WHERE owner_type='task' AND owner_id IN (SELECT id FROM task_records WHERE operation_id=$1 AND kind IN ('assistant.followup','batch','batch.item'))",[operationId]);
  });
 }
 async initialize(){
  await this.db.transaction(async tx=>{
   await lockEvidence(tx,['assistant:followup:initialize']);
   if(await tx.get('SELECT 1 FROM runtime_state WHERE key=$1',[AssistantFollowupStorage.SETTLED_PRUNE_KEY]))return;
   const ops=await tx.all<{operation_id:string}>("SELECT DISTINCT operation_id FROM task_records WHERE operation_id LIKE 'assistant-followup:%' AND kind='assistant.followup' AND state IN ('succeeded','cancelled','stale') ORDER BY operation_id");
   for(const {operation_id} of ops)await this.pruneSettled(operation_id);
   await tx.run("INSERT INTO runtime_state(key,value) VALUES($1,'1')",[AssistantFollowupStorage.SETTLED_PRUNE_KEY]);
  });
 }
 async commit<T>(run:()=>Promise<T>){
  return await this.db.transaction(async tx=>{
   await lockEvidence(tx,['assistant:followup']);
   return await run();
  });
 }

 /** A request id replays a receipt. Its caller still compares both the
  * normalized input and the background/owner admission before accepting it. */
 async existing(requestId:string){
  const row=await this.db.get<{id:string}>('SELECT id FROM task_records WHERE request_id=$1',['assistant-followup:'+requestId]);
  return row?.id;
 }
 async reviewFor(taskId:string,onlyBatch=false){
  const row=await this.db.get<{id:string}>(`SELECT f.id FROM task_records b JOIN task_records f ON f.operation_id=b.operation_id
    WHERE b.id=$1 AND f.kind='assistant.followup' AND (NOT $2 OR b.kind='batch')`,[taskId,onlyBatch]);
  return row?.id;
 }
 async batchFor(operationId:string){
  const row=await this.db.get<{id:string}>("SELECT id FROM task_records WHERE operation_id=$1 AND kind='batch'",[operationId]);
  return row?.id;
 }
 /** Resolve predecessor identities by the source and external file revision.
  * A hash match or a title match cannot establish this relationship. */
 async predecessors(observations:readonly FileObservation[]){
  const files=observations.filter(file=>file.previous&&'captureId' in file.previous);
  if(!files.length)return new Set<string>();
  const rows=await this.db.all<{id:string}>(`WITH RECURSIVE versions(root,source,external_id,capture_id,previous) AS (
    SELECT u.id,u.source,u.external_id,v.item_id,v.metadata_json#>>'{manifest,previousRevision}'
      FROM unnest($1::text[],$2::text[],$3::text[]) u(id,source,external_id)
      JOIN file_control_state v ON v.id='fv:'||u.id AND v.kind='file_version'
    UNION SELECT p.root,p.source,p.external_id,v.item_id,v.metadata_json#>>'{manifest,previousRevision}'
      FROM versions p JOIN connector_sync_state s ON s.kind='source_version' AND s.item_id=p.source
        AND s.revision=p.external_id AND s.metadata_json->>'revision'=p.previous
      JOIN file_control_state v ON v.kind='file_version' AND v.item_id=s.content_text
    ) SELECT DISTINCT capture_id AS id FROM versions WHERE capture_id<>root`,
    [files.map(file=>file.current.captureId),files.map(file=>file.sourceId),files.map(file=>file.externalId)]);
  return new Set(rows.map(row=>row.id));
 }
 async retiredAnchors(ids:readonly string[]){
  return this.db.all<{id:string;materialId:string}>(`SELECT e.content_text AS id,e.item_id AS "materialId"
    FROM unnest($1::text[]) wanted(value) JOIN material_state e ON e.id='me:'||wanted.value
    AND e.kind='material_evidence' WHERE NOT e.current`,[[...new Set(ids)]]);
 }
 /** Read parent identities only. A retired chunk has no readable body here.
  * A Material with several capture members has no unique predecessor. */
 async historicalRoots(ids:readonly string[]){
  const chunkParents=new Map<string,string>(),singleMembers=new Map<string,string>();
  if(ids.length){
   const rows=await this.db.all<{id:string;parent:string;chunk:boolean}>(`
    SELECT id,item_id AS parent,true AS chunk FROM item_chunks WHERE id=ANY($1::text[])
    UNION ALL
    SELECT e.content_text,regexp_replace(min(m.target_id),'^capture:',''),false
      FROM unnest($1::text[]) wanted(value) JOIN material_state e ON e.id='me:'||wanted.value AND e.kind='material_evidence'
      JOIN evidence_links m ON m.owner_type='material_rev' AND m.owner_id=e.item_id||'@'||e.revision AND m.target_type='capture'
      GROUP BY e.content_text HAVING count(*)=1`,[[...new Set(ids)]]);
   for(const row of rows)(row.chunk?chunkParents:singleMembers).set(row.id,row.parent);
  }
  return {chunkParents,singleMembers};
 }
 /** Only the links needed to check an owner's correction. Fetch the whole
  * chain from one snapshot. UNION terminates even for cyclic input. */
 async correctionLinks(ids:readonly string[]){
  type Link=Pick<Memory,'id'|'fingerprint'|'supersededBy'|'status'|'correction'>;
  const rows=await this.db.all<Link>(`WITH RECURSIVE links(id,successor) AS (
    SELECT id,json->>'supersededBy' FROM memories WHERE id=ANY($1::text[])
    UNION SELECT m.id,m.json->>'supersededBy' FROM memories m JOIN links l ON m.id=l.successor
   ) SELECT m.id,l.successor AS "supersededBy",m.json->>'fingerprint' AS fingerprint,
     m.json->>'status' AS status,m.json->'correction' AS correction FROM links l JOIN memories m ON m.id=l.id`,[ids]);
  return new Map(rows.map(row=>[row.id,row]));
 }
 /** Anchors created by this revision, excluding inherited Coding blocks. */
 async revisionAnchors(materialId:string,revision:string){
  const rows=await this.db.all<{id:string}>(`SELECT content_text AS id FROM material_state
    WHERE kind='material_evidence' AND item_id=$1 AND revision=$2 ORDER BY content_text`,[materialId,revision]);
  return rows.map(row=>row.id);
 }
 async targetBackoffStamp(target:{materialId:string|null;captureId:string|null}){
  const db=this.db;
  const material=target.materialId
   ?await db.get("SELECT revision,CASE WHEN NOT current THEN 1 ELSE 0 END AS retired FROM material_state WHERE id='mh:'||$1 AND kind='material_head'",[target.materialId]) as {revision:string;retired:number}|undefined
   :undefined;
  const targetCaptureIds=new Set<string>();
  if(target.captureId)targetCaptureIds.add(target.captureId);
  if(target.materialId&&material&&!material.retired){
   for(const row of await db.all("SELECT substr(target_id,9) AS id FROM evidence_links WHERE owner_type='material_rev' AND owner_id=$1||'@'||$2 AND target_type='capture' AND substr(target_id,1,8)='capture:'",[target.materialId,material.revision]) as {id:string}[]){
    if(row.id)targetCaptureIds.add(row.id);
   }
  }
  const captureList=[...targetCaptureIds];
  const targetDeletionSeq=captureList.length
   ?Number((await db.get("SELECT COALESCE(MAX(seq),0) AS n FROM changes WHERE id =ANY($1::text[]) AND operation IN ('delete','supersede')",[captureList]) as {n:number}).n)
   :0;
  const artifacts=(await db.all(`WITH RECURSIVE related(id) AS (
    SELECT e.owner_id FROM evidence_links e WHERE e.owner_type='ctx_artifact' AND e.target_type IN ('item','capture') AND e.role='input' AND e.target_id =ANY($1::text[])
    UNION SELECT e.owner_id FROM evidence_links e WHERE e.owner_type='ctx_artifact' AND e.target_type='material' AND e.role LIKE 'material:%' AND e.target_id=$2
    UNION SELECT e.owner_id FROM related r JOIN evidence_links e ON e.owner_type='ctx_artifact' AND e.target_type='ctx_artifact' AND e.role='parent' AND e.target_id=r.id
   ) SELECT a.id,a.revision FROM related r JOIN item_outputs a ON a.id=r.id
    WHERE a.kind='ctx_artifact' ORDER BY a.id`,[captureList,target.materialId??'']) as {id:string;revision:string}[])
   .map(row=>`${row.id}@${row.revision}`).join(',');
  return `${material?.revision??''}:${material?.retired??0}:${targetDeletionSeq}:${artifacts}`;
 }
 async cardAcceptedTaskIds(ids:readonly string[]){
  if(!ids.length)return new Map<string,string|null>();
  const rows=await this.db.all('SELECT id,accepted_task_id FROM assistant_cards WHERE id =ANY($1::text[])',[ids]) as {id:string;accepted_task_id:string|null}[];
  return new Map(rows.map(row=>[String(row.id),row.accepted_task_id?String(row.accepted_task_id):null]));
 }
}
