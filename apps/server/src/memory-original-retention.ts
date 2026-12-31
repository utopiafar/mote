import {z} from 'zod';
import {scopeRecord} from './evidence-scope-record.js';
import type {EvidenceStore} from './evidence-store.js';
import type {Memory} from './memory-schema.js';
import {sourceContentTime} from '@mote/shared';
import {createHash} from 'node:crypto';

/** A release receipt is host scope metadata, never an original or an extraction
 * grant. It lives in the existing evidence-revocation outbox and only names
 * existing cards. Normal hides also preserve unpublished cards. */
export type ReleasedMemoryOriginal=z.infer<typeof releasedMemoryOriginalSchema>;
export async function releasedMemoryOriginal(store:Pick<EvidenceStore,'db'>,id:string){
 const row=await store.db.get<{receipt:ReleasedMemoryOriginal}>(`SELECT json->'releasedOriginal' receipt
    FROM memory_provider_evidence_revocations WHERE id=$1 AND json ? 'releasedOriginal'`,[id]);
 return row?.receipt;
}

const digest=(values:unknown[])=>createHash('sha256').update(JSON.stringify(values)).digest('hex');
/** Resolve only original identities. No text, image or credentials enter the receipt. */
export async function originalIdentity(store:EvidenceStore,id:string){
 const db=store.db;
 const roots=await db.all<{id:string;source_id:string|null;hash:string|null}>(`WITH RECURSIVE
   edges AS (SELECT id,item_id AS parent FROM item_chunks UNION ALL
    SELECT owner_id,target_id FROM evidence_links WHERE owner_type='material_anchor' AND target_type='item' AND role='evidence'),
   walk(id) AS (SELECT $1::text UNION SELECT e.parent FROM walk w JOIN edges e ON e.id=w.id)
   SELECT w.id,i.source_id,f.asset_hash AS hash FROM walk w LEFT JOIN items i ON i.id=w.id LEFT JOIN files f ON f.id=w.id
   WHERE NOT EXISTS(SELECT FROM edges e WHERE e.id=w.id) ORDER BY w.id`,[id]);
 const origins:string[]=[],originKeys:string[]=[],lineageKeys:string[]=[],sourceIds=new Set<string>();
 const records=new Map((await store.evidence(roots.map(r=>r.id))).map(r=>[r.id,r]));
 for(const root of roots){
   const retained=await releasedMemoryOriginal(store,root.id);
   if(retained){
     origins.push(...retained.identity.origins);originKeys.push(...retained.identity.originKeys);
     lineageKeys.push(...retained.identity.lineageKeys);
     for(const source of retained.identity.sourceIds)sourceIds.add(source);
     continue;
   }
   origins.push(root.id);
   if(root.source_id)sourceIds.add(root.source_id);
   const record=records.get(root.id),p=record?.provenance;
   if(root.hash)originKeys.push('bytes:'+root.hash);
   else if(record){
     originKeys.push('event:'+digest([record.ocrText,sourceContentTime(record)]));
     if(p?.sourceId&&p.externalId)originKeys.push('source:'+digest([p.sourceId,p.externalId,record.ocrText]));
   }
   if(p?.sourceId&&p.externalId)lineageKeys.push('source:'+digest([p.sourceId,p.externalId]));
 }
 return {origins:[...new Set(origins)],originKeys,lineageKeys,sourceIds:[...sourceIds].sort()};
}

export async function prepareMemoryOriginalRelease(store:EvidenceStore,id:string,mode:'release'|'hide'='release'):Promise<ReleasedMemoryOriginal|undefined>{
 if(!store.db.inTransaction)throw Error('Memory original release requires a transaction');
 const existing=await releasedMemoryOriginal(store,id);if(existing)return existing;
 const db=store.db,rows=await db.all<{json:Memory}>(`SELECT m.json FROM memories m JOIN evidence_links d ON d.owner_id=m.id
   WHERE d.owner_type='memory' AND d.target_type IN ('item','capture') AND d.role='evidence' AND d.target_id=$1
   AND ($2 OR m.status='published') ORDER BY m.id FOR UPDATE OF m`,[id,mode==='hide']);
 const cards=rows.map(r=>r.json);
 const rejection=await db.get("SELECT 1 FROM evidence_links WHERE owner_type='memory_deletion' AND target_type='item' AND target_id=$1 LIMIT 1",[id]);
 if(!cards.length&&!rejection)return;
 const proof=cards.flatMap(card=>card.evidence??[]).find(e=>e.id===id);
 const chunk=await db.get<{capture_id:string}>('SELECT item_id AS capture_id FROM item_chunks WHERE id=$1',[id]);
 const raw=await scopeRecord(store,chunk?.capture_id??id);
 const formal=await db.get<{material_id:string;source_id:string;external_id:string;kind:string;device_id:string;manifest:string;created_at:Date}>(`
   SELECT e.item_id AS material_id,h.content_text AS source_id,h.metadata_json->>'external_id' external_id,
    h.metadata_json->>'kind' kind,h.metadata_json->>'device_id' device_id,(r.metadata_json->'manifest')::text manifest,r.created_at
   FROM material_state e JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head' AND h.current
   JOIN material_state r ON r.id='mr:'||h.item_id||'@'||h.revision AND r.kind='material_revision'
   WHERE e.id='me:'||$1 AND e.kind='material_evidence' AND e.current AND
     (r.metadata_json->>'sequence')::int>=coalesce((h.metadata_json->>'min_visible_sequence')::int,1)`,[id]);
 if(!raw&&!formal)return;
 const p=raw?.provenance;
 if(p?.sourceId&&p.externalId&&await db.get(`SELECT FROM connector_sync_state WHERE kind='source_head' AND item_id=$1
   AND revision=$2 AND (NOT current OR content_text<>$3)`,[p.sourceId,p.externalId,raw!.id]))return;
 const manifest=formal?JSON.parse(String(formal.manifest)):undefined;
 const correction=raw?.metadata?.memoryCorrection;
 const record=scopeSchema.parse(raw?{
   ...raw,id,capturedAt:proof?.capturedAt??raw.capturedAt,
   privacy:{excluded:raw.privacy.excluded,redacted:raw.privacy.redacted,mode:raw.privacy.mode,collection:raw.privacy.collection},
   provenance:p&&{...p,document:{...p.document,coding:receiptCoding(p.document?.coding)}},
   metadata:raw.metadata&&{media:raw.metadata.media,memoryCorrection:correction&&{
     memoryId:correction.memoryId,domain:correction.domain,
     scopeRefs:correction.scopeRefs.map(({provider,projectKey,repositoryKey,sessionId})=>({provider,projectKey,repositoryKey,sessionId})),
   }},
 }:{
   id,deviceId:String(formal!.device_id??formal!.source_id),source:'message',platform:'import',appId:'mote.material',
   capturedAt:proof?.capturedAt??formal!.created_at.toISOString(),receivedAt:proof?.receivedAt??formal!.created_at.toISOString(),
   durationMs:0,privacy:{excluded:false,redacted:false,mode:'none'},
   provenance:{sourceId:String(formal!.source_id),externalId:String(formal!.external_id),revision:proof?.revision,
     document:{recordedAt:proof?.recordedAt,occurredAt:proof?.occurredAt,inferredAt:proof?.inferredAt,timeBasis:proof?.timeBasis,
       coding:manifest?.origin?.provider?receiptCoding(manifest.origin):undefined}},
 });
 const sourceId=record.provenance?.sourceId,source=sourceId?await db.get<{kind:string}>("SELECT kind FROM sources WHERE id=$1 AND config_json ? 'id'",[sourceId]):undefined;
 const sourceKind=source?String(source.kind):formal?formal.kind==='mote.screen-segment'?'screen':formal.kind==='mote.coding-session'?'coding-agent':'material':record.source==='screen'||record.source==='ui_page'?'screen':record.provenance?.document?.coding?'coding-agent':record.source;
 const file=await db.get<{source_id:string;external_id:string}>('SELECT source_id,external_id FROM files WHERE id=$1',[chunk?.capture_id??id]);
 const identity=await originalIdentity(store,id);
 if(formal&&!identity.sourceIds.includes(formal.source_id))identity.sourceIds.push(formal.source_id);
 await db.run(`UPDATE memory_deletions SET json=json||'{"originalTexts":[]}' WHERE id IN
  (SELECT owner_id FROM evidence_links WHERE owner_type='memory_deletion' AND target_type='item' AND target_id=$1)`,[id]);
 return releasedMemoryOriginalSchema.parse({version:1,releasedAt:new Date().toISOString(),memoryFingerprints:Object.fromEntries(cards.map(card=>[card.id,card.fingerprint])),record,sourceKind,sourceRegistered:Boolean(source),representation:formal?'material':'capture',phase:formal?(manifest.coverage?.state??'pending'):raw?.ocr?.status==='pending'?'pending':raw?.ocr?.status==='failed'?'partial':'complete',...(formal?{materialId:String(formal.material_id)}:{}),...(file?{file:{sourceId:String(file.source_id),externalId:String(file.external_id)}}:{}),identity});
}

export async function memoryOriginalWasReleased(store:EvidenceStore,id:string,memory:Pick<Memory,'id'|'fingerprint'>){return (await releasedMemoryOriginal(store,id))?.memoryFingerprints[memory.id]===memory.fingerprint;}

const originalEdges=`edges AS (
  SELECT id,item_id AS parent FROM item_chunks UNION ALL
  SELECT owner_id,target_id FROM evidence_links WHERE owner_type='material_anchor' AND target_type='item' AND role='evidence'
 )`;
/** Older normal deletions have no release receipt. Check original, chunk and
 * anchor dependencies without ever reading the hidden body for presentation. */
export async function hiddenMemoryOriginal(store:Pick<EvidenceStore,'db'>,id:string){
 return !!await store.db.get(`WITH RECURSIVE ${originalEdges},
 origins(id) AS (SELECT $1::text UNION SELECT e.parent FROM origins o JOIN edges e ON e.id=o.id)
 SELECT 1 FROM origins o JOIN items i ON i.id=o.id WHERE i.deleted_at IS NOT NULL LIMIT 1`,[id]);
}
type OriginalAvailability={hidden:boolean;release?:ReleasedMemoryOriginal};
/** Keep each reference separate when multiple chunks or anchors share a parent. */
export async function memoryOriginalAvailabilityBatch(store:Pick<EvidenceStore,'db'>,ids:readonly string[]){
 const snapshot=new Map<string,OriginalAvailability>();
 if(!ids.length)return snapshot;
 const rows=await store.db.all<{id:string;hidden:boolean;receipt:ReleasedMemoryOriginal|null}>(`
   WITH RECURSIVE wanted(id) AS (SELECT unnest($1::text[])), ${originalEdges},
   origins(root,id) AS (SELECT id,id FROM wanted UNION SELECT o.root,e.parent FROM origins o JOIN edges e ON e.id=o.id),
   hidden AS (SELECT DISTINCT o.root FROM origins o JOIN items i ON i.id=o.id WHERE i.deleted_at IS NOT NULL)
   SELECT w.id,h.root IS NOT NULL AS hidden,r.json->'releasedOriginal' AS receipt
   FROM wanted w LEFT JOIN hidden h ON h.root=w.id
   LEFT JOIN memory_provider_evidence_revocations r ON r.id=w.id`,[[...new Set(ids)]]);
 for(const row of rows)snapshot.set(row.id,{hidden:row.hidden,release:row.receipt??undefined});
 return snapshot;
}
// Shared metadata never grants access across Memory identities or fingerprints.
export async function memoryWithOriginalAvailability(store:EvidenceStore,memory:Memory,
 snapshot?:Map<string,OriginalAvailability>):Promise<Memory>{
 const evidence=[];
 for(const reference of memory.evidence){
   const {originalAvailable:_,...proof}=reference;
   let availability=snapshot?.get(reference.id);
   if(!availability){
     availability={release:await releasedMemoryOriginal(store,reference.id),hidden:await hiddenMemoryOriginal(store,reference.id)};
     snapshot?.set(reference.id,availability);
   }
   if(!availability.hidden&&availability.release?.memoryFingerprints[memory.id]!==memory.fingerprint){
     evidence.push(proof);continue;
   }
   const {quote,offset,length,image,fileEvidence,fileIndex,...metadata}=proof;
   evidence.push({...metadata,originalAvailable:false});
 }
 return {...memory,evidence};
}
export async function releasedOriginalIdsForScope(store:EvidenceStore,scope:{sourceId?:string;materialId?:string;file?:{sourceId:string;externalId:string}}){
 const rows=await store.db.all<{id:string}>(`SELECT id FROM memory_provider_evidence_revocations WHERE json ? 'releasedOriginal' AND (
   json#>>'{releasedOriginal,record,provenance,sourceId}'=$1 OR (json#>'{releasedOriginal,identity,sourceIds}') ? $1
   OR json#>>'{releasedOriginal,materialId}'=$2 OR (json#>>'{releasedOriginal,file,sourceId}'=$3 AND json#>>'{releasedOriginal,file,externalId}'=$4)
   OR EXISTS(SELECT FROM connector_sync_state s WHERE s.kind='source_version' AND s.item_id=$3 AND s.revision=$4
    AND (json#>'{releasedOriginal,identity,origins}') ? s.content_text))`,
    [scope.sourceId??null,scope.materialId??null,scope.file?.sourceId??null,scope.file?.externalId??null]);
 return rows.map(r=>r.id);
}

const nullableString=z.string().max(4096).nullish(),date=z.string().datetime({offset:true});
const codingScope=z.object({provider:nullableString,projectKey:nullableString,repositoryKey:nullableString,sessionId:nullableString}).strict().nullish();
function receiptCoding(value:unknown){
 if(!value||typeof value!=='object')return;
 const keys=new Set(['provider','projectKey','repositoryKey','sessionId']);
 return codingScope.parse(Object.fromEntries(Object.entries(value).filter(([key,field])=>keys.has(key)&&typeof field==='string')));
}
const scopeSchema=z.object({
 id:z.string().uuid(),deviceId:z.string().max(200),capturedAt:date,receivedAt:date.optional(),deviceName:nullableString,platform:nullableString,durationMs:z.number().nonnegative(),source:z.string().max(100),appId:nullableString,appName:nullableString,
 privacy:z.object({excluded:z.boolean(),redacted:z.boolean(),mode:z.string().max(100),collection:z.enum(['content','activity']).optional()}).strict(),
 ocr:z.object({status:nullableString}).strict().optional(),stateSeries:z.object({samples:z.array(z.object({at:nullableString}).strict()).max(1)}).strict().optional(),
 provenance:z.object({sourceId:nullableString,externalId:nullableString,revision:nullableString,calendar:z.object({start:date.nullish(),end:date.nullish(),allDay:z.boolean().nullish(),timeZone:nullableString,status:nullableString}).strict().nullish(),document:z.object({timeBasis:nullableString,occurredAt:date.nullish(),recordedAt:date.nullish(),inferredAt:date.nullish(),coding:codingScope}).strict()}).strict().optional(),
 metadata:z.object({memoryCorrection:z.object({memoryId:z.string().uuid(),domain:z.enum(['personal','coding']),scopeRefs:z.array(z.object({provider:nullableString,projectKey:nullableString,projectName:nullableString,projectIdentity:nullableString,repositoryKey:nullableString,sessionId:nullableString}).strict())}).strict().nullish(),media:z.object({sessions:z.array(z.object({appId:nullableString}).strict())}).strict()}).strict().optional(),
}).strict();
export const releasedMemoryOriginalSchema=z.object({version:z.literal(1),releasedAt:date,restoredArchive:z.literal(true).optional(),memoryFingerprints:z.record(z.string().uuid(),z.string().regex(/^[a-f0-9]{64}$/)),record:scopeSchema,sourceKind:z.string().max(200),sourceRegistered:z.boolean(),representation:z.enum(['capture','material']),phase:z.enum(['pending','partial','complete']),materialId:z.string().max(300).optional(),file:z.object({sourceId:z.string().max(200),externalId:z.string().max(4096)}).strict().optional(),identity:z.object({origins:z.array(z.string().uuid()).min(1).max(20000),originKeys:z.array(z.string().regex(/^(bytes|event|source):[a-f0-9]{64}$/)).max(60000),lineageKeys:z.array(z.string().regex(/^source:[a-f0-9]{64}$/)).max(20000),sourceIds:z.array(z.string().max(200)).max(40000)}).strict()}).strict();
export const releasedMemoryOriginalsSchema=z.array(z.object({id:z.string().uuid(),release:releasedMemoryOriginalSchema}).strict());
