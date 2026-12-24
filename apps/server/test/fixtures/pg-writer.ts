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

export async function observeRowWrites(store:Pick<EvidenceStore,'db'>){
  // Loopback HTTP uses multiple backends. A sequence records even rolled-back
  // row writes in the isolated database, unlike per-connection DML counters.
  await store.db.exec(`CREATE SEQUENCE generated_reads;
    CREATE FUNCTION count_writes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM nextval('generated_reads'); RETURN NULL; END $$;
    DO $$ DECLARE tab regclass;
    BEGIN FOR tab IN SELECT oid FROM pg_class WHERE relkind='r' AND relnamespace='public'::regnamespace LOOP
      EXECUTE format('CREATE TRIGGER counted_write AFTER INSERT OR UPDATE OR DELETE ON %s FOR EACH ROW EXECUTE FUNCTION count_writes()',tab);
    END LOOP; END $$`);
  return async()=>(await store.db.get<{is_called:boolean}>('SELECT is_called FROM generated_reads'))!.is_called;
}
