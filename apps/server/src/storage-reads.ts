import type {DatabaseSync} from 'node:sqlite';
import {storageStatistics} from '@mote/shared/storage-statistics';
import type {EvidenceStore} from './evidence-store.js';
import {readLanes} from './read-lanes.js';
import {registeredMeters} from './storage-ledger.js';

export async function storageSummary(store:EvidenceStore){
  const pool=readLanes(store.db);
  if(!pool)return store.stats({maxAgeMs:60_000});
  return (await pool.interactive.run({type:'storage.summary',dbPath:pool.dbPath,meters:registeredMeters(store.db)})).storage;
}

export async function storageBreakdown(store:EvidenceStore){
  const pool=readLanes(store.db);
  if(!pool)return store.storageBreakdown();
  return (await pool.interactive.run({type:'storage.breakdown',dbPath:pool.dbPath,meters:registeredMeters(store.db)})).breakdown;
}

export function measureFileStorage(db:DatabaseSync,directory:string,objects:string){
  const types=new Map<string,string>();
  for(const row of db.prepare(`SELECT content_text AS object_hash,MIN(json_extract(metadata_json,'$.manifest.item.mimeType')) AS mime
    FROM file_control_state WHERE kind='file_version' AND content_text!='' GROUP BY content_text`).iterate()){
    if(typeof row.mime==='string')types.set(String(row.object_hash),row.mime);
  }
  return storageStatistics([directory],path=>path.startsWith(objects+'/')?types.get(path.slice(objects.length+1).split('/')[0]!)??'original':undefined);
}
