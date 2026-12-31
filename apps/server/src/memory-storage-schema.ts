import type {PgDatabase} from './pg-database.js';
import {MEMORY_RESULTS_REVISION,bumpKnownMemoryRows,bumpProjectionRevision} from './projection-revisions.js';
import {recordMemoryLifecycleEvent,recordMemoryLifecycleEvents} from './memory-lifecycle-events.js';
import {publishOperations} from './operation-journal.js';

type MemoryEvidenceLike={
 deviceId?:string;
 timeBasis?:string|null;
 occurredAt?:string|null;
 recordedAt?:string|null;
 inferredAt?:string|null;
 capturedAt?:string|null;
};
type MemoryTemporalLike={
 domain?:string;title?:string;statement?:string;fingerprint?:string;
 tier?:string|null;
 kind?:string|null;
 status?:string|null;
 supersededBy?:string|null;
 supersededAt?:string|null;
 validFrom?:string|null;
 validUntil?:string|null;
 eventTime?:{start?:string|null;end?:string|null;basis?:string|null}|null;
 evidence?:readonly MemoryEvidenceLike[]|null;
};

function parseTimestampMs(value:unknown):number|null{
 if(typeof value!=='string'||!value)return null;
 let normalized=value.trim();
 if(!normalized)return null;
 if(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(normalized))normalized=normalized.replace(' ','T');
 if(/^\d{4}-\d{2}-\d{2}$/.test(normalized))normalized+='T00:00:00.000Z';
 else if(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(normalized))normalized+='Z';
 const ms=Date.parse(normalized);
 return Number.isFinite(ms)?Math.round(ms):null;
}

function firstNonEmptyString(...values:unknown[]):string|null{
 for(const value of values)if(typeof value==='string'&&value.length>0)return value;
 return null;
}

function memoryEvidenceScopeAt(entry:MemoryEvidenceLike):string|null{
 if(entry.timeBasis==='occurred')return firstNonEmptyString(entry.occurredAt,entry.recordedAt,entry.inferredAt,entry.capturedAt);
 return firstNonEmptyString(entry.recordedAt,entry.inferredAt,entry.capturedAt);
}

export interface MemoryTemporalColumns {
 readonly sortAt:number|null;
 readonly eventStart:string;
 readonly eventEnd:string;
 readonly eventTimeBasis:string;
 readonly tier:string|null;
}

/** Compute the denormalized `memories` temporal ordering columns in application code,
 * replacing the legacy `memories_sort_at_insert` / `memories_sort_at_update` triggers. */
export function computeMemoryTemporalColumns(createdAt:string,memoryOrJson:string|MemoryTemporalLike):MemoryTemporalColumns{
 let parsed:MemoryTemporalLike={};
 if(typeof memoryOrJson==='string'){
  try{
   const raw=JSON.parse(memoryOrJson);
   if(raw&&typeof raw==='object')parsed=raw as MemoryTemporalLike;
  }catch{/* keep empty fallback */}
 }else if(memoryOrJson&&typeof memoryOrJson==='object'){
  parsed=memoryOrJson;
 }
 const createdMs=parseTimestampMs(createdAt);
 const createdIso=createdMs!==null?new Date(createdMs).toISOString():createdAt;
 const startMs=parseTimestampMs(parsed.eventTime?.start);
 const endMs=parseTimestampMs(parsed.eventTime?.end);
 let minEvidenceMs:number|null=null;
 let maxEvidenceMs:number|null=null;
 let hasOccurred=false;
 let hasRecorded=false;
 let hasInferred=false;
 let hasUnknown=false;
 if(Array.isArray(parsed.evidence)){
  for(const entry of parsed.evidence){
   if(!entry||typeof entry!=='object')continue;
   const ms=parseTimestampMs(memoryEvidenceScopeAt(entry));
   if(ms!==null){
    if(minEvidenceMs===null||ms<minEvidenceMs)minEvidenceMs=ms;
    if(maxEvidenceMs===null||ms>maxEvidenceMs)maxEvidenceMs=ms;
   }
   if(entry.timeBasis==='occurred'&&entry.occurredAt!=null)hasOccurred=true;
   if(entry.recordedAt!=null)hasRecorded=true;
   if(entry.inferredAt!=null)hasInferred=true;
   if((entry.timeBasis??'')==='unknown')hasUnknown=true;
  }
 }
 const sortAt=startMs??maxEvidenceMs??createdMs;
 const eventStart=startMs!==null?new Date(startMs).toISOString():minEvidenceMs!==null?new Date(minEvidenceMs).toISOString():createdIso;
 const eventEnd=endMs!==null?new Date(endMs).toISOString():startMs!==null?new Date(startMs).toISOString():maxEvidenceMs!==null?new Date(maxEvidenceMs).toISOString():createdIso;
 const explicitBasis=typeof parsed.eventTime?.basis==='string'?parsed.eventTime.basis:null;
 const eventTimeBasis=explicitBasis??(hasOccurred?'occurred':hasRecorded?'recorded':hasInferred?'inferred':hasUnknown?'unknown':'observed');
 const tier=typeof parsed.tier==='string'?parsed.tier:null;
 return {sortAt,eventStart,eventEnd,eventTimeBasis,tier};
}

export async function recordMemoryOperationChange(db:PgDatabase,ids:string|readonly string[]){
 const values=typeof ids==='string'?[ids]:ids;
 if(values.length)await publishOperations(db,values.map(id=>'memory:'+id));
}

function memoryRow(id:string,createdAt:string,memory:MemoryTemporalLike){
 const {sortAt,eventStart,eventEnd,eventTimeBasis,tier}=computeMemoryTemporalColumns(createdAt,memory);
 return {id,created_at:createdAt,json:memory,sort_at:sortAt,event_start:eventStart,event_end:eventEnd,
   event_time_basis:eventTimeBasis,status:memory.status??'active',superseded_by:memory.supersededBy,
   superseded_at:memory.supersededAt,valid_from:memory.validFrom,valid_until:memory.validUntil,
   tier,kind:memory.kind??'fact',domain:memory.domain??'personal',title:memory.title??'',
   statement:memory.statement??'',search_text:[memory.title,memory.statement].filter(Boolean).join('\n')};
}

// The archive validator has already locked and compared pre-existing IDs.
// Apply the normal temporal/search projection and journal every fresh row.
export async function insertRestoredMemories(db:PgDatabase,memories:readonly (MemoryTemporalLike&{id:string;createdAt:string})[]){
 if(!memories.length)return;
 const rows=memories.map(m=>{
   const restored={...m,status:'stale',staleReason:'restored_archive'};
   return memoryRow(m.id,m.createdAt,restored);
 });
 const columns=Object.keys(rows[0]).join(',');
 await db.transaction(async tx=>{
   await tx.run(`INSERT INTO memories(${columns}) SELECT ${columns} FROM jsonb_populate_recordset(NULL::memories,$1)`,[JSON.stringify(rows)]);
   await recordMemoryLifecycleEvents(db,rows.filter(r=>r.tier==='episode').map(r=>r.id));
   await recordMemoryOperationChange(db,rows.map(r=>r.id));
   await bumpProjectionRevision(db,MEMORY_RESULTS_REVISION);
 });
}

async function writeMemory(db:PgDatabase,id:string,input:string|MemoryTemporalLike,created:string|undefined,
 mode:'insert'|'replace'|'ignore'|'update',expectedFingerprint?:string){
 // Compare and write the same evidence even while waiting for the row lock.
 const memory:MemoryTemporalLike=typeof input==='string'?JSON.parse(input):mode==='update'?structuredClone(input):input;
 return db.transaction(async tx=>{
   const prior=mode==='update'?await tx.get<{created_at:Date;fingerprint:string;search_text:string;same_devices:boolean|null}>(
     `SELECT created_at,fingerprint,search_text,
        CASE WHEN jsonb_typeof(json->'evidence')='array' THEN
          ARRAY(SELECT e.value->>'deviceId' FROM jsonb_array_elements(json->'evidence') e)=$2::text[]
        END AS same_devices
      FROM memories WHERE id=$1 FOR UPDATE`,[id,memory.evidence?.map(e=>e.deviceId??null)]):undefined;
   if(mode==='update'&&(!prior||expectedFingerprint!==undefined&&prior.fingerprint!==expectedFingerprint))
     return {changes:0,tier:memory.tier??null};
   const createdAt=prior?.created_at.toISOString()??created!;
   const row=memoryRow(id,createdAt,memory),{tier}=row;
   const columns=Object.keys(row),values=Object.values(row);
   const conflict=mode==='insert'?'':mode==='ignore'?'ON CONFLICT(id) DO NOTHING':
     `ON CONFLICT(id) DO UPDATE SET ${columns.slice(2).map(k=>k+'=excluded.'+k).join(',')},updated_at=now(),
       embedding=CASE WHEN memories.search_text=excluded.search_text THEN memories.embedding END,
       embedding_model=CASE WHEN memories.search_text=excluded.search_text THEN memories.embedding_model END
       WHERE memories.json IS DISTINCT FROM excluded.json`;
   const {changes}=await tx.run(`INSERT INTO memories(${columns}) VALUES(${values.map((_,i)=>'$'+(i+1))}) ${conflict}`,values);
   if(changes){
     await recordMemoryLifecycleEvent(db,id,tier);
     await recordMemoryOperationChange(db,id);
     if(mode==='replace'||prior&&(!prior.same_devices||prior.search_text!==row.search_text))await bumpProjectionRevision(db,MEMORY_RESULTS_REVISION);
     else await bumpKnownMemoryRows(db,[id]);
   }
   return {changes,tier};
 });
}
export function insertMemoryRow(db:PgDatabase,id:string,createdAt:string,input:string|MemoryTemporalLike,
 options:{ignore?:boolean;replace?:boolean}={}){
 return writeMemory(db,id,input,createdAt,options.replace?'replace':options.ignore?'ignore':'insert');
}
export function updateMemoryRowJson(db:PgDatabase,id:string,input:string|MemoryTemporalLike,createdAt?:string,expectedFingerprint?:string){
 return writeMemory(db,id,input,createdAt,'update',expectedFingerprint);
}
