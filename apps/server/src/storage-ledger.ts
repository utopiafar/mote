import type {DatabaseSync} from 'node:sqlite';
import {installSchemaPlan,type SchemaInstallation} from './schema-installation.js';

/** Vault-owned StorageLedger DDL. Keeps only the lightweight meter registry
 * table (no runtime per-table triggers and no shadow storage_ledger table). */
export const storageLedgerSchemaInstallation={owner:'vault',requires:[],install:storageLedgerSchema} as const satisfies SchemaInstallation;
export function storageLedgerSchema(db:DatabaseSync){
  db.exec('CREATE TABLE IF NOT EXISTS storage_ledger_meters(name TEXT PRIMARY KEY,plugin TEXT NOT NULL,expression TEXT NOT NULL);');
  // Automatically clean up legacy per-table triggers and shadow table on existing vaults.
  const legacyTriggers=db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB 'ledger_*' AND (name LIKE '%_insert' OR name LIKE '%_delete' OR name LIKE '%_update')").all() as {name:string}[];
  for(const {name} of legacyTriggers){
    if(identifier.test(name))db.exec(`DROP TRIGGER IF EXISTS "${name}"`);
  }
  db.exec('DROP TABLE IF EXISTS storage_ledger;');
}

/** One registered table and the logical-byte expression its plugin declared. */
export interface StorageMeterEntry {readonly name:string;readonly bytes:number}
export interface StorageMeterGroup {readonly plugin:string;readonly bytes:number;readonly tables:readonly StorageMeterEntry[]}
export interface StorageMeterBreakdown {readonly bytes:number;readonly plugins:readonly StorageMeterGroup[]}
export type StorageMeters=Readonly<Record<string,string>>;

const identifier=/^[a-z_][a-z0-9_]*$/;

/** On-demand logical payload accounting without runtime write triggers.
 * Registrations persist in storage_ledger_meters so stopped/absent plugins still
 * have their retained rows counted on later reads and restarts. */
export class StorageLedger {
  private cachedVersion='';
  private cachedTotals=new Map<string,number>();
  private cachedRows:{plugin:string;name:string;expression:string}[]=[];
  /** `excluded` names remain metered (and stay readable via `tableBytes()`),
   * while the vault decides which physical object stores are not logical payload. */
  constructor(private db:DatabaseSync,private excluded:readonly string[]=[],plan:readonly SchemaInstallation[]=[storageLedgerSchemaInstallation]) {
    installSchemaPlan(db,plan);
  }
  /** Register or re-declare the tables one plugin owns. */
  register(plugin:string,meters:StorageMeters){this.registerAll({[plugin]:meters});}
  /** Install several plugin declarations in one boundary. */
  registerAll(groups:Readonly<Record<string,StorageMeters>>){
    const db=this.db,ownTransaction=!db.isTransaction;if(ownTransaction)db.exec('BEGIN IMMEDIATE');
    try{
      for(const [plugin,meters] of Object.entries(groups)){
        if(typeof plugin!=='string'||!plugin.trim())throw Error('Storage meter plugin is required');
        for(const [name,expression] of Object.entries(meters)){
          if(!identifier.test(name)||typeof expression!=='string'||!expression.trim())throw Error('Invalid storage meter');
          db.prepare('INSERT INTO storage_ledger_meters(name,plugin,expression) VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET plugin=excluded.plugin,expression=excluded.expression').run(name,plugin,expression);
        }
      }
      if(ownTransaction)db.exec('COMMIT');
    }catch(error){if(ownTransaction&&db.isTransaction)db.exec('ROLLBACK');throw error;}
    this.cachedVersion='';
  }
  /** Exact logical bytes for a single registered table, computed on demand. */
  tableBytes(name:string):number{
    if(!identifier.test(name))return 0;
    const row=this.db.prepare('SELECT expression FROM storage_ledger_meters WHERE name=?').get(name) as {expression:string}|undefined;
    if(!row)return 0;
    if(!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))return 0;
    return Number((this.db.prepare(`SELECT COALESCE(SUM(${row.expression}),0) AS n FROM "${name}"`).get() as {n:number}).n);
  }
  bytes(){
    const {rows,totals}=this.measureAll();
    const excluded=new Set(this.excluded);
    let total=0;
    for(const row of rows)if(!excluded.has(row.name))total+=totals.get(row.name)??0;
    return total;
  }
  /** On-demand per-table accounting with its owning plugin, including plugins
   * that are not active in this process. */
  breakdown():StorageMeterBreakdown{
    const {rows,totals}=this.measureAll();
    const excluded=new Set(this.excluded);
    const groups=new Map<string,{plugin:string;bytes:number;tables:{name:string;bytes:number}[]}>();
    for(const row of rows){
      if(excluded.has(row.name))continue;
      const group=groups.get(row.plugin)??{plugin:row.plugin,bytes:0,tables:[]};
      const bytes=totals.get(row.name)??0;
      group.bytes+=bytes;group.tables.push({name:row.name,bytes});groups.set(row.plugin,group);
    }
    return {bytes:[...groups.values()].reduce((sum,group)=>sum+group.bytes,0),plugins:[...groups.values()].sort((a,b)=>b.bytes-a.bytes||a.plugin.localeCompare(b.plugin))};
  }
  private versionKey():string{
    const schema=Number((this.db.prepare('PRAGMA schema_version').get() as {schema_version:number}).schema_version);
    const data=Number((this.db.prepare('PRAGMA data_version').get() as {data_version:number}).data_version);
    const changes=Number((this.db.prepare('SELECT total_changes() AS n').get() as {n:number}).n);
    return `${schema}:${data}:${changes}`;
  }
  private measureAll(){
    // Never cache while inside an active transaction: SQLite's total_changes()
    // is monotonic and does not decrease on ROLLBACK.
    const inTransaction=this.db.isTransaction;
    const key=inTransaction?'':this.versionKey();
    if(!inTransaction&&key===this.cachedVersion)return {rows:this.cachedRows,totals:this.cachedTotals};
    const rows=this.db.prepare('SELECT plugin,name,expression FROM storage_ledger_meters ORDER BY plugin,name').all() as {plugin:string;name:string;expression:string}[];
    const tables=new Set((this.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {name:string}[]).map(r=>r.name));
    const totals=new Map<string,number>();
    for(const row of rows){
      if(!identifier.test(row.name)||!tables.has(row.name)){totals.set(row.name,0);continue;}
      const bytes=Number((this.db.prepare(`SELECT COALESCE(SUM(${row.expression}),0) AS n FROM "${row.name}"`).get() as {n:number}).n);
      totals.set(row.name,bytes);
    }
    if(!inTransaction){this.cachedRows=rows;this.cachedTotals=totals;this.cachedVersion=key;}
    return {rows,totals};
  }
}
