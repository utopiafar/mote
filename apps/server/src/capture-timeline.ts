import {createHash,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {z} from 'zod';
import type {CaptureRecord,CapturePreview,CaptureTimelineGroup,CaptureTimelinePage,CaptureTimelineMembers} from '@mote/shared';
import {EvidenceStore as Store,StoreError,type Range} from './evidence-store.js';
import {captureSessionMembersSql} from './capture-session-members.js';
import {captureFilters} from './file-access.js';
import {PgParams} from './pg-evidence.js';
import {dayBuckets} from './civil-dates.js';

export type TimelineRange=Pick<Range,'deviceId'|'appId'|'source'|'collection'|'ocrStatus'>&{after:string;before:string;timeZone:string;limit:number;cursor?:string};
type Position={type:'group'|'groups-page'|'members-page';scope:string;revision:string;key?:string;at?:string;id?:string};
const positionSchema=z.object({type:z.enum(['group','groups-page','members-page']),scope:z.string().length(64),revision:z.string().length(64),key:z.string().max(2048).optional(),at:z.string().datetime().optional(),id:z.string().max(2048).optional()}).strict();
type ScopeState={digest:string;enabled:string};
type ScopedRow<T>=(T|{group_key:null})&ScopeState;
type GroupRow={group_key:string;kind:'record'|'screen-session'|'source';source:CapturePreview['source'];device_id:string;day:string;first_at:Date;last_at:Date;record_count:number;image_count:number;sample_count:number|null;representative:string};

/** Read-only grouping of existing observations; no inferred document identity. */
export class CaptureTimeline {
 private secret=randomBytes(32);
 constructor(private store:Store){}
 private seal(value:Position){const body=Buffer.from(JSON.stringify(value)).toString('base64url');return body+'.'+createHmac('sha256',this.secret).update(body).digest('base64url');}
 private open(raw:string,type:Position['type']){
  try{const [body,signature,extra]=raw.split('.');if(extra||!body||!signature)throw Error();const actual=Buffer.from(signature,'base64url'),expected=createHmac('sha256',this.secret).update(body).digest();if(actual.length!==expected.length||!timingSafeEqual(actual,expected))throw Error();const value=positionSchema.parse(JSON.parse(Buffer.from(body,'base64url').toString()));if(value.type!==type)throw Error();return value;}
  catch{throw new StoreError('Invalid timeline reference');}
 }
 private prepare(input:TimelineRange,ownerIdentity:string){
  const {cursor,limit,timeZone,...raw}=input;
  const range={...raw,after:new Date(raw.after).toISOString(),before:new Date(raw.before).toISOString()};
  const scope=createHash('sha256').update(JSON.stringify(['capture-timeline-v1',ownerIdentity,range,timeZone])).digest('hex');
  const p=new PgParams();
  // Segment every authorized screen before the app/OCR filter so A → B → A stays two sessions.
  const {after,before,deviceId,...filters}=range;
  const {where}=this.store.captureBrowseScope({after,before,deviceId},p);
  const selected=captureFilters(filters,p).join(' AND ')||'true';
  const authorized=`SELECT i.id,i.device_id,i.occurred_at,i.asset_hash,i.capture_source source,i.fingerprint,
    i.app_id,i.payload_json->>'appName' app_name,i.payload_json#>'{stateSeries,samples}' series,
    (${selected}) AS selected FROM items i WHERE ${where}`;
  const screens=`i.source='screen' AND i.occurred_at>=${p.bind(after)} AND i.occurred_at<${p.bind(before)}`;
  const base=captureSessionMembersSql(screens,authorized)+`, scope_records AS (
    SELECT i.id,i.device_id,i.occurred_at,i.asset_hash,i.source,i.fingerprint,i.series,m.session_id
    FROM scoped i LEFT JOIN members m ON m.id=i.id WHERE i.selected
  )`;
  // Recompute against the same database snapshot as the page. A generation for
  // all writes would also invalidate signed cursors on unrelated imports.
  // A job can move from queued to running without leaving the pending
  // filter. Replaced OCR previews likewise keep the same completed status.
  const ocr=range.ocrStatus?`,
    (SELECT jsonb_build_array(q.content_text,q.metadata_json->>'error') FROM pipeline_work_queue q
      WHERE q.id='pjob:'||scope_records.id||':ocr' AND q.kind='perception_job'),
    (SELECT o.content_text FROM item_outputs o WHERE o.item_id=scope_records.id
      AND o.kind='perception_result' AND o.revision='ocr' AND o.current)`:'';
  const state=`scope_state AS (
    SELECT coalesce((SELECT value::jsonb->>'enabled' FROM runtime_state WHERE key='perception-effective'),'') enabled,
      encode(sha256(convert_to(coalesce(string_agg(jsonb_build_array(id,fingerprint,session_id,asset_hash,series${ocr})::text,
        E'\\n' ORDER BY id),''),'UTF8')),'hex') AS digest FROM scope_records)`;
  const days=p.bind(JSON.stringify(dayBuckets(range.after,range.before,timeZone)));
  const sql=base+`, ${state}, dates AS (
    SELECT * FROM jsonb_to_recordset(${days}::jsonb) d(day text,"after" timestamptz,"before" timestamptz)
  ), observations AS (
    SELECT s.*,coalesce((v.sample->>'at')::timestamptz,s.occurred_at) AS at,v.sample IS NOT NULL has_series
    FROM scope_records s LEFT JOIN LATERAL jsonb_array_elements(s.series) v(sample) ON true
  ), classified AS (
    SELECT o.*,d.day,CASE WHEN source='screen' AND session_id IS NOT NULL THEN 'screen-session'
      WHEN source IN ('ui_page','notification','device_event','activity','media') THEN 'source' ELSE 'record' END kind
    FROM observations o JOIN dates d ON o.at>=d."after" AND o.at<d."before"
  ), identified AS (
    SELECT *,jsonb_build_array(kind,device_id,day,CASE kind WHEN 'screen-session' THEN session_id
      WHEN 'source' THEN source ELSE id END)::text group_key FROM classified
  ), member_rows AS (
    SELECT group_key,kind,source,device_id,day,id,asset_hash IS NOT NULL has_image,min(at) first_at,max(at) last_at,
      CASE WHEN bool_and(has_series) THEN count(*) END sample_count
    FROM identified GROUP BY group_key,kind,source,device_id,day,id,asset_hash
  ), grouped AS (
    SELECT group_key,kind,source,device_id,day,min(first_at) first_at,max(last_at) last_at,count(*) record_count,
      count(*) FILTER(WHERE has_image) image_count,
      CASE WHEN count(sample_count)=count(*) THEN sum(sample_count)::bigint END sample_count,
      (array_agg(id ORDER BY last_at DESC,id DESC))[1] representative
    FROM member_rows GROUP BY group_key,kind,source,device_id,day
  )`;
  return {scope,sql,p};
 }
 private revision(scope:string,{enabled,digest}:ScopeState){
  return createHash('sha256').update(JSON.stringify([scope,{enabled,digest}])).digest('hex');
 }
 private current(value:Position,context:{scope:string;revision:string}){
  if(value.scope!==context.scope||value.revision!==context.revision)throw new StoreError('Timeline changed; reload the selected range',409);
 }
 private group(row:GroupRow,record:CaptureRecord,id:string):CaptureTimelineGroup{
  return {type:'group',id,kind:row.kind==='screen-session'?'screen-session':'source',source:row.source,
    deviceId:row.device_id,deviceName:record.deviceName,day:row.day,firstAt:row.first_at.toISOString(),lastAt:row.last_at.toISOString(),
    recordCount:row.record_count,imageCount:row.image_count,sampleCount:row.sample_count,
    ...(row.kind==='screen-session'?{appId:record.appId,appName:record.appName}:{})};
 }
 private async records(ids:string[]){
  const items=await this.store.evidence(ids);
  if(items.length!==ids.length)throw new StoreError('Timeline changed; reload the selected range',409);
  const hashes=items.flatMap(r=>r.blobHash?[r.blobHash]:[]);
  const sizes=hashes.length?await this.store.db.all<{hash:string;bytes:number}>('SELECT hash,bytes FROM assets WHERE hash=ANY($1)',[hashes]):[];
  return {items,bytes:new Map(sizes.map(r=>[r.hash,r.bytes]))};
 }
 page(input:TimelineRange,ownerIdentity:string):Promise<CaptureTimelinePage>{
  return this.store.db.transaction(async tx=>{
   const {p,scope,sql}=this.prepare(input,ownerIdentity);
   const position=input.cursor?this.open(input.cursor,'groups-page'):undefined;
   if(position&&(!position.at||!position.key))throw new StoreError('Invalid timeline cursor');
   const after=position?`(last_at,group_key)<(${p.bind(position.at)},${p.bind(position.key)})`:'true';
   // The digest and the bounded page share one evaluation of the authorized
   // range. The outer join also returns the digest for an empty or final page.
   const rows=await tx.all<ScopedRow<GroupRow>>(sql+` SELECT * FROM grouped RIGHT JOIN scope_state ON ${after}
     ORDER BY last_at DESC,group_key DESC LIMIT ${p.bind(input.limit+1)}`,p.values);
   const revision=this.revision(scope,rows[0]);
   if(position)this.current(position,{scope,revision});
   const selected=rows.slice(0,input.limit).filter((row):row is GroupRow&ScopeState=>row.group_key!==null),last=selected.at(-1);
   const records=await this.records(selected.map(row=>row.representative));
   const items:CaptureTimelinePage['items']=[];
   for(const [i,row] of selected.entries()){
    const id=this.seal({type:'group',scope,revision,key:row.group_key});
    if(row.kind==='record')items.push({type:'record',id,day:row.day,firstAt:row.first_at.toISOString(),lastAt:row.last_at.toISOString(),
      sampleCount:row.sample_count,record:await this.store.preview(records.items[i],records.bytes)});
    else items.push(this.group(row,records.items[i],id));
   }
   return {revision,items,nextCursor:rows.length>input.limit&&last?this.seal({
     type:'groups-page',scope,revision,at:last.last_at.toISOString(),key:last.group_key}):null};
  },{isolation:'repeatable read'});
 }
 members(input:TimelineRange,ownerIdentity:string,groupId:string):Promise<CaptureTimelineMembers>{
  return this.store.db.transaction(async tx=>{
   const {scope,sql,p}=this.prepare(input,ownerIdentity);
   const group=this.open(groupId,'group');
   const position=input.cursor?this.open(input.cursor,'members-page'):undefined;
   const key=p.bind(group.key);
   const after=position?` AND (last_at,id)<(${p.bind(position.at)},${p.bind(position.id)})`:'';
   type Member=GroupRow&{member_id:string|null;member_first:Date;member_last:Date;member_samples:number|null};
   const rows=await tx.all<ScopedRow<Member>>(sql+` SELECT scope_state.*,g.*,m.id member_id,m.first_at member_first,
     m.last_at member_last,m.sample_count member_samples FROM scope_state LEFT JOIN grouped g ON g.group_key=${key} LEFT JOIN (
       SELECT * FROM member_rows WHERE group_key=${key}${after} ORDER BY last_at DESC,id DESC LIMIT ${p.bind(input.limit+1)}
     ) m ON m.group_key=g.group_key ORDER BY m.last_at DESC,m.id DESC`,p.values);
   const row=rows[0],revision=this.revision(scope,row);
   this.current(group,{scope,revision});
   if(position){
     this.current(position,{scope,revision});
     if(position.key!==group.key||!position.at||!position.id)throw new StoreError('Timeline member cursor does not match this group',409);
   }
   if(row.group_key===null||row.kind==='record')throw new StoreError('Timeline group is unavailable',404);
   const selected=rows.filter((r):r is Member&ScopeState=>r.group_key!==null&&r.member_id!==null).slice(0,input.limit),last=selected.at(-1);
   const records=await this.records([row.representative,...selected.map(r=>r.member_id!)]);
   const items=await Promise.all(selected.map(async(r,i)=>({record:await this.store.preview(records.items[i+1],records.bytes),
     firstAt:r.member_first.toISOString(),lastAt:r.member_last.toISOString(),sampleCount:r.member_samples})));
   return {revision,group:this.group(row,records.items[0],groupId),items,nextCursor:rows.length>input.limit&&last?
     this.seal({type:'members-page',scope,revision,key:group.key,at:last.member_last.toISOString(),id:last.member_id!}):null};
  },{isolation:'repeatable read'});
 }
}
