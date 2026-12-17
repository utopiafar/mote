import type {EvidenceStore as Store} from '../evidence-store.js';
import {installSchemaPlan,type SchemaInstallation} from '../schema-installation.js';
import {installUnifiedStorageSchema} from '../unified-storage.js';

export const gmailStateSchemaInstallation={owner:'gmail-sync',requires:[],install:db=>{installUnifiedStorageSchema(db);db.exec('DROP TABLE IF EXISTS gmail_sync_members;');}} as const satisfies SchemaInstallation;


/** Gmail's durable full-sync membership and read model of current message parts. */
export interface GmailSyncState {
  partIds(sourceId:string,messageId:string):string[];
  forgetMember(sourceId:string,messageId:string):void;
  touchMember(sourceId:string,messageId:string,epoch:string):void;
  staleMembers(sourceId:string,epoch:string):string[];
}
export function gmailSyncState(store:Pick<Store,'db'>):GmailSyncState {
  const {db}=store;
  installSchemaPlan(db,[gmailStateSchemaInstallation]);
  return {
    partIds:(sourceId,messageId)=>(db.prepare("SELECT revision AS external_id FROM connector_sync_state WHERE kind='source_head' AND item_id=? AND substr(revision,1,?)=? AND current=1").all(sourceId,messageId.length+1,`${messageId}:`) as {external_id:string}[]).map(row=>row.external_id),
    forgetMember:(sourceId,messageId)=>{db.prepare("DELETE FROM plugin_kv WHERE plugin_id='gmail-sync' AND namespace=? AND key=?").run(sourceId,messageId);},
    touchMember:(sourceId,messageId,epoch)=>{const now=new Date().toISOString();db.prepare("INSERT INTO plugin_kv(plugin_id,namespace,key,value_json,updated_at) VALUES('gmail-sync',?,?,?,?) ON CONFLICT(plugin_id,namespace,key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at").run(sourceId,messageId,JSON.stringify({epoch}),now);},
    staleMembers:(sourceId,epoch)=>(db.prepare("SELECT key AS message_id FROM plugin_kv WHERE plugin_id='gmail-sync' AND namespace=? AND json_extract(value_json,'$.epoch')!=?").all(sourceId,epoch) as {message_id:string}[]).map(row=>row.message_id),
  };
}
