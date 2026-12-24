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
