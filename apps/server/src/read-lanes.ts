import type {DatabaseSync} from 'node:sqlite';
import type {FastifyRequest} from 'fastify';
import {watchProjectionWrites} from './sqlite-database.js';
import {BackgroundWorkerRunner} from './background-worker-runner.js';
import {resolveDiskSqlitePath} from './background-worker-protocol.js';

/** Owned by the vault lifecycle. A blocked maintenance task cannot consume an
 * interactive slot or its queue budget. Disabling autonomous scheduling does
 * not disable request isolation. */
export class ReadLanes {
  readonly interactive=new BackgroundWorkerRunner({name:'mote-interactive-read',idleTimeoutMs:120_000,maxQueued:64});
  readonly background=new BackgroundWorkerRunner({name:'mote-background-worker',idleTimeoutMs:120_000,maxQueued:32});
  constructor(readonly dbPath:string,private readonly db:DatabaseSync){}
  async close(){
    await Promise.all([this.interactive.close(),this.background.close()]);
    if(lanes.get(this.db)===this)lanes.delete(this.db);
  }
}

const lanes=new WeakMap<DatabaseSync,ReadLanes>();
export function openReadLanes(db:DatabaseSync){
  watchProjectionWrites(db);
  const path=resolveDiskSqlitePath(db);
  if(!path)return;
  const pool=new ReadLanes(path,db);
  lanes.set(db,pool);
  return pool;
}

export function readLanes(db:DatabaseSync){return lanes.get(db);}

/** Compression yields to the event loop after route authorization. Check
 * the revision again before sending compressed owner content. */
export const responseReadFences=new WeakMap<FastifyRequest,()=>boolean>();
