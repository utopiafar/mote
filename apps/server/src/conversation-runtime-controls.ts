import {AsyncLocalStorage} from 'node:async_hooks';
import {randomUUID} from 'node:crypto';
import type {HostRunControl,HostSteeringTarget} from '@mote/agent';

export interface ConversationRuntimeControl {
  readonly registrationId:string;
  readonly supported:boolean;
  current():Promise<HostSteeringTarget|undefined>;
  steer(target:HostSteeringTarget,text:string,acknowledge:(receipt:HostSteeringTarget)=>void|Promise<void>):Promise<HostSteeringTarget>;
}

/** Local query-owner state only. Each closure retains its original immutable
 * model authorization context; a later caller cannot lend it a newer grant. */
export class ConversationRuntimeControls {
  private readonly entries=new Map<string,ConversationRuntimeControl>();
  register(operationId:string,control:HostRunControl,assertCurrent:()=>void|Promise<void>){
    const bound=AsyncLocalStorage.snapshot(),registrationId=randomUUID();
    const entry:ConversationRuntimeControl={registrationId,supported:control.supported,
      current:()=>bound(async()=>{await assertCurrent();return control.current();}),
      steer:(target,text,acknowledge)=>bound(async()=>{
        await assertCurrent();
        // Native delivery acknowledges synchronously. Do not claim success
        // until its receipt has been fenced and committed on the host.
        let accepted:HostSteeringTarget|undefined;
        const result=await control.steer(target,text,receipt=>{accepted=receipt;});
        if(!accepted)throw new Error('Native steering receipt missing');
        await assertCurrent();
        await acknowledge(accepted);
        await assertCurrent();
        return result;
      }),
    };
    this.entries.set(operationId,entry);return()=>{if(this.entries.get(operationId)===entry)this.entries.delete(operationId);};
  }
  get(operationId:string){return this.entries.get(operationId);}
}
