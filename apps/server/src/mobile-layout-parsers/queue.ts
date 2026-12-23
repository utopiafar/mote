import type {DatabaseSync} from 'node:sqlite';
import type {CaptureInput} from '@mote/shared';
import {hydrateRawUiTree} from '../cold-payloads.js';
import {scheduleNextTick,yieldTurn} from '../event-loop-yield.js';
import {IDEAS_CONTENT_REVISION,LIBRARY_REVISION,bumpProjectionRevision} from '../projection-revisions.js';
import {captureLayoutInput,defaultAppLayoutParserRegistry} from './registry.js';
import {publishMobileLayoutOutputs} from './outputs.js';

const prefix='mobile-layout:';
type LayoutJob={key:string;value:string};
const eligible=`deleted_at IS NULL AND privacy_excluded=0 AND fingerprint=?
  AND NOT EXISTS(SELECT 1 FROM item_outputs o WHERE o.item_id=items.id
    AND o.kind IN ('ocr_layout','structured_fact') AND o.current=1)`;

/** An indexed runtime marker contains only the capture identity and revision.
 * The original remains the only copy of the tree. Publication and removing
 * the marker are atomic, including when another vault reader wins the race. */
export class MobileLayoutQueue {
  private cancel?:()=>void;
  private paused=0;
  private pending=false;
  private failedKey='';
  constructor(private db:DatabaseSync){
    if(this.next())this.schedule();
  }

  enqueue(input:CaptureInput,fingerprint:string){
    if(!captureLayoutInput(input))return;
    this.db.prepare('INSERT INTO runtime_state(key,value) VALUES(?,?)').run(prefix+input.id,fingerprint);
    this.schedule();
  }

  /** Client OCR and state extensions can commit before the queued tree is
   * parsed. Advance only an outstanding job for that exact original. */
  updatePendingFingerprint(id:string,previous:string,next:string){
    this.db.prepare('UPDATE runtime_state SET value=? WHERE key=? AND value=?').run(next,prefix+id,previous);
  }

  /** Keep earlier chunks from draining during cooperative ingest yields. */
  pause(){
    this.paused++;
    return ()=>{
      if(--this.paused===0&&this.pending)this.schedule();
    };
  }

  private next(after=''){
    return this.db.prepare("SELECT key,value FROM runtime_state WHERE key GLOB 'mobile-layout:*' AND key>? ORDER BY key LIMIT 1").get(after) as LayoutJob|undefined;
  }

  private runOne(job:LayoutJob){
    const id=job.key.slice(prefix.length);
    const row=this.db.prepare(`SELECT payload_json FROM items WHERE id=? AND ${eligible}`).get(id,job.value);
    const record=row?hydrateRawUiTree(this.db,JSON.parse(String(row.payload_json))):undefined;
    const input=record&&captureLayoutInput(record);
    const result=input&&defaultAppLayoutParserRegistry.parse(input);
    this.db.exec('BEGIN IMMEDIATE');
    try{
      const claimed=this.db.prepare('DELETE FROM runtime_state WHERE key=? AND value=?').run(job.key,job.value).changes;
      if(claimed&&record&&input&&result&&this.db.prepare(`SELECT 1 FROM items WHERE id=? AND ${eligible}`).get(id,job.value)){
        publishMobileLayoutOutputs(this.db,id,input,result,new Date().toISOString(),['screen','ui_page'].includes(record.source));
        if(result.matched&&result.fact)bumpProjectionRevision(this.db,IDEAS_CONTENT_REVISION,LIBRARY_REVISION);
      }
      this.db.exec('COMMIT');
    }catch(error){
      if(this.db.isTransaction)this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private schedule(){
    this.pending=true;
    if(this.cancel||this.paused||!this.db.isOpen)return;
    this.cancel=scheduleNextTick(()=>{
      this.cancel=undefined;
      if(this.paused||!this.db.isOpen)return;
      this.pending=false;
      let job:LayoutJob|undefined;
      try{
        job=this.next(this.failedKey);
        if(job){this.runOne(job);this.schedule();return;}
        if(!this.failedKey)return;
      }catch{
        // One failing parser must not prevent other captures from draining.
        // Preserve the marker and avoid logging captured content.
        if(job){this.failedKey=job.key;this.schedule();return;}
      }
      const retry=setTimeout(()=>{this.cancel=undefined;this.failedKey='';this.schedule();},5000);
      retry.unref();
      this.cancel=()=>clearTimeout(retry);
    });
  }

  close(){this.cancel?.();this.cancel=undefined;this.pending=false;this.failedKey='';}
  flush(){
    this.close();
    try{for(let job=this.next();job;job=this.next())this.runOne(job);}
    catch(error){this.schedule();throw error;}
  }
  async flushAsync(){
    this.close();
    try{
      while(this.db.isOpen){
        const job=this.next();
        if(!job)return;
        this.runOne(job);
        await yieldTurn();
      }
    }catch(error){this.schedule();throw error;}
  }
}
