import {EvidenceStore as Store} from './evidence-store.js';

export interface MaintenanceConfig {dataDir:string;embeddingEnabled?:boolean}

/** Single-process async maintenance loop sharing the primary SQLite owner.
 * Eliminates the forked second writer process and cross-process DB contention. */
export class MaintenanceWorker {
  private readonly store:Store;
  private readonly ownsStore:boolean;
  private timer?:ReturnType<typeof setTimeout>;
  private inFlight?:Promise<void>;
  private closed=false;
  private needsStartupSweep=true;
  private lastPhysical=0;
  private lastSweep=0;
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
      if(this.needsStartupSweep){
        this.store.sweep();
        this.needsStartupSweep=false;
      }
      if(this.closed||!this.store.db.isOpen)return;
      // Ingest failure paths no longer sync-scan for orphaned asset writes;
      // the maintenance loop reclaims them on a low-frequency background cadence.
      if(Date.now()-this.lastSweep>300000){
        this.store.sweep();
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
    if(this.timer){clearTimeout(this.timer);this.timer=undefined;}
    if(this.inFlight)await this.inFlight;
    if(this.ownsStore&&this.store.db.isOpen)this.store.close();
  }
}
