import type {DatabaseSync} from 'node:sqlite';
import {installSchemaPlan,type SchemaInstallation} from './schema-installation.js';

/** Lightweight in-memory storage meter registry (no SQLite meter table or triggers). */
export const storageLedgerSchemaInstallation={owner:'vault',requires:[],install:storageLedgerSchema} as const satisfies SchemaInstallation;
export function storageLedgerSchema(db:DatabaseSync){
  const legacyTriggers=db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB 'ledger_*' AND (name LIKE '%_insert' OR name LIKE '%_delete' OR name LIKE '%_update')").all() as {name:string}[];
  for(const {name} of legacyTriggers){
    if(identifier.test(name))db.exec(`DROP TRIGGER IF EXISTS "${name}"`);
  }
  db.exec('DROP TABLE IF EXISTS storage_ledger; DROP TABLE IF EXISTS storage_ledger_meters;');
}

/** One registered table and the logical-byte expression its plugin declared. */
export interface StorageMeterEntry {readonly name:string;readonly bytes:number}
export interface StorageMeterGroup {readonly plugin:string;readonly bytes:number;readonly tables:readonly StorageMeterEntry[]}
export interface StorageMeterBreakdown {readonly bytes:number;readonly plugins:readonly StorageMeterGroup[]}
export type StorageMeters=Readonly<Record<string,string>>;

const identifier=/^[a-z_][a-z0-9_]*$/;

/** On-demand logical payload accounting backed by an in-memory registry (zero SQLite overhead). */
export class StorageLedger {
  private meters=new Map<string,{plugin:string;expression:string}>();
  private cachedVersion='';
  private cachedTotals=new Map<string,number>();
  private cachedRows:{plugin:string;name:string;expression:string}[]=[];

  constructor(private db:DatabaseSync,private excluded:readonly string[]=[],plan:readonly SchemaInstallation[]=[storageLedgerSchemaInstallation]) {
    installSchemaPlan(db,plan);
  }
  register(plugin:string,meters:StorageMeters){this.registerAll({[plugin]:meters});}
  registerAll(groups:Readonly<Record<string,StorageMeters>>){
    let changed=false;
    for(const [plugin,meters] of Object.entries(groups)){
      if(typeof plugin!=='string'||!plugin.trim())throw Error('Storage meter plugin is required');
      for(const [name,expression] of Object.entries(meters)){
        if(!identifier.test(name)||typeof expression!=='string'||!expression.trim())throw Error('Invalid storage meter');
        const prior=this.meters.get(name);
        if(!prior||prior.plugin!==plugin||prior.expression!==expression){
          this.meters.set(name,{plugin,expression});
          changed=true;
        }
      }
    }
    if(changed)this.cachedVersion='';
  }
  tableBytes(name:string):number{
    if(!identifier.test(name))return 0;
    const entry=this.meters.get(name);
    if(!entry)return 0;
    if(!this.db.isTransaction&&this.cachedVersion&&this.cachedTotals.has(name)&&this.versionKey()===this.cachedVersion){
      return this.cachedTotals.get(name)??0;
    }
    if(!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))return 0;
    try{return Number((this.db.prepare(`SELECT COALESCE(SUM(${entry.expression}),0) AS n FROM "${name}"`).get() as {n:number}).n);}
    catch{return 0;}
  }
  bytes(){
    const {rows,totals}=this.measureAll();
    const excluded=new Set(this.excluded);
    let total=0;
    for(const row of rows)if(!excluded.has(row.name))total+=totals.get(row.name)??0;
    return total;
  }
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
    const inTransaction=this.db.isTransaction;
    const key=inTransaction?'':this.versionKey();
    if(!inTransaction&&key===this.cachedVersion)return {rows:this.cachedRows,totals:this.cachedTotals};
    const rows=[...this.meters.entries()].map(([name,{plugin,expression}])=>({plugin,name,expression})).sort((a,b)=>a.plugin.localeCompare(b.plugin)||a.name.localeCompare(b.name));
    const tables=new Set((this.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {name:string}[]).map(r=>r.name));
    const totals=new Map<string,number>();
    for(const row of rows){
      if(!identifier.test(row.name)||!tables.has(row.name)){totals.set(row.name,0);continue;}
      try{totals.set(row.name,Number((this.db.prepare(`SELECT COALESCE(SUM(${row.expression}),0) AS n FROM "${row.name}"`).get() as {n:number}).n));}
      catch{totals.set(row.name,0);}
    }
    if(!inTransaction){this.cachedRows=rows;this.cachedTotals=totals;this.cachedVersion=key;}
    return {rows,totals};
  }
}
