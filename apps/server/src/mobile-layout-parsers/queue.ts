import type {PgDatabase} from '../pg-database.js';
import type {CaptureInput} from '@mote/shared';
import {hydrateRawUiTree} from '../cold-payloads.js';
import {bumpProjectionRevision} from '../projection-revisions.js';
import {captureLayoutInput,defaultAppLayoutParserRegistry} from './registry.js';
import {publishMobileLayoutOutputs} from './outputs.js';

const prefix='mobile-layout:';
export class MobileLayoutQueue {
  private paused=0;
  private closed=false;
  private running?:Promise<void>;
  private timer?:NodeJS.Timeout;
  constructor(private db:PgDatabase){this.schedule();}
  async enqueue(input:CaptureInput,fingerprint:string){
    if(!captureLayoutInput(input))return;
    await this.db.run('INSERT INTO runtime_state(key,value) VALUES($1,$2)',[prefix+input.id,fingerprint]);
    this.db.afterCommit(()=>this.schedule());
  }
  async updatePendingFingerprint(id:string,previous:string,next:string){
    await this.db.run('UPDATE runtime_state SET value=$1 WHERE key=$2 AND value=$3',[next,prefix+id,previous]);
  }
  pause(){
    this.paused++;
    return ()=>{if(--this.paused===0)this.schedule();};
  }
  private schedule(delay=0){
    if(this.paused||this.closed||this.timer)return;
    this.timer=setTimeout(()=>{
      this.timer=undefined;
      this.flushAsync().catch(()=>this.schedule(5000));
    },delay).unref();
  }
  private async drain(){
    const failed:string[]=[];
    let failure:unknown;
    while(!this.closed&&!this.paused){
      const processed=await this.db.transaction(async tx=>{
        const job=await tx.get<{key:string;value:string}>("SELECT key,value FROM runtime_state WHERE key LIKE 'mobile-layout:%' AND key<>ALL($1::text[]) ORDER BY key LIMIT 1 FOR UPDATE SKIP LOCKED",[failed]);
        if(!job)return false;
        const id=job.key.slice(prefix.length);
        const row=await tx.get<{payload_json:CaptureInput}>(`SELECT payload_json FROM items WHERE id=$1
          AND deleted_at IS NULL AND NOT privacy_excluded AND fingerprint=$2 AND NOT EXISTS(
            SELECT 1 FROM item_outputs o WHERE o.item_id=items.id AND o.kind IN ('ocr_layout','structured_fact') AND o.current) FOR UPDATE`,[id,job.value]);
        if(row){
          const record=await hydrateRawUiTree(tx,row.payload_json);
          const input=captureLayoutInput(record);
          if(input){
            let result;
            try{result=defaultAppLayoutParserRegistry.parse(input);}
            catch(error){
              // Keep this intent for retry and let independent siblings drain.
              failed.push(job.key);failure??=error;return true;
            }
            await publishMobileLayoutOutputs(this.db,id,input,result,new Date().toISOString(),['screen','ui_page'].includes(record.source));
            if(result.matched&&result.fact)await bumpProjectionRevision(this.db,'ideas-content','library');
          }
        }
        await tx.run('DELETE FROM runtime_state WHERE key=$1 AND value=$2',[job.key,job.value]);
        return true;
      });
      if(!processed)break;
    }
    if(failed.length)throw failure;
  }
  flushAsync(){return this.running??=this.drain().finally(()=>{this.running=undefined;});}
  async close(){this.closed=true;clearTimeout(this.timer);await this.running;}
}
