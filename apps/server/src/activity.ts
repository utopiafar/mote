import {asyncFlatMap,asyncFilter,asyncMap} from './async-collections.js';
import {createHash} from 'node:crypto';
import {decodeMemoryJob,decodeMemoryBatch} from './memory-pipeline.js';
import {pageHash,queryWorkProgress,type WorkActivity,type WorkActivityCounts,type WorkActivityPage,type WorkArtifact,type WorkBranch,type WorkEvent,type WorkProgress,type WorkState,type WorkQueryEvent,type OperationSummary} from '@mote/shared';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {moteText} from './i18n.js';
import {StoreError,type EvidenceStore as Store} from './evidence-store.js';
import type {Operations} from './operations.js';
import type {MemoryJob,MemoryBatch} from './memory-pipeline.js';
import type {ImportJob} from '@mote/shared';
import {OPERATION_MEMBERSHIP_CTE_SQL,OPERATION_PROGRESS_SELECT_SQL,OPERATION_STATE_CASE_SQL} from './operation-projection.js';

type ActivityJob=MemoryJob;
type JobMeta={id:string;createdAt:string;updatedAt:string;status:string;importId:string|null;continuationOf:string|null;directSources:string[];rootId:string;effectiveImportId:string|null;effectiveSources:string[];ancestors:Array<[string,number]>};
type MemoryGroupEntry={id:string;sources:string[];jobIds:string[];ancestors:Array<[string,string,number]>;createdAt:string;updatedAt:string};

const legacySourceGroup=/^memory-sources:[\w-]+$/;
const state=(value:string):WorkState=>({succeeded:'completed',completed:'completed',running:'running',importing:'running',preparing:'running',pausing:'running',waiting:'waiting',queued:'waiting',pending:'waiting',waiting_for_model:'needs_input',waiting_for_input:'needs_input',awaiting_confirmation:'needs_input',needs_configuration:'needs_input',blocked:'needs_input',paused:'needs_input',superseded:'superseded',stale:'stale',failed:'failed',unsupported:'failed',cancelled:'cancelled',skipped:'excluded'} as Record<string,WorkState>)[value]??'waiting';
const terminal=new Set<WorkState>(['completed','excluded','cancelled','superseded']);
const rankSql=(value:string)=>`CASE ${value} WHEN 'running' THEN 6 WHEN 'pausing' THEN 6 WHEN 'waiting_for_model' THEN 5 WHEN 'waiting_for_input' THEN 5 WHEN 'blocked' THEN 5 WHEN 'paused' THEN 5 WHEN 'stale' THEN 4 WHEN 'failed' THEN 3 WHEN 'succeeded' THEN 0 WHEN 'completed' THEN 0 WHEN 'cancelled' THEN -1 WHEN 'skipped' THEN -2 WHEN 'superseded' THEN -3 ELSE 2 END`;
const memoryRanks:Record<string,number>={running:6,pausing:6,waiting_for_model:5,waiting_for_input:5,paused:5,stale:4,failed:3,queued:2,pending:2,waiting:2,completed:0,cancelled:-1,superseded:-3};
const memoryRankSql=(value:string)=>`CASE ${value} ${Object.entries(memoryRanks).map(([name,rank])=>`WHEN '${name}' THEN ${rank}`).join(' ')} ELSE 2 END`;
const publicRankSql=(value:string)=>`CASE ${value} WHEN 'running' THEN 6 WHEN 'needs_input' THEN 5 WHEN 'stale' THEN 4 WHEN 'failed' THEN 3 WHEN 'waiting' THEN 2 WHEN 'completed' THEN 0 WHEN 'cancelled' THEN -1 WHEN 'excluded' THEN -2 WHEN 'superseded' THEN -3 ELSE CASE WHEN ${value} IS NULL THEN NULL ELSE 2 END END`;
const grantArraySql=(ref:string)=>`CASE WHEN jsonb_typeof(${ref}.json->'automaticGrants')='array' THEN ${ref}.json->'automaticGrants'
 WHEN jsonb_typeof(${ref}.json->'automaticGrant')='object' THEN jsonb_build_array(${ref}.json->'automaticGrant') ELSE '[]'::jsonb END`;
function aggregate(values:WorkState[]):WorkState {if(!values.length)return 'waiting';for(const candidate of ['running','needs_input','stale','failed','waiting'] as const)if(values.includes(candidate))return candidate;return values.includes('cancelled')?'cancelled':values.every(value=>value==='superseded')?'superseded':values.every(value=>value==='excluded')?'excluded':'completed';}
const goalKeys:Record<string,string>={image:moteText('理解图片'),file:moteText('整理文件'),capture:moteText('理解采集内容'),memory:moteText('整理记忆'),workflow:moteText('整理上下文'),import:moteText('导入资料'),query:moteText('回答问题'),insight:moteText('生成生活回顾'),embedding:moteText('准备检索资料'),'material-index':moteText('建立资料索引'),'recording-sync':moteText('同步录音'),'material-organizer':moteText('整理资料')};
const destinations:Record<string,string>={image:'library',file:'files',capture:'timeline',memory:'memories',workflow:'timeline',import:'imports',query:'ask',insight:'insights',embedding:'ask','material-index':'library','recording-sync':'connections','material-organizer':'library'};
function lifecycleEvents(id:string,value:WorkState,createdAt:string,updatedAt:string):WorkEvent[]{return [{id:id+':started',type:'work.started',at:createdAt},...(terminal.has(value)||value==='failed'? [{id:id+':ended',type:value==='completed'||value==='excluded'||value==='superseded'?'work.completed':value==='failed'?'work.failed':'work.cancelled',at:updatedAt} as WorkEvent]:value==='needs_input'?[{id:id+':needs-input',type:'work.needs_input',at:updatedAt} as WorkEvent]:[])];}

// A material-specific authority loss can stop a pooled job while a sibling
// still waits for an owner reply. Match the exact coverage row and question.
function authorityPendingQuestionSql(jobId:string,batchId:string,ordinal?:string){
 return `EXISTS(SELECT FROM memory_jobs mj JOIN memory_batches mb ON mb.job_id=mj.id
  CROSS JOIN LATERAL jsonb_array_elements(mb.json->'coverage') WITH ORDINALITY AS coverage(entry,position)
  JOIN owner_questions q ON q.id=coverage.entry->>'questionId'
  WHERE mj.id=${jobId} AND mb.id=${batchId} ${ordinal?'AND coverage.position-1='+ordinal:''}
  AND mj.json->>'cancellationCause'='authority' AND coverage.entry->>'state'='needs_owner_input'
  AND q.operation_id='memory:'||mj.id AND q.state IN ('open','deferred')
  AND (coverage.entry->>'sourceId' IS NULL OR coverage.entry->>'inputKey' IS NULL OR coverage.entry->>'scope' IS NULL OR
   EXISTS(SELECT FROM memory_input_authorizations a WHERE a.source_id=coverage.entry->>'sourceId'
     AND a.input_key=coverage.entry->>'inputKey' AND a.scope=coverage.entry->>'scope'
     AND a.job_id=mj.id AND a.authorized AND a.revoked_at IS NULL)))`;
}

/** Project durable execution and product receipts within the caller's snapshot. */
export class ActivityProjection {
 constructor(private store:Store,private operations:Operations){}
 close(){}
 private async json<T>(table:'insights'|'query_runs'|'insight_runs'|'conversation_turns',id:string):Promise<T|undefined> {
  return (await this.store.db.get<{json:T}>(`SELECT json FROM ${table} WHERE id=$1`,[id]))?.json;
 }
 private async importJob(id:string):Promise<ImportJob|undefined> {const row=await this.store.db.get("SELECT value AS json FROM runtime_state WHERE key='import_job:'||$1",[id]);return row?JSON.parse(String(row.json)) as ImportJob:undefined;}
 private async sourceName(sourceId:string){const row=await this.store.db.get("SELECT name FROM sources WHERE id=$1 AND (config_json->>'id') IS NOT NULL",[sourceId]) as {name?:string}|undefined;return row?.name||moteText('历史资料');}

 private async pendingQuestion(jobId:string,batchId:string,ordinal:number){
  const pending=authorityPendingQuestionSql('$1','$2','$3::bigint');
  return Boolean(await this.store.db.get(`SELECT 1 WHERE ${pending}`,[jobId,batchId,ordinal]));
 }

 /** Build the canonical memory-job grouping graph (imports, connected source components,
  * and continuation chains) directly from lightweight metadata extracts. */
 private async memoryGroups(relatedJobIds?:Set<string>,relatedSourceId?:string){
  const groups=new Map<string,MemoryGroupEntry>();
  const rows=await this.store.db.all(`SELECT j.id,
    coalesce(j.json->>'createdAt',to_char(j.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) created_at,
    coalesce(j.json->>'updatedAt',to_char(j.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) updated_at,
    coalesce((j.json->>'status'),'queued') status,
    (j.json->>'importJobId') import_id,
    (j.json->>'continuationOf') continuation_of,
    (SELECT jsonb_agg(DISTINCT (g.value->>'sourceId'))::text
     FROM jsonb_array_elements(${grantArraySql('j')}) g
     WHERE (g.value->>'sourceId') IS NOT NULL) sources_json
   FROM memory_jobs j ORDER BY created_at,j.id`) as Array<{id:string;created_at:string;updated_at:string;status:string;import_id:string|null;continuation_of:string|null;sources_json:string|null}>;
  if(!rows.length)return groups;

  const byId=new Map<string,JobMeta>();
  const ordered:JobMeta[]=[];
  for(const row of rows){
   const parsed=row.sources_json?JSON.parse(row.sources_json) as unknown[]:[];
   const directSources=[...new Set(parsed.filter((value):value is string=>typeof value==='string'&&value.length>0))].sort();
   const meta:JobMeta={id:row.id,createdAt:row.created_at,updatedAt:row.updated_at,status:row.status,importId:row.import_id??null,continuationOf:row.continuation_of??null,directSources,rootId:row.id,effectiveImportId:row.import_id??null,effectiveSources:directSources,ancestors:[]};
   byId.set(meta.id,meta);ordered.push(meta);
  }

  const resolved=new Set<string>(),visiting=new Set<string>();
  const resolveMeta=(meta:JobMeta)=>{
   if(resolved.has(meta.id)||visiting.has(meta.id))return;
   visiting.add(meta.id);
   if(meta.continuationOf){
    const parent=byId.get(meta.continuationOf);
    if(!parent){
     meta.rootId=meta.continuationOf;
    }else if(!visiting.has(parent.id)){
     resolveMeta(parent);
     meta.rootId=parent.rootId;
     if(meta.effectiveImportId===null)meta.effectiveImportId=parent.effectiveImportId;
     if(parent.effectiveSources.length){
      meta.effectiveSources=[...new Set([...meta.directSources,...parent.effectiveSources])].sort();
     }
     meta.ancestors=[[parent.id,1],...parent.ancestors.map(([ancestorId,depth]):[string,number]=>[ancestorId,depth+1])];
    }
   }
   visiting.delete(meta.id);resolved.add(meta.id);
  };
  for(const meta of ordered)resolveMeta(meta);

  // Connected components over all sources co-occurring on any memory job.
  const parentMap=new Map<string,string>();
  const find=(source:string):string=>{
   let root=parentMap.get(source);
   if(!root){parentMap.set(source,source);return source;}
   while(root!==parentMap.get(root))root=parentMap.get(root)!;
   let current=source;
   while(current!==root){const next=parentMap.get(current)!;parentMap.set(current,root);current=next;}
   return root;
  };
  for(const meta of ordered){
   if(!meta.effectiveSources.length)continue;
   const first=find(meta.effectiveSources[0]);
   for(let i=1;i<meta.effectiveSources.length;i++)parentMap.set(find(meta.effectiveSources[i]),first);
  }
  const components=new Map<string,string[]>();
  for(const source of parentMap.keys()){
   const root=find(source),list=components.get(root)??[];
   list.push(source);components.set(root,list);
  }
  const sourceToGroup=new Map<string,{id:string;members:string[]}>();
  for(const members of components.values()){
   members.sort();
   const id=members.length===1?'memory-source:'+members[0]:'memory-sources:v1.'+createHash('sha256').update(JSON.stringify(members)).digest('base64url');
   for(const source of members)sourceToGroup.set(source,{id,members});
  }

  for(const meta of ordered){
   let groupId:string,sources:string[];
   if(meta.effectiveImportId!==null){
    groupId='memory-import:'+meta.effectiveImportId;sources=[];
   }else if(meta.effectiveSources.length){
    const component=sourceToGroup.get(meta.effectiveSources[0])!;
    groupId=component.id;sources=component.members;
   }else{
    groupId='memory:'+meta.rootId;sources=[];
   }
   let entry=groups.get(groupId);
   if(!entry){
    entry={id:groupId,sources,jobIds:[],ancestors:[],createdAt:meta.createdAt,updatedAt:meta.updatedAt};
    groups.set(groupId,entry);
   }
   entry.jobIds.push(meta.id);
   for(const [ancestorId,depth] of meta.ancestors)entry.ancestors.push([meta.id,ancestorId,depth]);
   if(meta.createdAt<entry.createdAt)entry.createdAt=meta.createdAt;
   if(meta.updatedAt>entry.updatedAt)entry.updatedAt=meta.updatedAt;
  }

  if(relatedJobIds){
   const matched=new Set(relatedJobIds);
   if(relatedSourceId){
    for(const meta of ordered)if(meta.effectiveSources.includes(relatedSourceId))matched.add(meta.id);
   }
   for(const [groupId,entry] of groups)if(!entry.jobIds.some(id=>matched.has(id)))groups.delete(groupId);
  }
  return groups;
 }

 private async memoryGroupSummaries(groups:Map<string,MemoryGroupEntry>){
  if(!groups.size)return [] as Array<{id:string;updatedAt:string;rank:number}>;
  const candidateJobIds=[...groups.values()].flatMap(group=>group.jobIds);
  const pendingQuestion=authorityPendingQuestionSql('br.id','lb.id');
  const jobRanks=new Map<string,number>();
  const rankRows=await this.store.db.all(`WITH candidate(id) AS MATERIALIZED (SELECT value FROM jsonb_array_elements_text($1::jsonb)),
   job_meta AS MATERIALIZED (
    SELECT j.id,${memoryRankSql("coalesce((j.json->>'status'),'queued')")} job_rank,
     (j.json->>'cancellationCause') cancellation_cause
    FROM candidate c JOIN memory_jobs j ON j.id=c.id
   ),
   high_running AS (
    SELECT DISTINCT jm.id job_id
    FROM job_meta jm JOIN memory_batches b ON b.job_id=jm.id AND (b.json->>'status') IN ('running','pausing')
    WHERE jm.job_rank=5 AND coalesce(jsonb_array_length(b.json->'supersededBy'),0)=0
   ),
   low_batch_fields AS MATERIALIZED (
    SELECT b.id,b.job_id,
     (b.json->>'status') status,
     (b.json->>'contextFeedbackChildId') fb_child,
     coalesce(jsonb_array_length(b.json->'coverage'),0) cov_len,
     CASE WHEN coalesce(jsonb_array_length(b.json->'coverage'),0)>0 THEN b.json->'coverage' ELSE coalesce(b.json->'evidenceRanges','[]'::jsonb) END cov_json
    FROM job_meta jm JOIN memory_batches b ON b.job_id=jm.id
    WHERE jm.job_rank<5 AND jm.job_rank NOT IN (-1,-3) AND coalesce(jsonb_array_length(b.json->'supersededBy'),0)=0
   ),
   low_cov_rows AS MATERIALIZED (
    SELECT bf.id batch_id,bf.job_id,bf.fb_child,bf.cov_len,
     (cov.value->>'id') eid,
     (cov.value->>'state') cstate
    FROM low_batch_fields bf,jsonb_array_elements(bf.cov_json) cov
   ),
   cov_max AS (
    SELECT batch_id,
     max(CASE cstate WHEN 'needs_owner_input' THEN 5 WHEN 'needs_context' THEN CASE WHEN fb_child IS NULL THEN 5 ELSE -1 END WHEN 'stale' THEN 4 WHEN 'failed' THEN 3 ELSE -1 END) cov_rank
    FROM low_cov_rows WHERE cov_len>0 GROUP BY batch_id
   ),
   batch_max AS (
    SELECT bf.job_id,
     max(CASE WHEN bf.status='superseded' THEN -3 ELSE greatest(${memoryRankSql('bf.status')},coalesce(cm.cov_rank,-3)) END) max_rank
    FROM low_batch_fields bf LEFT JOIN cov_max cm ON cm.batch_id=bf.id
    GROUP BY bf.job_id
   ),
   base_ranks AS MATERIALIZED (
    SELECT jm.id,jm.job_rank,jm.cancellation_cause,
     CASE WHEN jm.job_rank=6 THEN 6 WHEN jm.job_rank=5 THEN CASE WHEN hr.job_id IS NOT NULL THEN 6 ELSE -3 END ELSE coalesce(bm.max_rank,-3) END batch_rank
    FROM job_meta jm LEFT JOIN high_running hr ON hr.job_id=jm.id LEFT JOIN batch_max bm ON bm.job_id=jm.id
   ),
   uncovered_candidates(id) AS MATERIALIZED (
    SELECT id FROM base_ranks WHERE job_rank NOT IN (-1,-3) AND greatest(job_rank,batch_rank)<2
   ),
   required_ev(job_id,eid) AS (
    SELECT j.id,CAST(e.value AS TEXT)
    FROM uncovered_candidates uc JOIN memory_jobs j ON j.id=uc.id,jsonb_array_elements_text(j.json->'evidenceIds') e
   ),
   covered_ev(job_id,eid) AS (
    SELECT c.job_id,c.eid
    FROM uncovered_candidates uc JOIN low_cov_rows c ON c.job_id=uc.id
    WHERE NOT (c.fb_child IS NOT NULL AND coalesce(c.cstate,'')='needs_context')
   ),
   uncovered_jobs(job_id) AS MATERIALIZED (
    SELECT DISTINCT job_id FROM (SELECT job_id,eid FROM required_ev EXCEPT SELECT job_id,eid FROM covered_ev)
   )
   SELECT br.id,
    CASE
     WHEN br.job_rank=-1 THEN
      CASE WHEN br.cancellation_cause='authority' AND EXISTS(SELECT 1 FROM memory_batches lb WHERE lb.job_id=br.id AND coalesce(jsonb_array_length(lb.json->'supersededBy'),0)=0 AND ${pendingQuestion}) THEN 5 ELSE -1 END
     WHEN br.job_rank=-3 THEN -3
     ELSE
      greatest(br.job_rank,br.batch_rank,CASE WHEN uj.job_id IS NOT NULL THEN 2 ELSE -3 END)
    END rank
   FROM base_ranks br LEFT JOIN uncovered_jobs uj ON uj.job_id=br.id`,[JSON.stringify(candidateJobIds)]) as Array<{id:string;rank:number}>;
  for(const row of rankRows)jobRanks.set(row.id,Number(row.rank));

  const pendingSources=new Set<string>();
  if([...groups.values()].some(group=>group.sources.length>0)){
   const pendingRows=await this.store.db.all(`SELECT DISTINCT a.source_id FROM memory_input_authorizations a
    WHERE a.authorized AND a.revoked_at IS NULL AND a.job_id IS NULL
    AND NOT EXISTS(SELECT 1 FROM pipeline_work_queue r JOIN material_state h ON h.id='mh:'||r.item_id AND h.kind='material_head' WHERE r.kind='material_memory_request' AND h.content_text=a.source_id AND r.content_text=a.input_key AND r.revision=a.scope AND (r.metadata_json->>'job_id') IS NOT NULL)`) as Array<{source_id:string}>;
   for(const row of pendingRows)pendingSources.add(row.source_id);
  }

  const summaries:Array<{id:string;updatedAt:string;rank:number}>=[];
  for(const group of groups.values()){
   let rank=-3;
   for(const jobId of group.jobIds){
    const value=jobRanks.get(jobId)??2;
    if(value>rank)rank=value;
   }
   if(group.sources.some(source=>pendingSources.has(source))&&2>rank)rank=2;
   summaries.push({id:group.id,updatedAt:group.updatedAt,rank});
  }
  return summaries;
 }

 private async cardStats(group:MemoryGroupEntry,captureIds:string[]=[]){
  const db=this.store.db,sources=group.sources;
  // Use the same compact pair encoding as the work package's input keys.
  const sourceManifest=`SELECT '['||to_json(a.source_id)::text||','||to_json(a.input_key)::text||']' item_key,
    CASE WHEN a.job_id IS NULL AND NOT EXISTS(
     SELECT FROM pipeline_work_queue r JOIN material_state h ON h.id='mh:'||r.item_id AND h.kind='material_head'
     WHERE r.kind='material_memory_request' AND h.content_text=a.source_id AND r.content_text=a.input_key
      AND r.revision=a.scope AND r.metadata_json->>'job_id' IS NOT NULL) THEN 'waiting' ELSE NULL END state
    FROM memory_input_authorizations a WHERE a.source_id=ANY($4::text[]) AND a.authorized AND a.revoked_at IS NULL`;
  const requestManifest=`SELECT '['||to_json(h.content_text)::text||','||to_json(r.content_text)::text||']' item_key,NULL::text state
    FROM pipeline_work_queue r JOIN material_state h ON h.id='mh:'||r.item_id AND h.kind='material_head'
    WHERE r.kind='material_memory_request' AND h.content_text=ANY($4) AND r.current`;
  const imported=`SELECT '['||to_json(a.source_id)::text||','||to_json(a.input_key)::text||']' item_key,'waiting' state
    FROM memory_input_authorizations a WHERE a.authorized AND a.revoked_at IS NULL AND a.job_id IS NULL AND a.capture_id=ANY($5::text[])
    AND NOT EXISTS(SELECT FROM job_items i WHERE i.ref=a.capture_id OR EXISTS(SELECT FROM evidence_links d
     WHERE d.owner_type='material_anchor' AND d.owner_id=i.ref AND d.target_type='item' AND d.target_id=a.capture_id AND d.role='evidence'))`;
  const plans=`SELECT p.material_id||':pending' item_key,CASE WHEN s.status='cancelled' THEN 'cancelled' ELSE 'waiting' END state
    FROM memory_input_plans p JOIN selected s ON s.id=p.job_id WHERE cardinality($4)=0
     AND coalesce(jsonb_array_length(p.json#>'{resolvedInput,evidenceIds}'),0)=0`;
  const pendingQuestion=authorityPendingQuestionSql('j.id','c.batch_id','c.idx');
  // Only the identifiers needed to group and count work belong in a list
  // projection. Never hydrate instructions, private worker output or drafts.
  const jobRows=await db.all<{id:string;created_at:Date;metadata:{
    createdAt?:string;updatedAt?:string;status?:string;evidenceIds?:unknown[];memoryIds?:unknown[];
    materialInputs?:Array<{materialId?:string;fingerprint?:string;evidenceIds?:unknown[]}>;
    materialRefs?:Record<string,unknown>;
    inputs?:Array<{materialId?:string;ref?:string;sourceId?:unknown;inputKey?:unknown}>;
    grants?:Array<{sourceId?:unknown;inputKey?:unknown}>;
  }}>(`SELECT j.id,j.created_at,jsonb_build_object(
    'createdAt',j.json->'createdAt','updatedAt',j.json->'updatedAt','status',j.status,
    'memoryIds',j.json->'memoryIds','evidenceIds',j.json->'evidenceIds','materialRefs',j.json->'materialRefs',
    'materialInputs',(SELECT jsonb_agg(jsonb_build_object('materialId',p->'materialId',
      'fingerprint',p->'fingerprint','evidenceIds',p->'evidenceIds') ORDER BY n)
      FROM jsonb_array_elements(j.json->'materialInputs') WITH ORDINALITY a(p,n)),
    'inputs',(SELECT jsonb_agg(jsonb_build_object('materialId',p->'materialId','ref',p->'ref',
      'sourceId',p->'sourceId','inputKey',p->'inputKey') ORDER BY n)
      FROM jsonb_array_elements(j.json#>'{workPackage,inputs}') WITH ORDINALITY a(p,n)),
    'grants',(SELECT jsonb_agg(jsonb_build_object('sourceId',g->'sourceId','inputKey',g->'inputKey'))
      FROM jsonb_array_elements(${grantArraySql('j')}) g)
    ) metadata FROM memory_jobs j WHERE j.id=ANY($1) ORDER BY j.id`,[group.jobIds]);
  const selectedMeta:Array<[string,string,string,string]>=[];
  const jobMemoryIds=new Set<string>();
  const baseRows:Array<{job_id:string;ref:string;material_id:string|null;item_key:string}>=[];
  for(const row of jobRows){
   const j=row.metadata;
   const createdAt=j.createdAt??row.created_at.toISOString();
   const updatedAt=j.updatedAt??row.created_at.toISOString();
   const status=j.status??'queued';
   selectedMeta.push([row.id,createdAt,updatedAt,status]);
   if(Array.isArray(j.memoryIds))for(const memId of j.memoryIds)if(memId!==null&&memId!==undefined)jobMemoryIds.add(String(memId));

   // Deduplicate raw evidenceIds keeping first ordinal.
   const rawEvidence:string[]=[];
   const seenEv=new Set<string>();
   if(Array.isArray(j.evidenceIds)){
    for(const val of j.evidenceIds){
     if(val===null||val===undefined)continue;
     const ref=String(val);
     if(!seenEv.has(ref)){seenEv.add(ref);rawEvidence.push(ref);}
    }
   }
   if(!rawEvidence.length)continue;

   const firstPinByRef=new Map<string,{materialId:string|null;itemKey:string|null}>();
   const pinMaterialsByRef=new Map<string,Set<string>>();
   if(Array.isArray(j.materialInputs)){
    for(const pin of j.materialInputs){
     if(!pin||!Array.isArray(pin.evidenceIds))continue;
     const materialId=pin.materialId!=null?String(pin.materialId):null;
     const itemKey=materialId!==null&&pin.fingerprint!==undefined&&pin.fingerprint!==null?`${materialId}:${String(pin.fingerprint)}`:null;
     for(const ev of pin.evidenceIds){
      if(ev===null||ev===undefined)continue;
      const ref=String(ev);
      if(!firstPinByRef.has(ref))firstPinByRef.set(ref,{materialId,itemKey});
      if(materialId!==null){
       let set=pinMaterialsByRef.get(ref);
       if(!set){set=new Set();pinMaterialsByRef.set(ref,set);}
       set.add(materialId);
      }
     }
    }
   }

   const workByMaterial=new Map<string,{ordinal:number;itemKey:string}>();
   const workByRef=new Map<string,{ordinal:number;itemKey:string}>();
   if(Array.isArray(j.inputs)){
    for(let ordinal=0;ordinal<j.inputs.length;ordinal++){
     const w=j.inputs[ordinal];
     if(!w)continue;
     const itemKey=JSON.stringify([w.sourceId??null,w.inputKey??null]);
     if(w.materialId!==undefined&&w.materialId!==null){
      const mid=String(w.materialId);
      if(!workByMaterial.has(mid))workByMaterial.set(mid,{ordinal,itemKey});
     }
     if(w.ref!==undefined&&w.ref!==null){
      const mref=String(w.ref);
      if(!workByRef.has(mref))workByRef.set(mref,{ordinal,itemKey});
     }
    }
   }

   const grants=j.grants??[];
   const singleGrantKey=grants.length===1?JSON.stringify([grants[0]?.sourceId??null,grants[0]?.inputKey??null]):null;
   const materialRefs=j.materialRefs&&typeof j.materialRefs==='object'?j.materialRefs:undefined;

   for(const ref of rawEvidence){
    let bestWork:{ordinal:number;itemKey:string}|undefined;
    const pinMats=pinMaterialsByRef.get(ref);
    if(pinMats){
     for(const mid of pinMats){
      const match=workByMaterial.get(mid);
      if(match&&(!bestWork||match.ordinal<bestWork.ordinal))bestWork=match;
     }
    }
    const mrefRaw=materialRefs?.[ref];
    if(mrefRaw!==undefined&&mrefRaw!==null){
     const match=workByRef.get(String(mrefRaw));
     if(match&&(!bestWork||match.ordinal<bestWork.ordinal))bestWork=match;
    }
    const fp=firstPinByRef.get(ref);
    baseRows.push({job_id:row.id,ref,material_id:fp?.materialId??null,item_key:bestWork?.itemKey??singleGrantKey??fp?.itemKey??ref});
   }
  }

  let resolvedItems:Array<[string,string,string]>;
  if(group.ancestors.length){
   const byJobMaterial=new Map<string,Map<string,string>>();
   for(const row of baseRows){
    if(!row.material_id)continue;
    let map=byJobMaterial.get(row.job_id);
    if(!map){map=new Map();byJobMaterial.set(row.job_id,map);}
    if(!map.has(row.material_id))map.set(row.material_id,row.item_key);
   }
   const ancestorsByJob=new Map<string,Array<[string,number]>>();
   for(const [jobId,ancestorId,depth] of group.ancestors){
    const list=ancestorsByJob.get(jobId)??[];
    list.push([ancestorId,depth]);ancestorsByJob.set(jobId,list);
   }
   for(const list of ancestorsByJob.values())list.sort((a,b)=>b[1]-a[1]);
   resolvedItems=baseRows.map(row=>{
    let key=row.item_key;
    if(row.material_id){
     const chain=ancestorsByJob.get(row.job_id);
     if(chain)for(const [ancestorId] of chain){
      const inherited=byJobMaterial.get(ancestorId)?.get(row.material_id);
      if(inherited){key=inherited;break;}
     }
    }
    return [row.job_id,row.ref,key];
   });
  }else{
   resolvedItems=baseRows.map(row=>[row.job_id,row.ref,row.item_key]);
  }

  const sql=`WITH selected AS MATERIALIZED (
    SELECT value->>0 id,value->>1 created_at,value->>2 updated_at,value->>3 status
    FROM jsonb_array_elements($1::jsonb)
   ),
   job_items AS MATERIALIZED (
    SELECT value->>0 job_id,value->>1 ref,value->>2 item_key
    FROM jsonb_array_elements($2::jsonb)
   ),
   leaf_batch_fields AS MATERIALIZED (
    SELECT b.id,b.job_id,
     (b.json->>'status') status,
     (b.json->>'contextFeedbackChildId') fb_child,
     coalesce(jsonb_array_length(b.json->'coverage'),0) cov_len,
     CASE WHEN coalesce(jsonb_array_length(b.json->'coverage'),0)>0 THEN b.json->'coverage' ELSE coalesce(b.json->'evidenceRanges','[]'::jsonb) END cov_json
    FROM selected s JOIN memory_batches b ON b.job_id=s.id
    WHERE coalesce(jsonb_array_length(b.json->'supersededBy'),0)=0
   ),
   raw_coverage AS MATERIALIZED (
    SELECT b.id batch_id,b.job_id,b.status batch_status,b.fb_child,b.cov_len,c.position-1 idx,
     (c.value->>'id') ref,(c.value->>'state') cstate
    FROM leaf_batch_fields b,jsonb_array_elements(b.cov_json) WITH ORDINALITY c(value,position)
   ),
   batch_cov_issue AS (
    SELECT batch_id,
     max(CASE WHEN cov_len>0 AND (cstate IN ('needs_owner_input','stale','failed') OR (cstate='needs_context' AND fb_child IS NULL)) THEN 1 ELSE 0 END) has_issue
    FROM raw_coverage GROUP BY batch_id
   ),
   leaf_batches AS MATERIALIZED (
    SELECT b.id,b.job_id,
     CASE WHEN b.status IN ('running','pausing') THEN 6
      WHEN b.status='completed' AND coalesce(i.has_issue,0)=0 THEN 0
      ELSE 2 END rank
    FROM leaf_batch_fields b LEFT JOIN batch_cov_issue i ON i.batch_id=b.id
   ),
   coverage AS MATERIALIZED (
    SELECT batch_id,job_id,idx,ref,
     CASE WHEN batch_status='superseded' THEN 'superseded'
      WHEN cov_len>0 THEN CASE cstate WHEN 'checked' THEN 'completed' WHEN 'no_candidates' THEN 'completed' WHEN 'needs_context' THEN 'needs_input' WHEN 'needs_owner_input' THEN 'needs_input' WHEN 'pending' THEN 'waiting' ELSE coalesce(cstate,'waiting') END
      ELSE CASE batch_status WHEN 'completed' THEN 'completed' WHEN 'failed' THEN 'failed' WHEN 'running' THEN 'running' WHEN 'cancelled' THEN 'cancelled' WHEN 'superseded' THEN 'superseded' ELSE 'waiting' END END state
    FROM raw_coverage
    WHERE NOT (fb_child IS NOT NULL AND coalesce(cstate,'')='needs_context')
   ),
   all_outputs(memory_id) AS (
    SELECT value FROM jsonb_array_elements_text($3::jsonb)
    UNION SELECT CAST(o.value AS TEXT) FROM selected s JOIN memory_batches b ON b.job_id=s.id AND jsonb_array_length(b.json->'memoryIds')>0,jsonb_array_elements_text(b.json->'memoryIds') o
   ),
   records AS (
    SELECT i.item_key,CASE WHEN j.status='cancelled' AND coalesce(c.state,'')!='completed' THEN CASE WHEN ${pendingQuestion} THEN 'needs_input' ELSE 'cancelled' END ELSE coalesce(c.state,CASE WHEN NOT EXISTS(SELECT 1 FROM leaf_batches b WHERE b.job_id=j.id) AND j.status!='completed' THEN CASE j.status WHEN 'queued' THEN 'waiting' WHEN 'waiting_for_model' THEN 'needs_input' WHEN 'waiting_for_input' THEN 'needs_input' WHEN 'paused' THEN 'needs_input' WHEN 'pausing' THEN 'running' ELSE j.status END ELSE 'waiting' END) END state
    FROM selected j JOIN job_items i ON i.job_id=j.id LEFT JOIN coverage c ON c.job_id=i.job_id AND c.ref=i.ref
    UNION ALL ${sourceManifest} UNION ALL ${requestManifest} UNION ALL ${imported} UNION ALL ${plans}
   ),
   items AS (
    SELECT item_key,CASE WHEN max(${publicRankSql('state')})>0 THEN max(${publicRankSql('state')}) WHEN count(state)=0 THEN 2 WHEN count(*) FILTER(WHERE ${publicRankSql('state')}=-1)>0 THEN -1 WHEN min(${publicRankSql('state')})=-3 AND max(${publicRankSql('state')})=-3 THEN -3 WHEN min(${publicRankSql('state')})=-2 AND max(${publicRankSql('state')})=-2 THEN -2 ELSE 0 END rank
    FROM records GROUP BY item_key
   ),
   states AS (
    SELECT rank FROM items UNION ALL SELECT ${memoryRankSql('status')} FROM selected WHERE status!='completed'
   )
   SELECT (SELECT min(created_at) FROM selected) created_at,(SELECT max(updated_at) FROM selected) updated_at,
    (SELECT count(*) FROM items) total,(SELECT count(*) FROM items WHERE rank=0) completed,(SELECT count(*) FROM items WHERE rank=3) failed,(SELECT count(*) FROM items WHERE rank=5) needs_input,(SELECT count(*) FROM items WHERE rank=-2) excluded,
    (SELECT CASE WHEN max(rank)>0 THEN max(rank) WHEN count(*) FILTER(WHERE rank=-1)>0 THEN -1 WHEN min(rank)=-3 AND max(rank)=-3 THEN -3 WHEN min(rank)=-2 AND max(rank)=-2 THEN -2 ELSE 0 END FROM states) rank,
    (SELECT count(DISTINCT ref) FROM job_items) evidence,
    (SELECT count(DISTINCT o.memory_id) FROM all_outputs o JOIN memories m ON m.id=o.memory_id) memories,
    (SELECT count(*) FROM leaf_batches) branches,
    (SELECT count(*) FROM leaf_batches b JOIN selected s ON s.id=b.job_id WHERE b.rank=6 AND s.status!='cancelled') running_branches,
    (SELECT count(*) FROM leaf_batches WHERE rank=0) completed_branches,
    (SELECT array_agg('memory:'||id ORDER BY created_at,id) FROM (SELECT id,created_at FROM selected ORDER BY created_at,id LIMIT 100)) operations`;
  const row=(await db.get(sql,[JSON.stringify(selectedMeta),JSON.stringify(resolvedItems),JSON.stringify([...jobMemoryIds]),sources,captureIds]))!;
  return {createdAt:String(row.created_at),updatedAt:String(row.updated_at),rank:Number(row.rank??2),total:Number(row.total),completed:Number(row.completed),failed:Number(row.failed),needsInput:Number(row.needs_input),excluded:Number(row.excluded),evidence:Number(row.evidence),memories:Number(row.memories),branches:Number(row.branches),runningBranches:Number(row.running_branches),completedBranches:Number(row.completed_branches),operations:(row.operations??[]) as string[]};
 }

 /** Resolve links against the current owner projection. Never take membership
  * from a caller-supplied list of sources or expand a question to its whole source. */
 private async resolveMemoryGroup(id:string):Promise<Pick<MemoryGroupEntry,'jobIds'|'sources'>|undefined>{
  const groups=await this.memoryGroups();
  if(legacySourceGroup.test(id)){
   // Previously issued links embedded the complete sorted component.
   return [...groups.values()].find(group=>group.sources.length>1&&
    'memory-sources:'+Buffer.from(JSON.stringify(group.sources)).toString('base64url')===id);
  }
  // Older questions used the operation ID itself. Both forms designate
  // the asking job and its continuations, which can span multiple groups.
  const root=/^memory(?:-family)?:(.+)$/.exec(id)?.[1];
  if(root){
   const jobIds:string[]=[];
   for(const group of groups.values()){
    if(group.jobIds.includes(root))jobIds.push(root);
    for(const [child,ancestor] of group.ancestors)if(ancestor===root)jobIds.push(child);
   }
   if(jobIds.includes(root))return {jobIds,sources:[]};
  }
  return groups.get(id);
 }

 private async memoryGroupData(id:string){
  const group=await this.resolveMemoryGroup(id);if(!group)return;
  const jobs=(await this.store.db.all('SELECT json::text FROM memory_jobs WHERE id IN (SELECT value FROM jsonb_array_elements_text($1::jsonb)) ORDER BY created_at,id',[JSON.stringify(group.jobIds)])).map(row=>decodeMemoryJob(String(row.json)));
  return {jobs,sources:group.sources};
 }

 private async memoryGroup(id:string,jobs:ActivityJob[],sources:string[]):Promise<WorkActivity> {
  const importId=id.startsWith('memory-import:')?id.slice('memory-import:'.length):undefined,imported=importId?await this.importJob(importId):undefined;
  const items=new Map<string,WorkState[]>(),branches:WorkBranch[]=[],memories=new Set<string>(),evidence=new Set<string>(),operations:string[]=[],pending=new Set<string>();
  const receiptKey=(sourceId:string,inputKey:string)=>JSON.stringify([sourceId,inputKey]);
  const requests=await this.store.db.all("SELECT r.item_id AS material_id,r.content_text AS input_key,r.revision AS scope,(r.metadata_json->>'job_id') AS job_id,r.current AS auto_authorized,h.content_text AS source_id FROM pipeline_work_queue r JOIN material_state h ON h.id='mh:'||r.item_id AND h.kind='material_head' WHERE r.kind='material_memory_request' AND ((r.metadata_json->>'job_id') IN (SELECT value FROM jsonb_array_elements_text($1::jsonb)) OR h.content_text IN (SELECT value FROM jsonb_array_elements_text($2::jsonb)))",[JSON.stringify(jobs.map(job=>job.id)),JSON.stringify(importId?[]:sources)]);
  const grantCaptures=new Map<string,string>();
  // Authorizations are the input manifest, so inputs not yet assigned to jobs remain visible.
  if(!importId)for(const sourceId of sources)for(const row of await this.store.db.all('SELECT input_key,scope,job_id,capture_id FROM memory_input_authorizations WHERE source_id=$1 AND authorized AND revoked_at IS NULL',[sourceId])){const key=receiptKey(sourceId,String(row.input_key));items.set(key,[]);if(!row.job_id&&!requests.some(request=>request.source_id===sourceId&&request.input_key===row.input_key&&request.scope===row.scope&&request.job_id))pending.add(key);if(row.capture_id)grantCaptures.set(String(row.capture_id),key);}
  for(const row of requests)if(sources.includes(String(row.source_id))&&row.auto_authorized)items.set(receiptKey(String(row.source_id),String(row.input_key)),[]);
  for(const job of jobs){
   const batches=(await this.store.db.all('SELECT json::text FROM memory_batches WHERE job_id=$1 ORDER BY idx',[job.id])).map(row=>decodeMemoryBatch(String(row.json))).filter(batch=>!batch.supersededBy?.length);
   operations.push('memory:'+job.id);job.evidenceIds.forEach(ref=>evidence.add(ref));job.memoryIds.forEach(ref=>memories.add(ref));
   const grants=job.automaticGrants??(job.automaticGrant?[job.automaticGrant]:[]);
   const pinByEvidence=new Map((job.materialInputs??[]).flatMap(pin=>pin.evidenceIds.map(ref=>[ref,pin] as const)));
   const identity=(ref:string,inputKey?:string)=>{
    const pin=pinByEvidence.get(ref),input=job.workPackage?.inputs?.find(input=>input.materialId===pin?.materialId||input.ref===job.materialRefs?.[ref]);
    if(input)return receiptKey(input.sourceId,input.inputKey);
    if(job.continuationOf&&pin){
     const seen=new Set<string>();let parent=jobs.find(value=>value.id===job.continuationOf);
     while(parent&&!seen.has(parent.id)){
      seen.add(parent.id);const original=parent.workPackage?.inputs?.find(value=>value.materialId===pin.materialId);if(original)return receiptKey(original.sourceId,original.inputKey);
      const selected=parent.materialInputs?.find(value=>value.materialId===pin.materialId);if(selected)return selected.materialId+':'+selected.fingerprint;
      parent=jobs.find(value=>value.id===parent!.continuationOf);
     }
    }
    const request=requests.find(row=>row.job_id===job.id&&row.material_id===pin?.materialId);
    if(request)return receiptKey(String(request.source_id),String(request.input_key));
    const raw=grantCaptures.get(ref);if(raw)return raw;
    const grant=grants.length===1?grants[0]:inputKey?grants.find(grant=>grant.inputKey===inputKey):undefined;
    if(grant)return receiptKey(grant.sourceId,grant.inputKey);
    return pin?pin.materialId+':'+pin.fingerprint:ref;
   };
   for(const ref of job.evidenceIds)if(!items.has(identity(ref)))items.set(identity(ref),[]);
   for(const batch of batches){
    batch.memoryIds.forEach(id=>memories.add(id));
    const coverage=batch.coverage?.length?await asyncFlatMap(batch.coverage,async (entry,ordinal)=>{
      if(entry.state==='needs_context'&&batch.contextFeedbackChildId)return [];
      const awaiting=job.status==='cancelled'&&job.cancellationCause==='authority'&&entry.state==='needs_owner_input'&&entry.questionId&&await this.pendingQuestion(job.id,batch.id,ordinal);
      return [{ref:entry.id,inputKey:entry.inputKey,state:awaiting?'needs_input' as WorkState:job.status==='cancelled'&&!['checked','no_candidates'].includes(entry.state)?'cancelled' as WorkState:batch.status==='superseded'?'superseded' as WorkState:entry.state==='checked'||entry.state==='no_candidates'?'completed' as WorkState:entry.state==='needs_context'||entry.state==='needs_owner_input'?'needs_input' as WorkState:state(entry.state)}];
    }):batch.evidenceRanges.map(range=>({ref:range.id,inputKey:undefined,state:job.status==='cancelled'&&batch.status!=='completed'?'cancelled' as WorkState:state(batch.status)}));
    for(const entry of coverage){const key=identity(entry.ref,entry.inputKey),values=items.get(key)??[];values.push(entry.state);items.set(key,values);}
    const unique=[...new Set(coverage.map(entry=>identity(entry.ref,entry.inputKey)))],resolved=unique.map(key=>aggregate(coverage.filter(entry=>identity(entry.ref,entry.inputKey)===key).map(entry=>entry.state)));
    branches.push({id:batch.id,title:batch.workerGoal??job.workPackage?.goal??moteText('整理第 {0} 组资料',batch.index+1),state:job.status==='cancelled'&&job.cancellationCause==='authority'&&resolved.includes('needs_input')?'needs_input':job.status==='cancelled'&&(batch.status!=='completed'||resolved.includes('cancelled'))?'cancelled':state(batch.status)==='completed'&&resolved.includes('needs_input')?'needs_input':state(batch.status),progress:{mode:'determinate',unit:'records',total:unique.length,completed:resolved.filter(value=>value==='completed').length,failed:resolved.filter(value=>value==='failed').length,needsInput:resolved.filter(value=>value==='needs_input').length,excluded:resolved.filter(value=>value==='excluded').length},artifactIds:await asyncFilter(batch.memoryIds,async memoryId=>Boolean(await this.store.db.get('SELECT 1 FROM memories WHERE id=$1',[memoryId]))),operationId:'memory:'+job.id});
   }
   // A queued input plan or an input without ranges must not count as completed.
   if(!batches.length)for(const ref of job.evidenceIds)items.get(identity(ref))!.push(state(job.status)==='completed'?'waiting':state(job.status));
   if(!sources.length)for(const row of await this.store.db.all('SELECT json::text FROM memory_input_plans WHERE job_id=$1',[job.id])){
    const plan=JSON.parse(String(row.json)) as {materialId:string;resolvedInput?:{fingerprint:string;evidenceIds:string[]};batchIds?:string[];coveredByBatchId?:string};
    if(!plan.resolvedInput?.evidenceIds.length)items.set(plan.materialId+':pending',job.status==='cancelled'?['cancelled']:[]);
   }
  }
  // Import scope is the owner's saved manifest. Source-wide receipts and
  // source connections established by another import never enlarge this goal.
  if(imported?.captureIds?.length){
   const refs=[...evidence],lineage=(await this.store.db.all("SELECT DISTINCT target_id AS evidence_id FROM evidence_links WHERE owner_type='material_anchor' AND target_type='item' AND role='evidence' AND owner_id IN (SELECT value FROM jsonb_array_elements_text($1::jsonb))",[JSON.stringify(refs)])).map(row=>String(row.evidence_id));
   const selected=new Set([...refs,...lineage]);
   for(const row of await this.store.db.all('SELECT source_id,input_key,capture_id FROM memory_input_authorizations WHERE authorized AND revoked_at IS NULL AND job_id IS NULL AND capture_id IN (SELECT value FROM jsonb_array_elements_text($1::jsonb))',[JSON.stringify(imported.captureIds)]))if(!selected.has(String(row.capture_id))){const key=receiptKey(String(row.source_id),String(row.input_key));items.set(key,['waiting']);}
  }
  for(const key of pending){const values=items.get(key)??[];values.push('waiting');items.set(key,values);}
  const resolved=[...items.values()].map(values=>aggregate(values)),completed=resolved.filter(value=>value==='completed').length;
  const progress:WorkProgress={mode:'determinate',unit:'records',total:items.size,completed,failed:resolved.filter(value=>value==='failed').length,needsInput:resolved.filter(value=>value==='needs_input').length,excluded:resolved.filter(value=>value==='excluded').length};
  const status=aggregate([...resolved,...jobs.filter(job=>state(job.status)!=='completed').map(job=>state(job.status))]),createdAt=jobs[0].createdAt,updatedAt=jobs.reduce((latest,job)=>latest>job.updatedAt?latest:job.updatedAt,createdAt);
  for(const memoryId of memories)if(!await this.store.db.get('SELECT 1 FROM memories WHERE id=$1',[memoryId]))memories.delete(memoryId);
  const artifacts:WorkArtifact[]=memories.size?[{id:id+':memories',kind:'memory',title:moteText('已保存 {0} 条记忆',memories.size),count:memories.size,ref:'memories'}]:[];
  return {id,kind:'memory',goal:imported?moteText('整理 {0} 的记忆',imported.name):sources.length?moteText('整理 {0} 的记忆',(await asyncMap(sources,async source=>await this.sourceName(source))).join(' · ')):jobs[0].workPackage?.goal??moteText('整理所选资料的记忆'),state:status,createdAt,updatedAt,progress,branches,artifacts,evidence:{count:evidence.size,refs:[...evidence].slice(0,50)},events:lifecycleEvents(id,status,createdAt,updatedAt),destination:'memories',technical:{operationIds:operations.slice(0,100)}};
 }

 private async memoryList(group:MemoryGroupEntry):Promise<WorkActivity> {
  const id=group.id,sources=group.sources;
  const imported=id.startsWith('memory-import:')?await this.importJob(id.slice('memory-import:'.length)):undefined;
  const summary=await this.cardStats(group,imported?.captureIds),status=({6:'running',5:'needs_input',4:'stale',3:'failed',2:'waiting',0:'completed','-1':'cancelled','-2':'excluded','-3':'superseded'} as Record<string,WorkState>)[summary.rank]??'waiting';
  return {id,kind:'memory',goal:imported?moteText('整理 {0} 的记忆',imported.name):sources.length?moteText('整理 {0} 的记忆',(await asyncMap(sources,async source=>await this.sourceName(source))).join(' · ')):moteText('整理所选资料的记忆'),state:status,createdAt:summary.createdAt,updatedAt:summary.updatedAt,
   progress:{mode:'determinate',unit:'records',total:summary.total,completed:summary.completed,failed:summary.failed,needsInput:summary.needsInput,excluded:summary.excluded},branches:[],branchCounts:{total:summary.branches,running:summary.runningBranches,completed:summary.completedBranches},
   artifacts:summary.memories?[{id:id+':memories',kind:'memory',title:moteText('已保存 {0} 条记忆',summary.memories),count:summary.memories,ref:'memories'}]:[],evidence:{count:summary.evidence,refs:[]},events:[],destination:'memories',technical:{operationIds:summary.operations}};
 }

 private async operation(operation:OperationSummary):Promise<WorkActivity> {
  const id=operation.id,rawId=id.slice(id.indexOf(':')+1),createdAt=new Date(operation.createdAt).toISOString(),updatedAt=new Date(operation.updatedAt).toISOString();
  let status=state(operation.state),goal=moteText(goalKeys[operation.kind]??moteText('整理上下文')),progress:WorkProgress={mode:'semantic',stage:status==='completed'?'finished':status==='running'?'organizing':'preparing'},artifacts:WorkArtifact[]=[],events=lifecycleEvents(id,status,createdAt,updatedAt),refs:string[]=[],runId:string|undefined;
  if(operation.title){
   if(operation.kind==='file')goal=moteText('整理 {0}',operation.title);
   else if(operation.kind==='material-index')goal=moteText('索引 {0}',operation.title);
   else if(operation.kind==='recording-sync')goal=moteText('同步 {0} 的录音',operation.title);
   else if(operation.kind==='material-organizer')goal=moteText('整理 {0} 的资料',operation.title);
  }
  if(operation.kind==='import'){
   const job=await this.importJob(rawId);if(job){goal=moteText('导入 {0}',job.name);status=state(job.status);progress=job.progress.total>0?{mode:'determinate',unit:'records',total:job.progress.total,completed:job.progress.processed,failed:job.status==='failed'?Math.max(0,job.progress.total-job.progress.processed):0,needsInput:job.status==='awaiting_confirmation'?Math.max(0,job.progress.total-job.progress.processed):0,excluded:0}:{mode:'semantic',stage:job.status==='preparing'?'planning':job.status==='completed'?'finished':'preparing'};refs=job.captureIds;artifacts=job.progress.imported?[{id:id+':records',kind:'import',title:moteText('已归档 {0} 条资料',job.progress.imported),count:job.progress.imported,ref:'imports'}]:[];}
  }else if(operation.kind==='query'||operation.kind==='insight'){
   const run=await this.json<{id:string;status:string;events:WorkQueryEvent[];turnId?:string;conversationId?:string;resultRunId?:string}> (operation.kind==='query'?'query_runs':'insight_runs',rawId);
   if(run){let resultSaved=false;runId=run.resultRunId??run.id;status=state(run.status);progress=queryWorkProgress(run.events,status==='completed');
    if(run.turnId){const turn=await this.json<{question:string;result?:{citations:{id:string}[];runId:string};evidenceDeleted?:boolean}>('conversation_turns',run.turnId);if(turn&&!turn.evidenceDeleted){goal=turn.question;resultSaved=Boolean(turn.result);refs=turn.result?.citations.map(citation=>citation.id)??[];runId=turn.result?.runId??runId;}}
    if(operation.kind==='insight'&&run.resultRunId)resultSaved=Boolean(await this.json('insights',run.resultRunId));
    if(status==='completed'&&resultSaved)artifacts=[{id:run.turnId??run.resultRunId??run.id,kind:operation.kind==='query'?'answer':'insight',title:operation.kind==='query'?moteText('回答已归档'):moteText('生活回顾已保存'),ref:run.turnId??run.resultRunId,...(run.conversationId?{href:pageHash('chat',{conversation:run.conversationId})}:{})}];
    events=[...events,...run.events.filter(event=>event.message).map((event,index)=>({id:id+':public:'+index,type:'plan.updated' as const,at:event.at,summary:event.message}))];
   }
  }else if(operation.total>0){
   const scheduled=Math.max(0,operation.total-operation.notScheduled);
   if(scheduled>0){
    progress={mode:'determinate',unit:'steps',total:scheduled,completed:operation.counts.succeeded,failed:operation.counts.failed,needsInput:operation.counts.blocked,excluded:operation.notScheduled};
   }
  }
  return {id,kind:operation.kind,goal,state:status,...(operation.waitingReason?{waitingReason:operation.waitingReason}:{}),createdAt,updatedAt,progress,branches:[],artifacts,evidence:{count:refs.length,refs:refs.slice(0,50),...(runId?{runId}:{})},events,destination:id.startsWith('workflow:actions:')?'actions':destinations[operation.kind]??'timeline',technical:{operationIds:[id],...(runId?{runId}:{})}};
 }

 private async queryRun(id:string):Promise<WorkActivity> {
  const run=await this.json<{id:string;operationId?:string;status:string;createdAt:string;updatedAt:string;events:WorkQueryEvent[];turnId?:string;conversationId?:string}>('query_runs',id);
  if(!run)throw new StoreError('Work activity not found',404);
  const operationId=run.operationId||'query:'+run.id,status=state(run.status),progress=queryWorkProgress(run.events,status==='completed');
  let goal=moteText(goalKeys.query),resultSaved=false,refs:string[]=[],runId:string=run.id;
  if(run.turnId){const turn=await this.json<{question:string;result?:{citations:{id:string}[];runId:string};evidenceDeleted?:boolean}>('conversation_turns',run.turnId);if(turn&&!turn.evidenceDeleted){goal=turn.question;resultSaved=Boolean(turn.result);refs=turn.result?.citations.map(citation=>citation.id)??[];runId=turn.result?.runId??runId;}}
  const artifacts:WorkArtifact[]=status==='completed'&&resultSaved?[{id:run.turnId??run.id,kind:'answer',title:moteText('回答已归档'),ref:run.turnId,...(run.conversationId?{href:pageHash('chat',{conversation:run.conversationId})}:{})}]:[];
  const events=[...lifecycleEvents(operationId,status,run.createdAt,run.updatedAt),...run.events.filter(event=>event.message).map((event,index)=>({id:operationId+':public:'+index,type:'plan.updated' as const,at:event.at,summary:event.message}))];
  return {id:operationId,kind:'query',goal,state:status,createdAt:run.createdAt,updatedAt:run.updatedAt,progress,branches:[],artifacts,evidence:{count:refs.length,refs:refs.slice(0,50),runId},events,destination:'ask',technical:{operationIds:[operationId],runId}};
 }

 /** Exact host identities only. This deliberately reports partial coverage: historical
  * query reads and processors without durable relationships are not guessed from text. */
 private async relatedScope(args:{materialId?:string;sourceId?:string}){
  if(!args.materialId&&!args.sourceId)return;
  const materials="SELECT h.item_id AS id FROM material_state h,related_scope s WHERE h.kind='material_head' AND (h.item_id=s.material_id OR s.source_id IS NOT NULL AND h.content_text=s.source_id)";
  const members="SELECT substr(m.target_id,9) id FROM evidence_links m JOIN related_materials h ON h.id=(m.metadata_json->>'material_id') WHERE m.owner_type='material_rev' AND m.target_type='capture' AND m.target_id LIKE 'capture:%'";
  const captures="SELECT c.id FROM items c,related_scope s WHERE c.fingerprint IS NOT NULL AND c.deleted_at IS NULL AND s.source_id IS NOT NULL AND c.payload_json#>>'{provenance,sourceId}'=s.source_id";
  const imports=" UNION SELECT 'import:'||substr(j.key,12) FROM runtime_state j,jsonb_array_elements_text(j.value::jsonb->'captureIds') c WHERE j.key LIKE 'import_job:%' AND c.value IN (SELECT id FROM related_captures)";
  const baseCtes=`related_scope AS (SELECT $1::text material_id,$2::text source_id),related_materials AS (${materials}),related_captures AS (${members} UNION ${captures})`;
  const parameters:[string|null,string|null]=[args.materialId??null,args.sourceId??null];
  const jobIds=new Set<string>();
  {
   const relatedEvidenceCte="related_evidence AS (SELECT id FROM related_captures UNION SELECT me.content_text FROM material_state me JOIN related_materials m ON m.id=me.item_id WHERE me.kind='material_evidence')";
   const jobQueries=[
    "SELECT j.id job_id FROM memory_jobs j,jsonb_array_elements_text(j.json->'evidenceIds') e WHERE CAST(e.value AS TEXT) IN (SELECT id FROM related_evidence)",
    `SELECT j.id job_id FROM memory_jobs j,jsonb_array_elements(${grantArraySql('j')}) g,related_scope s WHERE s.source_id IS NOT NULL AND (g.value->>'sourceId')=s.source_id`,
   ];
   jobQueries.push("SELECT (r.metadata_json->>'job_id') FROM pipeline_work_queue r JOIN related_materials m ON m.id=r.item_id WHERE r.kind='material_memory_request' AND (r.metadata_json->>'job_id') IS NOT NULL");
   for(const row of await this.store.db.all(`WITH ${baseCtes},${relatedEvidenceCte},related_jobs AS (${jobQueries.join(' UNION ')}) SELECT DISTINCT job_id FROM related_jobs`,parameters))jobIds.add(String(row.job_id));
  }
  return {
   jobIds,
   sql:`${baseCtes},related_operations AS (
    SELECT e.operation_id id FROM jobs e,related_scope s
    WHERE (e.input->>'materialId') IN (SELECT id FROM related_materials) OR (e.input->>'sourceId')=s.source_id OR (e.input->>'captureId') IN (SELECT id FROM related_captures)
    UNION
    SELECT (a.value->>'op') id FROM jobs e,jsonb_array_elements(e.ancestors_json) a,related_scope s
    WHERE e.ancestors_json!='[]' AND ((e.input->>'materialId') IN (SELECT id FROM related_materials) OR (e.input->>'sourceId')=s.source_id OR (e.input->>'captureId') IN (SELECT id FROM related_captures))${imports})`,
   parameters,
  };
 }

 async page(args:{state?:'active'|'running'|'waiting'|'attention'|'completed';kind?:string;cursor?:number;limit?:number;materialId?:string;sourceId?:string}={}):Promise<WorkActivityPage> {
  const related=await this.relatedScope(args);
  const groups=await this.memoryGroups(related?.jobIds,args.sourceId);
  const memorySummaries=await this.memoryGroupSummaries(groups);
  const queryRunsSql=`SELECT coalesce(json->>'operationId','query:'||id) id,id lookup_id,'query' category,'query' kind,
    (json->>'updatedAt')::timestamptz updated_at,${rankSql("json->>'status'")} rank FROM query_runs`;
  const filter=args.state==='running'?'rank=6':args.state==='waiting'?'rank=2':args.state==='active'?'rank IN (2,6)':args.state==='attention'?'rank IN (3,4,5)':args.state==='completed'?'rank<=0':'1=1',start=args.cursor??0,limit=args.limit??20;
  const orderBy=args.state==='active'?'rank DESC,updated_at DESC,id':'updated_at DESC,id';
  const scopeFilters=[
   ...(related?["(category='memory' OR id IN (SELECT id FROM related_operations))"]:[]),
   '($4::text IS NULL OR kind=$4)',
  ];
  const baseCte=`WITH ${related?related.sql+',':'filters AS (SELECT $1::text,$2::text),'}memory(id,lookup_id,category,kind,updated_at,rank) AS (
    SELECT value->>'id',value->>'id','memory','memory',(value->>'updatedAt')::timestamptz,(value->>'rank')::int FROM jsonb_array_elements($3::jsonb)
   ), queries(id,lookup_id,category,kind,updated_at,rank) AS (${queryRunsSql}), op_members AS (${OPERATION_MEMBERSHIP_CTE_SQL}), operation_grouped AS (
    SELECT ${OPERATION_PROGRESS_SELECT_SQL} FROM op_members m WHERE (m.operation_id<'memory:' OR m.operation_id>='memory;') GROUP BY m.operation_id
   ), operation_projected AS MATERIALIZED (
    SELECT *,${OPERATION_STATE_CASE_SQL} AS state,split_part(id,':',1) AS kind FROM operation_grouped
   ), candidates AS (
    SELECT * FROM memory UNION ALL SELECT * FROM queries UNION ALL
    SELECT p.id,p.id,'operation',p.kind,to_timestamp(p.updated_at/1000.0),${rankSql('p.state')} FROM operation_projected p WHERE NOT EXISTS(SELECT 1 FROM queries q WHERE q.id=p.id)
   ), scoped AS MATERIALIZED (
    SELECT * FROM candidates${scopeFilters.length?' WHERE '+scopeFilters.join(' AND '):''}
   )`;
  const baseParams=[...(related?.parameters??[null,null]),JSON.stringify(memorySummaries),args.kind??null];
  const pageOrderBy=args.state==='active'?'r.rank DESC,r.updated_at DESC,r.id':'r.updated_at DESC,r.id';
  const combined=await this.store.db.get(`${baseCte}, page_rows AS (
    SELECT id,lookup_id,category,rank,updated_at FROM scoped WHERE ${filter} ORDER BY ${orderBy} LIMIT $5 OFFSET $6
   )
   SELECT
    (SELECT COALESCE(SUM(CASE WHEN rank=6 THEN 1 ELSE 0 END),0) FROM scoped) AS running,
    (SELECT COALESCE(SUM(CASE WHEN rank=2 THEN 1 ELSE 0 END),0) FROM scoped) AS waiting,
    (SELECT COALESCE(SUM(CASE WHEN rank IN (3,4,5) THEN 1 ELSE 0 END),0) FROM scoped) AS attention,
    (SELECT COALESCE(SUM(CASE WHEN rank<=0 THEN 1 ELSE 0 END),0) FROM scoped) AS completed,
    (SELECT coalesce(jsonb_agg(jsonb_build_object(
      'id',id,'lookup_id',lookup_id,'category',category,
      'op_created_at',op_created_at,'op_updated_at',op_updated_at,'total',total,'not_scheduled',not_scheduled,
      'waiting',waiting,'running',running,'blocked',blocked,'succeeded',succeeded,'failed',failed,'cancelled',cancelled,'superseded',superseded,
      'op_state',op_state,'op_kind',op_kind
    )),'[]') FROM (
      SELECT r.id,r.lookup_id,r.category,
       p.created_at AS op_created_at,p.updated_at AS op_updated_at,p.total,p.not_scheduled,p.waiting,p.running,p.blocked,p.succeeded,p.failed,p.cancelled,p.superseded,p.state AS op_state,p.kind AS op_kind
      FROM page_rows r LEFT JOIN operation_projected p ON r.category='operation' AND p.id=r.id
      ORDER BY ${pageOrderBy}
    )) AS page_json`,[...baseParams,limit+1,start]) as Record<string,unknown>|undefined;
  const counts:WorkActivityCounts={running:Number(combined?.running??0),waiting:Number(combined?.waiting??0),attention:Number(combined?.attention??0),completed:Number(combined?.completed??0)};
  const rows=(combined?.page_json??[]) as Array<Record<string,unknown>>;
  const items=await asyncMap(rows.slice(0,limit),async row=>{
   let work:WorkActivity;
   if(row.category==='memory')return await this.memoryList(groups.get(String(row.id))!);
   else if(row.category==='query')work=await this.queryRun(String(row.lookup_id));
   else work=await this.operation(await this.operations.summaryFromRow({id:row.id,kind:row.op_kind,state:row.op_state,total:row.total,not_scheduled:row.not_scheduled,waiting:row.waiting,running:row.running,blocked:row.blocked,succeeded:row.succeeded,failed:row.failed,cancelled:row.cancelled,superseded:row.superseded,created_at:row.op_created_at,updated_at:row.op_updated_at}));
   return {...work,branchCounts:{total:work.branches.length,running:work.branches.filter(branch=>branch.state==='running').length,completed:work.branches.filter(branch=>branch.state==='completed').length},branches:[],evidence:{...work.evidence,refs:[]},events:[]};
  });
  return {items,nextCursor:rows.length>limit?start+limit:null,counts,...(related?{relation:{coverage:'partial' as const,...(args.materialId?{materialId:args.materialId}:{}),...(args.sourceId?{sourceId:args.sourceId}:{})}}:{})};
 }

 /** Only identifiers from persisted job/batch output receipts. Replanning a
  * batch does not erase an already-saved result. Content still requires its
  * own authorized Memory reader. */
 async memoryResults(id:string,cursor:string|undefined,limit:number){
  const group=await this.resolveMemoryGroup(id);if(!group)throw new StoreError('Work activity not found',404);
  const jobs=JSON.stringify(group.jobIds);
  const from=`WITH selected(id) AS (SELECT value FROM jsonb_array_elements_text($1::jsonb)), raw_outputs(memory_id) AS (
   SELECT CAST(o.value AS TEXT) FROM selected s JOIN memory_jobs j ON j.id=s.id,jsonb_array_elements_text(j.json->'memoryIds') o
   UNION
   SELECT CAST(o.value AS TEXT) FROM selected s JOIN memory_batches b ON b.job_id=s.id,jsonb_array_elements_text(b.json->'memoryIds') o
  ), present(id) AS (
   SELECT DISTINCT o.memory_id FROM raw_outputs o JOIN memories m ON m.id=o.memory_id
  )`;
  const total=Number((await this.store.db.get(`${from} SELECT count(*) total FROM present`,[jobs]))!.total);
  const rows=(await this.store.db.all(`${from} SELECT id FROM present WHERE id>$2 ORDER BY id LIMIT $3`,[jobs,cursor??'',limit+1])).map(row=>String(row.id));
  const ids=rows.slice(0,limit);return {ids,total,nextCursor:rows.length>limit?ids[ids.length-1]:null};
 }

 async detail(id:string,cursor=0,limit=50):Promise<WorkActivity> {
  let work:WorkActivity;
  const rawQueryId=id.startsWith('query:')?id.slice(6):undefined;
  if(rawQueryId&&await this.store.db.get('SELECT 1 FROM query_runs WHERE id=$1',[rawQueryId])){
   work=await this.queryRun(rawQueryId);
  }else{
   const group=/^memory(?::|-family:|-import:|-sources?:)/.test(id)?await this.memoryGroupData(id):undefined;
   if(group)work=await this.memoryGroup(id,group.jobs,group.sources);
   else if(id.startsWith('memory-family:')||id.startsWith('memory-sources:'))throw new StoreError('Work activity not found',404);
   else work=await this.operation((await this.operations.detail(id,0,1)).operation);
  }
  return {...work,branchCounts:{total:work.branches.length,running:work.branches.filter(branch=>branch.state==='running').length,completed:work.branches.filter(branch=>branch.state==='completed').length},
   branches:work.branches.slice(cursor,cursor+limit),branchesNextCursor:cursor+limit<work.branches.length?cursor+limit:null,events:work.events.slice(-30)};
 }

 /** Trace a single subject item across the 5 canonical pipeline stages
  * (`transcribe -> index -> memory -> followup -> insight`), aggregating `jobs`
  * plus remaining domain queue tables and exposing `blockedReason` and backoff `nextRunAt`. */
 async traceSubjectItem(subjectItemId:string):Promise<SubjectPipelineTrace> {
  const db=this.store.db;
  const stages:Record<SubjectPipelineStage,{stage:SubjectPipelineStage;state:string;attempts:number;blockedReason:string|null;nextRunAt:string|null;jobIds:string[];updatedAt:string|null}>={
   transcribe:{stage:'transcribe',state:'not_started',attempts:0,blockedReason:null,nextRunAt:null,jobIds:[],updatedAt:null},
   index:{stage:'index',state:'not_started',attempts:0,blockedReason:null,nextRunAt:null,jobIds:[],updatedAt:null},
   memory:{stage:'memory',state:'not_started',attempts:0,blockedReason:null,nextRunAt:null,jobIds:[],updatedAt:null},
   followup:{stage:'followup',state:'not_started',attempts:0,blockedReason:null,nextRunAt:null,jobIds:[],updatedAt:null},
   insight:{stage:'insight',state:'not_started',attempts:0,blockedReason:null,nextRunAt:null,jobIds:[],updatedAt:null},
  };
  const rank=(s:string)=>s==='failed'?5:s==='blocked'?4:s==='running'?3:s==='waiting'||s==='queued'?2:s==='succeeded'||s==='completed'||s==='skipped'?1:0;
  const iso=(v:unknown)=>typeof v==='number'&&v>0?new Date(v).toISOString():typeof v==='string'&&v?v:null;
  const merge=(stage:SubjectPipelineStage,info:{state:string;attempts?:number;error?:string|null;nextRunAt?:unknown;jobId?:string;updatedAt?:unknown})=>{
   const cur=stages[stage];
   if(info.jobId&&!cur.jobIds.includes(info.jobId))cur.jobIds.push(info.jobId);
   cur.attempts=Math.max(cur.attempts,Number(info.attempts??0));
   const upd=iso(info.updatedAt);
   if(upd&&(!cur.updatedAt||upd>cur.updatedAt))cur.updatedAt=upd;
   if(rank(info.state)>=rank(cur.state)){
    cur.state=info.state;
    if(info.error)cur.blockedReason=String(info.error);
    else if(info.state==='succeeded'||info.state==='completed')cur.blockedReason=null;
    const nxt=iso(info.nextRunAt);
    cur.nextRunAt=(info.state==='waiting'||info.state==='queued'||info.state==='blocked')?nxt:null;
   }
  };
  const classifyKind=(kind:string):SubjectPipelineStage|undefined=>{
   const k=kind.toLowerCase();
   if(k.includes('file')||k.includes('transcrib')||k.includes('asr')||k.includes('ocr')||k.includes('media')||k.includes('image'))return 'transcribe';
   if(k.includes('index')||k.includes('embed')||k.includes('material.publish')||k.includes('chunk'))return 'index';
   if(k.includes('memory'))return 'memory';
   if(k.includes('assistant')||k.includes('followup')||k.includes('batch.item')||k.includes('idea')||k.includes('goal'))return 'followup';
   if(k.includes('insight'))return 'insight';
   return undefined;
  };
  {
    const rows=await db.all('SELECT id,kind,state,attempts,error,available_at,updated_at FROM jobs WHERE subject_item_id=$1 ORDER BY updated_at ASC',[subjectItemId]) as Array<{id:string;kind:string;state:string;attempts:number;error:string|null;available_at:number|null;updated_at:number|null}>;
    for(const r of rows){
     const stage=classifyKind(r.kind);
     if(stage)merge(stage,{state:r.state,attempts:r.attempts,error:r.error,nextRunAt:r.available_at,jobId:r.id,updatedAt:r.updated_at});
    }
  }
  {
   const row=await db.get("SELECT revision AS state,CAST(COALESCE((metadata_json->>'attempts'),'0') AS BIGINT) AS attempts,(metadata_json->>'error') AS error,CAST(COALESCE((metadata_json->>'available_at'),'0') AS BIGINT) AS available_at FROM pipeline_work_queue WHERE id='fj:'||$1 AND kind='file_job'",[subjectItemId]) as {state:string;attempts:number;error:string|null;available_at:number}|undefined;
   if(row)merge('transcribe',{state:row.state==='complete'?'succeeded':row.state,attempts:row.attempts,error:row.error,nextRunAt:row.available_at,jobId:`file:${subjectItemId}`});
  }
  {
   const rows=await db.all("SELECT item_id AS task_id,CAST((metadata_json->>'last_at') AS BIGINT) AS last_at,CASE WHEN NOT current THEN 1 ELSE 0 END AS needs_review,NULLIF(revision,'') AS started_batch FROM pipeline_work_queue WHERE kind='assistant_change_work' AND ((metadata_json->>'capture_id')=$1 OR (metadata_json->>'material_id')=$2)",[subjectItemId,subjectItemId]) as Array<{task_id:string;last_at:number;needs_review:number;started_batch:string|null}>;
   for(const r of rows){
    merge('followup',{state:r.needs_review?'blocked':r.started_batch?'running':'waiting',jobId:r.task_id,updatedAt:r.last_at});
   }
  }
  const ordered=Object.values(stages);
  const blocked=ordered.find(s=>s.state==='blocked'||s.state==='failed');
  return {
   subjectItemId,
   overallState:blocked?blocked.state:ordered.some(s=>s.state==='running')?'running':ordered.some(s=>s.state==='waiting'||s.state==='queued')?'waiting':ordered.some(s=>s.state==='succeeded'||s.state==='completed')?'completed':ordered.some(s=>s.state==='superseded')?'superseded':'not_started',
   blockedReason:blocked?.blockedReason??null,
   nextRunAt:ordered.find(s=>s.nextRunAt)?.nextRunAt??null,
   stages:ordered,
  };
 }
}

export type SubjectPipelineStage='transcribe'|'index'|'memory'|'followup'|'insight';
export interface SubjectPipelineTrace {
 readonly subjectItemId:string;
 readonly overallState:string;
 readonly blockedReason:string|null;
 readonly nextRunAt:string|null;
 readonly stages:readonly {
  readonly stage:SubjectPipelineStage;
  readonly state:string;
  readonly attempts:number;
  readonly blockedReason:string|null;
  readonly nextRunAt:string|null;
  readonly jobIds:readonly string[];
  readonly updatedAt:string|null;
 }[];
}

export function registerActivity(app:FastifyInstance,activity:ActivityProjection,isCollector:(request:FastifyRequest)=>boolean){
 const owner=(request:FastifyRequest)=>{if(isCollector(request))throw new StoreError('Owner access required',403);};
 // Only legacy multi-source links may use the host's full parameter allowance.
 const workParams=z.object({id:z.string().min(1).max(1024).refine(id=>id.length<=512||legacySourceGroup.test(id))});
 app.get('/api/work-activity',async request=>{
  owner(request);
  const q=z.object({state:z.enum(['active','running','waiting','attention','completed']).optional(),kind:z.enum(['image','capture','file','workflow','memory','import','query','insight','embedding','material-index','recording-sync','material-organizer']).optional(),cursor:z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),limit:z.coerce.number().int().min(1).max(100).optional(),materialId:z.string().regex(/^mat_[a-f0-9]{64}$/).optional(),sourceId:z.string().min(1).max(128).optional(),subjectItemId:z.string().min(1).max(256).optional()}).strict().refine(value=>!value.materialId||!value.sourceId,'Choose one exact relationship scope').parse(request.query);
  if(q.subjectItemId)return await activity.traceSubjectItem(q.subjectItemId);
  return await activity.page(q);
 });
 app.get('/api/work-activity/subject/:subjectItemId',async request=>{owner(request);const {subjectItemId}=z.object({subjectItemId:z.string().min(1).max(256)}).parse(request.params);return await activity.traceSubjectItem(subjectItemId);});
 app.get('/api/work-activity/:id/memory-results',async request=>{owner(request);const {cursor,limit}=z.object({cursor:z.string().uuid().optional(),limit:z.coerce.number().int().min(1).max(100).default(20)}).strict().parse(request.query);return await activity.memoryResults(workParams.parse(request.params).id,cursor,limit);});
 app.get('/api/work-activity/:id',async request=>{owner(request);const {cursor,limit}=z.object({cursor:z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),limit:z.coerce.number().int().min(1).max(100).default(50)}).strict().parse(request.query);return await activity.detail(workParams.parse(request.params).id,cursor,limit);});
}
