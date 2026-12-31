import {allocateSequence,type PgDatabase} from './pg-database.js';
import {
  ALL_SCOPES, ASSISTANT_REVISION, CONNECTIONS_REVISION, FOLLOWUP_REVISION, IDEAS_BASE_REVISION,
  IDEAS_CONTENT_REVISION, IDEAS_STARTED_REVISION, LIBRARY_REVISION, MEMORY_RESULTS_REVISION,
  NAV_REVISION, OWNER_QUESTIONS_REVISION, PLUGIN_BUILDS_REVISION, type ProjectionScope,
} from './projection-scopes.js';
export * from './projection-scopes.js';

export type ProjectionBumpListener=(domain:string,revision:number)=>void;

const projectionDomains=new Map<string,number>();
const projectionListeners=new Set<{db?:PgDatabase;listener:ProjectionBumpListener}>();

function notifyProjection(domain:string,revision:number,db?:PgDatabase):void{
  for(const subscription of [...projectionListeners]){
    if(subscription.db!==db)continue;
    try{subscription.listener(domain,revision);}catch{/* One stream cannot interrupt projection writes or other streams. */}
  }
}

export function bumpProjection(domain:string):number{
  if(!/^[a-z][a-z0-9-]{0,63}$/.test(domain))throw new TypeError('Invalid projection domain');
  const revision=(projectionDomains.get(domain)??0)+1;
  projectionDomains.set(domain,revision);
  notifyProjection(domain,revision);
  return revision;
}

export function subscribeProjectionRevisions(listener:ProjectionBumpListener,db?:PgDatabase):()=>void{
  const subscription={db,listener};
  projectionListeners.add(subscription);
  return()=>{projectionListeners.delete(subscription);};
}

export const onProjectionBump=subscribeProjectionRevisions;

export function projectionRevisionSnapshot():Record<string,number>{
  return Object.fromEntries(projectionDomains);
}


export async function readAllProjectionRevisions(db:PgDatabase):Promise<Record<string,number>>{
  const rows=await db.all<{name:string;value:number}>(
    'SELECT name,value FROM projection_revisions WHERE name=ANY($1::text[])',[ALL_SCOPES]);
  return Object.fromEntries(rows.map(row=>[row.name,row.value+pendingRevision(db,row.name)]));
}

export function projectionRevisionSource(db?:PgDatabase){
  return {
    snapshot:()=>db?readAllProjectionRevisions(db):projectionRevisionSnapshot(),
    subscribe:(listener:ProjectionBumpListener)=>subscribeProjectionRevisions(listener,db),
  };
}

export function projectionRevisionSubscriberCount():number{return projectionListeners.size;}

function projectionScopes(scopes:readonly ProjectionScope[]){
  // Derived domains share the caller's transaction and SSE notification.
  // A rollback therefore also undoes every dependent revision.
  const affected=new Set(scopes);
  if(affected.has(IDEAS_STARTED_REVISION)||affected.has(IDEAS_BASE_REVISION)||affected.has(LIBRARY_REVISION))
    affected.add(FOLLOWUP_REVISION);
  if(affected.has(ASSISTANT_REVISION)||affected.has(IDEAS_BASE_REVISION)||affected.has(LIBRARY_REVISION)||
     affected.has(CONNECTIONS_REVISION)||affected.has(OWNER_QUESTIONS_REVISION)||affected.has(MEMORY_RESULTS_REVISION)||affected.has(PLUGIN_BUILDS_REVISION))
    affected.add(NAV_REVISION);

  return [...affected];
}

// This key has no process-wide values. Each transaction stages only its own
// increments. Acquire the union of projection rows last, in canonical order,
// after journal allocation and domain writes (including released savepoints).
const increments=new Map<string,number>();
const deviceContacts='device_contacts';
function pendingRevision(db:PgDatabase,scope:string){return db.cached(increments,scope)??0;}

// A small commit can prove that a Memory search was unaffected.
// Only inserts and updates preserving search text and all evidence device IDs qualify.
// Retain IDs alone, and only for the last fully accounted-for revision span.
const memoryWrites=new Map<string,{bumps:number;ids:readonly string[]}>();
const lastMemoryWrite=new WeakMap<PgDatabase,{from:string;to:string;ids:readonly string[]}>();
export function bumpKnownMemoryRows(db:PgDatabase,ids:readonly string[],...also:ProjectionScope[]){
  const prior=db.cached(memoryWrites,MEMORY_RESULTS_REVISION);
  if(db.inTransaction&&ids.length&&(prior?.ids.length??0)+ids.length<=100)
    db.stage(memoryWrites,MEMORY_RESULTS_REVISION,{bumps:(prior?.bumps??0)+1,ids:[...(prior?.ids??[]),...ids]});
  return bumpProjectionRevision(db,MEMORY_RESULTS_REVISION,...also);
}
export function changedMemoryRows(db:PgDatabase,from:string,to:string){
  const change=lastMemoryWrite.get(db);
  if(!db.inTransaction&&change&&change.from===from&&change.to===to)return change.ids;
}

async function publish(db:PgDatabase,scopes:readonly ProjectionScope[],deltas:number[]){
  const rows=await db.all<{name:string;value:number}>(`
    WITH locked AS MATERIALIZED (
      SELECT name FROM projection_revisions WHERE name=ANY($1::text[]) ORDER BY name FOR UPDATE
    )
    UPDATE projection_revisions p SET value=p.value+delta.n
    FROM locked JOIN unnest($1::text[],$2::bigint[]) AS delta(name,n) USING(name)
    WHERE p.name=locked.name RETURNING p.name,p.value`,[scopes,deltas]);
  const results=rows.find(row=>row.name===MEMORY_RESULTS_REVISION);
  if(results){
    const writes=db.cached(memoryWrites,MEMORY_RESULTS_REVISION);
    // Any unclassified increment, including a deletion, invalidates this proof.
    if(writes&&writes.bumps===deltas[scopes.indexOf(MEMORY_RESULTS_REVISION)]){
      const from=String(BigInt(results.value)-BigInt(writes.bumps)),to=String(results.value);
      db.afterCommit(()=>{lastMemoryWrite.set(db,{from,to,ids:[...new Set(writes.ids)]});});
    }else db.afterCommit(()=>{lastMemoryWrite.delete(db);});
  }
  db.afterCommit(()=>{for(const row of rows)notifyProjection(row.name,row.value,db);});
}
async function flushRevisions(db:PgDatabase){
  const contacts=pendingRevision(db,deviceContacts);
  if(contacts)await allocateSequence(db,deviceContacts,contacts);
  const scopes=ALL_SCOPES.filter(scope=>pendingRevision(db,scope)>0);
  await publish(db,scopes,scopes.map(scope=>pendingRevision(db,scope)));
}

export async function bumpProjectionRevision(db:PgDatabase,...scopes:readonly ProjectionScope[]){
  if(!scopes.length)return;
  const affected=projectionScopes(scopes);
  if(!db.inTransaction)return publish(db,affected,affected.map(()=>1));
  for(const scope of affected)db.stage(increments,scope,pendingRevision(db,scope)+1);
  db.beforeCommit(flushRevisions,'projection');
}

// Each contact-only heartbeat publishes one connections increment and its
// derived nav increment. Count that pair in the same transaction, even when
// other writes advance either projection before the transaction commits.
export function bumpDeviceContactRevision(db:PgDatabase){
  db.stage(increments,deviceContacts,pendingRevision(db,deviceContacts)+1);
  return bumpProjectionRevision(db,CONNECTIONS_REVISION);
}

export async function readProjectionRevision(db:PgDatabase,scope:ProjectionScope){
  const row=await db.get<{value:number}>('SELECT value FROM projection_revisions WHERE name=$1',[scope]);
  if(!row)throw new Error('Missing projection revision '+scope);
  return row.value+pendingRevision(db,scope);
}

export function projectionFence(db:PgDatabase,scopes:readonly ProjectionScope[]=ALL_SCOPES){
  return readFence(db,scopes,false);
}

export function workspaceProjectionFence(db:PgDatabase){
  return readFence(db,ALL_SCOPES,true);
}

async function readFence(db:PgDatabase,scopes:readonly ProjectionScope[],workspace:boolean){
  const value=workspace?`(value - CASE WHEN name IN ('${CONNECTIONS_REVISION}','${NAV_REVISION}')
    THEN coalesce((SELECT value FROM change_sequences WHERE name='${deviceContacts}'),0) ELSE 0 END)`:'value';
  // Direct privacy changes do not necessarily publish a projection event.
  // Fingerprint the excluded set in the same snapshot, using its partial index.
  const rows=await db.all<{name:string;value:string}>(`
    SELECT name,${value}::text AS value FROM projection_revisions WHERE name=ANY($1::text[])
    UNION ALL
    SELECT 'excluded',encode(sha256(convert_to(coalesce(string_agg(length(id)||':'||id,'' ORDER BY id),''),'UTF8')),'hex') FROM items WHERE privacy_excluded`,[scopes]);
  const revisions=new Map(rows.map(row=>{
    const delta=pendingRevision(db,row.name);
    return [row.name,delta?String(BigInt(row.value)+BigInt(delta)):row.value] as const;
  }));
  return [...scopes,'excluded'].map(name=>revisions.get(name));
}

export class IdeasProjectionRevisions {
  constructor(private readonly db:PgDatabase){}
  async readWithVisibility(){
    const [base,content,started,excluded]=await projectionFence(this.db,
      [IDEAS_BASE_REVISION,IDEAS_CONTENT_REVISION,IDEAS_STARTED_REVISION]);
    if(!base||!content||!started||!excluded)throw new Error('Missing Ideas projection revision');
    return {rev:{baseRevision:Number(base),contentRevision:Number(content),startedRevision:Number(started)},excluded};
  }
  async read(){
    return (await this.readWithVisibility()).rev;
  }
}
