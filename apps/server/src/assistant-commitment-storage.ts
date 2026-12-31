import {randomBytes} from 'node:crypto';
import {EVIDENCE_LINK_OWNER,EVIDENCE_LINK_ROLE,EVIDENCE_LINK_TARGET} from './evidence-links.js';
import {allocateSequence,type PgDatabase,type PgTransaction} from './pg-database.js';
import {bumpProjectionRevision,ASSISTANT_REVISION} from './projection-revisions.js';

export type CommitmentHead={seq:number;id:string;cursor_key:string;revision:number;created_at:string;updated_at:string};
export type CommitmentEventRow={seq:number;event_id:string;commitment_id:string;target_event_id:string|null;request_hash:string;stale:boolean;private_json:string|null;created_at:string};
export type CommitmentTimelines=Map<string,{event:CommitmentEventRow;ids:string[]}[]>;

const utc=(column:string)=>`to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const headColumns=`seq,id,cursor_key,revision,${utc('created_at')} AS created_at,${utc('updated_at')} AS updated_at`;
const eventColumns=`seq,event_id,commitment_id,target_event_id,request_hash,stale,private_json::text,${utc('created_at')} AS created_at`;
const activeEvent='NOT stale AND private_json IS NOT NULL';

export function commitmentHead(db:PgDatabase,id:string){
 return db.get<CommitmentHead>(`SELECT ${headColumns} FROM assistant_commitments WHERE id=$1`,[id]);
}
export function commitmentEvent(db:PgDatabase,id:string){
 return db.get<CommitmentEventRow>(`SELECT ${eventColumns} FROM assistant_commitment_events WHERE event_id=$1`,[id]);
}
export function commitmentCorrections(db:PgDatabase,id:string){
 return db.all<CommitmentEventRow>(`SELECT ${eventColumns} FROM assistant_commitment_events
   WHERE commitment_id=$1 AND target_event_id IS NOT NULL AND ${activeEvent}`,[id]);
}

// Find the last explicit change independently for each field. Test key presence
// before extracting text so a null assignment clears a previous link.
const latestLink=(field:'matterId'|'personMemoryId')=>`(
 SELECT private_json->'changes'->>'${field}' FROM assistant_commitment_events e
 WHERE e.commitment_id=h.id AND ${activeEvent} AND (private_json->'changes') ? '${field}'
 ORDER BY e.seq DESC LIMIT 1
)`;
export function commitmentCandidates(db:PgDatabase,before:number,limit:number,filter:{matterId?:string;personMemoryId?:string}){
 return db.all<CommitmentHead>(`SELECT ${headColumns} FROM assistant_commitments h
   WHERE h.seq<$1 AND ($3::text IS NULL OR ${latestLink('matterId')}=$3)
     AND ($4::text IS NULL OR ${latestLink('personMemoryId')}=$4)
   ORDER BY h.seq DESC LIMIT $2`,[before,limit,filter.matterId??null,filter.personMemoryId??null]);
}

/** Load only the candidate window. A missing link set stays empty so visibility fails closed. */
export async function commitmentTimelines(db:PgDatabase,ids:readonly string[]):Promise<CommitmentTimelines>{
 const timelines:CommitmentTimelines=new Map();
 const events=await db.all<CommitmentEventRow>(`SELECT ${eventColumns} FROM assistant_commitment_events
   WHERE commitment_id=ANY($1::text[]) AND ${activeEvent} ORDER BY commitment_id,seq`,[ids]);
 if(!events.length)return timelines;
 const links=await db.all<{owner_id:string;ids:string[]}>(`SELECT owner_id,array_agg(target_id ORDER BY target_id) AS ids
   FROM evidence_links WHERE owner_type=$1 AND owner_id=ANY($2::text[]) AND target_type=$3 AND role=$4
   GROUP BY owner_id`,[EVIDENCE_LINK_OWNER.assistantCommitmentEvent,events.map(e=>e.event_id),EVIDENCE_LINK_TARGET.item,EVIDENCE_LINK_ROLE.evidence]);
 const byEvent=new Map(links.map(link=>[link.owner_id,link.ids]));
 for(const event of events){
  const timeline=timelines.get(event.commitment_id)??[];
  timeline.push({event,ids:byEvent.get(event.event_id)??[]});
  timelines.set(event.commitment_id,timeline);
 }
 return timelines;
}

export async function commitmentSelectionParents(db:PgDatabase,id:string){
 const anchors=await db.all<{target_id:string}>(`SELECT target_id FROM evidence_links
   WHERE owner_type='material_anchor' AND owner_id=$1 AND target_type='item' AND role='evidence'`,[id]);
 const chunk=await db.get<{item_id:string}>('SELECT item_id FROM item_chunks WHERE id=$1',[id]);
 const files=await db.all<{owner_id:string}>(`SELECT owner_id FROM evidence_links
   WHERE owner_type='file' AND target_type='item' AND target_id=$1 AND role='file_evidence'`,[id]);
 return [...anchors.map(row=>row.target_id),...(chunk?[chunk.item_id]:[]),...files.map(row=>row.owner_id)];
}
export function commitmentMemories(db:PgDatabase,ids:readonly string[]){
 return db.all<{json:string}>('SELECT json::text FROM memories WHERE id=ANY($1)',[ids]);
}
export function commitmentProofBlock(db:PgDatabase,id:string){
 return db.get<{block_id:string|null}>("SELECT metadata_json->>'block_id' AS block_id FROM material_state WHERE id='me:'||$1 AND kind='material_evidence'",[id]);
}

export async function appendCommitmentEvent(tx:PgTransaction,existing:boolean,event:{
 commitmentId:string;eventId:string;targetEventId:string|null;hash:string;body:string;at:string;
}){
 const {commitmentId,eventId,targetEventId,hash,body,at}=event;
 if(existing)await tx.run('UPDATE assistant_commitments SET revision=revision+1,updated_at=$1 WHERE id=$2',[at,commitmentId]);
 else await tx.run(`INSERT INTO assistant_commitments(seq,id,cursor_key,revision,created_at,updated_at)
   VALUES($5,$1,$2,1,$3,$4)`,[commitmentId,randomBytes(32).toString('hex'),at,at,await allocateSequence(tx,'assistant_commitments')]);
 await tx.run(`INSERT INTO assistant_commitment_events(seq,event_id,commitment_id,target_event_id,request_hash,private_json,created_at)
   VALUES($7,$1,$2,$3,$4,$5,$6)`,[eventId,commitmentId,targetEventId,hash,body,at,await allocateSequence(tx,'assistant_commitment_events')]);
}

/** A correction depends on the targeted assertion as well as its own proof. */
export async function retireCommitmentEvents(db:PgDatabase,ids:readonly string[],sourceIds:readonly string[],erase:boolean){
 if(!ids.length&&!sourceIds.length)return [];
 return db.transaction(async tx=>{
  const events=await tx.all<{commitment_id:string;event_id:string}>(`
   WITH targets AS (
     SELECT owner_id FROM evidence_links WHERE owner_type='assistant_commitment_event'
     AND ((target_type IN ('item','capture') AND target_id=ANY($1)) OR (target_type='source' AND target_id=ANY($2)))
   ) UPDATE assistant_commitment_events SET stale=true,private_json=CASE WHEN $3 THEN NULL ELSE private_json END
    WHERE (NOT stale OR ($3 AND private_json IS NOT NULL)) AND
     (event_id IN (SELECT owner_id FROM targets) OR target_event_id IN (SELECT owner_id FROM targets))
    RETURNING commitment_id,event_id`,[ids,sourceIds,erase]);
  if(!events.length)return [];
  const commitments=[...new Set(events.map(e=>e.commitment_id))],eventIds=events.map(e=>e.event_id);
  await tx.run('UPDATE assistant_commitments SET revision=revision+1,updated_at=now() WHERE id=ANY($1)',[commitments]);
  if(erase){
   await tx.run("DELETE FROM evidence_links WHERE owner_type='assistant_commitment_event' AND owner_id=ANY($1)",[eventIds]);
   await tx.run("DELETE FROM assistant_control_state WHERE kind='assistant_auto_archive' AND item_id=ANY($1)",[commitments]);
  }
  await bumpProjectionRevision(db,ASSISTANT_REVISION);
  return eventIds;
 });
}
