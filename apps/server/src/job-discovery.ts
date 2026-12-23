import type {DatabaseSync} from 'node:sqlite';

export type CandidateQuery={
  pool:string;
  kinds:string[];
  now:number;
  offset:number;
  fairness:[string,number][];
  settlements:{kind:string;id:string;childState:'failed'|'succeeded'}[];
};

export const JOB_PAGE_SIZE=64;
export const dependenciesSatisfied=`(e.depends_on='[]' OR NOT EXISTS(
  SELECT 1 FROM json_each(e.depends_on) d JOIN jobs parent ON parent.id=d.value WHERE parent.state!='succeeded'))`;

/** Rank only identifiers in SQLite. Inputs, grants, resource locks, lane
 * admission and the final conditional claim belong to the writer. */
export function jobCandidates(db:DatabaseSync,q:CandidateQuery):string[]{
  const ranked=q.fairness.length||q.settlements.length;
  const ranks=ranked?`WITH fairness AS MATERIALIZED (
    SELECT json_extract(value,'$[0]') AS operation_id,json_extract(value,'$[1]') AS last FROM json_each($fairness)
  ), settlements AS MATERIALIZED (
    SELECT json_extract(value,'$.kind') AS kind,json_extract(value,'$.id') AS id,
     min(CASE json_extract(value,'$.childState') WHEN 'failed' THEN 1 ELSE 2 END) AS rank
    FROM json_each($settlements) GROUP BY 1,2
  )`:'';
  const order=ranked?`CASE WHEN f.last=-1 THEN 0 WHEN s.rank IS NOT NULL THEN s.rank WHEN e.available_at=0 THEN 3 ELSE 4 END,
    COALESCE(f.last,0),`:'';
  const rows=db.prepare(`${ranks} SELECT e.id FROM jobs e
    ${ranked?'LEFT JOIN fairness f ON f.operation_id=e.operation_id LEFT JOIN settlements s ON s.id=e.id AND s.kind=e.kind':''}
    WHERE e.pool=$pool AND e.state='waiting' AND e.available_at<=$now AND e.kind IN (SELECT value FROM json_each($kinds))
      AND ${dependenciesSatisfied}
    ORDER BY ${order} e.available_at,e.created_at,e.rowid LIMIT ${JOB_PAGE_SIZE} OFFSET $offset`).all({
      $pool:q.pool,$now:q.now,$kinds:JSON.stringify(q.kinds),$offset:q.offset,
      ...(ranked?{$fairness:JSON.stringify(q.fairness),$settlements:JSON.stringify(q.settlements)}:{}),
    });
  return rows.map(row=>String(row.id));
}

/** A periodic probe can inspect the whole superseded history. Return group
 * keys only. The writer checks the generation and job state again. */
export function organizerRepairs(db:DatabaseSync,kind:string,previous:string){
  const stale=db.prepare("SELECT COUNT(*) n,COALESCE(MAX(rowid),0) last FROM jobs WHERE kind=? AND state='superseded'").get(kind)!;
  if(!stale.n)return {signature:'0:0:',ids:[]};
  const latest=db.prepare("SELECT updated_at FROM pipeline_work_queue WHERE kind='mo_group' ORDER BY updated_at DESC LIMIT 1").get();
  const signature=`${stale.n}:${stale.last}:${latest?.updated_at??''}`;
  if(signature===previous)return {signature,ids:[]};
  const rows=db.prepare(`SELECT g.id FROM jobs e
    JOIN pipeline_work_queue g ON g.id='mo_grp:'||substr(e.operation_id,20)
    WHERE e.kind=? AND e.state='superseded' AND g.kind='mo_group' AND g.current=1
      AND json_extract(e.input,'$.generation')=CAST(json_extract(g.metadata_json,'$.generation') AS INTEGER)
    ORDER BY e.rowid DESC LIMIT 500`).all(kind);
  return {signature,ids:rows.map(row=>String(row.id))};
}

/** Keep the dependency graph in the lane, releasing the SQLite snapshot
 * between pages. Failed roots propagate in parent-first order so the writer
 * can revalidate each edge before publishing its blocked state. */
export function blockedDependents(db:DatabaseSync):string[]{
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='jobs'").get())return [];
  const page=db.prepare(`SELECT id,depends_on FROM jobs WHERE state='waiting' AND depends_on!='[]'
    AND id>? ORDER BY id LIMIT 256`);
  const failed=db.prepare(`SELECT id FROM jobs WHERE id IN (SELECT value FROM json_each(?))
    AND state IN ('failed','blocked','cancelled','superseded')`);
  const roots=new Set<string>(),children=new Map<string,string[]>();
  let after='';
  for(;;){
    const rows=page.all(after);
    const parents=new Set<string>();
    for(const row of rows){
      let ids:unknown;
      try{ids=JSON.parse(String(row.depends_on));}catch{continue;}
      if(!Array.isArray(ids))continue;
      for(const id of ids){
        if(typeof id!=='string')continue;
        parents.add(id);
        const list=children.get(id)??[];
        list.push(String(row.id));
        children.set(id,list);
      }
    }
    if(parents.size)for(const row of failed.all(JSON.stringify([...parents])))roots.add(String(row.id));
    if(rows.length<256)break;
    after=String(rows.at(-1)!.id);
  }
  const blocked=new Set<string>();
  for(const id of roots){
    for(const child of children.get(id)??[]){
      roots.add(child);
      blocked.add(child);
    }
  }
  return [...blocked];
}
