import type {DatabaseSync} from 'node:sqlite';
import {readLanes} from './read-lanes.js';
import {isQueryOnly,installSchemaPlan,type SchemaInstallation} from './schema-installation.js';
import {yieldTurn} from './event-loop-yield.js';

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

export type MeterGroups=Readonly<Record<string,StorageMeters>>;
const vaultLedgers=new WeakMap<DatabaseSync,StorageLedger>();
export function registeredMeters(db:DatabaseSync):MeterGroups{
  const ledger=vaultLedgers.get(db);
  if(!ledger)throw new Error('Missing storage ledger');
  return ledger.definitions();
}

const identifier=/^[a-z_][a-z0-9_]*$/;

/** On-demand logical payload accounting backed by an in-memory registry (zero SQLite overhead). */
export class StorageLedger {
  private meters=new Map<string,{plugin:string;expression:string}>();
  private cachedVersion='';
  private cachedAt=0;
  private hasSnapshot=false;
  private pendingRefresh?:Promise<void>;
  private registerSeq=0;
  private cachedTotals=new Map<string,number>();
  private cachedRows:{plugin:string;name:string;expression:string}[]=[];

  constructor(private db:DatabaseSync,private excluded:readonly string[]=[],plan:readonly SchemaInstallation[]=[storageLedgerSchemaInstallation]) {
    if(isQueryOnly(db))return;
    installSchemaPlan(db,plan);
    vaultLedgers.set(db,this);
  }
  definitions():MeterGroups{
    const groups:Record<string,Record<string,string>>=Object.create(null);
    for(const [name,{plugin,expression}] of this.meters)(groups[plugin]??=Object.create(null))[name]=expression;
    return groups;
  }
  totals(){return [...this.measureAll().totals];}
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
    if(changed){this.registerSeq++;this.cachedVersion='';this.cachedAt=0;this.hasSnapshot=false;}
  }
  invalidate(){this.cachedVersion='';this.cachedAt=0;}
  private refreshInBackground(){
    if(this.pendingRefresh||!this.db.isOpen||this.db.isTransaction)return;
    void this.measureAllAsync().catch(()=>{});
  }
  private isCacheFresh(maxAgeMs?:number):boolean{
    if(!this.cachedVersion||this.db.isTransaction)return false;
    if(maxAgeMs!==undefined&&maxAgeMs>0&&this.cachedAt>0&&Date.now()-this.cachedAt<maxAgeMs)return true;
    return this.versionKey()===this.cachedVersion;
  }
  tableBytes(name:string,options?:{maxAgeMs?:number}):number{
    if(!identifier.test(name))return 0;
    const entry=this.meters.get(name);
    if(!entry)return 0;
    if(!this.db.isTransaction&&this.hasSnapshot&&this.cachedTotals.has(name)){
      if(this.isCacheFresh(options?.maxAgeMs))return this.cachedTotals.get(name)??0;
      if(options?.maxAgeMs!==undefined&&options.maxAgeMs>0){
        this.refreshInBackground();
        return this.cachedTotals.get(name)??0;
      }
    }
    if(!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))return 0;
    try{return Number((this.db.prepare(`SELECT COALESCE(SUM(${entry.expression}),0) AS n FROM "${name}"`).get() as {n:number}).n);}
    catch{return 0;}
  }
  bytes(options?:{maxAgeMs?:number}){
    const {rows,totals}=this.measureAll(options);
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
  /** Refresh cached per-table byte totals asynchronously, yielding between tables
   * so periodic maintenance never stalls HTTP requests on large databases. */
  async measureAllAsync():Promise<void>{
    if(!this.db.isOpen||this.db.isTransaction)return;
    if(this.pendingRefresh)return this.pendingRefresh;
    const run=(async()=>{
      const seq=this.registerSeq;
      const keyBefore=this.versionKey();
      if(this.hasSnapshot&&keyBefore===this.cachedVersion){this.cachedAt=Date.now();return;}
      const rows=[...this.meters.entries()].map(([name,{plugin,expression}])=>({plugin,name,expression})).sort((a,b)=>a.plugin.localeCompare(b.plugin)||a.name.localeCompare(b.name));
      const pool=readLanes(this.db);
      if(pool){
        const {totals}=await pool.background.run({type:'storage.meters',dbPath:pool.dbPath,meters:this.definitions()});
        if(this.db.isOpen&&this.registerSeq===seq){
          this.cachedRows=rows;this.cachedTotals=new Map(totals);this.cachedVersion=keyBefore;this.cachedAt=Date.now();this.hasSnapshot=true;
        }
        return;
      }
      const tables=new Set((this.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {name:string}[]).map(r=>r.name));
      const totals=new Map<string,number>();
      for(const row of rows){
        await yieldTurn();
        if(!this.db.isOpen||this.registerSeq!==seq)return;
        if(!identifier.test(row.name)||!tables.has(row.name)){totals.set(row.name,0);continue;}
        try{totals.set(row.name,Number((this.db.prepare(`SELECT COALESCE(SUM(${row.expression}),0) AS n FROM "${row.name}"`).get() as {n:number}).n));}
        catch{totals.set(row.name,0);}
      }
      if(this.db.isOpen&&this.registerSeq===seq){
        this.cachedRows=rows;this.cachedTotals=totals;this.cachedVersion=this.versionKey();this.cachedAt=Date.now();this.hasSnapshot=true;
      }
    })();
    this.pendingRefresh=run;
    try{await run;}finally{if(this.pendingRefresh===run)this.pendingRefresh=undefined;}
  }
  private versionKey():string{
    const schema=Number((this.db.prepare('PRAGMA schema_version').get() as {schema_version:number}).schema_version);
    const data=Number((this.db.prepare('PRAGMA data_version').get() as {data_version:number}).data_version);
    const changes=Number((this.db.prepare('SELECT total_changes() AS n').get() as {n:number}).n);
    return `${schema}:${data}:${changes}`;
  }
  private measureAll(options?:{maxAgeMs?:number}){
    const inTransaction=this.db.isTransaction;
    if(!inTransaction&&this.hasSnapshot){
      if(this.isCacheFresh(options?.maxAgeMs))return {rows:this.cachedRows,totals:this.cachedTotals};
      if(options?.maxAgeMs!==undefined&&options.maxAgeMs>0){
        this.refreshInBackground();
        return {rows:this.cachedRows,totals:this.cachedTotals};
      }
    }
    const key=inTransaction?'':this.versionKey();
    const rows=[...this.meters.entries()].map(([name,{plugin,expression}])=>({plugin,name,expression})).sort((a,b)=>a.plugin.localeCompare(b.plugin)||a.name.localeCompare(b.name));
    const tables=new Set((this.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {name:string}[]).map(r=>r.name));
    const totals=new Map<string,number>();
    for(const row of rows){
      if(!identifier.test(row.name)||!tables.has(row.name)){totals.set(row.name,0);continue;}
      try{totals.set(row.name,Number((this.db.prepare(`SELECT COALESCE(SUM(${row.expression}),0) AS n FROM "${row.name}"`).get() as {n:number}).n));}
      catch{totals.set(row.name,0);}
    }
    if(!inTransaction){this.cachedRows=rows;this.cachedTotals=totals;this.cachedVersion=key;this.cachedAt=Date.now();this.hasSnapshot=true;}
    return {rows,totals};
  }
}
