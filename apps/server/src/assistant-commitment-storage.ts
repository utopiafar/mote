import type {PgDatabase} from './pg-database.js';
import {bumpProjectionRevision,ASSISTANT_REVISION} from './projection-revisions.js';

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
