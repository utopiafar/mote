import type {EvidenceStore as Store} from '../evidence-store.js';
import type {SourceStore} from '../sources.js';
import type {SourceConnection} from '@mote/shared';
import {visibleCaptureSql} from '../file-access.js';

export interface LarkDocumentGrant {
  current():void;
  validate(source:SourceConnection):void;
}

export type LarkSourceReadModel=ReturnType<typeof larkSourceReadModel>;
export type LarkDocumentState=ReturnType<typeof larkDocumentState>;

export function larkSourceReadModel({db}:Pick<Store,'db'>){
  return {
    async sourceExists(sourceId:string){
      return Boolean(await db.get("SELECT FROM sources WHERE id=$1 AND config_json->>'id' IS NOT NULL",[sourceId]));
    },
    async forgotten(sourceId:string,externalId:string){
      return Boolean(await db.get("SELECT FROM connector_sync_state WHERE id=$1 AND kind='file_forgotten'",[`ffg:${sourceId}:${externalId}`]));
    },
  };
}

/** Alias and signal keys belong to the account. Discovery belongs to one scope.
 * Encode the tuple without a NUL separator and use literal prefix comparisons. */
export function larkDocumentState(store:Pick<Store,'db'>,account:string,sourceId:string,scope:string,
    guard?:LarkDocumentGrant&{sources:Pick<SourceStore,'sourceForUpdate'>}){
  const {db}=store,read=larkSourceReadModel(store);
  // A provider response can outlive one or more pauses. Check its original
  // permission in the same write as the alias, pending item or cursor.
  const publish=async (write:()=>Promise<unknown>)=>{
    if(!guard){await write();return;}
    await db.transaction(async tx=>{
      guard.validate(await guard.sources.sourceForUpdate(sourceId));
      guard.current();
      tx.assertAtCommit(guard.current);
      await write();
    });
  };
  const accountPrefix=JSON.stringify(account)+':';
  const namespace=(key:string)=>accountPrefix+((key.startsWith('alias:')||key.startsWith('signal:'))?'identity':'scope:'+scope);
  return {
    async get<T>(key:string){
      const row=await db.get<{value_json:T}>("SELECT value_json FROM plugin_kv WHERE plugin_id='lark-doc-sync' AND namespace=$1 AND key=$2",[namespace(key),key]);
      return row?.value_json;
    },
    async set(key:string,value:unknown){
      await publish(()=>db.run(`INSERT INTO plugin_kv(plugin_id,namespace,key,value_json) VALUES('lark-doc-sync',$1,$2,$3)
        ON CONFLICT(plugin_id,namespace,key) DO UPDATE SET value_json=excluded.value_json,updated_at=now()`,[namespace(key),key,JSON.stringify(value)]));
    },
    async drop(key:string){
      await publish(()=>db.run("DELETE FROM plugin_kv WHERE plugin_id='lark-doc-sync' AND namespace=$1 AND key=$2",[namespace(key),key]));
    },
    rows<T>(prefix:string,limit=-1,errorOnly=false){
      return db.all<{key:string;value:T}>(`SELECT key,value_json AS value FROM plugin_kv
        WHERE plugin_id='lark-doc-sync' AND namespace=$1 AND starts_with(key,$2)
        AND (NOT $3 OR value_json->>'error' IS NOT NULL) ORDER BY key LIMIT $4`,[namespace(prefix),prefix,errorOnly,limit<0?null:limit]);
    },
    async count(prefix:string,errorOnly=false){
      return (await db.get<{n:number}>(`SELECT count(*) n FROM plugin_kv
        WHERE plugin_id='lark-doc-sync' AND namespace=$1 AND starts_with(key,$2)
        AND (NOT $3 OR value_json->>'error' IS NOT NULL)`,[namespace(prefix),prefix,errorOnly]))!.n;
    },
    forgotten:(externalId:string)=>read.forgotten(sourceId,externalId),
    async sweepForgotten(){
      if(!await db.get("SELECT 1 FROM connector_sync_state WHERE kind='file_forgotten' AND item_id=$1 LIMIT 1",[sourceId]))return;
      await db.run(`WITH removed AS (SELECT revision AS id FROM connector_sync_state WHERE kind='file_forgotten' AND item_id=$1),
        tokens AS (SELECT id FROM removed UNION SELECT substr(key,7) FROM plugin_kv a
          JOIN removed r ON a.value_json=to_jsonb(r.id)
          WHERE plugin_id='lark-doc-sync' AND namespace=$2 AND starts_with(key,'alias:'))
        DELETE FROM plugin_kv p USING tokens t WHERE p.plugin_id='lark-doc-sync'
          AND starts_with(p.namespace,$3) AND p.key IN ('pending:'||t.id,'found:'||t.id)`,[sourceId,namespace('alias:'),accountPrefix]);
    },
    currentKinds:()=>db.all<{kind:string;count:number}>(`SELECT i.capture_source AS kind,count(*) AS count
      FROM connector_sync_state h JOIN items i ON i.id=h.content_text AND i.fingerprint IS NOT NULL AND i.deleted_at IS NULL
      WHERE h.kind='source_head' AND h.item_id=$1 AND h.current AND NOT i.privacy_excluded AND ${visibleCaptureSql(db)}
      GROUP BY i.capture_source`,[sourceId]),
    sourceExists:()=>read.sourceExists(sourceId),
    async versionExists(externalId:string){
      return Boolean(await db.get("SELECT FROM connector_sync_state WHERE kind='source_version' AND item_id=$1 AND revision=$2",[sourceId,externalId]));
    },
  };
}
