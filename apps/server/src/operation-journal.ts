import type {OperationChanges} from '@mote/shared';
import {allocateSequence,type PgDatabase} from './pg-database.js';
import {bumpProjectionRevision,OPERATIONS_REVISION,QUERY_REVISION} from './projection-revisions.js';

const capacity=100_000;
export async function publishOperations(db:PgDatabase,ids:readonly string[],query=false):Promise<void>{
  const unique=[...new Set(ids)];
  if(!unique.length)return;
  if(!db.inTransaction)return db.transaction(()=>publishOperations(db,unique,query));
  // A Memory write can still link dependent jobs later in this transaction.
  // Allocate in request order after all operation-tree edits, before COMMIT.
  db.beforeCommit(tx=>appendChanges(tx,unique),'journal');
  await bumpProjectionRevision(db,query?QUERY_REVISION:OPERATIONS_REVISION);
}

async function appendChanges(db:PgDatabase,unique:string[]){
  const last=await allocateSequence(db,'operation_changes',unique.length);
  await db.run(`INSERT INTO operation_changes(seq,operation_id)
      SELECT $1::bigint+n,id FROM unnest($2::text[]) WITH ORDINALITY row(id,n)`,[last-unique.length,unique]);
  if(last>capacity)await db.run('DELETE FROM operation_changes WHERE seq<=$1',[last-capacity]);
}

export async function currentOperationChangeCursor({db}:{db:PgDatabase}){
  return (await db.get<{n:number}>("SELECT value AS n FROM change_sequences WHERE name='operation_changes'"))?.n??0;
}
export async function readOperationChanges({db}:{db:PgDatabase},since:number):Promise<OperationChanges>{
  const rows=await db.all<{last:number;seq:number|null;operation_id:string}>(`SELECT bounds.last,j.seq,j.operation_id
    FROM (SELECT coalesce(max(seq),0) AS last FROM operation_changes) bounds
    LEFT JOIN LATERAL (SELECT seq,operation_id FROM operation_changes WHERE seq>$1 ORDER BY seq LIMIT 200) j ON true
    ORDER BY j.seq`,[since]);
  const last=rows[0].last;
  if(since>last||since>0&&since<last-capacity)return {ids:[],cursor:last,reset:true,hasMore:false};
  const cursor=rows.at(-1)!.seq??since;
  return {ids:[...new Set(rows.filter(r=>r.seq!==null).map(r=>r.operation_id))],cursor,reset:false,hasMore:cursor<last};
}
