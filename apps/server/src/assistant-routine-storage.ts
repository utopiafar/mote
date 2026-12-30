import {queryScopeSchema,type QueryScope} from '@mote/shared';
import type {PgDatabase} from './pg-database.js';
import {scopeContainsSaved} from './query-scope.js';

/** A clarification title or linked draft may repeat the preparation goal.
 * Resolve only the current page of outputs, using their host-owned links. */
export async function hiddenPreparationOutputs(db:PgDatabase,scope:QueryScope,kind:'question'|'todo.create'|'calendar.create',ids:string[]){
 const hidden=new Set<string>();
 if(!ids.length||scopeContainsSaved(scope,{kind:'all'}))return hidden;
 const questions=kind==='question';
 const links=questions
  ?`JOIN owner_questions q ON q.operation_id=t.operation_id AND q.id=ANY($1)`
  :`JOIN assistant_control_state l ON l.item_id=t.id AND l.kind='assistant_action_link'
     AND l.content_text=ANY($1) AND l.metadata_json->>'kind'=$2`;
 const rows=await db.all<{id:string;scope:unknown}>(`SELECT ${questions?'q.id':'l.content_text'} AS id,t.input_json#>'{request,scope}' AS scope
   FROM task_records t ${links}
   JOIN assistant_routine_occurrences o ON o.request_id=t.request_id AND o.task_id=t.id
   WHERE t.kind='assistant.task'`,questions?[ids]:[ids,kind]);
 for(const row of rows){
  const saved=queryScopeSchema.safeParse(row.scope);
  if(!saved.success||!scopeContainsSaved(scope,saved.data))hidden.add(row.id);
 }
 return hidden;
}

/** Runs under the source write lock. Invalidate the old schedule even when no
 * poll saw the pause. Only a new grant establishes a new lower bound, never a
 * later status report or a reader observing that grant for the first time. */
export async function resetSourceReminders(db:PgDatabase,sourceId:string,enabledAt:string|null,retentionOnly=false){
 // A paused clock can still contribute an interval. Its old grant must
 // expire as well. A reference-layer event retains access across a change
 // that only revokes or restores snapshots.
 await db.run(`UPDATE assistant_routines r SET next_due=NULL,event_revision=NULL,
   json=CASE WHEN $2::text IS NULL THEN json-'sourceEnabledAt'
     ELSE json||jsonb_build_object('sourceEnabledAt',$2::text) END
   WHERE event_rule AND json->>'delivery'='reminder'
     AND (
      ((json#>>'{event,sourceId}'=$1 OR (json#>'{scope,sourceIds}') ? $1)
       AND NOT ($3::boolean AND json#>>'{event,sourceId}'=$1 AND EXISTS (
        SELECT FROM connector_sync_state h JOIN items i ON i.id=h.content_text
        WHERE h.kind='source_head' AND h.current AND h.item_id=$1 AND h.revision=r.json#>>'{event,externalId}'
          AND i.payload_json#>>'{provenance,layer}'='reference')))
      OR (json#>'{scope,evidenceIds}' IS NOT NULL AND EXISTS (
       -- Walk up from the explicit selection, never down from an entire source.
       WITH RECURSIVE selected(id) AS (
         SELECT jsonb_array_elements_text(r.json#>'{scope,evidenceIds}')
         UNION SELECT e.parent_id FROM selected s JOIN evidence_dependency_edges e ON e.child_id=s.id
       )
       SELECT FROM selected s LEFT JOIN item_chunks c ON c.id=s.id
       LEFT JOIN items i ON i.id=coalesce(c.item_id,s.id)
       LEFT JOIN material_state e ON e.id='me:'||s.id AND e.kind='material_evidence'
       LEFT JOIN material_state m ON m.id='mh:'||e.item_id AND m.kind='material_head'
       WHERE (i.source_id=$1 OR m.content_text=$1)
         AND (NOT $3 OR i.payload_json#>>'{provenance,layer}' IS DISTINCT FROM 'reference')
      ))
     )`,[sourceId,enabledAt,retentionOnly]);
}

/** Remember when the new start took effect at Central. Later corrections to
 * the title must not move this boundary, even across a restart. */
export async function recordReminderMoves(db:PgDatabase,sourceId:string,externalIds:readonly string[]){
 await db.run(`UPDATE assistant_routines SET json=json||jsonb_build_object('rescheduledAt',$3::text)
   WHERE enabled AND event_rule AND json->>'delivery'='reminder'
     AND json#>>'{event,sourceId}'=$1 AND json#>>'{event,externalId}'=ANY($2::text[])`,
   [sourceId,externalIds,new Date().toISOString()]);
}

/** The caller holds the rule and source locks through card publication. Only
 * a retained clock head may be revised. Never recreate erased cards or turn
 * a preparation receipt into a reminder. */
export async function reviseReminderOccurrence(db:PgDatabase,cardId:string,eventRevision:string){
 return db.get<{revision:number}>(`UPDATE assistant_routine_occurrences o SET event_revision=$2
   FROM assistant_cards c JOIN assistant_card_versions v ON v.card_id=c.id AND v.version=c.current_version
   WHERE o.request_id=$1 AND o.receipt='reminder:'||o.request_id AND o.task_id IS NULL
     AND o.event_revision IS DISTINCT FROM $2 AND c.id=o.request_id AND c.kind='briefing'
     AND (v.version=o.receipt OR starts_with(v.version,o.receipt||':'))
     AND c.state='stale' AND v.state='open' AND v.stale AND v.private_json IS NOT NULL
   RETURNING c.revision`,[cardId,eventRevision]);
}
