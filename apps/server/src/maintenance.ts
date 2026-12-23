import {readLanes,openReadLanes,type ReadLanes} from './read-lanes.js';
import {EvidenceStore as Store} from './evidence-store.js';

export interface MaintenanceConfig {dataDir:string;embeddingEnabled?:boolean}

/** Single-process async maintenance loop sharing the primary SQLite owner.
 * Eliminates the forked second writer process and cross-process DB contention. */
export class MaintenanceWorker {
  private readonly store:Store;
  private readonly ownsStore:boolean;
  private readonly ownedLanes?:ReadLanes;
  private readonly stop=new AbortController();
  private timer?:ReturnType<typeof setTimeout>;
  private inFlight?:Promise<void>;
  private closed=false;
  private lastPhysical=0;
  private lastSweep?:number;
  private state={status:'starting',lastCompletedAt:null as string|null,durationMs:0,failures:0};

  constructor(storeOrConfig:Store|MaintenanceConfig){
    if(storeOrConfig instanceof Store){
      this.store=storeOrConfig;
      this.ownsStore=false;
    }else{
      this.store=new Store(storeOrConfig.dataDir,{
        maintenance:true,
        embeddingEnabled:storeOrConfig.embeddingEnabled,
      });
      this.ownsStore=true;
    }
    if(!readLanes(this.store.db))this.ownedLanes=openReadLanes(this.store.db);
    this.schedule(0);
  }

  snapshot(){return {...this.state};}

  private schedule(delayMs:number){
    if(this.closed)return;
    this.timer=setTimeout(()=>{
      this.timer=undefined;
      this.inFlight=this.tick().finally(()=>{
        this.inFlight=undefined;
        this.schedule(1000);
      });
    },delayMs);
    this.timer.unref();
  }

  private async tick(){
    if(this.closed||!this.store.db.isOpen)return;
    const started=performance.now();
    try{
      // The first successful sweep starts the same cadence as subsequent sweeps.
      if(this.lastSweep===undefined||Date.now()-this.lastSweep>300000){
        const pool=readLanes(this.store.db);
        const discovery=pool?await pool.background.run({type:'maintenance.discover',dbPath:pool.dbPath,
          directory:this.store.directory,now:Date.now()},{signal:this.stop.signal}):undefined;
        if(this.closed||!this.store.db.isOpen)return;
        // The existing atomic sweep must recheck positive hints (including
        // local read pins). Keep initial directory setup on a pristine vault.
        if(!discovery||discovery.needsSweep||this.lastSweep===undefined&&
           !this.store.db.prepare('SELECT 1 FROM items LIMIT 1').get()&&
           !this.store.db.prepare('SELECT 1 FROM assets LIMIT 1').get())this.store.sweep();
        this.lastSweep=Date.now();
      }
      if(this.closed||!this.store.db.isOpen)return;
      this.store.archive.aggregate(4,Date.now()-15000);
      if(this.closed||!this.store.db.isOpen)return;
      if(Date.now()-this.lastPhysical>60000){
        await this.store.measurePhysicalStorageAsync();
        await this.store.measureLogicalStorageAsync();
        this.lastPhysical=Date.now();
      }
      if(!this.closed){
        this.state={...this.state,status:'ready',lastCompletedAt:new Date().toISOString(),durationMs:performance.now()-started};
      }
    }catch{
      if(!this.closed){
        this.state.status='degraded';
        this.state.failures++;
      }
    }
  }

  async close(){
    this.closed=true;
    this.stop.abort();
    if(this.timer){clearTimeout(this.timer);this.timer=undefined;}
    if(this.inFlight)await this.inFlight;
    await this.ownedLanes?.close();
    if(this.ownsStore&&this.store.db.isOpen)this.store.close();
  }
}
