import {EvidenceStore as Store} from './evidence-store.js';

/** The vault owns the PostgreSQL pool. Shutdown waits for the active
 * sweep and its durable projection updates before releasing the pool. */
export class MaintenanceWorker {
  private timer?:ReturnType<typeof setTimeout>;
  private inFlight?:Promise<void>;
  private closed=false;
  private lastPhysical=0;
  private lastSweep?:number;
  private state={status:'starting',lastCompletedAt:null as string|null,durationMs:0,failures:0};

  constructor(private readonly store:Store){this.schedule(0);}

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
    if(this.closed)return;
    const started=performance.now();
    try{
      // The first successful sweep starts the same cadence as subsequent sweeps.
      if(this.lastSweep===undefined||Date.now()-this.lastSweep>300000){
        await this.store.sweep();
        this.lastSweep=Date.now();
      }
      if(this.closed)return;
      await this.store.archive.aggregate(4,Date.now()-15000);
      if(this.closed)return;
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
  }
}
