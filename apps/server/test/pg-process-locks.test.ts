import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {statSync} from 'node:fs';
import {test} from 'node:test';
import {PgDatabase} from '../src/pg-database.js';
import {createTestPgVaultDir} from './helpers/pg-test-harness.js';

// Replace the SQLite WAL descriptor probe with an independent process and
// NOWAIT on the same row. Ordinary readers must see the committed version.
test('opening and closing another pool preserves a cross-process row lock until rollback',async t=>{
  const {runtime,db,close}=await createTestPgVaultDir();t.after(close);
  const config=runtime.poolConfig;
  assert.equal(config.host,runtime.socketDir);
  assert.equal(statSync(runtime.pgdata).mode&0o077,0);
  const contend=()=>{
    const result=spawnSync(process.execPath,['--input-type=module','-e',`
      import {Client} from 'pg';
      const client=new Client(JSON.parse(process.argv[1]));
      await client.connect();
      try{
        await client.query("SELECT * FROM runtime_state WHERE key='fixture-lock' FOR UPDATE NOWAIT");
        process.stdout.write('acquired');
      }catch(error){
        if(error.code!=='55P03')throw error;
        process.stdout.write('locked');
      }finally{await client.end();}
    `,JSON.stringify(config)],{encoding:'utf8',timeout:5000,env:{}});
    assert.equal(result.status,0,result.error?.message??result.stderr);
    return result.stdout;
  };
  await db.run("INSERT INTO runtime_state(key,value) VALUES('fixture-lock','committed')");
  const rollback=new Error('generated rollback');
  const sql="SELECT value FROM runtime_state WHERE key='fixture-lock'";
  await assert.rejects(db.transaction(async tx=>{
    assert.equal((await tx.run("UPDATE runtime_state SET value='pending' WHERE key='fixture-lock'")).changes,1);
    const second=new PgDatabase(config);
    try{assert.deepEqual(await second.get(sql),{value:'committed'});}
    finally{await second.close();}
    assert.equal(contend(),'locked');
    assert.deepEqual(await tx.get(sql),{value:'pending'});
    throw rollback;
  }),error=>error===rollback);
  assert.equal(contend(),'acquired');
  assert.deepEqual(await db.get(sql),{value:'committed'});
});
