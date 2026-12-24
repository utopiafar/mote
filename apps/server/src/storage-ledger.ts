import type {PgDatabase} from './pg-database.js';

/** One registered table and the logical-byte expression its plugin declared. */
export interface StorageMeterEntry {readonly name:string;readonly bytes:number}
export interface StorageMeterGroup {readonly plugin:string;readonly bytes:number;readonly tables:readonly StorageMeterEntry[]}
export interface StorageMeterBreakdown {readonly bytes:number;readonly plugins:readonly StorageMeterGroup[]}
export type StorageMeters=Readonly<Record<string,string>>;

export type MeterGroups=Readonly<Record<string,StorageMeters>>;

/** Table ownership is registered by plugins. Measure native rows and asset bytes,
 * never execute a plugin's SQL expression. Only registered local relations count. */
export class StorageLedger {
  private meters=new Map<string,string>();
  private cache?:{at:number;bytes:Map<string,number>};
  private generation=0;
  constructor(private db:PgDatabase,private excluded:readonly string[]=['assets']){}
  registerAll(groups:MeterGroups){
    for(const [plugin,meters] of Object.entries(groups))this.register(plugin,meters);
  }
  register(plugin:string,meters:StorageMeters){
    if(!plugin.trim())throw Error('Storage meter plugin is required');
    for(const name of Object.keys(meters)){
      if(!/^[a-z_][a-z0-9_]*$/.test(name))throw Error('Invalid storage meter');
      this.meters.set(name,plugin);
    }
    this.invalidate();
  }
  invalidate(){this.generation++;this.cache=undefined;}
  private async measure(options?:{maxAgeMs?:number}){
    const now=Date.now(),generation=this.generation;
    if(!this.db.inTransaction&&this.cache&&now-this.cache.at<(options?.maxAgeMs??0))return this.cache.bytes;
    const tables=await this.db.all<{name:string}>(`SELECT relname AS name FROM pg_class
      WHERE relnamespace=current_schema()::regnamespace AND relkind='r' AND relname=ANY($1) ORDER BY relname`,[[...this.meters.keys()]]);
    const sql=tables.map(({name})=>`SELECT '${name}' AS name,coalesce(sum(${name==='assets'?'bytes':'pg_column_size(t)'}),0)::bigint bytes
      FROM "${name}" t`).join(' UNION ALL ');
    const rows=sql?await this.db.all<{name:string;bytes:number}>(sql):[];
    const bytes=new Map(rows.map(row=>[row.name,row.bytes]));
    if(!this.db.inTransaction&&generation===this.generation)this.cache={at:now,bytes};
    return bytes;
  }
  async measureAllAsync(){await this.measure();}
  async tableBytes(name:string,options?:{maxAgeMs?:number}){return (await this.measure(options)).get(name)??0;}
  async bytes(options?:{maxAgeMs?:number}){return (await this.breakdown(options)).bytes;}
  async breakdown(options?:{maxAgeMs?:number}):Promise<StorageMeterBreakdown>{
    const totals=await this.measure(options),groups=new Map<string,{plugin:string;bytes:number;tables:StorageMeterEntry[]}>();
    for(const [name,bytes] of totals){
      const plugin=this.meters.get(name);
      if(!plugin||this.excluded.includes(name))continue;
      const group=groups.get(plugin)??{plugin,bytes:0,tables:[]};
      group.bytes+=bytes;group.tables.push({name,bytes});groups.set(plugin,group);
    }
    const plugins=[...groups.values()].sort((a,b)=>b.bytes-a.bytes||a.plugin.localeCompare(b.plugin));
    return {plugins,bytes:plugins.reduce((sum,g)=>sum+g.bytes,0)};
  }
}
