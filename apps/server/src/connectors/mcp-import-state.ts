import type {EvidenceStore as Store} from '../evidence-store.js';

/** Empty and nonempty snapshots use the same leased source publication boundary. */
export function mcpImportState({db}:Pick<Store,'db'>){
  return {
    async members(sourceId:string,identity:string){
      const row=await db.get<{members:string}>(`SELECT value_json->>'members' AS members FROM plugin_kv
        WHERE plugin_id='mcp-import' AND namespace=$1 AND key=$2`,[sourceId,identity]);
      return row?.members;
    },
    async save(sourceId:string,identity:string,members:string){
      await db.run(`INSERT INTO plugin_kv(plugin_id,namespace,key,value_json) VALUES('mcp-import',$1,$2,$3)
        ON CONFLICT(plugin_id,namespace,key) DO UPDATE SET value_json=excluded.value_json,updated_at=now()`,[sourceId,identity,{members}]);
    },
    transaction:(publish:()=>Promise<void>)=>db.transaction(publish),
  };
}
export type McpImportState=ReturnType<typeof mcpImportState>;
