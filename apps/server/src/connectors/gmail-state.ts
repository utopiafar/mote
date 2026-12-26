import type {EvidenceStore as Store} from '../evidence-store.js';

/** Full-sync membership and current message parts share the source transaction. */
export function gmailSyncState({db}:Pick<Store,'db'>){
  return {
    publish:<T>(write:()=>Promise<T>)=>db.transaction(write),
    async partIds(sourceId:string,messageId:string){
      const rows=await db.all<{revision:string}>(`SELECT revision FROM connector_sync_state
        WHERE kind='source_head' AND item_id=$1 AND starts_with(revision,$2) AND current ORDER BY revision`,[sourceId,messageId+':']);
      return rows.map(row=>row.revision);
    },
    async forgetMember(sourceId:string,messageId:string){
      await db.run("DELETE FROM plugin_kv WHERE plugin_id='gmail-sync' AND namespace=$1 AND key=$2",[sourceId,messageId]);
    },
    async touchMember(sourceId:string,messageId:string,epoch:string){
      await db.run(`INSERT INTO plugin_kv(plugin_id,namespace,key,value_json) VALUES('gmail-sync',$1,$2,$3)
        ON CONFLICT(plugin_id,namespace,key) DO UPDATE SET value_json=excluded.value_json,updated_at=now()`,[sourceId,messageId,{epoch}]);
    },
    async staleMembers(sourceId:string,epoch:string){
      const rows=await db.all<{key:string}>(`SELECT key FROM plugin_kv
        WHERE plugin_id='gmail-sync' AND namespace=$1 AND value_json->>'epoch'<>$2 ORDER BY key`,[sourceId,epoch]);
      return rows.map(row=>row.key);
    },
  };
}
export type GmailSyncState=ReturnType<typeof gmailSyncState>;
