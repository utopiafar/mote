import {z} from 'zod';
import type {CaptureRecord} from '@mote/shared';
import {scopeRecord} from './evidence-scope-record.js';
import type {EvidenceStore} from './evidence-store.js';
import type {Memory} from './memory-schema.js';
import {openMemoryDeletions} from './plugins/memory-deletions.js';

/** A release receipt is host scope metadata, never an original or an extraction
 * grant. It lives in the existing evidence-revocation outbox and only names
 * existing cards. Normal hides also preserve unpublished cards. */
export type ReleasedMemoryOriginal={version:1;releasedAt:string;restoredArchive?:true;memoryFingerprints:Record<string,string>;record:CaptureRecord;sourceKind:string;sourceRegistered:boolean;representation:'capture'|'material';phase:'pending'|'partial'|'complete';materialId?:string;file?:{sourceId:string;externalId:string};identity:{origins:string[];originKeys:string[];lineageKeys:string[];sourceIds:string[]}};
const table=(store:EvidenceStore,name:string)=>Boolean(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
export function releasedMemoryOriginal(store:Pick<EvidenceStore,'db'>,id:string):ReleasedMemoryOriginal|undefined {
 const row=store.db.prepare("SELECT json FROM memory_provider_evidence_revocations WHERE id=?").get(id);
 return row?JSON.parse(String(row.json)).releasedOriginal:undefined;
}

/** Called before invalidation/cascades, inside the actual release transaction.
 * Missing originals cannot acquire a release receipt after the fact. */
export function prepareMemoryOriginalRelease(store:EvidenceStore,id:string,mode:'release'|'hide'='release'):ReleasedMemoryOriginal|undefined {
 if(!store.db.isTransaction)throw Error('Memory original release requires a transaction');
 const existing=releasedMemoryOriginal(store,id);if(existing)return existing;
 const db=store.db,rows=db.prepare("SELECT m.json FROM memories m JOIN evidence_links d ON d.owner_id=m.id WHERE d.owner_type='memory' AND d.target_type IN ('item','capture') AND d.role='evidence' AND d.target_id=? AND (? OR json_extract(m.json,'$.status')='published')").all(id,Number(mode==='hide')),cards=rows.map(row=>JSON.parse(String(row.json)) as Memory);
 const rejection=table(store,'evidence_links')&&db.prepare("SELECT 1 FROM evidence_links WHERE owner_type='memory_deletion' AND target_type='item' AND target_id=? LIMIT 1").get(id);
 if(!cards.length&&!rejection)return;
 const proof=cards.flatMap(card=>card.evidence).find(e=>e.id===id),chunk=db.prepare('SELECT item_id AS capture_id FROM item_chunks WHERE id=?').get(id),raw=scopeRecord(store,chunk?String(chunk.capture_id):id);
 const formal=table(store,'material_state')?db.prepare(`SELECT e.item_id AS material_id,CASE WHEN e.current=0 THEN 1 ELSE 0 END AS invalidated,h.content_text AS source_id,json_extract(h.metadata_json,'$.external_id') AS external_id,json_extract(h.metadata_json,'$.kind') AS kind,json_extract(h.metadata_json,'$.device_id') AS device_id,CASE WHEN h.current=0 THEN 1 ELSE 0 END AS retired,CAST(COALESCE(json_extract(h.metadata_json,'$.min_visible_sequence'),1) AS INTEGER) AS min_visible_sequence,CAST(json_extract(r.metadata_json,'$.sequence') AS INTEGER) AS sequence,json_extract(r.metadata_json,'$.manifest') AS manifest,r.created_at FROM material_state e JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head' JOIN material_state r ON r.id='mr:'||h.item_id||'@'||h.revision AND r.kind='material_revision' WHERE e.id='me:'||? AND e.kind='material_evidence'`).get(id):undefined;
 if(!raw&&!formal)return;
 if(raw?.privacy.excluded||formal&&(formal.invalidated||formal.retired||Number(formal.sequence)<Number(formal.min_visible_sequence)))return;
 const p=raw?.provenance;
 if(p?.sourceId&&p.externalId){const head=db.prepare("SELECT content_text AS capture_id,CASE WHEN current=0 THEN 1 ELSE 0 END AS deleted FROM connector_sync_state WHERE kind='source_head' AND item_id=? AND revision=?").get(p.sourceId,p.externalId);if(head&&(head.deleted||head.capture_id!==raw!.id))return;}
 const manifest=formal?JSON.parse(String(formal.manifest)):undefined;
 const record=(raw?{...raw,id,...(proof?{capturedAt:proof.capturedAt}:{}),privacy:{excluded:raw.privacy.excluded,redacted:raw.privacy.redacted,mode:raw.privacy.mode,...(raw.privacy.collection?{collection:raw.privacy.collection}:{})}}:{
  id,deviceId:String(formal!.device_id??formal!.source_id),source:'message',platform:'import',appId:'mote.material',capturedAt:proof?.capturedAt??String(formal!.created_at),receivedAt:proof?.receivedAt??String(formal!.created_at),durationMs:0,privacy:{excluded:false,redacted:false,mode:'none'},
  provenance:{sourceId:String(formal!.source_id),externalId:String(formal!.external_id),revision:proof?.revision,document:{recordedAt:proof?.recordedAt,occurredAt:proof?.occurredAt,inferredAt:proof?.inferredAt,timeBasis:proof?.timeBasis,coding:manifest?.origin?.provider?manifest.origin:undefined}},
 }) as CaptureRecord;
 if(record.provenance&&'calendar' in record.provenance&&record.provenance.calendar==null){delete (record.provenance as {calendar?:unknown}).calendar;}
 if(record.provenance?.document?.coding){const value=record.provenance.document.coding;record.provenance.document.coding=Object.fromEntries(['provider','projectKey','repositoryKey','sessionId'].flatMap(key=>typeof value[key as keyof typeof value]==='string'?[[key,value[key as keyof typeof value]]]:[])) as typeof value;}
 if(record.metadata?.memoryCorrection){const value=record.metadata.memoryCorrection;record.metadata.memoryCorrection={memoryId:value.memoryId,domain:value.domain,scopeRefs:value.scopeRefs.map(({provider,projectKey,repositoryKey,sessionId})=>({provider,projectKey,repositoryKey,sessionId}))};}
 const sourceId=record.provenance?.sourceId,source=sourceId?db.prepare("SELECT kind FROM sources WHERE id=? AND json_extract(config_json,'$.id') IS NOT NULL").get(sourceId):undefined;
 const sourceKind=source?String(source.kind):formal?formal.kind==='mote.screen-segment'?'screen':formal.kind==='mote.coding-session'?'coding-agent':'material':record.source==='screen'||record.source==='ui_page'?'screen':record.provenance?.document?.coding?'coding-agent':record.source;
 const file=db.prepare("SELECT json_extract(metadata_json,'$.source_id') AS source_id,json_extract(metadata_json,'$.external_id') AS external_id FROM file_control_state WHERE id='fv:'||? AND kind='file_version'").get(chunk?String(chunk.capture_id):id);
 const identity=openMemoryDeletions(store,{records:{read:ids=>store.evidence([...ids])}}).originalIdentity(id);
 if(table(store,'memory_deletions')&&table(store,'evidence_links'))db.prepare("UPDATE memory_deletions SET json=json_set(json,'$.originalTexts',json('[]')) WHERE id IN (SELECT owner_id FROM evidence_links WHERE owner_type='memory_deletion' AND target_type='item' AND target_id=?)").run(id);
 return releasedMemoryOriginalSchema.parse({version:1,releasedAt:new Date().toISOString(),memoryFingerprints:Object.fromEntries(cards.map(card=>[card.id,card.fingerprint])),record,sourceKind,sourceRegistered:Boolean(source),representation:formal?'material':'capture',phase:formal?(manifest.coverage?.state??'pending'):raw?.ocr?.status==='pending'?'pending':raw?.ocr?.status==='failed'?'partial':'complete',...(formal?{materialId:String(formal.material_id)}:{}),...(file?{file:{sourceId:String(file.source_id),externalId:String(file.external_id)}}:{}),identity}) as unknown as ReleasedMemoryOriginal;
}

export function memoryOriginalWasReleased(store:EvidenceStore,id:string,memory:Pick<Memory,'id'|'fingerprint'>){return releasedMemoryOriginal(store,id)?.memoryFingerprints[memory.id]===memory.fingerprint;}

/** Older normal deletions have no release receipt. Check original, chunk and
 * anchor dependencies without ever reading the hidden body for presentation. */
export function hiddenMemoryOriginal(store:Pick<EvidenceStore,'db'>,id:string):boolean {
 return Boolean(store.db.prepare(`WITH RECURSIVE origins(id) AS (
  SELECT ? UNION SELECT c.item_id FROM item_chunks c JOIN origins o ON c.id=o.id
  UNION SELECT l.target_id FROM evidence_links l JOIN origins o ON l.owner_id=o.id
   WHERE l.owner_type='material_anchor' AND l.target_type='item' AND l.role='evidence'
 ) SELECT 1 FROM origins o JOIN items i ON i.id=o.id WHERE i.deleted_at IS NOT NULL LIMIT 1`).get(id));
}

/** Presentation follows current host release facts after provider digest checks.
 * Stored immutable provider records are never rewritten as new originals. */
export function memoryWithOriginalAvailability(store:EvidenceStore,memory:Memory):Memory {
 return {...memory,evidence:memory.evidence.map(reference=>{
  const {originalAvailable:_,...proof}=reference;
  if(!memoryOriginalWasReleased(store,reference.id,memory)&&!hiddenMemoryOriginal(store,reference.id))return proof;
  const {quote:__,offset:___,length:____,image:_____,fileEvidence:______,fileIndex:_______,...metadata}=proof;
  return {...metadata,originalAvailable:false};
 })};
}

/** Existing explicit source/file/Material forget commands can still find the
 * retained dependencies after their original rows have been reclaimed. */
export function releasedOriginalIdsForScope(store:EvidenceStore,scope:{sourceId?:string;materialId?:string;file?:{sourceId:string;externalId:string}}){
 const fileOrigins=new Set(scope.file?store.db.prepare("SELECT content_text AS capture_id FROM connector_sync_state WHERE kind='source_version' AND item_id=? AND revision=?").all(scope.file.sourceId,scope.file.externalId).map(row=>String(row.capture_id)):[]);
 return store.db.prepare("SELECT id,json FROM memory_provider_evidence_revocations WHERE json_type(json,'$.releasedOriginal')='object'").all().flatMap(row=>{const value=JSON.parse(String(row.json)).releasedOriginal as ReleasedMemoryOriginal;return scope.sourceId&&value.record.provenance?.sourceId===scope.sourceId||scope.materialId&&value.materialId===scope.materialId||scope.file&&(value.file?.sourceId===scope.file.sourceId&&value.file.externalId===scope.file.externalId||value.identity.origins.some(id=>fileOrigins.has(id)))?[String(row.id)]:[];});
}

const nullableString=z.string().max(4096).nullish(),date=z.string().datetime({offset:true});
const codingScope=z.object({provider:nullableString,projectKey:nullableString,repositoryKey:nullableString,sessionId:nullableString}).strict().nullish();
const scopeSchema=z.object({
 id:z.string().uuid(),deviceId:z.string().max(200),capturedAt:date,receivedAt:date.optional(),deviceName:nullableString,platform:nullableString,durationMs:z.number().nonnegative(),source:z.string().max(100),appId:nullableString,appName:nullableString,
 privacy:z.object({excluded:z.boolean(),redacted:z.boolean(),mode:z.string().max(100),collection:z.enum(['content','activity']).optional()}).strict(),
 ocr:z.object({status:nullableString}).strict().optional(),stateSeries:z.object({samples:z.array(z.object({at:nullableString}).strict()).max(1)}).strict().optional(),
 provenance:z.object({sourceId:nullableString,externalId:nullableString,revision:nullableString,calendar:z.object({start:date.nullish(),end:date.nullish(),allDay:z.boolean().nullish(),timeZone:nullableString,status:nullableString}).strict().nullish(),document:z.object({timeBasis:nullableString,occurredAt:date.nullish(),recordedAt:date.nullish(),inferredAt:date.nullish(),coding:codingScope}).strict()}).strict().optional(),
 metadata:z.object({memoryCorrection:z.object({memoryId:z.string().uuid(),domain:z.enum(['personal','coding']),scopeRefs:z.array(z.object({provider:nullableString,projectKey:nullableString,projectName:nullableString,projectIdentity:nullableString,repositoryKey:nullableString,sessionId:nullableString}).strict())}).strict().nullish(),media:z.object({sessions:z.array(z.object({appId:nullableString}).strict())}).strict()}).strict().optional(),
}).strict();
export const releasedMemoryOriginalSchema=z.object({version:z.literal(1),releasedAt:date,restoredArchive:z.literal(true).optional(),memoryFingerprints:z.record(z.string().uuid(),z.string().regex(/^[a-f0-9]{64}$/)),record:scopeSchema,sourceKind:z.string().max(200),sourceRegistered:z.boolean(),representation:z.enum(['capture','material']),phase:z.enum(['pending','partial','complete']),materialId:z.string().max(300).optional(),file:z.object({sourceId:z.string().max(200),externalId:z.string().max(4096)}).strict().optional(),identity:z.object({origins:z.array(z.string().uuid()).min(1).max(20000),originKeys:z.array(z.string().regex(/^(bytes|event|source):[a-f0-9]{64}$/)).max(60000),lineageKeys:z.array(z.string().regex(/^source:[a-f0-9]{64}$/)).max(20000),sourceIds:z.array(z.string().max(200)).max(40000)}).strict()}).strict();
export const releasedMemoryOriginalsSchema=z.array(z.object({id:z.string().uuid(),release:releasedMemoryOriginalSchema}).strict());
