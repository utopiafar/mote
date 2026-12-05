import {ViewLifetime} from '@mote/shared/plugin-view-lifetime';
import type {StorageStatistics} from '@mote/shared/storage-statistics';
import type {Api} from '../../api';
import {resources,type Resource,type ResourceSnapshot} from '../../resource-cache';

export type MaintenanceReadName='statistics';

export interface MaintenanceSnapshot {
  readonly api:Api;
  readonly statistics:ResourceSnapshot<StorageStatistics>;
  readonly transferBusy:string;
  readonly transferKind:string;
  readonly transferMessage:string;
  readonly transferError:unknown;
}

export interface MaintenanceControllerOptions {
  readonly api:Api;
  readonly document?:Document;
}

const idle:ResourceSnapshot<never>={loading:false};
const paths:Record<MaintenanceReadName,string>={statistics:'/api/storage-statistics'};

interface Slot {name:MaintenanceReadName;resource:Resource<unknown>;unsubscribe:()=>void}

/** Owns the low-frequency maintenance reads and the durable export/import
 * handoff. Hiding the page detaches reads and polling; an already authorized
 * browser transfer keeps running, and resuming republishes its real state. */
export class MaintenanceController {
  readonly api:Api;
  readonly #document?:Document;
  readonly #lifetime=new ViewLifetime();
  readonly #listeners=new Set<()=>void>();
  readonly #interests=new Map<MaintenanceReadName,number>();
  readonly #slots=new Map<MaintenanceReadName,Slot>();
  #started=false;
  #foreground=true;
  #disposed=false;
  #snapshot:MaintenanceSnapshot;
  #transferBusy='';
  #transferKind='';
  #transferMessage='';
  #transferError:unknown;
  #refresh?:()=>void;
  #refreshPending=false;
  #views=0;

  constructor(options:MaintenanceControllerOptions){
    this.api=options.api;
    this.#document=options.document??(typeof document==='undefined'?undefined:document);
    this.#snapshot=this.#buildSnapshot();
  }

  getSnapshot=():MaintenanceSnapshot=>this.#snapshot;

  subscribe=(listener:()=>void):(()=>void)=>{this.#listeners.add(listener);return()=>{this.#listeners.delete(listener);};};

  setRefresh(refresh?:()=>void):void{this.#refresh=refresh;}

  /** A mounted surface keeps this controller's durable work publishable.
   * Navigation away releases the view without cancelling the fetch itself. */
  attach():()=>void{
    if(this.#disposed)return()=>{};
    this.#views+=1;
    return()=>{this.#views=Math.max(0,this.#views-1);};
  }

  start():void{
    if(this.#started||this.#disposed)return;
    this.#started=true;
    this.#foreground=!this.#hidden();
    this.#document?.addEventListener('visibilitychange',this.#visibility);
    if(this.#foreground){this.#lifetime.show();this.#bindInterests();}
    else this.#lifetime.suspend();
    this.#emit();
  }

  stop():void{
    if(!this.#started)return;
    this.#started=false;
    this.#document?.removeEventListener('visibilitychange',this.#visibility);
    this.#detachAll();
    this.#lifetime.suspend();
    this.#emit();
  }

  dispose():void{
    if(this.#disposed)return;
    this.stop();
    this.#disposed=true;
    this.#lifetime.dispose();
    this.#listeners.clear();
  }

  /** A mounted surface declares which reads it needs; leaving releases them. */
  watch(name:MaintenanceReadName):()=>void{
    this.#interests.set(name,(this.#interests.get(name)??0)+1);
    this.#bind(name);
    return()=>{
      const count=(this.#interests.get(name)??1)-1;
      if(count>0){this.#interests.set(name,count);return;}
      this.#interests.delete(name);
      this.#detach(name);
    };
  }

  refresh(name:MaintenanceReadName):void{
    this.#slots.get(name)?.resource.refresh();
  }

  /** Durable maintenance transfer: hide/resume never cancels it, and only the
   * same owner can publish its receipt. */
  async run(kind:string,work:(current:()=>boolean)=>Promise<string>):Promise<void>{
    if(!this.#started||this.#disposed||this.#transferBusy)return;
    const owner=this.api;
    this.#transferBusy=kind;this.#transferKind=kind;this.#transferMessage='';this.#transferError=undefined;
    this.#emit();
    try{
      const message=await work(()=>this.api===owner&&!this.#disposed&&this.#views>0);
      if(this.#disposed||this.api!==owner||this.#views<=0)return;
      this.#transferMessage=message;this.#transferKind=kind;
      if(this.#foreground)this.#refresh?.();else this.#refreshPending=true;
    }catch(error){if(!this.#disposed&&this.api===owner)this.#transferError=error;}
    finally{if(!this.#disposed&&this.api===owner){this.#transferBusy='';this.#emit();}}
  }

  #buildSnapshot():MaintenanceSnapshot{
    const statistics=this.#slots.get('statistics')?.resource.getSnapshot() as ResourceSnapshot<StorageStatistics>|undefined;
    return {
      api:this.api,
      statistics:statistics??idle,
      transferBusy:this.#transferBusy,transferKind:this.#transferKind,transferMessage:this.#transferMessage,transferError:this.#transferError,
    };
  }

  #emit():void{
    this.#snapshot=this.#buildSnapshot();
    for(const listener of this.#listeners)listener();
  }

  #bindInterests():void{for(const name of this.#interests.keys())this.#bind(name);}

  #bind(name:MaintenanceReadName):void{
    if(!this.#started||!this.#foreground||this.#disposed||this.#slots.has(name))return;
    if(!this.#interests.has(name))return;
    const resource=resources(this.api).get<unknown>(paths[name]);
    const slot:Slot={name,resource,unsubscribe:resource.subscribe(this.#changed)};
    this.#slots.set(name,slot);
    this.#emit();
  }

  #detach(name:MaintenanceReadName):void{
    const slot=this.#slots.get(name);
    if(!slot)return;
    slot.unsubscribe();this.#slots.delete(name);
    this.#emit();
  }

  #detachAll():void{for(const name of [...this.#slots.keys()])this.#detach(name);}

  #changed=():void=>{
    this.#emit();
  };

  /** A JSDOM document without a visual session reports hidden=true/prerender;
   * that is not a browser page hidden by its user. */
  #hidden():boolean{
    const document=this.#document;
    if(!document)return false;
    return (document.visibilityState as string)!=='prerender'&&document.hidden;
  }

  #visibility=():void=>{
    if(!this.#started||this.#disposed)return;
    if(this.#hidden())this.#suspend();
    else this.#resume();
  };

  #suspend():void{
    this.#foreground=false;
    this.#detachAll();
    if(this.#lifetime.state==='visible')this.#lifetime.suspend();
    this.#emit();
  }

  #resume():void{
    this.#foreground=true;this.#lifetime.show();
    this.#bindInterests();
    if(this.#refreshPending){this.#refreshPending=false;this.#refresh?.();}
    this.#emit();
  }
}

export function createMaintenanceController(options:MaintenanceControllerOptions):MaintenanceController{
  return new MaintenanceController(options);
}
