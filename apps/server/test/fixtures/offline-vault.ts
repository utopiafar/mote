import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {EvidenceStore} from '../../src/evidence-store.js';
import {ManagedPostgresRuntime} from '../../src/pg-runtime.js';
import {testDatabaseUrl,openTestStore} from '../helpers/pg-test-harness.js';

// The CLI must emit one native database archive alongside the file tree.
// Identify it by PostgreSQL's custom format instead of assuming its filename.
export function databaseDump(directory:string){
 const files=readdirSync(directory,{withFileTypes:true}).filter(f=>f.isFile()&&f.name!=='backup-manifest.json');
 assert.equal(files.length,1);
 assert.equal(readFileSync(join(directory,files[0].name)).subarray(0,5).toString(),'PGDMP');
 return files[0].name;
}

/** Generate unsupported inputs in isolation. No production code opens a
 * legacy store or changes an existing epoch. */
export function seedLegacyVault(directory:string,epoch?:string){
  const db=new DatabaseSync(join(directory,'mote.sqlite'));
  try{
    db.exec('CREATE TABLE captures(id TEXT PRIMARY KEY,json TEXT)');
    db.prepare('INSERT INTO captures VALUES(?,?)').run('generated-retained','generated original');
    if(epoch!==undefined){
      db.exec('CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT)');
      db.prepare('INSERT INTO settings VALUES(?,?)').run('backend_epoch',epoch);
    }
  }finally{db.close();}
}

export async function dumpOldEpoch(directory:string,output:string){
  const old=await openTestStore(directory);
  try{assert.equal((await old.db.run("UPDATE runtime_state SET value='2' WHERE key='backend_epoch'")).changes,1);}
  finally{await old.close();}
  const pg=new ManagedPostgresRuntime({dataDir:directory,databaseUrl:await testDatabaseUrl(directory)});
  await pg.dumpDatabase(output);
}

export async function setAssetFormat(directory:string,hash:string,format:string){
  const store=await EvidenceStore.open(directory,{databaseUrl:'',maintenance:true});
  try{assert.equal((await store.db.run('UPDATE assets SET format=$1 WHERE hash=$2',[format,hash])).changes,1);}
  finally{await store.close();}
}

export async function interruptFileProcessing(store:EvidenceStore,id:string,deadline:number){
  const result=await store.db.run(`UPDATE pipeline_work_queue SET revision='running',content_text='running',
    metadata_json=metadata_json||$2::jsonb WHERE kind='file_job' AND item_id=$1`,[id,{attempts:2,available_at:deadline}]);
  assert.equal(result.changes,1);
}

export async function fileRetryDeadline(store:EvidenceStore,id:string){
  const job=await store.db.get<{deadline:number}>(`SELECT (metadata_json->>'available_at')::bigint AS deadline
    FROM pipeline_work_queue WHERE kind='file_job' AND item_id=$1`,[id]);
  assert.ok(job);
  return job.deadline;
}
