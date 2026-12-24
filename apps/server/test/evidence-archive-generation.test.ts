import {observationKey} from '../src/evidence-archive.js';
import {dirtyObservationGroups} from '../src/pg-evidence.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EvidenceStore as Store} from '../src/evidence-store.js';

test('a changed group cannot publish an exact segment from its earlier member snapshot',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-archive-generation-')),store=await openTestStore(directory),id=randomUUID();
  t.after(async ()=>{await store.close();rmSync(directory,{recursive:true,force:true});});
  await store.ingest({id,deviceId:'generated-device',deviceName:'Generated device',platform:'macos',
    capturedAt:'2026-09-24T01:00:00.000Z',durationMs:5000,appId:'generated.app',appName:'Generated app',
    windowTitle:'Generated old group',ocrText:'GENERATED_PRIVATE_ANCHOR',source:'screen',
    privacy:{excluded:false,redacted:false,mode:'none'}});
  const peer=await openTestStore(directory);
  // The worker fences membership with FOR SHARE. A concurrent correction
  // must either win before the dirty-generation lock or wait for publication.
  const read=store.db.all.bind(store.db);
  let changed=false,checkedLock=false;
  t.mock.method(store.db,'all',async(sql:string,args?:readonly unknown[])=>{
    const rows=await read(sql,args);
    if(!changed&&sql.includes("kind='ctx_dirty'")){
      changed=true;
      const [record]=await peer.evidence([id]);
      const next=observationKey({...record,windowTitle:'Generated corrected group'});
      await peer.db.transaction(async tx=>{
        await tx.run(`UPDATE items SET payload_json=jsonb_set(payload_json,'{windowTitle}',to_jsonb($1::text)),observation_key=$2
          WHERE id=$3`,['Generated corrected group',next,id]);
        await dirtyObservationGroups(tx,[observationKey(record),next]);
      });
    }
    return rows;
  });
  const previous=store.evidence.bind(store);
  t.mock.method(store,'evidence',async(ids:readonly string[])=>{
    const records=await previous(ids);
    if(ids.includes(id)){
      await assert.rejects(peer.db.get('SELECT id FROM items WHERE id=$1 FOR UPDATE NOWAIT',[id]),{code:'55P03'});
      checkedLock=true;
    }
    return records;
  });
  t.after(()=>peer.close());
  await store.archive.aggregate(1);
  assert.equal(changed,true);
  assert.equal((await store.archive.page({query:'GENERATED_PRIVATE_ANCHOR'})).items.length,0,'stale subset must not become searchable');
  assert.equal(Number((await store.db.get("SELECT COUNT(*) AS n FROM pipeline_work_queue WHERE kind='ctx_dirty'") as {n:number}).n),2,'both changed groups remain queued');
  await store.archive.aggregate(10);
  assert.equal(checkedLock,true);
  t.mock.restoreAll();
  const page=await store.archive.page({query:'GENERATED_PRIVATE_ANCHOR'});
  assert.equal(page.items.length,1);
  const current=page.items[0];assert.ok(current);
  assert.equal(current.members[0],id);
});
