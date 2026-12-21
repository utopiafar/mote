import type {DatabaseSync,StatementSync} from 'node:sqlite';
import {installSchemaPlan,type SchemaInstallation} from './schema-installation.js';

export const IDEAS_BASE_REVISION='ideas-base';
export const IDEAS_CONTENT_REVISION='ideas-content';
export const IDEAS_STARTED_REVISION='ideas-started';
export const LIBRARY_REVISION='library';
export const ASSISTANT_REVISION='assistant';

export type ProjectionScope=
  |typeof IDEAS_BASE_REVISION
  |typeof IDEAS_CONTENT_REVISION
  |typeof IDEAS_STARTED_REVISION
  |typeof LIBRARY_REVISION
  |typeof ASSISTANT_REVISION;

const ALL_SCOPES:readonly ProjectionScope[]=[
  IDEAS_BASE_REVISION,
  IDEAS_CONTENT_REVISION,
  IDEAS_STARTED_REVISION,
  LIBRARY_REVISION,
  ASSISTANT_REVISION,
];

const bumpStatements=new WeakMap<DatabaseSync,StatementSync>();
const readStatements=new WeakMap<DatabaseSync,StatementSync>();

export type ProjectionBumpListener=(domain:string,revision:number)=>void;

const projectionDomains=new Map<string,number>();
const projectionListeners=new Set<ProjectionBumpListener>();

export function bumpProjection(domain:string):number{
  if(!/^[a-z][a-z0-9-]{0,63}$/.test(domain))throw new TypeError('Invalid projection domain');
  const revision=(projectionDomains.get(domain)??0)+1;
  projectionDomains.set(domain,revision);
  for(const listener of [...projectionListeners]){
    try{listener(domain,revision);}catch{/* One stream cannot interrupt projection writes or other streams. */}
  }
  return revision;
}

export function subscribeProjectionRevisions(listener:ProjectionBumpListener):()=>void{
  projectionListeners.add(listener);
  return()=>{projectionListeners.delete(listener);};
}

export const onProjectionBump=subscribeProjectionRevisions;

export function projectionRevisionSnapshot():Record<string,number>{
  return Object.fromEntries(projectionDomains);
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
      ('${IDEAS_BASE_REVISION}',0),
      ('${IDEAS_CONTENT_REVISION}',0),
      ('${IDEAS_STARTED_REVISION}',0),
      ('${LIBRARY_REVISION}',0),
      ('${ASSISTANT_REVISION}',0);`);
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
    stmt=db.prepare('INSERT INTO projection_revisions(name,value) VALUES(?,1) ON CONFLICT(name) DO UPDATE SET value=value+1');
    bumpStatements.set(db,stmt);
  }
  if(scopes.length===1){
    stmt.run(scopes[0]!);
    bumpProjection(scopes[0]!);
    return;
  }
  const seen=new Set<ProjectionScope>();
  for(const scope of scopes){
    if(seen.has(scope))continue;
    seen.add(scope);
    stmt.run(scope);
    bumpProjection(scope);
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
