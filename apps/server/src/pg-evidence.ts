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
