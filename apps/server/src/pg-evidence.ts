import {allocateSequence, type PgTransaction} from './pg-database.js';

/** Covers absent as well as existing identities. Check tombstones after taking the lock. */
export async function lockEvidence(tx: PgTransaction, keys: readonly string[]) {
  if (keys.length) await tx.query(`SELECT pg_advisory_xact_lock(k)
    FROM (SELECT DISTINCT hashtextextended(name,8) k FROM unnest($1::text[]) name ORDER BY k) locks`, [keys]);
}

export async function writeChanges(tx: PgTransaction, ids: readonly string[], operation: 'upsert'|'supersede'|'delete') {
  if (!ids.length) return;
  const last = await allocateSequence(tx, 'changes', ids.length);
  await tx.run(`INSERT INTO changes(seq,id,operation,changed_at)
    SELECT $1::bigint+n,id,$3,clock_timestamp() FROM unnest($2::text[]) WITH ORDINALITY r(id,n)`,
    [last - ids.length, ids, operation]);
}

/** Literal substring matching, including one- and two-character CJK terms. */
export function substringPattern(term: string) {
  return '%' + term.replace(/[\\%_]/g, '\\$&') + '%';
}

export class PgParams {
  readonly values: unknown[] = [];
  bind(value: unknown) { return '$' + this.values.push(value); }
}

export async function dirtyObservationGroups(tx:PgTransaction,keys:readonly string[]){
  if(!keys.length)return;
  await tx.run(`INSERT INTO pipeline_work_queue(id,item_id,kind)
    SELECT 'ctx_dirty:'||key,key,'ctx_dirty' FROM unnest($1::text[]) key ORDER BY key
    ON CONFLICT(id) DO UPDATE SET revision=(pipeline_work_queue.revision::bigint+1)::text,
      content_text='',updated_at=clock_timestamp()`,[[...new Set(keys)]]);
}

export async function removeArtifacts(tx:PgTransaction,ids:readonly string[],inputs:readonly string[]=[]){
  const rows=await tx.all<{id:string}>(`WITH RECURSIVE affected(id) AS (
    SELECT id FROM unnest($1::text[]||ARRAY(SELECT owner_id FROM evidence_links WHERE owner_type='ctx_artifact'
      AND target_type IN ('item','capture') AND target_id=ANY($2))) id
    UNION SELECT e.owner_id FROM affected a JOIN evidence_links e ON e.target_id=a.id
      WHERE e.owner_type='ctx_artifact' AND e.target_type='ctx_artifact'
  ) DELETE FROM item_outputs WHERE kind='ctx_artifact' AND id IN (SELECT id FROM affected) RETURNING id`,[ids,inputs]);
  if(!rows.length)return [];
  const removed=rows.map(r=>r.id);
  await tx.run(`DELETE FROM evidence_links WHERE owner_type='ctx_artifact' AND owner_id=ANY($1)`,[removed]);
  await tx.run("DELETE FROM memory_checkpoints WHERE evidence_id=ANY($1)",[removed]);
  return removed;
}

export async function recordActionChunkChangesForArtifacts(tx:PgTransaction,artifactIds:readonly string[]){
  if(!artifactIds.length)return;
  const chunks=await tx.all<{id:string}>('SELECT id FROM item_chunks WHERE artifact_id=ANY($1::text[]) ORDER BY id',[artifactIds]);
  if(!chunks.length)return;
  const last=await allocateSequence(tx,'action_chunk_changes',chunks.length);
  await tx.run(`INSERT INTO action_chunk_changes(seq,id) SELECT $1::bigint+n,id
    FROM unnest($2::text[]) WITH ORDINALITY c(id,n)`,[last-chunks.length,chunks.map(c=>c.id)]);
}
