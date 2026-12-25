import type {ModelPrice,UsageReceipt} from '@mote/shared';
import type {EvidenceStore} from './evidence-store.js';
import type {PgTransaction} from './pg-database.js';

const priceId=(provider:string,model:string)=>JSON.stringify([provider,model]);

/** One owner recovers interrupted receipts and orders reads behind admitted
 * model callbacks. A derived view never reopens the store or repeats recovery. */
export class UsageStorage {
  readonly ready:Promise<void>;
  readonly #store:EvidenceStore;
  readonly #pending=new Set<Promise<unknown>>();
  readonly #revocations=new WeakSet<Error>();

  constructor(store:EvidenceStore,check:()=>void){
    this.#store=store;
    this.ready=this.write(check,async tx=>{
      // Interrupted cumulative samples are lower bounds. Never price them.
      await tx.run(`UPDATE model_usage SET json=(CASE WHEN json#>>'{tokens,measurement}'='thread_cumulative'
        THEN jsonb_set(json,'{tokens,complete}','false') ELSE json END)||'{"status":"failed","estimatedCost":null}'::jsonb
        WHERE json->>'status'='running'`);
    });
  }

  private async write<T>(check:()=>void,work:(tx:PgTransaction)=>Promise<T>){
    check();
    const result=await this.#store.db.transaction(async tx=>{
      check();
      tx.assertAtCommit(check);
      const value=await work(tx);
      check();
      return value;
    });
    check();return result;
  }

  track<T>(work:Promise<T>){
    this.#pending.add(work);
    const release=()=>this.#pending.delete(work);
    void work.then(release,release);
    return work;
  }

  // Only a meter's own scope check identifies a revocation. Database failures
  // must reach every reader waiting on that write, even if a view also closed.
  meterGuard(assertCurrent:()=>void){
    return ()=>{
      try{assertCurrent();}
      catch(error){if(error instanceof Error)this.#revocations.add(error);throw error;}
    };
  }

  async drain(){
    const pending=[...this.#pending];
    await this.ready;
    await Promise.all(pending.map(async write=>{
      try{await write;}
      catch(error){if(!(error instanceof Error&&this.#revocations.has(error)))throw error;}
    }));
  }

  async price(check:()=>void,provider:string,model:string){
    await this.ready;check();
    const row=await this.#store.db.get<{json:ModelPrice}>('SELECT json FROM model_prices WHERE id=$1',[priceId(provider,model)]);
    check();return row?.json;
  }

  async prices(check:()=>void){
    check();
    const rows=await this.#store.db.all<{json:ModelPrice}>('SELECT json FROM model_prices ORDER BY id');
    check();return rows.map(r=>r.json);
  }

  async setPrice(check:()=>void,price:ModelPrice){
    check();await this.ready;
    return this.write(check,async tx=>{
      await tx.run('INSERT INTO model_prices(id,json) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET json=excluded.json',[priceId(price.provider,price.model),price]);
      return price;
    });
  }

  save(check:()=>void,receipt:UsageReceipt){
    return this.write(check,async tx=>{
      await tx.run('INSERT INTO model_usage(id,created_at,json) VALUES($1,$2,$3) ON CONFLICT(id) DO UPDATE SET json=excluded.json',
        [receipt.id,receipt.createdAt,receipt]);
      return receipt;
    });
  }

  discard(check:()=>void,id:string){
    return this.write(check,async tx=>{
      await tx.run("DELETE FROM model_usage WHERE id=$1 AND json->>'status'='running'",[id]);
    });
  }

  async operation(check:()=>void,operationId:string){
    await this.drain();check();
    const rows=await this.#store.db.all<{json:UsageReceipt}>('SELECT json FROM model_usage WHERE operation_id=$1 ORDER BY created_at,id',[operationId]);
    check();return rows.map(row=>row.json);
  }

  async between(check:()=>void,from:Date,until:Date){
    await this.drain();check();
    const rows=await this.#store.db.all<{json:UsageReceipt}>('SELECT json FROM model_usage WHERE created_at>=$1 AND created_at<$2 ORDER BY created_at DESC,id DESC',[from,until]);
    check();return rows.map(row=>row.json);
  }
}
