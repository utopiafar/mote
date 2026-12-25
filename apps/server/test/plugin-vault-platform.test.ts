import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PluginHost} from '../src/runtime-scope.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {createVaultPlatformAssembly} from '../src/plugins/vault-platform.js';

test('trusted bootstrap assembly owns newly created storage and borrows injected storage without publishing it',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-vault-legacy-')),borrowedDirectory=mkdtempSync(join(tmpdir(),'mote-vault-borrowed-'));
  const owned=createVaultPlatformAssembly({dataDir:directory}),borrowedStore=await openTestStore(borrowedDirectory),borrowed=createVaultPlatformAssembly({dataDir:borrowedDirectory},{store:borrowedStore});
  t.after(async()=>{await owned.close();await borrowed.close();await borrowedStore.close();rmSync(directory,{recursive:true,force:true});rmSync(borrowedDirectory,{recursive:true,force:true});});
  await owned.prepare();const own=owned.store;assert.equal((await own.db.get('SELECT 1 AS ok'))?.ok,1);await owned.close();await assert.rejects(own.db.get('SELECT 1'),/closed|end/i);assert.throws(()=>owned.store,/unavailable/);
  await borrowed.prepare();assert.equal(borrowed.store,borrowedStore);
  await borrowed.close();assert.equal((await borrowedStore.db.get('SELECT 1 AS ok'))?.ok,1);assert.equal((await borrowedStore.stats()).captures,0);
  assert.throws(()=>borrowed.store,/unavailable/);
});

test('storage accounting keeps a stopped domain plugin\'s retained rows and plugin attribution on the same profile',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-vault-meters-')),host=new PluginHost({kind:'central',id:'generated-host'}),vault=createVaultPlatformAssembly({dataDir:directory});
  t.after(async()=>{await host.close();await vault.close();rmSync(directory,{recursive:true,force:true});});
  await vault.prepare();const store=vault.store;
  let activation=0;
  const enable=async()=>{
    let active=true;
    const write=async (id:string,body:string)=>{
      if(!active)throw Object.assign(Error('Domain plugin is quiescing'),{statusCode:503});
      await store.db.run('INSERT INTO generated_domain_outputs(id,body) VALUES($1,$2)', [id,body]);
    };
    const handle=await host.install({
      identity:{host:host.identity,packageId:'mote.generated-domain',installationId:'build:generated-domain@1.0.0',instanceId:'generated-domain',activationId:'generated-activation-'+(++activation)},
      contributions:[{id:'generated-domain',apiVersion:'1'}],
      factory:()=>({
        async prepare(){
          await store.db.exec('CREATE TABLE IF NOT EXISTS generated_domain_outputs(id TEXT PRIMARY KEY,body TEXT NOT NULL)');
          store.registerStorage('generated-domain',{generated_domain_outputs:'row'});
        },
        start(){active=true;},
        quiesce(){active=false;},
        stop(){active=false;},
        dispose(){active=false;},
      }),
    });
    return {write,quiesce:()=>handle.quiesce('disabled'),handle};
  };
  const retained=async ()=>(await store.storageBreakdown()).plugins.find(group=>group.plugin==='generated-domain');
  let current=await enable();
  await current.write('generated-retained','Generated retained projection body');
  const output=(await retained())?.tables.find(table=>table.name==='generated_domain_outputs');
  assert.ok(output&&output.bytes>0,'the plugin\'s real write is metered under its plugin identity');
  await current.quiesce();
  await assert.rejects(async ()=>await current.write('generated-refused','Generated refused body'),{statusCode:503});
  await current.handle.close('disabled');
  assert.deepEqual((await retained())?.tables.find(table=>table.name==='generated_domain_outputs'),output,'stopping the plugin does not hide or reattribute retained rows');
  current=await enable();
  await current.write('generated-reenabled','Generated re-enabled projection body');
  assert.ok((await retained())!.tables.find(table=>table.name==='generated_domain_outputs')!.bytes>output.bytes,'re-enable resumes writes without a second registration');
  await current.handle.close('disabled');
  const expected=await store.storageBreakdown();
  assert.ok(expected.plugins.some(group=>group.plugin==='generated-domain'&&group.bytes>0));
  await vault.close();
  const reopened=await Store.open(directory,{databaseUrl:''});
  try{
    assert.equal(await reopened.db.get("SELECT 1 FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname='storage_ledger_meters'"),undefined,'storage meter registry is in-memory after #1341');
    reopened.registerStorage('generated-domain',{generated_domain_outputs:'row'});
    const resumed=await reopened.storageBreakdown();
    assert.deepEqual(resumed,expected,'re-registering the meter after restart preserves exact per-plugin accounting without starting the plugin');
    assert.ok(resumed.plugins.find(group=>group.plugin==='generated-domain')!.tables.some(table=>table.name==='generated_domain_outputs'&&table.bytes>0));
  }finally{await reopened.close();}
});

import {testDatabaseUrl} from './helpers/pg-test-harness.js';
import {cpSync,mkdirSync} from 'node:fs';

test('a borrowed store rejects a different configured directory or database',async t=>{
 const root=mkdtempSync(join(tmpdir(),'borrowed-')),a=join(root,'a'),b=join(root,'b');
 mkdirSync(a);mkdirSync(b);
 const store=await openTestStore(a);
 t.after(async()=>{await store.close();rmSync(root,{recursive:true,force:true});});
 for(const config of [{dataDir:b},{dataDir:a,databaseUrl:await testDatabaseUrl(b)}]){
   const vault=createVaultPlatformAssembly(config,{store});
   try{await assert.rejects(vault.prepare(),{code:'MOTE_PG_VAULT_MISMATCH'});}finally{await vault.close();}
   assert.ok(await store.db.get('SELECT 1'));
 }
});

test('a copied file identity cannot run two Central instances against one external database',async t=>{
 const root=mkdtempSync(join(tmpdir(),'exclusive-')),a=join(root,'a'),b=join(root,'b');
 mkdirSync(a);const databaseUrl=await testDatabaseUrl(a);
 const first=createVaultPlatformAssembly({dataDir:a,databaseUrl}),second=createVaultPlatformAssembly({dataDir:b,databaseUrl});
 t.after(async()=>{await first.close();await second.close();rmSync(root,{recursive:true,force:true});});
 await first.prepare();cpSync(join(a,'files'),join(b,'files'),{recursive:true});
 await assert.rejects(second.prepare(),{code:'MOTE_DATA_IN_USE'});
 await first.close();
 const restarted=createVaultPlatformAssembly({dataDir:a,databaseUrl});
 try{await restarted.prepare();}finally{await restarted.close();}
});
