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
    partIds:(sourceId,messageId)=>(db.prepare('SELECT external_id FROM source_heads WHERE source_id=? AND substr(external_id,1,?)=? AND deleted=0').all(sourceId,messageId.length+1,`${messageId}:`) as {external_id:string}[]).map(row=>row.external_id),
    forgetMember:(sourceId,messageId)=>{db.prepare("DELETE FROM item_artifacts WHERE id=? AND kind='gmail_sync_member'").run(`gsm:${sourceId}:${messageId}`);},
    touchMember:(sourceId,messageId,epoch)=>{const now=new Date().toISOString();db.prepare("INSERT INTO item_artifacts(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'gmail_sync_member',?,?,'{}',1,?,?) ON CONFLICT(id) DO UPDATE SET content_text=excluded.content_text,updated_at=excluded.updated_at").run(`gsm:${sourceId}:${messageId}`,sourceId,messageId,epoch,now,now);},
    staleMembers:(sourceId,epoch)=>(db.prepare("SELECT revision AS message_id FROM item_artifacts WHERE kind='gmail_sync_member' AND item_id=? AND content_text!=?").all(sourceId,epoch) as {message_id:string}[]).map(row=>row.message_id),
  };
}
