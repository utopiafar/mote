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
    sourceExists:sourceId=>Boolean(db.prepare('SELECT 1 FROM source_connections WHERE id=?').get(sourceId)),
    forgotten:(sourceId,externalId)=>Boolean(db.prepare("SELECT 1 FROM item_artifacts WHERE id=? AND kind='file_forgotten'").get(`ffg:${sourceId}:${externalId}`)),
  };
}
/** Per-account/scope transport state; source/file facts remain explicit read projections. */
export function larkDocumentState(store:Pick<Store,'db'>,account:string,sourceId:string,scope:string):LarkDocumentState {
  const {db}=store,read=larkSourceReadModel(store);
  if(!schemaObjectsExist(db,[{type:'table',name:'item_artifacts'}])||schemaObjectsExist(db,[{type:'table',name:'lark_document_sync'}])){
    installSchemaPlan(db,[larkStateSchemaInstallation]);
  }
  return {
    get:<T>(key:string):T|undefined=>{const s=(key.startsWith('alias:')||key.startsWith('signal:'))?'identity':scope;const row=db.prepare("SELECT metadata_json AS json FROM item_artifacts WHERE id=? AND kind='lark_doc_sync'").get(`lds:${account}:${s}:${key}`) as {json:string}|undefined;return row?JSON.parse(row.json) as T:undefined;},
    set:(key,value)=>{const s=(key.startsWith('alias:')||key.startsWith('signal:'))?'identity':scope,now=new Date().toISOString();db.prepare("INSERT INTO item_artifacts(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'lark_doc_sync',?,?,?,1,?,?) ON CONFLICT(id) DO UPDATE SET metadata_json=excluded.metadata_json,updated_at=excluded.updated_at").run(`lds:${account}:${s}:${key}`,account,s,key,JSON.stringify(value),now,now);},
    drop:key=>{db.prepare("DELETE FROM item_artifacts WHERE id=? AND kind='lark_doc_sync'").run(`lds:${account}:${scope}:${key}`);},
    rows:<T>(prefix:string,limit=-1,errorOnly=false):Array<{key:string;value:T}> => (db.prepare(`SELECT content_text AS key,metadata_json AS json FROM item_artifacts WHERE kind='lark_doc_sync' AND item_id=? AND revision=? AND content_text LIKE ?${errorOnly?" AND json_extract(metadata_json,'$.error') IS NOT NULL":''} ORDER BY content_text LIMIT ?`).all(account,prefix.startsWith('signal:')?'identity':scope,`${prefix}%`,limit) as {key:string;json:string}[]).map(row=>({key:row.key,value:JSON.parse(row.json) as T})),
    count:(prefix,errorOnly=false)=>Number((db.prepare(`SELECT COUNT(*) AS count FROM item_artifacts WHERE kind='lark_doc_sync' AND item_id=? AND revision=? AND content_text LIKE ?${errorOnly?" AND json_extract(metadata_json,'$.error') IS NOT NULL":''}`).get(account,scope,`${prefix}%`) as {count:number}).count),
    forgotten:externalId=>read.forgotten(sourceId,externalId),
    sweepForgotten:()=>{
      const rows=db.prepare("SELECT revision AS external_id FROM item_artifacts WHERE kind='file_forgotten' AND item_id=?").all(sourceId) as {external_id:string}[];
      if(!rows.length)return;
      for(const row of rows){
        const aliases=db.prepare("SELECT content_text AS key FROM item_artifacts WHERE kind='lark_doc_sync' AND item_id=? AND revision='identity' AND content_text LIKE 'alias:%' AND metadata_json=?").all(account,JSON.stringify(row.external_id)) as {key:string}[];
        for(const token of [row.external_id,...aliases.map(alias=>alias.key.slice(6))])for(const prefix of ['pending:','found:']){
          const key=prefix+token;
          if(db.prepare("SELECT 1 FROM item_artifacts WHERE kind='lark_doc_sync' AND item_id=? AND content_text=? LIMIT 1").get(account,key)){
            db.prepare("DELETE FROM item_artifacts WHERE kind='lark_doc_sync' AND item_id=? AND content_text=?").run(account,key);
          }
        }
      }
    },
    currentKinds:()=>db.prepare("SELECT json_extract(c.json,'$.source') AS kind,COUNT(*) AS count FROM source_heads h JOIN captures c ON c.id=h.capture_id WHERE h.source_id=? AND h.deleted=0 GROUP BY kind").all(sourceId) as {kind:string;count:number}[],
    sourceExists:()=>read.sourceExists(sourceId),
    versionExists:externalId=>Boolean(db.prepare('SELECT 1 FROM source_versions WHERE source_id=? AND external_id=?').get(sourceId,externalId)),
  };
}
