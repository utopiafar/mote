import type {PgDatabase} from './pg-database.js';
import {storageStatistics} from '@mote/shared/storage-statistics';
import type {EvidenceStore} from './evidence-store.js';

export function storageSummary(store:EvidenceStore){return store.stats({maxAgeMs:60_000});}
export function storageBreakdown(store:EvidenceStore){return store.storageBreakdown();}

export async function measureFileStorage(db:PgDatabase,directory:string,objects:string){
  const types=new Map<string,string>();
  for(const row of await db.all<{object_hash:string;mime:string}>(`SELECT asset_hash object_hash,min(mime) mime
    FROM files WHERE asset_hash IS NOT NULL GROUP BY asset_hash`)){
    if(typeof row.mime==='string')types.set(String(row.object_hash),row.mime);
  }
  return storageStatistics([directory],path=>path.startsWith(objects+'/')?types.get(path.slice(objects.length+1).split('/')[0]!)??'original':undefined);
}
