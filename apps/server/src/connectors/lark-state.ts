import type {EvidenceStore as Store} from '../evidence-store.js';
import {installSchemaPlan,schemaObjectsExist,type SchemaInstallation} from '../schema-installation.js';
import {installUnifiedStorageSchema} from '../unified-storage.js';

export const larkStateSchemaInstallation={owner:'lark-document-sync',requires:[],install:db=>{installUnifiedStorageSchema(db);db.exec('DROP TABLE IF EXISTS lark_document_sync;');}} as const satisfies SchemaInstallation;


export interface LarkSourceReadModel {
  sourceExists(sourceId:string):boolean;
  forgotten(sourceId:string,externalId:string):boolean;
}
export interface LarkDocumentState {
  get<T>(key:string):T|undefined;
  set(key:string,value:unknown):void;
  drop(key:string):void;
  rows<T>(prefix:string,limit?:number,errorOnly?:boolean):Array<{key:string;value:T}>;
  count(prefix:string,errorOnly?:boolean):number;
  forgotten(externalId:string):boolean;
  sweepForgotten():void;
  currentKinds():Array<{kind:string;count:number}>;
  sourceExists():boolean;
  versionExists(externalId:string):boolean;
}
export function larkSourceReadModel(store:Pick<Store,'db'>):LarkSourceReadModel {
  const {db}=store;
  return {
    sourceExists:sourceId=>Boolean(db.prepare("SELECT 1 FROM sources WHERE id=? AND json_extract(config_json,'$.id') IS NOT NULL").get(sourceId)),
    forgotten:(sourceId,externalId)=>Boolean(db.prepare("SELECT 1 FROM connector_sync_state WHERE id=? AND kind='file_forgotten'").get(`ffg:${sourceId}:${externalId}`)),
  };
}
/** Per-account/scope transport state; source/file facts remain explicit read projections. */
export function larkDocumentState(store:Pick<Store,'db'>,account:string,sourceId:string,scope:string):LarkDocumentState {
  const {db}=store,read=larkSourceReadModel(store);
  if(!schemaObjectsExist(db,[{type:'table',name:'plugin_kv'},{type:'table',name:'connector_sync_state'}])||schemaObjectsExist(db,[{type:'table',name:'lark_document_sync'}])){
    installSchemaPlan(db,[larkStateSchemaInstallation]);
  }
  const ns=(s:string)=>`${account}\0${s}`;
  return {
    get:<T>(key:string):T|undefined=>{const s=(key.startsWith('alias:')||key.startsWith('signal:'))?'identity':scope;const row=db.prepare("SELECT value_json AS json FROM plugin_kv WHERE plugin_id='lark-doc-sync' AND namespace=? AND key=?").get(ns(s),key) as {json:string}|undefined;return row?JSON.parse(row.json) as T:undefined;},
    set:(key,value)=>{const s=(key.startsWith('alias:')||key.startsWith('signal:'))?'identity':scope,now=new Date().toISOString();db.prepare("INSERT INTO plugin_kv(plugin_id,namespace,key,value_json,updated_at) VALUES('lark-doc-sync',?,?,?,?) ON CONFLICT(plugin_id,namespace,key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at").run(ns(s),key,JSON.stringify(value),now);},
    drop:key=>{db.prepare("DELETE FROM plugin_kv WHERE plugin_id='lark-doc-sync' AND namespace=? AND key=?").run(ns(scope),key);},
    rows:<T>(prefix:string,limit=-1,errorOnly=false):Array<{key:string;value:T}> => (db.prepare(`SELECT key,value_json AS json FROM plugin_kv WHERE plugin_id='lark-doc-sync' AND namespace=? AND key LIKE ?${errorOnly?" AND json_extract(value_json,'$.error') IS NOT NULL":''} ORDER BY key LIMIT ?`).all(ns(prefix.startsWith('signal:')?'identity':scope),`${prefix}%`,limit) as {key:string;json:string}[]).map(row=>({key:row.key,value:JSON.parse(row.json) as T})),
    count:(prefix,errorOnly=false)=>Number((db.prepare(`SELECT COUNT(*) AS count FROM plugin_kv WHERE plugin_id='lark-doc-sync' AND namespace=? AND key LIKE ?${errorOnly?" AND json_extract(value_json,'$.error') IS NOT NULL":''}`).get(ns(scope),`${prefix}%`) as {count:number}).count),
    forgotten:externalId=>read.forgotten(sourceId,externalId),
    sweepForgotten:()=>{
      const rows=db.prepare("SELECT revision AS external_id FROM connector_sync_state WHERE kind='file_forgotten' AND item_id=?").all(sourceId) as {external_id:string}[];
      if(!rows.length)return;
      for(const row of rows){
        const aliases=db.prepare("SELECT key FROM plugin_kv WHERE plugin_id='lark-doc-sync' AND namespace=? AND key LIKE 'alias:%' AND value_json=?").all(ns('identity'),JSON.stringify(row.external_id)) as {key:string}[];
        for(const token of [row.external_id,...aliases.map(alias=>alias.key.slice(6))])for(const prefix of ['pending:','found:']){
          const key=prefix+token;
          db.prepare("DELETE FROM plugin_kv WHERE plugin_id='lark-doc-sync' AND namespace LIKE ? AND key=?").run(`${account}\0%`,key);
        }
      }
    },
    currentKinds:()=>db.prepare("SELECT json_extract(c.payload_json,'$.source') AS kind,COUNT(*) AS count FROM connector_sync_state h JOIN items c ON c.id=h.content_text AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL WHERE h.kind='source_head' AND h.item_id=? AND h.current=1 GROUP BY json_extract(c.payload_json,'$.source')").all(sourceId) as {kind:string;count:number}[],
    sourceExists:()=>read.sourceExists(sourceId),
    versionExists:externalId=>Boolean(db.prepare("SELECT 1 FROM connector_sync_state WHERE kind='source_version' AND item_id=? AND revision=?").get(sourceId,externalId)),
  };
}
