import {mkdirSync,utimesSync,readdirSync,existsSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createTestPgVaultDir} from './helpers/pg-test-harness.js';
import {AssetStore} from '../src/assets.js';

test('concurrent content installation, pinned reads, rollback and collection across stores',async t=>{
  const {dir:directory,db,close}=await createTestPgVaultDir();
  t.after(close);
  const a=new AssetStore({directory,db}),b=new AssetStore({directory,db});
  const data=Buffer.from('生成测试');
  const [first,second]=await Promise.all([a.putSmall(data),b.putParts([data],data.length)]);
  assert.equal(first.hash,second.hash);
  await first.release();
  assert.equal(await b.sweep(),0);
  assert.deepEqual(await a.read(first.hash),data);
  const reader=b.bytesAsync(first.hash);
  assert.deepEqual((await reader.next()).value,data);
  const other=a.bytesAsync(first.hash);
  assert.deepEqual((await other.next()).value,data);
  await second.release();
  assert.equal((await db.get('SELECT count(*) n FROM asset_pins'))!.n,0,'streams do not mutate durable writer pins');
  assert.equal(await a.sweep(),0);
  await reader.return(undefined);
  assert.equal(await a.sweep(),0,'the second reader still holds the content');
  await other.return(undefined);
  await assert.rejects(db.transaction(async()=>{
    await b.sweep();
    throw Error('abort');
  }),/abort/);
  assert.deepEqual(await a.read(first.hash),data);
  assert.equal(await b.sweep(),1);
  await assert.rejects(a.read(first.hash),{statusCode:404});
});

test('maintenance retires abandoned staging only and skips retained digest transactions',async t=>{
  const {dir:directory,db,close}=await createTestPgVaultDir();
  t.after(close);
  const assets=new AssetStore({directory,db}),sweeper=new AssetStore({directory,db});
  const held=await Promise.all(Array.from({length:24},(_,i)=>assets.putSmall(Buffer.from('retained-'+i))));
  const tx=t.mock.method(db,'transaction');
  await sweeper.sweep();
  t.diagnostic('transactions for 24 retained digests: '+tx.mock.callCount());
  assert.equal(tx.mock.callCount(),1);
  for(const item of held)await item.release();
  const root=assets.directory,temporary=()=>join(root,'0'.repeat(64)+'.'+randomUUID()+'.tmp');
  const expired=temporary(),fresh=temporary(),other=join(root,'unrelated.tmp');
  for(const path of [expired,fresh,other]){mkdirSync(path);writeFileSync(join(path,'0.plain'),'incomplete');}
  for(const path of [expired,other])utimesSync(path,0,0);
  const pending=assets.putParts((async function*(){
    yield Buffer.from('one');
    const active=readdirSync(root).map(name=>join(root,name)).find(path=>path.endsWith('.tmp')&&![expired,fresh,other].includes(path));
    assert.ok(active);
    utimesSync(active,0,0);
    await sweeper.sweep();
    assert.equal(existsSync(expired),false);
    for(const path of [active,fresh,other])assert.ok(existsSync(path),path);
    yield Buffer.from('two');
  })(),6);
  const result=await pending;
  assert.deepEqual(await assets.read(result.hash),Buffer.from('onetwo'));
  await result.release();
});
