import type {MaterialRead} from './evidence-read-ports.js';
import {createHash} from 'node:crypto';
import type {InsightSnapshot} from '@mote/shared';
import type {EvidenceStore as Store} from './evidence-store.js';
type Scope={after?:string;before?:string;deviceId?:string;timeZone?:string};
import {PgParams} from './pg-evidence.js';
import {captureRangeSql} from './file-access.js';

function selection(store:Store,{before,...scope}:Scope){
 const p=new PgParams(),selected=captureRangeSql(store.db,scope,p);
 if(!before)return {where:selected.where,args:p.values};
 const upper=p.bind(before);
 return {where:selected.where+` AND (i.context_at<${upper} OR (i.capture_source IN ('screen','activity') AND
    (i.occurred_at-(i.payload_json->>'durationMs')::double precision*interval '1 millisecond'<${upper}
    OR EXISTS(SELECT FROM jsonb_array_elements(i.payload_json#>'{stateSeries,samples}') sample WHERE
      (sample->>'at')::timestamptz-(sample->>'durationMs')::double precision*interval '1 millisecond'<${upper}))))`,args:p.values};
}
/** Start-of-run provenance for later report versions, never a commit fence.
 * No original prose, screenshots, credentials or inferred categories enter it. */
async function evidenceFingerprint(store:Store,scope:Scope,reader?:Pick<MaterialRead,'materialCatalog'>){
 const {where,args}=selection(store,scope),hash=createHash('sha256');let records=0,referenceOnlyRecords=0,pendingProcessing=0;
 for(const row of await store.db.all<{id:string;fingerprint:string;context_at:Date;context_end:Date;
  samples?:{at:string;durationMs:number}[];state:unknown;layer:string;perception:string;files:string;pending:boolean}>(`
  SELECT i.id,i.fingerprint,i.context_at,i.context_end,i.payload_json#>'{stateSeries,samples}' samples,
    CASE WHEN i.payload_json ? 'stateSeries' THEN i.payload_json-'stateSeries' END state,i.payload_json#>>'{provenance,layer}' layer,
    (SELECT string_agg(id,',' ORDER BY id) FROM item_outputs WHERE item_id=i.id AND kind='perception_result' AND revision='ocr' AND current) perception,
    (SELECT string_agg(id,',' ORDER BY id) FROM item_outputs WHERE item_id=i.id AND kind='file_artifact' AND current) files,
    EXISTS(SELECT FROM pipeline_work_queue WHERE item_id=i.id AND kind='perception_job' AND revision='ocr' AND content_text NOT IN ('succeeded','blocked'))
    OR EXISTS(SELECT FROM pipeline_work_queue WHERE id='fj:'||i.id AND kind='file_job' AND revision!='succeeded') pending
  FROM items i WHERE ${where} ORDER BY i.id`,args)){
  records++;if(row.layer==='reference')referenceOnlyRecords++;if(row.pending)pendingProcessing++;
  const samples=row.samples?.filter(sample=>(!scope.after||Date.parse(sample.at)>=Date.parse(scope.after))&&(!scope.before||Date.parse(sample.at)-sample.durationMs<Date.parse(scope.before))).map(sample=>[sample.at,sample.durationMs]);
  hash.update(JSON.stringify([row.id,samples?row.state:row.fingerprint,row.context_at,samples??row.context_end,row.perception,row.files]));
 }
 // Curated memories are interpretations, but their version is still part of
 // what a review could read. Include only memories whose complete original
 // dependency set belongs to this window; unrelated consolidation keeps running.
 for(const row of await store.db.all(`WITH selected AS (SELECT i.id FROM items i WHERE ${where})
    SELECT m.id,m.json FROM memories m JOIN evidence_links d ON d.owner_id=m.id
      LEFT JOIN item_chunks f ON f.id=d.target_id LEFT JOIN selected s ON s.id=coalesce(f.item_id,d.target_id)
    WHERE m.status='published' AND d.owner_type='memory' AND d.target_type IN ('item','capture') AND d.role='evidence'
    GROUP BY m.id HAVING bool_and(s.id IS NOT NULL) ORDER BY m.id`,args))hash.update(JSON.stringify(['memory',row.id,row.json]));
 for(const row of await store.db.all(`WITH RECURSIVE selected AS (SELECT i.id FROM items i WHERE ${where}),related(id) AS (
    SELECT a.id FROM item_outputs a CROSS JOIN LATERAL jsonb_array_elements(a.metadata_json->'_inputs') t
      WHERE a.kind='ctx_artifact' AND t->>'id' IN (SELECT id FROM selected)
    UNION SELECT a.id FROM item_outputs a CROSS JOIN LATERAL jsonb_array_elements(a.metadata_json->'parents') p
      JOIN related r ON p->>'id'=r.id WHERE a.kind='ctx_artifact')
    SELECT a.id,a.revision,a.metadata_json->>'contentHash' AS content_hash FROM item_outputs a
    JOIN related r ON r.id=a.id WHERE a.kind='ctx_artifact' ORDER BY a.id`,args))hash.update(JSON.stringify(['artifact',row.id,row.revision,row.content_hash]));
 let materialRecords=0;
 if(reader){let cursor:string|undefined;do{const page=await reader.materialCatalog({...scope,cursor,limit:100});
   for(const material of page.items){materialRecords++;if(material.coverage.state!=='complete')pendingProcessing++;
     hash.update(JSON.stringify(['material',material.ref,material.coverage,material.artifacts,material.retention]));
      for(const row of await store.db.all("SELECT DISTINCT m.id,m.json FROM memories m JOIN evidence_links d ON d.owner_id=m.id JOIN material_state e ON e.id='me:'||d.target_id AND e.kind='material_evidence' WHERE d.owner_type='memory' AND d.target_type IN ('item','capture') AND d.role='evidence' AND e.item_id=$1 AND m.status='published' ORDER BY m.id",[material.id]))hash.update(JSON.stringify(['material-memory',row.id,row.json]));
   }cursor=page.nextCursor??undefined;
 }while(cursor);}
 return {scopeFingerprint:hash.digest('hex'),records,materialRecords,referenceOnlyRecords,pendingProcessing};
}
/** Use the existing per-device activity service, then union explicit sampled
 * intervals across devices for the review's person-level coverage measurement. */
async function measuredCoverage(store:Store,scope:Scope):Promise<InsightSnapshot['coverage']['measured']>{
 const activity=await store.activity(scope),p=new PgParams();
 const {where}=captureRangeSql(store.db,{sources:['screen','activity'],deviceId:scope.deviceId,
   after:scope.after?new Date(Date.parse(scope.after)-21600000).toISOString():undefined,
   before:scope.before?new Date(Date.parse(scope.before)+300000).toISOString():undefined},p);
 const rows=await store.db.all<{at:Date;duration:number}>(`WITH samples AS (
   SELECT coalesce((s.value->>'at')::timestamptz,i.occurred_at) AS at,
      coalesce(s.value->>'durationMs',i.payload_json->>'durationMs','0')::bigint AS duration
   FROM items i LEFT JOIN LATERAL jsonb_array_elements(i.payload_json#>'{stateSeries,samples}') s ON true WHERE ${where})
   SELECT at,duration FROM samples ORDER BY at-duration*interval '1 millisecond',at`,p.values);
 const lower=scope.after?Date.parse(scope.after):-Infinity,upper=scope.before?Date.parse(scope.before):Infinity;let end=-Infinity,observedDurationMs=0;
 for(const row of rows){const at=row.at.getTime(),start=Math.max(lower,at-Number(row.duration)),finish=Math.min(upper,at);if(finish<=start)continue;observedDurationMs+=Math.max(0,finish-Math.max(start,end));end=Math.max(end,finish);}
 return {observedDurationMs,deviceDurationMs:activity.totalDurationMs,overlapDurationMs:Math.max(0,activity.totalDurationMs-observedDurationMs),unobservedDurationMs:Number.isFinite(lower)&&Number.isFinite(upper)?Math.max(0,upper-lower-observedDurationMs):null,accounting:'union_across_devices',coverage:'observed_intervals_only'};
}
export async function createInsightSnapshot(store:Store,id:string,input:Scope&{prompt?:string},reader?:Pick<MaterialRead,'materialCatalog'>):Promise<InsightSnapshot>{
 const asOf=new Date().toISOString(),scope={...(input.after?{after:new Date(input.after).toISOString()}:{}),before:input.before?new Date(input.before).toISOString():asOf,...(input.deviceId?{deviceId:input.deviceId}:{}),timeZone:input.timeZone??'UTC'};
 const seriesId=insightSeriesId(input);
 const previous=await store.db.get<{id:string;version:number}>(`SELECT id,(json#>>'{snapshot,version}')::integer AS version
   FROM insight_runs WHERE json#>>'{snapshot,seriesId}'=$1 ORDER BY version DESC LIMIT 1`,[seriesId]);
 const {scopeFingerprint,...counts}=await evidenceFingerprint(store,scope,reader),measured=await measuredCoverage(store,scope);
 const sourceStates=(await store.db.all(`SELECT id,coalesce(config_json#>>'{status,state}',CASE WHEN NOT enabled THEN 'paused' ELSE 'unknown' END) state,
   config_json#>>'{status,lastSyncAt}' AS "lastSyncAt" FROM sources WHERE config_json->>'id' IS NOT NULL
   AND ($1::text IS NULL OR device_id=$1) ORDER BY id LIMIT 500`,[scope.deviceId??null]))
   .map(row=>({id:String(row.id),state:String(row.state),...(row.lastSyncAt?{lastSyncAt:String(row.lastSyncAt)}:{})}));
 const limitations=['observed_samples_do_not_establish_work_time','source_registration_does_not_establish_complete_coverage',...(counts.records||counts.materialRecords?[]:['no_records_in_scope']),...(counts.referenceOnlyRecords?['reference_content_unavailable']:[]),...(counts.pendingProcessing?['processing_incomplete']:[]),...(measured.unobservedDurationMs===null?['sampling_extent_unknown']:measured.unobservedDurationMs>0?['unobserved_sampling_intervals']:[])];
 return {schemaVersion:1,id,seriesId,version:previous?Number(previous.version)+1:1,...(previous?{previousRunId:String(previous.id)}:{}),asOf,scope,watermark:Number((await store.db.get('SELECT coalesce(max(seq),0) n FROM changes'))!.n),scopeFingerprint,coverage:{...counts,sourceStates,measured,limitations}};
}
export function insightSeriesId(input:Scope&{prompt?:string}){
 return createHash('sha256').update(JSON.stringify([input.after??null,input.before??null,input.deviceId??null,input.timeZone??'UTC',input.prompt??''])).digest('hex');
}
