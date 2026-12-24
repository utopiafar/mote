import type {PgExecutor} from '../../src/pg-database.js';

// Compare public definitions across reinstallation and reopen, without depending
// on physical relfilenodes, object IDs or statistics changed by VACUUM.
export function schemaSnapshot(db: PgExecutor) {
  return db.all(`
    SELECT c.relkind AS type, c.relname AS name,
      CASE WHEN c.relkind='i' THEN pg_get_indexdef(c.oid) END AS definition,
      ARRAY(SELECT (a.attname,format_type(a.atttypid,a.atttypmod),a.attnotnull,
                    a.attidentity,a.attgenerated,pg_get_expr(d.adbin,d.adrelid))::text
            FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
            WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum) AS columns,
      ARRAY(SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid=c.oid ORDER BY conname) AS constraints,
      ARRAY(SELECT pg_get_triggerdef(oid) FROM pg_trigger WHERE tgrelid=c.oid AND NOT tgisinternal ORDER BY tgname) AS triggers
    FROM pg_class c WHERE relnamespace=current_schema()::regnamespace
    ORDER BY c.relkind,c.relname`);
}
