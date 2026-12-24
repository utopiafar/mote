import {retireCommitmentEvents} from './assistant-commitment-storage.js';
import type {PgDatabase} from './pg-database.js';
import {retireTaskRecordsByIds} from './task-evidence.js';
import {bumpProjectionRevision,IDEAS_BASE_REVISION,ASSISTANT_REVISION} from './projection-revisions.js';
import {isDeepStrictEqual} from 'node:util';

const SOURCE_TRACKED_KEYS=['kind','deviceId','retention','enabled','sourceContext','ownerRelation'] as const;

export function sourceContextFieldsChanged(previous:Record<string,unknown>|undefined,next:Record<string,unknown>|undefined):boolean{
 if(!previous||!next)return false;
 for(const key of SOURCE_TRACKED_KEYS){
  if(!isDeepStrictEqual(previous[key]??null,next[key]??null))return true;
 }
 return false;
}

export function isSourceAccessRevoked(previous:Record<string,unknown>|undefined,next:Record<string,unknown>|undefined):boolean{
 if(!previous||!next)return false;
 if(previous.enabled===true&&next.enabled===false)return true;
 if(previous.retention!=='reference'&&next.retention==='reference')return true;
 return false;
}


export async function onAssistantCardHeadUpdated(
 db:PgDatabase,previous:{accepted_task_id:string|null;state:string;current_version:string},
 next:{state:string;current_version:string},
){
 if(!previous.accepted_task_id)return;
 if((next.state==='stale'&&previous.state!=='stale')||next.current_version!==previous.current_version){
  await retireTaskRecordsByIds(db,[previous.accepted_task_id],{kind:'assistant.task'});
 }
}

export async function onAssistantCardFeedbackInserted(db:PgDatabase,cardId:string,action:string){
 if(action!=='correct')return;
 const row=await db.get<{accepted_task_id:string|null}>('SELECT accepted_task_id FROM assistant_cards WHERE id=$1',[cardId]);
 if(row?.accepted_task_id)await retireTaskRecordsByIds(db,[row.accepted_task_id],{kind:'assistant.task'});
}

/** The version owning a link, the current head, and private corrections
 * have different lifetimes. A withdrawn old version cannot hide its successor. */
export async function retireCardEvidence(db:PgDatabase,ids:readonly string[],sources:readonly string[],erase:boolean,remindersOnly=false){
 if(!ids.length&&!sources.length)return [];
 return db.transaction(async tx=>{
  const versions=await tx.all<{card_id:string;version:string}>(`UPDATE assistant_card_versions v
    SET stale=true,private_json=CASE WHEN $3 THEN NULL ELSE private_json END
    WHERE (NOT v.stale OR ($3 AND v.private_json IS NOT NULL))
    AND (NOT $4 OR (v.private_json IS NOT NULL AND EXISTS(
      SELECT 1 FROM assistant_cards c WHERE c.id=v.card_id AND c.current_version=v.version AND c.state='open'
      AND (c.kind IN ('question','reminder') OR v.private_json->>'reminderReason' IS NOT NULL))))
    AND EXISTS(
      SELECT 1 FROM evidence_links e WHERE e.owner_type='assistant_card' AND e.owner_id=v.card_id
      AND ((e.target_type IN ('item','capture') AND e.role='evidence:'||v.version AND e.target_id=ANY($1))
        OR (e.target_type='source' AND e.role='context:'||v.version AND e.target_id=ANY($2))))
    RETURNING card_id,version`,[ids,sources,erase,remindersOnly]);
  const feedback=remindersOnly?[]:await tx.all<{card_id:string}>(`UPDATE assistant_card_feedback
    SET stale=true,private_json=CASE WHEN $3 THEN NULL ELSE private_json END
    WHERE (NOT stale OR ($3 AND private_json IS NOT NULL)) AND seq IN (
      SELECT feedback_seq FROM assistant_card_feedback_evidence WHERE evidence_id=ANY($1)
      UNION SELECT feedback_seq FROM assistant_card_feedback_context WHERE source_id=ANY($2))
    RETURNING card_id`,[ids,sources,erase]);
  const affected=[...new Set([...versions,...feedback].map(r=>r.card_id))];
  if(!affected.length)return [];
  const heads=await tx.all<{id:string;accepted_task_id:string|null;state:string}>(`UPDATE assistant_cards c
    SET revision=revision+1,updated_at=now(),state=CASE WHEN EXISTS (
      SELECT 1 FROM assistant_card_versions v WHERE v.card_id=c.id AND v.version=c.current_version AND v.stale)
      THEN 'stale' ELSE c.state END WHERE id=ANY($1) RETURNING id,accepted_task_id,state`,[affected]);
  await retireTaskRecordsByIds(db,heads.flatMap(h=>h.state==='stale'&&h.accepted_task_id?[h.accepted_task_id]:[]),{kind:'assistant.task'});
  if(erase){
   await tx.run(`UPDATE assistant_cards SET accepted_task_id=NULL,read_at=NULL
     WHERE state='stale' AND id=ANY($1)`,[affected]);
   await tx.run(`DELETE FROM assistant_card_feedback f WHERE f.card_id=ANY($1)
     AND (private_json IS NULL OR EXISTS(SELECT 1 FROM assistant_card_versions v WHERE v.card_id=f.card_id
       AND v.version=f.version AND v.private_json IS NULL))`,[affected]);
   await tx.run(`DELETE FROM evidence_links e USING assistant_card_versions v WHERE
    e.owner_type='assistant_card' AND e.owner_id=v.card_id AND v.card_id=ANY($1)
    AND v.private_json IS NULL AND e.role IN ('evidence:'||v.version,'context:'||v.version)`,[affected]);
   await tx.run("DELETE FROM assistant_control_state WHERE kind='assistant_auto_archive' AND item_id=ANY($1)",[affected]);
  }
  await bumpProjectionRevision(db,IDEAS_BASE_REVISION,ASSISTANT_REVISION);
  return affected;
 });
}

export async function sourceEvidenceIds(db:PgDatabase,sourceId:string){
 const rows=await db.all<{id:string}>(`WITH originals AS (
    SELECT id FROM items WHERE source_id=$1
    UNION SELECT content_text FROM connector_sync_state WHERE kind='source_version' AND item_id=$1
   ) SELECT id FROM originals
     UNION SELECT id FROM item_chunks WHERE item_id IN (SELECT id FROM originals)
     UNION SELECT e.content_text FROM material_state e JOIN material_state h
       ON h.id='mh:'||e.item_id AND h.kind='material_head'
       WHERE e.kind='material_evidence' AND h.content_text=$1`,[sourceId]);
 return rows.map(r=>r.id);
}

export async function onSourceConnectionChangedForCards(db:PgDatabase,sourceId:string,
 previous:Record<string,unknown>,next:Record<string,unknown>){
 if(!sourceContextFieldsChanged(previous,next))return;
 const ids=isSourceAccessRevoked(previous,next)?await sourceEvidenceIds(db,sourceId):[];
 await retireCommitmentEvents(db,ids,[sourceId],false);
 await retireCardEvidence(db,ids,[sourceId],false);
}

export async function onSourceConnectionDeletedForCards(db:PgDatabase,sourceId:string){
 const ids=await sourceEvidenceIds(db,sourceId);
 await retireCommitmentEvents(db,ids,[sourceId],true);
 await retireCardEvidence(db,ids,[sourceId],true);
}
