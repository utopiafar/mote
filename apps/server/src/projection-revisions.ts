import type {DatabaseSync,StatementSync} from 'node:sqlite';
import {projectionWriteGeneration} from './sqlite-database.js';
import {installSchemaPlan,type SchemaInstallation} from './schema-installation.js';

export const IDEAS_BASE_REVISION='ideas-base';
export const IDEAS_CONTENT_REVISION='ideas-content';
export const IDEAS_STARTED_REVISION='ideas-started';
export const LIBRARY_REVISION='library';
export const ASSISTANT_REVISION='assistant';
export const FOLLOWUP_REVISION='assistant-followup';
export const NAV_REVISION='nav';
export const OPERATIONS_REVISION='operations';
export const ACTIONS_REVISION='actions';
export const CONNECTIONS_REVISION='connections';
export const QUERY_REVISION='query';
export const CLIMATE_MAP_REVISION='climate-map';
export const MEMORY_RESULTS_REVISION='memory-results';
export const OWNER_QUESTIONS_REVISION='owner-questions';
export const PLUGIN_BUILDS_REVISION='plugin-builds';

export const ALL_SCOPES=[
  IDEAS_BASE_REVISION,
  IDEAS_CONTENT_REVISION,
  IDEAS_STARTED_REVISION,
  LIBRARY_REVISION,
  ASSISTANT_REVISION,
  FOLLOWUP_REVISION,
  NAV_REVISION,
  OPERATIONS_REVISION,
  ACTIONS_REVISION,
  CONNECTIONS_REVISION,
  QUERY_REVISION,
  CLIMATE_MAP_REVISION,
  MEMORY_RESULTS_REVISION,
  OWNER_QUESTIONS_REVISION,
  PLUGIN_BUILDS_REVISION,
] as const;
export type ProjectionScope=typeof ALL_SCOPES[number];

const bumpStatements=new WeakMap<DatabaseSync,StatementSync>();
const readStatements=new WeakMap<DatabaseSync,StatementSync>();

export type ProjectionBumpListener=(domain:string,revision:number)=>void;

const projectionDomains=new Map<string,number>();
const projectionListeners=new Set<{db?:DatabaseSync;listener:ProjectionBumpListener}>();

function notifyProjection(domain:string,revision:number,db?:DatabaseSync):void{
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

export function subscribeProjectionRevisions(listener:ProjectionBumpListener,db?:DatabaseSync):()=>void{
  const subscription={db,listener};
  projectionListeners.add(subscription);
  return()=>{projectionListeners.delete(subscription);};
}

export const onProjectionBump=subscribeProjectionRevisions;

export function projectionRevisionSnapshot():Record<string,number>{
  return Object.fromEntries(projectionDomains);
}

export function readAllProjectionRevisions(db:DatabaseSync):Record<string,number>{
  if(!hasProjectionRevisionsTable(db))return {};
  const rows=db.prepare(`SELECT name,value FROM projection_revisions WHERE name IN (${ALL_SCOPES.map(()=>'?').join(',')})`).all(...ALL_SCOPES);
  return Object.fromEntries(rows.map(row=>[String(row.name),Number(row.value)]));
}

/** A stream reads and subscribes to the same vault. Standalone routes without
 * storage retain their independent in-memory event source. */
export function projectionRevisionSource(db?:DatabaseSync){
  return {
    snapshot:()=>db?readAllProjectionRevisions(db):projectionRevisionSnapshot(),
    subscribe:(listener:ProjectionBumpListener)=>subscribeProjectionRevisions(listener,db),
  };
}

export function projectionRevisionSubscriberCount():number{return projectionListeners.size;}

function hasProjectionRevisionsTable(db:DatabaseSync):boolean{
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='projection_revisions'").get());
}

/** Drop all legacy dynamic SQLite projection-revision triggers (`proj_rev_*` / `projection_revision_*`). */
export function dropLegacyProjectionTriggers(db:DatabaseSync):number{
  const rows=db.prepare(
    "SELECT name FROM sqlite_master WHERE type='trigger' AND (name LIKE 'proj_rev_%' OR name LIKE 'projection_revision_%')",
  ).all() as {name:string}[];
  if(!rows.length)return 0;
  for(const row of rows){
    const escaped=row.name.replace(/"/g,'""');
    db.exec(`DROP TRIGGER IF EXISTS "${escaped}"`);
  }
  return rows.length;
}

export const projectionRevisionsSchemaInstallation={
  owner:'projection-revisions',
  requires:[],
  install:(db:DatabaseSync)=>{
    db.exec(`CREATE TABLE IF NOT EXISTS projection_revisions(
      name TEXT PRIMARY KEY,
      value INTEGER NOT NULL DEFAULT 0
    );
    INSERT OR IGNORE INTO projection_revisions(name,value) VALUES
      ${ALL_SCOPES.map(scope=>`('${scope}',0)`).join(',')};`);
    dropLegacyProjectionTriggers(db);
  },
} as const satisfies SchemaInstallation;

/** Explicitly bump one or more projection revision counters inside the caller's
 * current SQLite connection/transaction (rolls back automatically on abort).
 * No-op when `projection_revisions` has not been installed on a minimal unit DB. */
export function bumpProjectionRevision(db:DatabaseSync,...scopes:readonly ProjectionScope[]):void{
  if(!scopes.length)return;
  let stmt=bumpStatements.get(db);
  if(!stmt){
    if(!hasProjectionRevisionsTable(db))return;
    stmt=db.prepare('INSERT INTO projection_revisions(name,value) VALUES(?,1) ON CONFLICT(name) DO UPDATE SET value=value+1 RETURNING value');
    bumpStatements.set(db,stmt);
  }
  // Derived domains share the caller's transaction and SSE notification.
  // A rollback therefore also undoes every dependent revision.
  const affected=new Set(scopes);
  if(affected.has(IDEAS_STARTED_REVISION)||affected.has(IDEAS_BASE_REVISION)||affected.has(LIBRARY_REVISION))
    affected.add(FOLLOWUP_REVISION);
  if(affected.has(ASSISTANT_REVISION)||affected.has(IDEAS_BASE_REVISION)||affected.has(LIBRARY_REVISION)||
     affected.has(CONNECTIONS_REVISION)||affected.has(OWNER_QUESTIONS_REVISION)||affected.has(MEMORY_RESULTS_REVISION)||affected.has(PLUGIN_BUILDS_REVISION))
    affected.add(NAV_REVISION);
  for(const scope of affected){
    const row=stmt.get(scope)!;
    notifyProjection(scope,Number(row.value),db);
  }
}

/** Read a single projection scope revision (0 when the table is not installed). */
export function readProjectionRevision(db:DatabaseSync,scope:ProjectionScope):number{
  let stmt=readStatements.get(db);
  if(!stmt){
    if(!hasProjectionRevisionsTable(db))return 0;
    stmt=db.prepare('SELECT value FROM projection_revisions WHERE name=?');
    readStatements.set(db,stmt);
  }
  const row=stmt.get(scope) as {value:number}|undefined;
  return Number(row?.value??0);
}

// A separate connection's transaction (including restore) bypasses local
// subscribers. This fence also guards raw SQL repairs outside domain writers.
export function projectionFence(db:DatabaseSync){
  const generation=projectionWriteGeneration(db);
  return [db.prepare('PRAGMA data_version').get()!.data_version,generation??db.prepare('SELECT total_changes() AS n').get()!.n];
}

export type IdeasRevisionSnapshot={
  readonly ready:boolean;
  readonly schemaVersion:number;
  readonly dataVersion:number;
  readonly baseRevision:number;
  readonly contentRevision:number;
  readonly startedRevision:number;
};

/** Transactional monotonic revision counters for derived read projections.
 * Maintained explicitly at application write boundaries and via InvalidationCoordinator
 * rather than dynamic per-table SQLite triggers. */
export class IdeasProjectionRevisions {
  private checkedSchemaVersion=-1;
  private schemaVersionStmt?:StatementSync;
  private dataVersionStmt?:StatementSync;
  private readRevisionsStmt?:StatementSync;

  constructor(private readonly db:DatabaseSync){
    installSchemaPlan(db,[projectionRevisionsSchemaInstallation]);
    this.checkedSchemaVersion=this.schemaVersion();
  }

  private schemaVersion():number{
    return Number(((this.schemaVersionStmt??=this.db.prepare('PRAGMA schema_version')).get() as {schema_version:number}).schema_version);
  }

  private dataVersion():number{
    return Number(((this.dataVersionStmt??=this.db.prepare('PRAGMA data_version')).get() as {data_version:number}).data_version);
  }

  /** Ensure projection revision rows exist and any legacy `proj_rev_*` / `projection_revision_*` triggers are removed. */
  ensure():boolean{
    const currentSchema=this.schemaVersion();
    if(this.checkedSchemaVersion===currentSchema)return true;
    const dropped=dropLegacyProjectionTriggers(this.db);
    if(dropped>0||!hasProjectionRevisionsTable(this.db)){
      installSchemaPlan(this.db,[projectionRevisionsSchemaInstallation]);
    }else{
      const insert=this.db.prepare('INSERT OR IGNORE INTO projection_revisions(name,value) VALUES(?,0)');
      for(const scope of ALL_SCOPES)insert.run(scope);
    }
    this.checkedSchemaVersion=this.schemaVersion();
    return true;
  }

  read():IdeasRevisionSnapshot{
    const ready=this.ensure();
    const schemaVersion=this.schemaVersion();
    const dataVersion=this.dataVersion();
    const rows=(this.readRevisionsStmt??=this.db.prepare(
      `SELECT name,value FROM projection_revisions WHERE name IN ('${IDEAS_BASE_REVISION}','${IDEAS_CONTENT_REVISION}','${IDEAS_STARTED_REVISION}')`,
    )).all() as {name:string;value:number}[];
    let baseRevision=0,contentRevision=0,startedRevision=0;
    for(const row of rows){
      if(row.name===IDEAS_BASE_REVISION)baseRevision=Number(row.value);
      else if(row.name===IDEAS_CONTENT_REVISION)contentRevision=Number(row.value);
      else if(row.name===IDEAS_STARTED_REVISION)startedRevision=Number(row.value);
    }
    return {ready,schemaVersion,dataVersion,baseRevision,contentRevision,startedRevision};
  }
}
