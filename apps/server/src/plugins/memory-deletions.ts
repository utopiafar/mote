import {asyncSome,asyncFlatMap,asyncMap,asyncFilter} from '../async-collections.js';
import {randomUUID} from 'node:crypto';
import type {PgDatabase} from '../pg-database.js';
import {lockEvidence} from '../pg-evidence.js';
import {z} from 'zod';
import type {QueryInput} from '@mote/agent';
import {sourceContentTime,sourceIdSchema,type CaptureRecord,type QueryResult} from '@mote/shared';
import {StoreError,sha256} from '../evidence-store.js';

import {memoryRelationSchema,memorySchema,type Memory} from '../memory-schema.js';
import {reportsEventOnly} from '../memory-attribution-proof.js';
import {locateMemoryQuote} from '../memory-validation.js';
import {memoryReadRanges,type MemoryReadRange} from '../memory-read-context.js';
import {memoryWorkSupport,type MemoryWorkMember} from '../memory-work-contract.js';
import {hiddenMemoryOriginal,releasedMemoryOriginal} from '../memory-original-retention.js';
import {EVIDENCE_LINK_OWNER,EVIDENCE_LINK_ROLE,EVIDENCE_LINK_TARGET,insertEvidenceLink} from '../evidence-links.js';
import {invalidateMemoryDescendants,retireMemoryProducts} from '../memory-evidence-revocation.js';

export const memoryDeletionSchema=z.object({tentativeObservation:z.literal(true).optional(),id:z.string().uuid(),memoryId:z.string().uuid(),title:z.string(),statement:z.string(),uncertainty:z.string(),deletedAt:z.string().datetime({offset:true}),originKeys:z.array(z.string().regex(/^(bytes|event|source):[a-f0-9]{64}$/)).min(1).max(60000),lineageKeys:z.array(z.string().regex(/^source:[a-f0-9]{64}$/)).max(20000),originalTexts:z.array(z.string().max(12000)).max(100),dependencies:z.array(z.string().uuid()).min(1).max(20000),derivationSourceIds:z.array(sourceIdSchema).max(40000),sourceLineageComplete:z.boolean()}).strict();
type Rejection=z.infer<typeof memoryDeletionSchema>;
type Candidate={admission?:Memory['admission'];contextPriority?:string;relations?:unknown[];title:string;statement:string;uncertainty:string;evidenceIds?:string[];evidence?:{id:string;quote?:string;offset?:number|null;image?:unknown}[]};
/** Canonical original reads stay a host port; the ledger never reaches through
 * a domain feature bag or constructs its own storage reader. */
export interface MemoryDeletionRecordPort {read(ids:readonly string[]):Promise<CaptureRecord[]>;}
/** The deletion ledger only needs the vault's SQL handle; it
 * never receives the Store object or another domain's feature bag. */
export interface MemoryDeletionStore {readonly db:PgDatabase;}
export interface MemoryDeletionPorts {
  readonly records:MemoryDeletionRecordPort;
}
/** This plugin owns the durable owner-rejection ledger and its schema. The record
 * storage opens this plugin factory so extraction and publication share one
 * ledger instance; publication later attaches the live binding port. */
export function openMemoryDeletions(store:MemoryDeletionStore,ports:MemoryDeletionPorts):MemoryDeletions{return new MemoryDeletions(store,ports);}
export async function exportMemoryDeletions(store:MemoryDeletionStore,records:MemoryDeletionRecordPort){return await openMemoryDeletions(store,{records}).export();}
export async function restoreMemoryDeletions(store:MemoryDeletionStore,records:MemoryDeletionRecordPort,raw:unknown){return await openMemoryDeletions(store,{records}).restore(raw);}
/** A user's deletion constrains regeneration, not original-evidence retention.
 * Content/provenance identity is deterministic; only a model compares meaning. */
export class MemoryDeletions {
  private readonly read:(ids:string[])=>Promise<CaptureRecord[]>;
  constructor(private store:MemoryDeletionStore,ports:MemoryDeletionPorts){
    this.read=async ids=>await ports.records.read(ids);
  }
  async export(){return (await this.store.db.all('SELECT json FROM memory_deletions ORDER BY id')).map(row=>memoryDeletionSchema.parse(row.json));}
  async restore(raw:unknown){
    const values=z.array(memoryDeletionSchema).parse(raw),db=this.store.db;
    return await db.transaction(async tx=>{
      await lockEvidence(tx,['memory:ledger']);
      for(const value of values){
      if(await asyncSome(value.dependencies,async id=>!(await this.read([id])).length&&!await releasedMemoryOriginal(this.store,id)))throw new StoreError('Memory deletion archive is missing its original dependencies');
      const actualKeys=[...new Set(await asyncFlatMap(value.dependencies,async id=>await this.keys(id)))].sort(),actualLineage=[...new Set(await asyncFlatMap(value.dependencies,async id=>await this.lineage(id)))].sort();
      if(JSON.stringify([...new Set(value.originKeys)].sort())!==JSON.stringify(actualKeys)||JSON.stringify([...new Set(value.lineageKeys)].sort())!==JSON.stringify(actualLineage))throw new StoreError('Memory deletion archive original identity mismatch');
      const actualSources=await this.sourceIds(value.dependencies);
      if(value.sourceLineageComplete&&actualSources.some(id=>!value.derivationSourceIds.includes(id)))throw new StoreError('Memory deletion archive source lineage mismatch');
      value.derivationSourceIds=[...new Set([...value.derivationSourceIds,...actualSources])].sort();
      // A deleted Memory may quote the formal, structured projection of these
      // originals. Its routing dependencies intentionally resolve to captures,
      // while its exact quote remains an immutable Material block.
      const inputs=JSON.stringify(value.dependencies),anchors=(await this.store.db.all(`SELECT owner_id AS anchor_id FROM evidence_links
        WHERE owner_type='material_anchor' AND target_type='item' AND role='evidence' AND owner_id IN (SELECT owner_id FROM evidence_links WHERE owner_type='material_anchor' AND target_type='item' AND role='evidence' AND target_id IN (SELECT value FROM jsonb_array_elements_text($1::jsonb))) GROUP BY owner_id
        HAVING sum(CASE WHEN target_id IN (SELECT value FROM jsonb_array_elements_text($2::jsonb)) THEN 0 ELSE 1 END)=0`,[inputs,inputs])).map(row=>String(row.anchor_id));
      const ids=[...value.dependencies,...anchors],originals:string[]=[];
      // Archive verification must cover every proof through the same bounded
      // read API; a large Material cannot lose quotes after the first 200 IDs.
      for(let offset=0;offset<ids.length;offset+=200)originals.push(...(await this.read(ids.slice(offset,offset+200))).map(r=>r.ocrText));
      for(const id of value.dependencies)originals.push(...(await this.store.db.all('SELECT content_text AS text FROM item_chunks WHERE item_id=$1',[id])).map(row=>String(row.text)));
      if(value.originalTexts.some(text=>text&&!originals.some(original=>original.includes(text))))throw new StoreError('Memory deletion archive original text mismatch');
      const json=JSON.stringify(value);
      if(await tx.get('SELECT 1 FROM memory_deletions WHERE id=$1 AND json<>$2::jsonb',[value.id,json]))throw new StoreError('Memory deletion archive conflicts with an existing intent',409);
      const rows=await asyncMap(value.dependencies,async id=>[value.id,id,JSON.stringify({originKeys:await this.keys(id),lineageKeys:await this.lineage(id)})] as const);
      await this.store.db.run('INSERT INTO memory_deletions(id,json) VALUES($1,$2) ON CONFLICT DO NOTHING',[value.id,json]);
      for(const [deletionId,evidenceId,metadataJson] of rows)await insertEvidenceLink(this.store.db,EVIDENCE_LINK_OWNER.memoryDeletion,deletionId,EVIDENCE_LINK_TARGET.item,evidenceId,EVIDENCE_LINK_ROLE.evidence,metadataJson,value.deletedAt,{ignore:true});
      await this.revoke(value.memoryId);
      }
    });
  }
  async revoke(memoryId:string){
    const db=this.store.db;
    return await db.transaction(async tx=>{
      await lockEvidence(tx,['memory:ledger']);
      await invalidateMemoryDescendants(db,memoryId,'memory_deleted');
      const {changes}=await tx.run('DELETE FROM memories WHERE id=$1',[memoryId]);
      if(changes)await retireMemoryProducts(db,[memoryId],true);
      return changes;
    });
  }
  async snapshot(){return sha256(JSON.stringify({deletions:await this.store.db.all('SELECT id,json FROM memory_deletions ORDER BY id')}));}
  private async origins(id:string,seen=new Set<string>()):Promise<string[]>{
    if(seen.has(id))return [];seen.add(id);
    const released=await releasedMemoryOriginal(this.store,id);if(released)return released.identity.origins;
    const file=await this.store.db.get('SELECT item_id AS capture_id FROM item_chunks WHERE id=$1',[id]);
    if(file)return await this.origins(String(file.capture_id),seen);
    {
      const dependencies=await this.store.db.all("SELECT target_id AS evidence_id FROM evidence_links WHERE owner_type='material_anchor' AND owner_id=$1 AND target_type='item' AND role='evidence'",[id]);
      if(dependencies.length)return [...new Set(await asyncFlatMap(dependencies,async row=>await this.origins(String(row.evidence_id),seen)))];
    }
    return [id];
  }
  /** Pre-receipt normal hides kept the immutable row. Only the rejection
   * ledger may use it to derive the same event/source digests as a live read. */
  private async identityRecord(id:string){
    const live=(await this.read([id]))[0];
    if(live)return live;
    const row=await this.store.db.get(`SELECT payload_json::text,
      (SELECT metadata_json->>'text' FROM item_outputs WHERE item_id=items.id AND kind='perception_result' AND revision='ocr' AND current) AS ocr
      FROM items WHERE id=$1 AND fingerprint IS NOT NULL AND deleted_at IS NOT NULL`,[id]);
    if(!row)return;
    const record=JSON.parse(String(row.payload_json)) as CaptureRecord;
    if(typeof row.ocr==='string')record.ocrText=row.ocr;
    return record;
  }
  private async keys(id:string){
    const released=await releasedMemoryOriginal(this.store,id);if(released)return released.identity.originKeys;
    return await asyncFlatMap((await this.origins(id)),async origin=>{
      const binary=(await this.store.db.get("SELECT NULLIF(content_text,'') AS object_hash FROM file_control_state WHERE id='fv:'||$1 AND kind='file_version'",[origin]))?.object_hash;
      if(typeof binary==='string'&&binary)return ['bytes:'+binary];
      const retained=await releasedMemoryOriginal(this.store,origin);if(retained)return retained.identity.originKeys;
      const record=await this.identityRecord(origin);if(!record)return [];
      const p=record.provenance;
      // Reprocessing and reimport timestamps are not a new observation. Original
      // event time distinguishes a genuinely repeated expression on another date.
      const keys=['event:'+sha256(JSON.stringify([record.ocrText,sourceContentTime(record)]))];
      if(p?.sourceId&&p.externalId)keys.push('source:'+sha256(JSON.stringify([p.sourceId,p.externalId,record.ocrText])));
      return keys;
    });
  }
  private async lineage(id:string){const released=await releasedMemoryOriginal(this.store,id);if(released)return released.identity.lineageKeys;return await asyncFlatMap((await this.origins(id)),async origin=>{const p=(await this.identityRecord(origin))?.provenance;return p?.sourceId&&p.externalId?['source:'+sha256(JSON.stringify([p.sourceId,p.externalId]))]:[];});}
  async originalIdentity(id:string){return {origins:await this.origins(id),originKeys:await this.keys(id),lineageKeys:await this.lineage(id),sourceIds:await this.sourceIds([id])};}
  private async sourceIds(ids:string[]){
    const sources=new Set<string>();
    for(const id of new Set(await asyncFlatMap(ids,async id=>[id,...await this.origins(id)]))){
      for(const source of (await releasedMemoryOriginal(this.store,id))?.identity.sourceIds??[])sources.add(source);
      const raw=(await this.store.db.get("SELECT source_id FROM items WHERE id=$1 AND fingerprint IS NOT NULL",[id]))?.source_id;
      const material=(await this.store.db.get("SELECT h.content_text AS source_id FROM material_state e JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head' WHERE e.id='me:'||$1 AND e.kind='material_evidence'",[id]))?.source_id;
      for(const source of [raw,material])if(typeof source==='string')sources.add(source);
    }
    return [...sources].sort();
  }
  /** Follow only stored, version-pinned supersession edges in this archive.
   * Owner corrections cite their own note, so their ancestors' originals must
   * also route a later attempt to regenerate the deleted conclusion. */
  private async deletionEvidenceIds(memory:Memory){
    const ids=new Set<string>(),visited=new Set<string>(),path=new Set<string>();
    const visit=async (current:Memory,depth:number):Promise<void>=>{
      if(path.has(current.id))throw new StoreError('Memory deletion lineage is cyclic',409);
      if(visited.has(current.id))return;
      if(depth>256||visited.size>=1000)throw new StoreError('Memory deletion lineage is too deep',409);
      path.add(current.id);
      const evidence=memorySchema.shape.evidenceIds.safeParse(current.evidenceIds);
      if(!evidence.success)throw new StoreError('Memory deletion lineage has invalid original evidence',409);
      for(const id of evidence.data){
        if(current.id!==memory.id&&!(await this.keys(id)).length)throw new StoreError('Memory deletion lineage original is unavailable',409);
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
        const row=await this.store.db.get('SELECT json FROM memories WHERE id=$1',[relation.memoryId]);
        if(!row){if(neverPublished)continue;throw new StoreError('Memory deletion lineage ancestor is missing',409);}
        let ancestor:Memory;
        try{ancestor=row.json as Memory;}catch{throw new StoreError('Memory deletion lineage ancestor is unreadable',409);}
        // A merely proposed relation is not an ancestor. If a trustworthy
        // reverse edge exists, follow and validate it even after archive
        // restore or evidence invalidation changed the proposal's status.
        if(neverPublished&&ancestor.supersededBy!==current.id)continue;
        // The relation pins the historical content. A later metadata version
        // may advance, while its fingerprint and supersededBy edge stay exact.
        if(ancestor.id!==relation.memoryId||ancestor.fingerprint!==relation.fingerprint||
          ancestor.supersededBy!==current.id||ancestor.version<=relation.version)
          throw new StoreError('Memory deletion lineage changed; refresh before deleting',409);
        await visit(ancestor,depth+1);
      }
      path.delete(current.id);visited.add(current.id);
    };
    await visit(memory,0);
    if(ids.size>20000)throw new StoreError('Memory deletion lineage exceeds the supported evidence limit',409);
    return [...ids];
  }
  async remember(memory:Memory){
    return await this.store.db.transaction(async tx=>{
    await lockEvidence(tx,['memory:ledger']);
    const routedEvidence=await this.deletionEvidenceIds(memory);
    const dependencies=[...new Set(await asyncFlatMap(routedEvidence,async id=>await this.origins(id)))];
    const value:Rejection={id:randomUUID(),memoryId:memory.id,title:memory.title,statement:memory.statement,uncertainty:memory.uncertainty,deletedAt:new Date().toISOString(),originKeys:[...new Set(await asyncFlatMap(routedEvidence,async id=>await this.keys(id)))],lineageKeys:[...new Set(await asyncFlatMap(routedEvidence,async id=>await this.lineage(id)))],originalTexts:[...new Set(await asyncFlatMap((memory.evidence??[]),async e=>e.quote&&!await releasedMemoryOriginal(this.store,e.id)&&!await hiddenMemoryOriginal(this.store,e.id)?[e.quote]:[]))],dependencies,derivationSourceIds:await this.sourceIds([...routedEvidence,...dependencies]),sourceLineageComplete:true};
    if(memory.domain==='personal'&&memory.admission.layer==='observation'&&memory.admission.attribution==='inferred'&&
      memory.evidenceIds.length>1&&!memory.correction&&!memory.relations?.length&&
      memory.evidence.every(e=>e.quote&&value.originalTexts.includes(e.quote)))value.tentativeObservation=true;
    if(!value.originKeys.length)throw new StoreError('Deletion evidence identity is unavailable',409);
    memoryDeletionSchema.parse(value);
    const json=JSON.stringify(value),rows=await asyncMap(dependencies,async id=>[value.id,id,JSON.stringify({originKeys:await this.keys(id),lineageKeys:await this.lineage(id)})] as const);
    await this.store.db.run('INSERT INTO memory_deletions(id,json) VALUES($1,$2)',[value.id,json]);
    for(const [deletionId,evidenceId,metadataJson] of rows)await insertEvidenceLink(this.store.db,EVIDENCE_LINK_OWNER.memoryDeletion,deletionId,EVIDENCE_LINK_TARGET.item,evidenceId,EVIDENCE_LINK_ROLE.evidence,metadataJson,value.deletedAt,{ignore:false});
    });
  }
  /** Owner corrections override the old proof across recipes and model
   * rewordings. A disjoint quote remains independently assessable. */
  async correctedClaims<T extends Candidate>(candidates:readonly T[],delivered:readonly MemoryReadRange[]=[]){
    const rejected=new Set<T>();
    const ids=[...new Set(candidates.flatMap(m=>m.evidence?.map(span=>span.id)??[]))];
    if(!ids.length)return rejected;
    const rows=await this.store.db.all<{json:Memory}>(`SELECT prior.json FROM memories prior
      JOIN memories correction ON correction.id=prior.json->>'supersededBy'
        AND correction.json#>>'{correction,memoryId}'=prior.id
        AND correction.json#>>'{correction,fingerprint}'=prior.fingerprint
      WHERE prior.domain='personal' AND prior.json->'evidenceIds' ?| $1::text[]`,[ids]);
    if(!rows.length)return rejected;
    // Review receives model quotes before publication has filled in offsets.
    // Resolve those on the same delivered ranges. Never infer overlap from
    // document IDs or from identical wording at two different positions.
    const affected=new Set(rows.flatMap(({json})=>json.evidenceIds));
    const originals=new Map((await this.read(ids.filter(id=>affected.has(id)))).map(r=>[r.id,r.ocrText]));
    for(const candidate of candidates)for(const span of candidate.evidence??[]){
      if(!affected.has(span.id))continue;
      const text=originals.get(span.id),ranges=delivered.filter(range=>range.id===span.id);
      const position=text&&span.quote?locateMemoryQuote(text,span.quote,span.offset??undefined,span.quote.length,
        ranges.length?ranges:[{offset:0,length:text.length}]):undefined;
      for(const {json:prior} of rows)for(const old of prior.evidence){
        if(old.id!==span.id)continue;
        if(position&&'offset' in position&&old.offset!==undefined&&old.quote){
          const end=position.offset+position.length,oldEnd=old.offset+old.quote.length;
          if(end<=old.offset||oldEnd<=position.offset)continue;
          // Only a separately supported event can reuse the corrected
          // utterance. Changing the attribution label alone is insufficient.
          if(prior.admission.layer==='observation'&&prior.admission.attribution==='inferred'&&
            candidate.admission?.layer==='observation'&&candidate.admission.attribution==='observed'&&
            !candidate.contextPriority&&!candidate.relations?.length&&candidate.evidence?.length===1&&
            position.offset>=old.offset&&end<=oldEnd&&reportsEventOnly(prior,old,candidate,position.quote))continue;
        }
        rejected.add(candidate);
      }
    }
    return rejected;
  }
  // An owner deleting a tentative match rejects the association. Only a
  // verbatim neutral observation on an unambiguous, separate span of the
  // unchanged original qualifies for this narrow exception. Old, redacted,
  // ambiguous and single-source tombstones retain full origin suppression.
  private async independentObservation(candidate:Candidate,deletion:Rejection){
    if(!deletion.tentativeObservation||!deletion.originalTexts.length||candidate.admission?.layer!=='observation'||
      candidate.admission.attribution!=='observed'||candidate.contextPriority||candidate.relations?.length||
      candidate.evidence?.length!==1)return false;
    const [{id,quote}]=candidate.evidence;
    if(!quote||!(await this.keys(id)).some(key=>deletion.originKeys.includes(key)))return false;
    const plain=(text:string)=>text.replace(/\[[0-9a-f-]{36}\]/giu,'').replace(/[\p{P}\s]+/gu,'');
    if(!plain(quote)||plain(candidate.statement)!==plain(quote)||plain(candidate.statement)===plain(deletion.statement))return false;
    const [record]=await this.read([id]);
    if(!record)return false;
    const text=record.ocrText,offset=text.indexOf(quote);
    if(offset<0||text.lastIndexOf(quote)!==offset)return false;
    let matched=false;
    for(const prior of deletion.originalTexts){
      if(!prior)continue;
      const first=text.indexOf(prior);
      if(first===-1)continue;
      matched=true;
      if(first!==text.lastIndexOf(prior)||first<offset+quote.length&&offset<first+prior.length)return false;
    }
    return matched;
  }
  /** Deterministic deletion tombstone check (no extra LLM judge). Rejects
   * regenerated candidates that rely solely on already-deleted original evidence,
   * while allowing candidates supported by genuinely new evidence. */
  async review(input:QueryInput,result:QueryResult):Promise<QueryResult>{
    input.signal?.throwIfAborted();
    const snapshot=await this.snapshot(),value=JSON.parse(result.answer) as {memories:Candidate[];citationIds?:string[]};
    if(!value.memories.length)return result;
    const rejections=(await this.store.db.all('SELECT json FROM memory_deletions ORDER BY id')).map(row=>row.json as Rejection);
    const candidateEvidenceIds=(candidate:Candidate)=>Array.isArray(candidate.evidenceIds)&&candidate.evidenceIds.length
      ?candidate.evidenceIds
      :[...new Set((candidate.evidence??[]).map(item=>item.id).filter((id):id is string=>typeof id==='string'&&id.length>0))];
    const kept:Candidate[]=[],corrected=await this.correctedClaims(value.memories,
      memoryReadRanges(result,input.evidenceRanges??[],input.evidenceReadRanges));
    for(const candidate of value.memories){
      if(corrected.has(candidate))continue;
      if(!rejections.length){kept.push(candidate);continue;}
      let rejected=false;
      const evidenceIds=candidateEvidenceIds(candidate);
      const keys=new Map(await asyncMap(evidenceIds,async id=>[id,await this.keys(id)])),lineage=new Map(await asyncMap(evidenceIds,async id=>[id,await this.lineage(id)]));
      for(const deletion of rejections){
        input.signal?.throwIfAborted();
        if(!evidenceIds.some(id=>keys.get(id)!.some(key=>deletion.originKeys.includes(key))||lineage.get(id)!.some(key=>deletion.lineageKeys.includes(key))))continue;
        if(deletion.tentativeObservation){
          if(await this.independentObservation(candidate,deletion))continue;
          rejected=true;break;
        }
        const newEvidenceIds=await asyncFilter(evidenceIds,async id=>{const values=keys.get(id)!;if(!values.length||values.some(key=>deletion.originKeys.includes(key)))return false;if(!lineage.get(id)!.some(key=>deletion.lineageKeys.includes(key)))return true;const oldTexts=[...deletion.originalTexts,...(await this.read(deletion.dependencies)).map(r=>r.ocrText)];return candidate.evidence?.some(e=>e.id===id&&typeof e.quote==='string'&&!oldTexts.some(text=>text.includes(e.quote!)))??false;});
        if(!newEvidenceIds.length){rejected=true;break;}
      }
      if(!rejected)kept.push(candidate);
    }
    const coverage=(value as typeof value&{coverage?:{key:string;state:string;candidateIndexes?:number[]|null}[]}).coverage;
    const members=(input.taskContext?.memoryWork as {members?:MemoryWorkMember[]}|undefined)?.members;
    let supportsTarget:((key:string)=>boolean)|undefined;
    if(members?.length&&kept.length&&kept.length!==value.memories.length&&
       coverage?.some(row=>row.state==='checked'&&row.candidateIndexes==null)){
      const ids=[...new Set(members.map(member=>member.id))];
      const texts=new Map((await this.read(ids)).map(record=>[record.id,record.ocrText]));
      const {memberLookup,hasExactSupport}=memoryWorkSupport(result,members,id=>texts.get(id));
      supportsTarget=key=>{
        const member=memberLookup.get(key);
        return !!member&&kept.some(candidate=>hasExactSupport(candidate,member));
      };
    }
    if(await this.snapshot()!==snapshot)throw new StoreError('Memory deletion policy changed during review',409);
    const indexes=new Map(kept.map((candidate,index)=>[candidate,index]));
    const mapped=coverage?.map(row=>{
      if(!Array.isArray(row.candidateIndexes)){
        if(row.state!=='checked'||kept.length===value.memories.length)return row;
        const stillSupported=supportsTarget?.(row.key)??(kept.length>0);
        return {...row,state:stillSupported?row.state:'no_candidates'};
      }
      const candidateIndexes=row.candidateIndexes.flatMap(index=>{const mapped=indexes.get(value.memories[index]);return mapped===undefined?[]:[mapped];});
      return {...row,candidateIndexes,state:row.state==='checked'&&!candidateIndexes.length?'no_candidates':row.state};
    });
    return {...result,answer:JSON.stringify({...value,memories:kept,...(mapped?{coverage:mapped}:{})})};
  }
}
