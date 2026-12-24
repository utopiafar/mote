import {randomUUID} from 'node:crypto';
import {escapeIdentifier,escapeLiteral} from 'pg';
import type {EvidenceStore} from '../../src/evidence-store.js';

// Install on the generated database, not a session-local table. A second
// connection or a reopened pool must encounter the same statement failure.
export async function rejectPgWrites(store:Pick<EvidenceStore,'db'>,table:string,operation:'INSERT'|'UPDATE'|'DELETE'='INSERT',kind?:string){
  const name='generated_write_failure_'+randomUUID().replaceAll('-','');
  const relation=escapeIdentifier(table);
  const condition=kind===undefined?'':`WHEN (${operation==='DELETE'?'OLD':'NEW'}.kind=${escapeLiteral(kind)})`;
  await store.db.exec(`
    CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Generated PostgreSQL write failure'; END $$;
    CREATE TRIGGER ${name} BEFORE ${operation} ON ${relation} FOR EACH ROW ${condition}
      EXECUTE FUNCTION ${name}()`);
  return (current:Pick<EvidenceStore,'db'>=store)=>current.db.exec(
    `DROP TRIGGER ${name} ON ${relation}; DROP FUNCTION ${name}()`);
}
