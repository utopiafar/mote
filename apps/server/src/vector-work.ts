import type {PgDatabase} from './pg-database.js';

export type VectorQuery={sql:string;values:readonly unknown[]};
export type VectorTask={db:PgDatabase;queries:VectorQuery[];vector:number[];limit:number};
export type VectorCandidate={id:string;score:number;embeddingHash:string};
export type VectorScan={candidates:VectorCandidate[];coverage:{candidateLimit:null;scanned:number;invalid:number;bounded:false;selection:string}};

const active=new Set<Promise<VectorScan[]>>();
/** The host still calls this at shutdown. Wait for queries before closing the pool. */
export async function shutdownVectorWorkerPool(){await Promise.allSettled(active);}

async function rank(task:VectorTask,signal:AbortSignal){
  const {db,vector,limit}=task;
  if(!vector.length||!vector.every(Number.isFinite)||!vector.some(n=>n!==0))throw Error('invalid_vector');
  const results:VectorScan[]=[];
  for(const query of task.queries){
    signal.throwIfAborted();
    const param='$'+(query.values.length+1);
    const rows=await db.cancellableGet<{scanned:number;invalid:number;candidates:VectorCandidate[]}>(`
      WITH scored AS MATERIALIZED (
        SELECT id,embedding,CASE WHEN vector_dims(embedding)=vector_dims(${param}::vector)
          AND vector_norm(embedding)>0 THEN embedding <=> ${param}::vector END distance
        FROM (${query.sql}) visible
      ), best AS (
        SELECT id,1-distance AS score,encode(sha256(convert_to(embedding::text,'UTF8')),'hex') AS "embeddingHash"
        FROM scored WHERE distance IS NOT NULL ORDER BY distance,id LIMIT $${query.values.length+2}
      )
      SELECT count(*) scanned,count(*) FILTER(WHERE distance IS NULL) invalid,
        coalesce((SELECT jsonb_agg(best ORDER BY score DESC,id) FROM best),'[]') candidates FROM scored`,
        [...query.values,JSON.stringify(vector),limit],signal);
    signal.throwIfAborted();
    results.push({candidates:rows!.candidates,coverage:{candidateLimit:null,scanned:rows!.scanned,invalid:rows!.invalid,
      bounded:false,selection:'pgvector_cosine'}});
  }
  return results;
}
export async function scanVectors(task:VectorTask,signal:AbortSignal){
  if(active.size>=2)throw Error('vector_capacity');
  const pending=rank(task,signal);
  active.add(pending);
  try{return await pending;}finally{active.delete(pending);}
}

export async function revalidateCandidates(db:PgDatabase,query:VectorQuery,scan:VectorScan){
  if(!scan.candidates.length)return [];
  const rows=await db.all<{id:string;hash:string}>(`SELECT id,encode(sha256(convert_to(embedding::text,'UTF8')),'hex') hash FROM (${query.sql}) scoped
    WHERE id=ANY($${query.values.length+1}::text[])`,[...query.values,scan.candidates.map(c=>c.id)]);
  const current=new Map(rows.map(r=>[r.id,r.hash]));
  return scan.candidates.filter(c=>current.get(c.id)===c.embeddingHash).map(({id,score})=>({id,score}));
}
