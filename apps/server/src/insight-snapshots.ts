import type {MaterialRead} from './evidence-read-ports.js';
import {createHash} from 'node:crypto';
import type {InsightSnapshot} from '@mote/shared';
import type {EvidenceStore as Store} from './evidence-store.js';
type Scope={after?:string;before?:string;deviceId?:string;timeZone?:string};
const current="(c.fingerprint IS NOT NULL AND c.deleted_at IS NULL AND (NOT EXISTS(SELECT 1 FROM connector_sync_state v WHERE v.kind='source_version' AND v.content_text=c.id) OR EXISTS(SELECT 1 FROM connector_sync_state h WHERE h.kind='source_head' AND h.content_text=c.id AND h.current=1) OR c.id IN (SELECT item_id FROM file_control_state WHERE kind='file_head')))";
function selection(scope:Scope){return {where:current+(scope.after?' AND c.context_end>=?':'')+(scope.before?" AND (c.context_at<? OR (json_extract(c.payload_json,'$.source') IN ('screen','activity') AND (unixepoch(c.occurred_at,'subsec')*1000-json_extract(c.payload_json,'$.durationMs')<? OR EXISTS(SELECT 1 FROM json_each(c.payload_json,'$.stateSeries.samples') sample WHERE unixepoch(json_extract(sample.value,'$.at'),'subsec')*1000-json_extract(sample.value,'$.durationMs')<?))))":'')+(scope.deviceId?' AND c.device_id=?':''),args:[...(scope.after?[scope.after]:[]),...(scope.before?[scope.before,Date.parse(scope.before),Date.parse(scope.before)]:[]),...(scope.deviceId?[scope.deviceId]:[])]};}
/** Start-of-run provenance for later report versions, never a commit fence.
 * No original prose, screenshots, credentials or inferred categories enter it. */
function evidenceFingerprint(store:Store,scope:Scope,reader?:Pick<MaterialRead,'materialCatalog'>){
 const {where,args}=selection(scope),hash=createHash('sha256');let records=0,referenceOnlyRecords=0,pendingProcessing=0;
 for(const row of store.db.prepare(`SELECT c.id,c.fingerprint,c.context_at,c.context_end,json_extract(c.payload_json,'$.stateSeries.samples') samples,CASE WHEN json_type(c.payload_json,'$.stateSeries') IS NOT NULL THEN json_remove(c.payload_json,'$.stateSeries') END state,json_extract(c.payload_json,'$.provenance.layer') layer,
  (SELECT group_concat(id,',') FROM (SELECT id FROM item_outputs WHERE item_id=c.id AND kind='perception_result' AND revision='ocr' AND current=1 ORDER BY id)) perception,
  (SELECT group_concat(id,',') FROM (SELECT id FROM item_outputs WHERE item_id=c.id AND kind='file_artifact' AND current=1 ORDER BY id)) files,
  EXISTS(SELECT 1 FROM pipeline_work_queue WHERE item_id=c.id AND kind='perception_job' AND revision='ocr' AND content_text NOT IN ('succeeded','blocked')) OR EXISTS(SELECT 1 FROM pipeline_work_queue WHERE id='fj:'||c.id AND kind='file_job' AND revision!='succeeded') pending
  FROM items c WHERE ${where} ORDER BY c.id`).iterate(...args)){
  records++;if(row.layer==='reference')referenceOnlyRecords++;if(row.pending)pendingProcessing++;
  const samples=row.samples?(JSON.parse(String(row.samples)) as {at:string;durationMs:number}[]).filter(sample=>(!scope.after||Date.parse(sample.at)>=Date.parse(scope.after))&&(!scope.before||Date.parse(sample.at)-sample.durationMs<Date.parse(scope.before))).map(sample=>[sample.at,sample.durationMs]):undefined;
  hash.update(JSON.stringify([row.id,samples?row.state:row.fingerprint,row.context_at,samples??row.context_end,row.perception,row.files]));
 }
 // Curated memories are interpretations, but their version is still part of
 // what a review could read. Include only memories whose complete original
 // dependency set belongs to this window; unrelated consolidation keeps running.
 for(const row of store.db.prepare(`WITH selected AS (SELECT c.id FROM items c WHERE ${where}) SELECT m.id,m.json FROM memories m WHERE json_extract(m.json,'$.status')='published' AND EXISTS(SELECT 1 FROM evidence_links d LEFT JOIN item_chunks f ON f.id=d.target_id WHERE d.owner_type='memory' AND d.target_type IN ('item','capture') AND d.role='evidence' AND d.owner_id=m.id AND coalesce(f.item_id,d.target_id) IN (SELECT id FROM selected)) AND NOT EXISTS(SELECT 1 FROM evidence_links d LEFT JOIN item_chunks f ON f.id=d.target_id WHERE d.owner_type='memory' AND d.target_type IN ('item','capture') AND d.role='evidence' AND d.owner_id=m.id AND coalesce(f.item_id,d.target_id) NOT IN (SELECT id FROM selected)) ORDER BY m.id`).iterate(...args))hash.update(JSON.stringify(['memory',row.id,row.json]));
 for(const row of store.db.prepare(`WITH RECURSIVE selected AS (SELECT c.id FROM items c WHERE ${where}),related(id) AS (SELECT a.id FROM item_outputs a,json_each(a.metadata_json,'$._inputs') i WHERE a.kind='ctx_artifact' AND json_extract(i.value,'$.id') IN (SELECT id FROM selected) UNION SELECT a.id FROM item_outputs a,json_each(a.metadata_json,'$.parents') p JOIN related r ON json_extract(p.value,'$.id')=r.id WHERE a.kind='ctx_artifact') SELECT a.id,a.revision,json_extract(a.metadata_json,'$.contentHash') AS content_hash FROM item_outputs a JOIN related r ON r.id=a.id WHERE a.kind='ctx_artifact' ORDER BY a.id`).iterate(...args))hash.update(JSON.stringify(['artifact',row.id,row.revision,row.content_hash]));
 let materialRecords=0;
 if(reader){let cursor:string|undefined;do{const page=reader.materialCatalog({...scope,cursor,limit:100});
   for(const material of page.items){materialRecords++;if(material.coverage.state!=='complete')pendingProcessing++;
     hash.update(JSON.stringify(['material',material.ref,material.coverage,material.artifacts,material.retention]));
      for(const row of store.db.prepare("SELECT DISTINCT m.id,m.json FROM memories m JOIN evidence_links d ON d.owner_id=m.id JOIN material_state e ON e.id='me:'||d.target_id AND e.kind='material_evidence' WHERE d.owner_type='memory' AND d.target_type IN ('item','capture') AND d.role='evidence' AND e.item_id=? AND json_extract(m.json,'$.status')='published' ORDER BY m.id").iterate(material.id))hash.update(JSON.stringify(['material-memory',row.id,row.json]));
   }cursor=page.nextCursor??undefined;
 }while(cursor);}
 return {scopeFingerprint:hash.digest('hex'),records,materialRecords,referenceOnlyRecords,pendingProcessing};
}
/** Use the existing per-device activity service, then union explicit sampled
 * intervals across devices for the review's person-level coverage measurement. */
function measuredCoverage(store:Store,scope:Scope):InsightSnapshot['coverage']['measured']{
 const activity=store.activity(scope),where=['json_extract(c.payload_json,\'$.source\') IN (\'screen\',\'activity\')',current],args:string[]=[];
 if(scope.deviceId){where.push('c.device_id=?');args.push(scope.deviceId);}
 if(scope.after){where.push('c.context_end>=?');args.push(new Date(Date.parse(scope.after)-21600000).toISOString());}
 if(scope.before){where.push('c.context_at<?');args.push(new Date(Date.parse(scope.before)+300000).toISOString());}
 const rows=store.db.prepare(`WITH samples AS (
  SELECT coalesce(json_extract(s.value,'$.at'),c.occurred_at) at,coalesce(json_extract(s.value,'$.durationMs'),json_extract(c.payload_json,'$.durationMs'),0) duration
  FROM items c LEFT JOIN json_each(c.payload_json,'$.stateSeries.samples') s WHERE ${where.join(' AND ')})
  SELECT at,duration FROM samples ORDER BY unixepoch(at,'subsec')*1000-duration,at`).iterate(...args);
 const lower=scope.after?Date.parse(scope.after):-Infinity,upper=scope.before?Date.parse(scope.before):Infinity;let end=-Infinity,observedDurationMs=0;
 for(const row of rows){const at=Date.parse(String(row.at)),start=Math.max(lower,at-Number(row.duration)),finish=Math.min(upper,at);if(finish<=start)continue;observedDurationMs+=Math.max(0,finish-Math.max(start,end));end=Math.max(end,finish);}
 return {observedDurationMs,deviceDurationMs:activity.totalDurationMs,overlapDurationMs:Math.max(0,activity.totalDurationMs-observedDurationMs),unobservedDurationMs:Number.isFinite(lower)&&Number.isFinite(upper)?Math.max(0,upper-lower-observedDurationMs):null,accounting:'union_across_devices',coverage:'observed_intervals_only'};
}
export function createInsightSnapshot(store:Store,id:string,input:Scope&{prompt?:string},reader?:Pick<MaterialRead,'materialCatalog'>):InsightSnapshot{
 const asOf=new Date().toISOString(),scope={...(input.after?{after:new Date(input.after).toISOString()}:{}),before:input.before?new Date(input.before).toISOString():asOf,...(input.deviceId?{deviceId:input.deviceId}:{}),timeZone:input.timeZone??'UTC'};
 const seriesId=createHash('sha256').update(JSON.stringify([input.after??null,input.before??null,input.deviceId??null,input.timeZone??'UTC',input.prompt??''])).digest('hex');
 const previous=store.db.prepare("SELECT id,json_extract(json,'$.snapshot.version') version FROM insight_runs WHERE json_extract(json,'$.snapshot.seriesId')=? ORDER BY CAST(json_extract(json,'$.snapshot.version') AS INTEGER) DESC LIMIT 1").get(seriesId);
 const {scopeFingerprint,...counts}=evidenceFingerprint(store,scope,reader),measured=measuredCoverage(store,scope);
 const sourceStates=store.db.prepare("SELECT id,coalesce(json_extract(config_json,'$.status.state'),CASE WHEN json_extract(config_json,'$.enabled')=0 THEN 'paused' ELSE 'unknown' END) state,json_extract(config_json,'$.status.lastSyncAt') lastSyncAt FROM sources WHERE json_extract(config_json,'$.id') IS NOT NULL "+(scope.deviceId?"AND json_extract(config_json,'$.deviceId')=? ":'')+'ORDER BY id LIMIT 500').all(...(scope.deviceId?[scope.deviceId]:[])).map(row=>({id:String(row.id),state:String(row.state),...(row.lastSyncAt?{lastSyncAt:String(row.lastSyncAt)}:{})}));
 const limitations=['observed_samples_do_not_establish_work_time','source_registration_does_not_establish_complete_coverage',...(counts.records||counts.materialRecords?[]:['no_records_in_scope']),...(counts.referenceOnlyRecords?['reference_content_unavailable']:[]),...(counts.pendingProcessing?['processing_incomplete']:[]),...(measured.unobservedDurationMs===null?['sampling_extent_unknown']:measured.unobservedDurationMs>0?['unobserved_sampling_intervals']:[])];
 return {schemaVersion:1,id,seriesId,version:previous?Number(previous.version)+1:1,...(previous?{previousRunId:String(previous.id)}:{}),asOf,scope,watermark:Number(store.db.prepare('SELECT coalesce(max(seq),0) n FROM changes').get()!.n),scopeFingerprint,coverage:{...counts,sourceStates,measured,limitations}};
}
