/** Offline integrity probe for the opt-in local-copy benchmark only. Observe
 * the original rows before opening the application or installing a schema. */
import {createHash} from 'node:crypto';
import {ManagedPostgresRuntime} from '../../apps/server/src/pg-runtime.js';
import {PgDatabase} from '../../apps/server/src/pg-database.js';

export async function originalDigest(db:PgDatabase){
  const hash=createHash('sha256');let count=0,cursor:string|null=null;
  for(;;){
    const rows:{id:string;original:string}[]=await db.all(`SELECT id,
      jsonb_build_array(original_fingerprint,payload_json,
        (SELECT jsonb_agg(jsonb_build_array(kind,encoding,payload) ORDER BY kind)
         FROM item_cold_payloads WHERE item_id=i.id))::text original
      FROM items i WHERE $1::text IS NULL OR id>$1 ORDER BY id LIMIT 100`,[cursor]);
    if(!rows.length)return {count,sha256:hash.digest('hex')};
    for(const row of rows){hash.update(JSON.stringify([row.id,row.original]));cursor=row.id;count++;}
  }
}

export async function offlineDigest(directory:string){
  const runtime=await new ManagedPostgresRuntime({dataDir:directory,databaseUrl:''}).openForBackup();
  const db=new PgDatabase(runtime.poolConfig);
  try{return await originalDigest(db);}
  finally{try{await db.close();}finally{await runtime.stop();}}
}
