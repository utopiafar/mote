import {openTestStore} from './helpers/pg-test-harness.js';
import {testPluginStorage} from './fixtures/plugin-storage.js';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Context} from '@deepseek-ai/cordis';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {GitHubPluginReleases} from '../src/plugin-release.js';
import {PluginCenter,type MotePluginRegistration} from '../src/plugin-center.js';

const command=(expectedRevision:number)=>({operationId:randomUUID(),expectedRevision});
function directory(t:TestContext){const path=mkdtempSync(join(tmpdir(),'mote-s05-'));t.after(()=>rmSync(path,{recursive:true,force:true}));return path;}

async function platform(path:string,plugins:MotePluginRegistration[]=[]){
  const store=await openTestStore(path),executor=new ExecutionEngine(store);
  const control=testPluginStorage(store).controlForScope({assertCurrent(){}} as never);
  const center=new PluginCenter(store,executor,new GitHubPluginReleases(join(path,'packages')),control);
  const root=new Context();
  center.agentContext=root;
  for(const plugin of plugins)await center.registerPlugin(plugin);
  return {store,executor,root,plugins:center,async close(){await center.close();await root.fiber.dispose();await executor.close();await store.close();}};
}

test('a rejected plugin activation fails closed with idempotent replay without affecting a running sibling',async t=>{
  let attempts=0,siblingDisposed=0;
  const sibling:MotePluginRegistration={
    id:'sibling',packageId:'fixture.sibling',name:'Sibling',version:'1.0.0',defaultEnabled:false,seedBuild:false,
    cordisPlugin:{name:'fixture.sibling',apply(ctx){ctx.effect(()=>()=>{siblingDisposed++;});}},
  };
  const broken:MotePluginRegistration={
    id:'broken',packageId:'fixture.broken',name:'Broken',version:'1.0.0',defaultEnabled:false,seedBuild:false,
    cordisPlugin:{name:'fixture.broken',apply(){attempts++;throw Error('generated candidate rejection');}},
  };
  const f=await platform(directory(t),[sibling,broken]);t.after(()=>f.close());
  const ok=await f.plugins.selectBuild('sibling',{...command(await f.plugins.revision()),selection:{packageId:'fixture.sibling',version:'1.0.0',configurationRevision:0}});
  assert.equal(ok.observed,'active');
  const input={...command(await f.plugins.revision()),selection:{packageId:'fixture.broken',version:'1.0.0',configurationRevision:0}};
  const result=await f.plugins.selectBuild('broken',input);
  assert.equal(attempts,1);assert.equal(result.observed,'blocked');assert.deepEqual(result.blockers,['plugin_activation_failed']);
  const replay=await f.plugins.selectBuild('broken',input);
  assert.deepEqual(replay,result);assert.equal(attempts,1,'a replayed operation never retries the rejected candidate');
  assert.equal((await f.plugins.buildView('sibling')).observed,'active');assert.equal(siblingDisposed,0);
});

test('a disable with retained references stays draining until references clear, then disposes cleanly',async t=>{
  let disposed=0;
  const reg:MotePluginRegistration={
    id:'one',packageId:'fixture.one',name:'One',version:'1.0.0',defaultEnabled:false,seedBuild:false,retirable:true,
    cordisPlugin:{name:'fixture.one',apply(ctx){ctx.effect(()=>()=>{disposed++;});}},
  };
  const f=await platform(directory(t),[reg]);t.after(()=>f.close());
  const active=await f.plugins.selectBuild('one',{...command(await f.plugins.revision()),selection:{packageId:'fixture.one',version:'1.0.0',configurationRevision:0}});
  assert.equal(active.observed,'active');
  f.plugins.references=id=>id==='one'?['in-flight-op']:[];
  const draining=await f.plugins.selectBuild('one',{...command(active.revision),selection:null});
  assert.equal(draining.observed,'draining');assert.equal(disposed,0);
  await assert.rejects(f.plugins.retireBuild('one',command(draining.revision)),{statusCode:409});
  f.plugins.references=()=>[];
  const stopped=await f.plugins.selectBuild('one',{...command(draining.revision),selection:null});
  assert.equal(stopped.observed,'stopped');assert.equal(disposed,1);
  const retired=await f.plugins.retireBuild('one',command(stopped.revision));
  assert.equal(retired.retired,true);
});

test('a restart-required plugin defers activation until the next startBuilds() and cannot be hot-unloaded',async t=>{
  const dir=directory(t);let starts=0;
  const make=():MotePluginRegistration=>({
    id:'foundation',packageId:'fixture.foundation',name:'Foundation',version:'1.0.0',defaultEnabled:false,seedBuild:false,restartRequired:true,
    cordisPlugin:{name:'fixture.foundation',apply(){starts++;}},
  });
  let f=await platform(dir,[make()]);
  const sel={packageId:'fixture.foundation',version:'1.0.0',configurationRevision:0};
  const pending=await f.plugins.selectBuild('foundation',{...command(await f.plugins.revision()),selection:sel});
  assert.equal(pending.observed,'restart_required');assert.equal(pending.restartRequired,true);assert.equal(starts,0);
  await f.close();
  f=await platform(dir,[make()]);t.after(()=>f.close());
  await f.plugins.startBuilds();
  assert.equal((await f.plugins.buildView('foundation')).observed,'active');assert.equal(starts,1);
  const deferred=await f.plugins.selectBuild('foundation',{...command((await f.plugins.buildView('foundation')).revision),selection:null});
  assert.equal(deferred.restartRequired,true);assert.ok(deferred.active);
});
