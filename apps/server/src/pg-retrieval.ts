import {PgParams} from './pg-evidence.js';
import {StoreError} from './store-error.js';
import type {EvidenceStore,Range} from './evidence-store.js';
import type {FileStore} from './files.js';
import {fuseRrfHybrid} from './hybrid-retrieval.js';
import {revalidateCandidates,type VectorQuery,type VectorScan} from './vector-work.js';

export type RankedVectors={capture:VectorQuery;scan:VectorScan;file?:VectorQuery;fileScan?:VectorScan};

async function hydrate(store:EvidenceStore,files:FileStore|undefined,
    args:Range&{query?:string;signal?:AbortSignal},vectors?:RankedVectors){
  const lexical=await Promise.all([store.search(args),files?.search(args)??[],files?.searchMetadata(args)??[]]);
  const captureHits=vectors?await revalidateCandidates(store.db,vectors.capture,vectors.scan):[];
  const fileHits=vectors?.file&&vectors.fileScan?await revalidateCandidates(store.db,vectors.file,vectors.fileScan):[];
  const records=new Map<string,(typeof lexical)[number][number]>();
  for(const channel of lexical)for(const row of channel)if(!records.has(row.id))records.set(row.id,row);
  const missing=(hits:{id:string}[])=>hits.map(hit=>hit.id).filter(id=>!records.has(id));
  for(const row of await store.evidence(missing(captureHits)))records.set(row.id,row);
  if(files&&fileHits.length)for(const row of await files.evidence(missing(fileHits)))records.set(row.id,row);
  const fused=fuseRrfHybrid({lexicalIds:lexical.flatMap(channel=>channel.map(row=>row.id)),
    vectorHits:[...captureHits,...fileHits],limit:args.limit??50});
  return fused.flatMap(id=>records.get(id)??[]);
}

/** Compare exactly the rows that could be disclosed, using a single statement
 * for the two kinds of evidence. Unrelated imports cannot starve the reader. */
async function versions(store:EvidenceStore,files:FileStore|undefined,args:Range,ids:readonly string[]){
  if(!ids.length)return [];
  const p=new PgParams(),where=store.captureScope(args,p).where;
  return store.db.all<{id:string;version:string}>(`SELECT i.id,i.xmin::text AS version FROM items i
    WHERE ${where} AND i.id=ANY(${p.bind(ids)})
    ${files?'UNION ALL '+files.chunkVersionsSql(args,p,ids):''} ORDER BY id,version`,p.values);
}

/** Provider latency and vector scoring occur outside the read transaction.
 * Check the hydrated page in a fresh snapshot after all asynchronous reads.
 * If a dependency changed, recompute fusion including the zero-lexical gate. */
export async function retrieveMatches(store:EvidenceStore,files:FileStore|undefined,
    args:Range&{query?:string;signal?:AbortSignal},vectors?:RankedVectors){
  for(let attempt=0;attempt<3;attempt++){
    args.signal?.throwIfAborted();
    const {items,ids,original}=await store.db.transaction(async()=>{
      const items=await hydrate(store,files,args,vectors);
      const ids=items.map(item=>item.id);
      return {items,ids,original:await versions(store,files,args,ids)};
    },{isolation:'repeatable read'});
    const current=await versions(store,files,args,ids);
    args.signal?.throwIfAborted();
    if(original.length===ids.length&&current.length===ids.length&&
       current.every((v,i)=>v.id===original[i].id&&v.version===original[i].version))return items;
  }
  throw new StoreError('Evidence changed during retrieval',409);
}
