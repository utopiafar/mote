import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {EvidenceStore,sha256} from '../src/evidence-store.js';
import {SourceStore} from '../src/sources.js';
import {FileStore} from '../src/files.js';

async function setup(t:import('node:test').TestContext){
  const dir=mkdtempSync('/tmp/mote-pg-files-');
  const store=await EvidenceStore.open(dir,{databaseUrl:''});
  t.after(async()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
  const sources=new SourceStore(store);
  const files=new FileStore(store,sources);
  t.after(async()=>{await files.close();});
  await sources.register({id:'generated',name:'Generated',deviceId:'device',kind:'upload',platform:'import',retention:'archive',enabled:true});
  return {store,sources,files};
}
test('source revisions protect receipts, context version and authorization under concurrent replay',async t=>{
  const {store,sources}=await setup(t),peer=new SourceStore(store);
  const item={externalId:'ref',revision:'1',observedAt:'2026-09-16T00:00:00Z',kind:'message',layer:'original',text:'每日记录'};
  const results=await Promise.all([sources.upsert('generated',item),peer.upsert('generated',item)]);
  assert.equal(results.filter(r=>!r.duplicate).length,1);
  await assert.rejects(sources.upsert('generated',{...item,text:'different'}),{statusCode:409});
  const current=await sources.upsert('generated',{...item,revision:'2',text:'新的内容'});
  assert.equal((await sources.getItem('generated','ref'))?.captureId,current.id);
  assert.deepEqual(await store.search({query:'每日记录'}),[]);
  await sources.updateContext('generated',{expectedVersion:0,description:'Generated description'});
  await assert.rejects(sources.updateContext('generated',{expectedVersion:0,description:'Conflict'}),{statusCode:409});
  await sources.update('generated',{enabled:false});
  assert.equal((await store.evidence([current.id])).length,0);
  await assert.rejects(sources.upsert('generated',item),{statusCode:409});
});
