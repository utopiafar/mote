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
  const owned=createVaultPlatformAssembly({dataDir:directory}),borrowedStore=new Store(borrowedDirectory),borrowed=createVaultPlatformAssembly({dataDir:borrowedDirectory},{store:borrowedStore});
  t.after(async()=>{await owned.close();await borrowed.close();borrowedStore.close();rmSync(directory,{recursive:true,force:true});rmSync(borrowedDirectory,{recursive:true,force:true});});
  await owned.prepare();const own=owned.store;assert.equal(own.db.isOpen,true);await owned.close();assert.equal(own.db.isOpen,false);assert.throws(()=>owned.store,/unavailable/);
  await borrowed.prepare();assert.equal(borrowed.store,borrowedStore);
  await borrowed.close();assert.equal(borrowedStore.db.isOpen,true);assert.equal(borrowedStore.stats().captures,0);
  assert.throws(()=>borrowed.store,/unavailable/);
});

test('storage accounting keeps a stopped domain plugin\'s retained rows and plugin attribution on the same profile',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-vault-meters-')),host=new PluginHost({kind:'central',id:'generated-host'}),vault=createVaultPlatformAssembly({dataDir:directory});
  t.after(async()=>{await host.close();await vault.close();rmSync(directory,{recursive:true,force:true});});
  await vault.prepare();const store=vault.store;
  let activation=0;
  const enable=async()=>{
    let active=true;
    const write=(id:string,body:string)=>{
      if(!active)throw Object.assign(Error('Domain plugin is quiescing'),{statusCode:503});
      store.db.prepare('INSERT INTO generated_domain_outputs(id,body) VALUES(?,?)').run(id,body);
    };
    const handle=await host.install({
      identity:{host:host.identity,packageId:'mote.generated-domain',installationId:'build:generated-domain@1.0.0',instanceId:'generated-domain',activationId:'generated-activation-'+(++activation)},
      contributions:[{id:'generated-domain',apiVersion:'1'}],
      factory:()=>({
        prepare(){
          store.db.exec('CREATE TABLE IF NOT EXISTS generated_domain_outputs(id TEXT PRIMARY KEY,body TEXT NOT NULL)');
          store.registerStorage('generated-domain',{generated_domain_outputs:'length(CAST(id AS BLOB))+length(CAST(body AS BLOB))+64'});
        },
        start(){active=true;},
        quiesce(){active=false;},
        stop(){active=false;},
        dispose(){active=false;},
      }),
    });
    return {write,quiesce:()=>handle.quiesce('disabled'),handle};
  };
  const retained=()=>store.storageBreakdown().plugins.find(group=>group.plugin==='generated-domain');
  let current=await enable();
  current.write('generated-retained','Generated retained projection body');
  const output=retained()?.tables.find(table=>table.name==='generated_domain_outputs');
  assert.ok(output&&output.bytes>0,'the plugin\'s real write is metered under its plugin identity');
  await current.quiesce();
  assert.throws(()=>current.write('generated-refused','Generated refused body'),{statusCode:503});
  await current.handle.close('disabled');
  assert.deepEqual(retained()?.tables.find(table=>table.name==='generated_domain_outputs'),output,'stopping the plugin does not hide or reattribute retained rows');
  current=await enable();
  current.write('generated-reenabled','Generated re-enabled projection body');
  assert.ok(retained()!.tables.find(table=>table.name==='generated_domain_outputs')!.bytes>output.bytes,'re-enable resumes writes without a second registration');
  await current.handle.close('disabled');
  const expected=store.storageBreakdown();
  assert.ok(expected.plugins.some(group=>group.plugin==='generated-domain'&&group.bytes>0));
  await vault.close();
  const reopened=new Store(directory);
  try{
    assert.equal(reopened.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='storage_ledger_meters'").get(),undefined,'storage meter registry is in-memory after #1341');
    reopened.registerStorage('generated-domain',{generated_domain_outputs:'length(CAST(id AS BLOB))+length(CAST(body AS BLOB))+64'});
    const resumed=reopened.storageBreakdown();
    assert.deepEqual(resumed,expected,'re-registering the meter after restart preserves exact per-plugin accounting without starting the plugin');
    assert.ok(resumed.plugins.find(group=>group.plugin==='generated-domain')!.tables.some(table=>table.name==='generated_domain_outputs'&&table.bytes>0));
  }finally{reopened.close();}
});
