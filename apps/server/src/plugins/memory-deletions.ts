import {randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {z} from 'zod';
import type {QueryInput} from '@mote/agent';
import {sourceContentTime,sourceIdSchema,type CaptureRecord,type QueryResult} from '@mote/shared';
import {isQueryOnly} from '../schema-installation.js';
import {StoreError,sha256} from '../evidence-store.js';

import {memoryRelationSchema,type Memory} from '../memory-schema.js';
import {hiddenMemoryOriginal,releasedMemoryOriginal} from '../memory-original-retention.js';
import {EVIDENCE_LINKS_DDL} from '../unified-storage.js';
import {EVIDENCE_LINK_OWNER,EVIDENCE_LINK_ROLE,EVIDENCE_LINK_TARGET,insertEvidenceLink} from '../evidence-links.js';
import {onMemoriesDeleted,onMemoriesUpdated} from '../retirement-hooks.js';

export const memoryDeletionSchema=z.object({id:z.string().uuid(),memoryId:z.string().uuid(),title:z.string(),statement:z.string(),uncertainty:z.string(),deletedAt:z.string().datetime({offset:true}),originKeys:z.array(z.string().regex(/^(bytes|event|source):[a-f0-9]{64}$/)).min(1).max(60000),lineageKeys:z.array(z.string().regex(/^source:[a-f0-9]{64}$/)).max(20000),originalTexts:z.array(z.string().max(12000)).max(100),dependencies:z.array(z.string().uuid()).min(1).max(20000),derivationSourceIds:z.array(sourceIdSchema).max(40000),sourceLineageComplete:z.boolean()}).strict();
type Rejection=z.infer<typeof memoryDeletionSchema>;
type Candidate={title:string;statement:string;uncertainty:string;evidenceIds?:string[];evidence?:{id:string;quote?:string;image?:{originalSha256:string;viewId:string}}[]};
/** Canonical original reads stay a host port; the ledger never reaches through
 * a domain feature bag or constructs its own storage reader. */
export interface MemoryDeletionRecordPort {read(ids:readonly string[]):CaptureRecord[];}
/** The deletion ledger only needs the vault's SQL handle; it
 * never receives the Store object or another domain's feature bag. */
export interface MemoryDeletionStore {readonly db:DatabaseSync;}
export interface MemoryDeletionPorts {
  readonly records:MemoryDeletionRecordPort;
}
/** This plugin owns the durable owner-rejection ledger and its schema. The record
 * storage opens this plugin factory so extraction and publication share one
 * ledger instance; publication later attaches the live binding port. */
export function openMemoryDeletions(store:MemoryDeletionStore,ports:MemoryDeletionPorts):MemoryDeletions{return new MemoryDeletions(store,ports);}
export function exportMemoryDeletions(store:MemoryDeletionStore,records:MemoryDeletionRecordPort){return openMemoryDeletions(store,{records}).export();}
export function restoreMemoryDeletions(store:MemoryDeletionStore,records:MemoryDeletionRecordPort,raw:unknown){openMemoryDeletions(store,{records}).restore(raw);}
/** A user's deletion constrains regeneration, not original-evidence retention.
 * Content/provenance identity is deterministic; only a model compares meaning. */
export class MemoryDeletions {
  private readonly read:(ids:string[])=>CaptureRecord[];
  constructor(private store:MemoryDeletionStore,ports:MemoryDeletionPorts){
    this.read=ids=>ports.records.read(ids);
    if(isQueryOnly(store.db))return;
    store.db.exec(`${EVIDENCE_LINKS_DDL}
      CREATE TABLE IF NOT EXISTS memory_deletions(id TEXT PRIMARY KEY,json TEXT NOT NULL);
      DROP TRIGGER IF EXISTS memory_deletion_original_removed;
      DROP TRIGGER IF EXISTS memory_deletion_anchor_removed;
      DROP TABLE IF EXISTS memory_deletion_dependencies;`);
  }
  export(){return this.store.db.prepare('SELECT json FROM memory_deletions ORDER BY id').all().map(row=>memoryDeletionSchema.parse(JSON.parse(String(row.json))));}
  restore(raw:unknown){
    const values=z.array(memoryDeletionSchema).parse(raw),db=this.store.db,own=!db.isTransaction;
    db.exec(own?'BEGIN IMMEDIATE':'SAVEPOINT memory_deletions_restore');
    try{for(const value of values){
      if(value.dependencies.some(id=>!this.read([id]).length&&!releasedMemoryOriginal(this.store,id)))throw new StoreError('Memory deletion archive is missing its original dependencies');
      const actualKeys=[...new Set(value.dependencies.flatMap(id=>this.keys(id)))].sort(),actualLineage=[...new Set(value.dependencies.flatMap(id=>this.lineage(id)))].sort();
      if(JSON.stringify([...new Set(value.originKeys)].sort())!==JSON.stringify(actualKeys)||JSON.stringify([...new Set(value.lineageKeys)].sort())!==JSON.stringify(actualLineage))throw new StoreError('Memory deletion archive original identity mismatch');
      const actualSources=this.sourceIds(value.dependencies);
      if(value.sourceLineageComplete&&actualSources.some(id=>!value.derivationSourceIds.includes(id)))throw new StoreError('Memory deletion archive source lineage mismatch');
      value.derivationSourceIds=[...new Set([...value.derivationSourceIds,...actualSources])].sort();
      // A deleted Memory may quote the formal, structured projection of these
      // originals. Its routing dependencies intentionally resolve to captures,
      // while its exact quote remains an immutable Material block.
      const inputs=JSON.stringify(value.dependencies),anchors=this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='evidence_links'").get()?this.store.db.prepare(`SELECT owner_id AS anchor_id FROM evidence_links
        WHERE owner_type='material_anchor' AND target_type='item' AND role='evidence' AND owner_id IN (SELECT owner_id FROM evidence_links WHERE owner_type='material_anchor' AND target_type='item' AND role='evidence' AND target_id IN (SELECT value FROM json_each(?))) GROUP BY owner_id
        HAVING sum(CASE WHEN target_id IN (SELECT value FROM json_each(?)) THEN 0 ELSE 1 END)=0`).all(inputs,inputs).map(row=>String(row.anchor_id)):[];
      const ids=[...value.dependencies,...anchors],originals:string[]=[];
      // Archive verification must cover every proof through the same bounded
      // read API; a large Material cannot lose quotes after the first 200 IDs.
      for(let offset=0;offset<ids.length;offset+=200)originals.push(...this.read(ids.slice(offset,offset+200)).map(r=>r.ocrText));
      for(const id of value.dependencies)originals.push(...this.store.db.prepare('SELECT text FROM item_chunks WHERE item_id=?').all(id).map(row=>String(row.text)));
      if(value.originalTexts.some(text=>text&&!originals.some(original=>original.includes(text))))throw new StoreError('Memory deletion archive original text mismatch');
      const prior=this.store.db.prepare('SELECT json FROM memory_deletions WHERE id=?').get(value.id),json=JSON.stringify(value);
      if(prior&&prior.json!==json)throw new StoreError('Memory deletion archive conflicts with an existing intent',409);
      const rows=value.dependencies.map(id=>[value.id,id,JSON.stringify({originKeys:this.keys(id),lineageKeys:this.lineage(id)})] as const);
      this.store.db.prepare('INSERT OR IGNORE INTO memory_deletions VALUES(?,?)').run(value.id,json);
      for(const [deletionId,evidenceId,metadataJson] of rows)insertEvidenceLink(this.store.db,EVIDENCE_LINK_OWNER.memoryDeletion,deletionId,EVIDENCE_LINK_TARGET.item,evidenceId,EVIDENCE_LINK_ROLE.evidence,metadataJson,value.deletedAt,{ignore:true});
      this.revoke(value.memoryId);
    }db.exec(own?'COMMIT':'RELEASE memory_deletions_restore');
    }catch(error){
      if(db.isTransaction)db.exec(own?'ROLLBACK':'ROLLBACK TO memory_deletions_restore; RELEASE memory_deletions_restore');
      throw error;
    }
  }
  revoke(memoryId:string){
    const updated=this.store.db.prepare(`WITH RECURSIVE affected(id) AS (SELECT ? UNION SELECT m.id FROM memories m,affected a,json_each(m.json,'$.relatedMemoryIds') p WHERE p.value=a.id)
      UPDATE memories SET json=json_set(json,'$.status','stale','$.staleReason','memory_deleted') WHERE id IN (SELECT id FROM affected) AND id!=?
      RETURNING id,json_extract(json,'$.tier') AS tier`).all(memoryId,memoryId) as Array<{id:string;tier:string|null}>;
    if(updated.length)onMemoriesUpdated(this.store.db,updated);
    const changes=Number(this.store.db.prepare('DELETE FROM memories WHERE id=?').run(memoryId).changes);
    if(changes>0)onMemoriesDeleted(this.store.db,[memoryId]);
    return changes;
  }
  snapshot(){return sha256(JSON.stringify({deletions:this.store.db.prepare('SELECT id,json FROM memory_deletions ORDER BY id').all()}));}
  private origins(id:string,seen=new Set<string>()):string[]{
    if(seen.has(id))return [];seen.add(id);
    const released=releasedMemoryOriginal(this.store,id);if(released)return released.identity.origins;
    const file=this.store.db.prepare('SELECT item_id AS capture_id FROM item_chunks WHERE id=?').get(id);
    if(file)return this.origins(String(file.capture_id),seen);
    if(this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='evidence_links'").get()){
      const dependencies=this.store.db.prepare("SELECT target_id AS evidence_id FROM evidence_links WHERE owner_type='material_anchor' AND owner_id=? AND target_type='item' AND role='evidence'").all(id);
      if(dependencies.length)return [...new Set(dependencies.flatMap(row=>this.origins(String(row.evidence_id),seen)))];
    }
    return [id];
  }
  /** Pre-receipt normal hides kept the immutable row. Only the rejection
   * ledger may use it to derive the same event/source digests as a live read. */
  private identityRecord(id:string){
    const live=this.read([id])[0];
    if(live)return live;
    const row=this.store.db.prepare(`SELECT payload_json,
      (SELECT json_extract(metadata_json,'$.text') FROM item_outputs WHERE item_id=items.id AND kind='perception_result' AND revision='ocr' AND current=1) AS ocr
      FROM items WHERE id=? AND fingerprint IS NOT NULL AND deleted_at IS NOT NULL`).get(id);
    if(!row)return;
    const record=JSON.parse(String(row.payload_json)) as CaptureRecord;
    if(typeof row.ocr==='string')record.ocrText=row.ocr;
    return record;
  }
  private keys(id:string){
    const released=releasedMemoryOriginal(this.store,id);if(released)return released.identity.originKeys;
    return this.origins(id).flatMap(origin=>{
      const binary=this.store.db.prepare("SELECT NULLIF(content_text,'') AS object_hash FROM file_control_state WHERE id='fv:'||? AND kind='file_version'").get(origin)?.object_hash;
      if(typeof binary==='string'&&binary)return ['bytes:'+binary];
      const retained=releasedMemoryOriginal(this.store,origin);if(retained)return retained.identity.originKeys;
      const record=this.identityRecord(origin);if(!record)return [];
      const p=record.provenance;
      // Reprocessing and reimport timestamps are not a new observation. Original
      // event time distinguishes a genuinely repeated expression on another date.
      const keys=['event:'+sha256(JSON.stringify([record.ocrText,sourceContentTime(record)]))];
      if(p?.sourceId&&p.externalId)keys.push('source:'+sha256(JSON.stringify([p.sourceId,p.externalId,record.ocrText])));
      return keys;
    });
  }
  private lineage(id:string){const released=releasedMemoryOriginal(this.store,id);if(released)return released.identity.lineageKeys;return this.origins(id).flatMap(origin=>{const p=this.identityRecord(origin)?.provenance;return p?.sourceId&&p.externalId?['source:'+sha256(JSON.stringify([p.sourceId,p.externalId]))]:[];});}
  originalIdentity(id:string){return {origins:this.origins(id),originKeys:this.keys(id),lineageKeys:this.lineage(id),sourceIds:this.sourceIds([id])};}
  private sourceIds(ids:string[]){
    const hasMaterials=Boolean(this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='material_state'").get()),sources=new Set<string>();
    for(const id of new Set(ids.flatMap(id=>[id,...this.origins(id)]))){
      for(const source of releasedMemoryOriginal(this.store,id)?.identity.sourceIds??[])sources.add(source);
      const raw=this.store.db.prepare("SELECT source_id FROM items WHERE id=? AND fingerprint IS NOT NULL").get(id)?.source_id;
      const material=hasMaterials?this.store.db.prepare("SELECT h.content_text AS source_id FROM material_state e JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head' WHERE e.id='me:'||? AND e.kind='material_evidence'").get(id)?.source_id:undefined;
      for(const source of [raw,material])if(typeof source==='string')sources.add(source);
    }
    return [...sources].sort();
  }
  /** Follow only stored, version-pinned supersession edges in this archive.
   * Owner corrections cite their own note, so their ancestors' originals must
   * also route a later attempt to regenerate the deleted conclusion. */
  private deletionEvidenceIds(memory:Memory){
    const ids=new Set<string>(),visited=new Set<string>(),path=new Set<string>();
    const visit=(current:Memory,depth:number)=>{
      if(path.has(current.id))throw new StoreError('Memory deletion lineage is cyclic',409);
      if(visited.has(current.id))return;
      if(depth>256||visited.size>=1000)throw new StoreError('Memory deletion lineage is too deep',409);
      path.add(current.id);
      const evidence=z.array(z.string().uuid()).min(1).max(30).safeParse(current.evidenceIds);
      if(!evidence.success)throw new StoreError('Memory deletion lineage has invalid original evidence',409);
      for(const id of evidence.data){
        if(current.id!==memory.id&&!this.keys(id).length)throw new StoreError('Memory deletion lineage original is unavailable',409);
        ids.add(id);
      }
      const parsed=z.array(memoryRelationSchema).max(20).safeParse(current.relations??[]);
      if(!parsed.success)throw new StoreError('Memory deletion lineage relations are invalid',409);
      // A proposal has not superseded its target. Archive restore turns every
      // Memory stale, losing that status. A never-published proposal is v1; if
      // it was owner-corrected first, correction advanced it only to v2 and
      // set supersededBy. Publication itself advances to v2, so correcting a
      // published non-correction Memory must leave it at v3 or later. Owner
      // corrections have their own exact relation and must always be followed.
      const neverPublished=current.status==='proposed'||current.status==='stale'&&!current.correction&&
        (current.version===1||(current.version===2&&Boolean(current.supersededBy)));
      const relations=parsed.data.filter(relation=>relation.kind==='supersedes');
      if(current.correction&&(!current.evidenceIds.includes(current.correction.noteId)||!relations.some(relation=>relation.memoryId===current.correction!.memoryId&&relation.fingerprint===current.correction!.fingerprint)))throw new StoreError('Memory correction lineage is inconsistent',409);
      for(const relation of relations){
        const row=this.store.db.prepare('SELECT json FROM memories WHERE id=?').get(relation.memoryId);
        if(!row){if(neverPublished)continue;throw new StoreError('Memory deletion lineage ancestor is missing',409);}
        let ancestor:Memory;
        try{ancestor=JSON.parse(String(row.json)) as Memory;}catch{throw new StoreError('Memory deletion lineage ancestor is unreadable',409);}
        // A merely proposed relation is not an ancestor. If a trustworthy
        // reverse edge exists, follow and validate it even after archive
        // restore or evidence invalidation changed the proposal's status.
        if(neverPublished&&ancestor.supersededBy!==current.id)continue;
        // The relation pins the historical content. A later metadata version
        // may advance, while its fingerprint and supersededBy edge stay exact.
        if(ancestor.id!==relation.memoryId||ancestor.fingerprint!==relation.fingerprint||
          ancestor.supersededBy!==current.id||ancestor.version<=relation.version)
          throw new StoreError('Memory deletion lineage changed; refresh before deleting',409);
        visit(ancestor,depth+1);
      }
      path.delete(current.id);visited.add(current.id);
    };
    visit(memory,0);
    if(ids.size>20000)throw new StoreError('Memory deletion lineage exceeds the supported evidence limit',409);
    return [...ids];
  }
  remember(memory:Memory){
    const routedEvidence=this.deletionEvidenceIds(memory);
    const dependencies=[...new Set(routedEvidence.flatMap(id=>this.origins(id)))];
    const value:Rejection={id:randomUUID(),memoryId:memory.id,title:memory.title,statement:memory.statement,uncertainty:memory.uncertainty,deletedAt:new Date().toISOString(),originKeys:[...new Set(routedEvidence.flatMap(id=>this.keys(id)))],lineageKeys:[...new Set(routedEvidence.flatMap(id=>this.lineage(id)))],originalTexts:[...new Set((memory.evidence??[]).flatMap(e=>e.quote&&!releasedMemoryOriginal(this.store,e.id)&&!hiddenMemoryOriginal(this.store,e.id)?[e.quote]:[]))],dependencies,derivationSourceIds:this.sourceIds([...routedEvidence,...dependencies]),sourceLineageComplete:true};
    if(!value.originKeys.length)throw new StoreError('Deletion evidence identity is unavailable',409);
    memoryDeletionSchema.parse(value);
    const json=JSON.stringify(value),rows=dependencies.map(id=>[value.id,id,JSON.stringify({originKeys:this.keys(id),lineageKeys:this.lineage(id)})] as const);
    this.store.db.prepare('INSERT INTO memory_deletions VALUES(?,?)').run(value.id,json);
    for(const [deletionId,evidenceId,metadataJson] of rows)insertEvidenceLink(this.store.db,EVIDENCE_LINK_OWNER.memoryDeletion,deletionId,EVIDENCE_LINK_TARGET.item,evidenceId,EVIDENCE_LINK_ROLE.evidence,metadataJson,value.deletedAt,{ignore:false});
  }
  /** Deterministic deletion tombstone check (no extra LLM judge). Rejects
   * regenerated candidates that rely solely on already-deleted original evidence,
   * while allowing candidates supported by genuinely new evidence. */
  async review(input:QueryInput,result:QueryResult):Promise<QueryResult>{
    input.signal?.throwIfAborted();
    const snapshot=this.snapshot(),value=JSON.parse(result.answer) as {memories:Candidate[];citationIds?:string[]};
    if(!value.memories.length)return result;
    const rejections=this.store.db.prepare('SELECT json FROM memory_deletions ORDER BY id').all().map(row=>JSON.parse(String(row.json)) as Rejection);
    const candidateEvidenceIds=(candidate:Candidate)=>Array.isArray(candidate.evidenceIds)&&candidate.evidenceIds.length
      ?candidate.evidenceIds
      :[...new Set((candidate.evidence??[]).map(item=>item.id).filter((id):id is string=>typeof id==='string'&&id.length>0))];
    const kept:Candidate[]=[];
    for(const candidate of value.memories){
      let rejected=false;
      const evidenceIds=candidateEvidenceIds(candidate);
      const keys=new Map(evidenceIds.map(id=>[id,this.keys(id)])),lineage=new Map(evidenceIds.map(id=>[id,this.lineage(id)]));
      for(const deletion of rejections){
        input.signal?.throwIfAborted();
        if(!evidenceIds.some(id=>keys.get(id)!.some(key=>deletion.originKeys.includes(key))||lineage.get(id)!.some(key=>deletion.lineageKeys.includes(key))))continue;
        const newEvidenceIds=evidenceIds.filter(id=>{const values=keys.get(id)!;if(!values.length||values.some(key=>deletion.originKeys.includes(key)))return false;if(!lineage.get(id)!.some(key=>deletion.lineageKeys.includes(key)))return true;const oldTexts=[...deletion.originalTexts,...this.read(deletion.dependencies).map(r=>r.ocrText)];return candidate.evidence?.some(e=>e.id===id&&typeof e.quote==='string'&&!oldTexts.some(text=>text.includes(e.quote!)))??false;});
        if(!newEvidenceIds.length){rejected=true;break;}
      }
      if(!rejected)kept.push(candidate);
    }
    if(this.snapshot()!==snapshot)throw new StoreError('Memory deletion policy changed during review',409);
    const coverage=(value as typeof value&{coverage?:{key?:string;state:string;candidateIndexes?:number[]}[]}).coverage;
    const members=(input.taskContext?.memoryWork as {members?:{key:string;id:string}[]}|undefined)?.members;
    const memberIdByKey=new Map((members??[]).map(member=>[member.key,member.id]));
    const indexes=new Map(kept.map((candidate,index)=>[candidate,index]));
    const mapped=coverage?.map(row=>{
      if(!Array.isArray(row.candidateIndexes)){
        if(row.state!=='checked'||kept.length===value.memories.length)return row;
        const memberId=typeof row.key==='string'?memberIdByKey.get(row.key):undefined;
        const stillSupported=memberId?kept.some(candidate=>candidateEvidenceIds(candidate).includes(memberId)):kept.length>0;
        return {...row,state:stillSupported?row.state:'no_candidates'};
      }
      const candidateIndexes=row.candidateIndexes.flatMap(index=>{const mapped=indexes.get(value.memories[index]);return mapped===undefined?[]:[mapped];});
      return {...row,candidateIndexes,state:row.state==='checked'&&!candidateIndexes.length?'no_candidates':row.state};
    });
    return {...result,answer:JSON.stringify({...value,memories:kept,...(mapped?{coverage:mapped}:{})})};
  }
}
