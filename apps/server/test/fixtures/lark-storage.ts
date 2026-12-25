import assert from 'node:assert/strict';
import type {EvidenceStore} from '../../src/evidence-store.js';
import type {FileStore} from '../../src/files.js';

export async function storedManifest(files:FileStore,id:string){
  return JSON.parse((await files.version(id)).manifest);
}

export async function storedOriginal(store:EvidenceStore,files:FileStore,id:string){
  const version=await files.version(id);
  assert.ok(version.object_hash);
  return store.assets.read(version.object_hash);
}

/** Emulate a crash after immutable activity intake but before its signal checkpoint. */
export async function interruptLarkCheckpoint(store:EvidenceStore,reference:string,activity:{time:{start?:string;end?:string};observedAt:string}){
  assert.ok(activity.time.start&&activity.time.end);
  const key=await store.db.get<{namespace:string}>("SELECT namespace FROM plugin_kv WHERE plugin_id='lark-doc-sync' AND key='confirmed'");
  assert.ok(key);
  const deleted=await store.db.run("DELETE FROM plugin_kv WHERE plugin_id='lark-doc-sync' AND key LIKE 'signal:%'");
  assert.ok(deleted.changes>0);
  await store.db.run(`INSERT INTO plugin_kv(plugin_id,namespace,key,value_json)
    VALUES('lark-doc-sync',$1,$2,$3)
    ON CONFLICT(plugin_id,namespace,key) DO UPDATE SET value_json=excluded.value_json`,
    [key.namespace,'pending:'+reference.split('/').at(-1),JSON.stringify({reference,activities:[{
      action:'opened',start:activity.time.start,end:activity.time.end,observedAt:activity.observedAt,
    }]})]);
  return async()=>Boolean(await store.db.get("SELECT 1 FROM plugin_kv WHERE plugin_id='lark-doc-sync' AND key LIKE 'signal:%'"));
}

export async function materialMemoryRequests(store:EvidenceStore,id:string){
  const rows=await store.db.all<{binding:string;required:string;authorized:number;input:string}>(`SELECT
    metadata_json->>'binding_json' AS binding,metadata_json->>'required_json' AS required,
    (metadata_json->>'auto_authorized')::int AS authorized,content_text AS input
    FROM pipeline_work_queue WHERE kind='material_memory_request' AND item_id=$1`,[id]);
  return rows.map(row=>({recipeId:JSON.parse(row.binding).recipe.id,required:JSON.parse(row.required),authorized:row.authorized,input:row.input}));
}
