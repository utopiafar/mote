import type {ExecutionState} from './job-queue.js';
import type {PgExecutor} from './pg-database.js';

export type JobCandidate={
  id:string;operation_id:string;kind:string;pool:string;input:Record<string,unknown>;
  state:ExecutionState;attempts:number;available_at:number;error:string|null;subject_item_id?:string|null;
};

export type CandidateQuery={
  pool:string;
  kinds:string[];
  now:number;
  offset:number;
  fairness:[string,number][];
  settlements:{kind:string;id:string;childState:'failed'|'succeeded'}[];
};

export const JOB_PAGE_SIZE=64;
export const dependenciesSatisfied=`NOT EXISTS(
  SELECT 1 FROM jsonb_array_elements_text(e.depends_on) d
  LEFT JOIN jobs parent ON parent.id=d.value WHERE parent.state IS DISTINCT FROM 'succeeded')`;

// Discovery is advisory. The claimant takes a new row lock and checks all
// admission conditions before publishing a fence.
export async function jobCandidates(db:PgExecutor,q:CandidateQuery){
  return db.all<JobCandidate>(`WITH fairness AS (
    SELECT value->>0 AS operation_id,(value->>1)::bigint AS last FROM jsonb_array_elements($5)
  ), settlements AS (
    SELECT value->>'kind' AS kind,value->>'id' AS id,
     min(CASE value->>'childState' WHEN 'failed' THEN 1 ELSE 2 END) AS rank
    FROM jsonb_array_elements($6) GROUP BY 1,2
  )
  SELECT e.id,e.operation_id,e.kind,e.pool,e.input,e.state,e.attempts,e.available_at,e.error,e.subject_item_id
    FROM jobs e LEFT JOIN fairness f ON f.operation_id=e.operation_id
    LEFT JOIN settlements s ON s.id=e.id AND s.kind=e.kind
    WHERE e.pool=$1 AND e.active AND e.state='waiting' AND e.available_at<=$2 AND e.kind=ANY($3)
      AND ${dependenciesSatisfied}
    ORDER BY e.priority DESC, CASE WHEN f.last=-1 THEN 0 WHEN s.rank IS NOT NULL THEN s.rank WHEN e.available_at=0 THEN 3 ELSE 4 END,
      COALESCE(f.last,0),e.available_at,e.created_at,e.queue_seq LIMIT ${JOB_PAGE_SIZE} OFFSET $4`,[q.pool,q.now,q.kinds,q.offset,JSON.stringify(q.fairness),JSON.stringify(q.settlements)]);
}

/** A periodic probe can inspect the whole superseded history. Return group
 * keys only. The writer checks the generation and job state again. */
export async function organizerRepairs(db:PgExecutor,kind:string,previous:string){
  const stale=(await db.get("SELECT COUNT(*) n,COALESCE(MAX(queue_seq),0) last FROM jobs WHERE kind=$1 AND state='superseded'",[kind]))!;
  if(!stale.n)return {signature:'0:0:',ids:[]};
  const latest=await db.get("SELECT updated_at FROM pipeline_work_queue WHERE kind='mo_group' ORDER BY updated_at DESC LIMIT 1");
  const signature=`${stale.n}:${stale.last}:${latest?.updated_at??''}`;
  if(signature===previous)return {signature,ids:[]};
  const rows=await db.all(`SELECT g.id FROM jobs e
    JOIN pipeline_work_queue g ON g.id='mo_grp:'||substr(e.operation_id,20)
    WHERE e.kind=$1 AND e.state='superseded' AND g.kind='mo_group' AND g.current
      AND e.input->>'generation'=g.metadata_json->>'generation'
    ORDER BY e.queue_seq DESC LIMIT 500`,[kind]);
  return {signature,ids:rows.map(row=>String(row.id))};
}

// Breadth first propagation preserves the parent-first revalidation order.
export async function blockedDependents(db:PgExecutor):Promise<string[]>{
  const roots=new Set<string>(),children=new Map<string,string[]>();
  let after='';
  for(;;){
    const rows=await db.all<{id:string;depends_on:string[]}>(`SELECT id,depends_on FROM jobs WHERE active AND state='waiting' AND depends_on!='[]'
      AND id>$1 ORDER BY id LIMIT 256`,[after]);
    const parents=new Set<string>();
    for(const row of rows){
      const ids=row.depends_on;
      for(const id of ids){
        if(typeof id!=='string')continue;
        parents.add(id);
        const list=children.get(id)??[];
        list.push(String(row.id));
        children.set(id,list);
      }
    }
    if(parents.size)for(const row of await db.all(`SELECT id FROM jobs WHERE id=ANY($1)
      AND state IN ('failed','blocked','cancelled','superseded')`,[[...parents]]))roots.add(String(row.id));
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

/** One bounded change page. The caller owns the discovery transaction and
 * advances its cursor only after all input links and jobs are durable. */
export async function organizerInputs(db:PgExecutor,ids:string[]){
  type Link={capture_id:string;organizer_id:string;group_json:string;material_id:string|null};
  const previous=new Map<string,Link[]>(),next:Link[]=[],groups=new Set<string>();
  const links=await db.all<Link>(`SELECT item_id capture_id,revision organizer_id,content_text group_json,
    metadata_json->>'material_id' material_id FROM pipeline_work_queue
    WHERE kind='mo_input' AND item_id=ANY($1::text[])`,[ids]);
  for(const link of links){
    const list=previous.get(link.capture_id)??[];list.push(link);previous.set(link.capture_id,list);
  }
  return {
    previous,
    add(capture_id:string,organizer_id:string,group:Record<string,string>,material_id:string|null){
      const group_json=JSON.stringify(group);
      next.push({capture_id,organizer_id,group_json,material_id});
      groups.add(JSON.stringify([organizer_id,group_json]));
    },
    selected:(id:string,group:string)=>groups.has(JSON.stringify([id,group])),
    async save(now:string){
      if(!ids.length)return;
      await db.run("DELETE FROM pipeline_work_queue WHERE kind='mo_input' AND item_id=ANY($1::text[])",[ids]);
      if(next.length)await db.run(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
        SELECT 'mo_in:'||capture_id||':'||organizer_id,capture_id,'mo_input',organizer_id,group_json,
          jsonb_build_object('material_id',material_id),true,$2,$2
        FROM jsonb_to_recordset($1) AS links(capture_id text,organizer_id text,group_json text,material_id text)`,[JSON.stringify(next),now]);
    },
  };
}
