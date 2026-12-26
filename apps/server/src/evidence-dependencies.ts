import type {EvidenceStore} from './evidence-store.js';
import type {PgTransaction} from './pg-database.js';
import {activeChunks} from './file-access.js';
import {bumpProjectionRevision} from './projection-revisions.js';

export type EvidenceNode={kind:'capture'|'context_artifact'|'file_artifact'|'file_chunk'|'material_evidence'|'memory'|'memory_batch';id:string};

/** Epoch 8 installs evidence_dependency_edges in the same schema transaction as its inputs. */
export function evidenceDependents(store:EvidenceStore,node:EvidenceNode){
  return store.db.all<EvidenceNode>(`WITH RECURSIVE descendants(kind,id) AS (
    SELECT $1::text,$2::text UNION SELECT e.child_kind,e.child_id FROM evidence_dependency_edges e
    JOIN descendants d ON e.parent_kind=d.kind AND e.parent_id=d.id
  ) SELECT kind,id FROM descendants WHERE (kind,id)<>($1,$2) ORDER BY kind,id`,[node.kind,node.id]);
}

/** Traverse retired anchors as well. A later privacy forget must still reach every generation. */
export async function materialAnchors(tx:PgTransaction,inputs:readonly string[]){
  if(!inputs.length)return [];
  const rows=await tx.all<{id:string;current:boolean}>(`WITH RECURSIVE downstream(id) AS (
    SELECT unnest($1::text[]) UNION
    SELECT e.owner_id FROM downstream d JOIN evidence_links e ON e.target_id=d.id
      WHERE e.owner_type='material_anchor' AND e.target_type='item' AND e.role='evidence'
  ) SELECT m.content_text id,m.current FROM downstream d JOIN material_state m ON m.id='me:'||d.id
    WHERE m.kind='material_evidence' ORDER BY m.id FOR UPDATE OF m`,[inputs]);
  return rows;
}

export async function retireAnchors(store:EvidenceStore,inputs:readonly string[]){
  if(!inputs.length)return;
  return store.db.transaction(async tx=>{
    const anchors=await materialAnchors(tx,inputs);
    const ids=anchors.filter(row=>row.current).map(row=>row.id);
    // After locking the anchors, repair an interrupted retirement without
    // reissuing an already submitted or acknowledged provider revocation.
    const retired=anchors.filter(row=>!row.current).map(row=>row.id);
    if(retired.length){
      const missing=await tx.all<{id:string}>(`SELECT id FROM unnest($1::text[]) AS a(id)
        WHERE NOT EXISTS (SELECT FROM memory_provider_evidence_revocations r WHERE r.id=a.id)`,[retired]);
      ids.push(...missing.map(row=>row.id));
    }
    if(!ids.length)return;
    await tx.run(`UPDATE material_state SET current=false,updated_at=now()
      WHERE kind='material_evidence' AND current AND content_text=ANY($1)`,[ids]);
    const result=await tx.run(`UPDATE owner_questions SET
      json=(json-ARRAY['private','continuationId','ignoredAt'])||
        jsonb_build_object('state','superseded','revision',coalesce((json->>'revision')::int,0)+1),updated_at=now()
      WHERE state IN ('open','deferred') AND id IN (SELECT owner_id FROM evidence_links WHERE owner_type='owner_question'
        AND target_type='item' AND role='evidence' AND target_id=ANY($1))`,[ids]);
    if(result.changes)await bumpProjectionRevision(store.db,'owner-questions','assistant');
    await store.invalidateSemanticEvidence(ids);
    await bumpProjectionRevision(store.db,'library','ideas-base');
  });
}

/** Chunks moved to a replacement artifact retain their identity and dependencies. */
export async function invalidateRetiredFileEvidence(store:EvidenceStore,captureId:string){
  await store.db.transaction(async tx=>{
    const rows=await tx.all<{id:string}>(`SELECT c.id FROM item_chunks c JOIN item_outputs a
      ON a.id=c.artifact_id AND a.item_id=c.item_id AND a.kind='file_artifact'
      WHERE c.item_id=$1 AND NOT (${activeChunks}) ORDER BY c.id FOR UPDATE OF c`,[captureId]);
    const ids=rows.map(r=>r.id);
    if(!ids.length)return;
    await retireAnchors(store,ids);
    await store.invalidateSemanticEvidence(ids);
  });
}
