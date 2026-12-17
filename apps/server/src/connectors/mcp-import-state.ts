import type {EvidenceStore as Store} from '../evidence-store.js';
import {installSchemaPlan,type SchemaInstallation} from '../schema-installation.js';
import {installUnifiedStorageSchema} from '../unified-storage.js';

export const mcpStateSchemaInstallation={owner:'mcp-import',requires:[],prerequisites:[{owner:'source',objects:[{type:'table',name:'source_connections'}]}],install:db=>{installUnifiedStorageSchema(db);db.exec('DROP TABLE IF EXISTS mcp_import_manifests;');}} as const satisfies SchemaInstallation;


/** Membership snapshots share SourceStore's transaction for nonempty batches;
 * an empty result still publishes its snapshot in the same SQLite connection. */
export function mcpImportState(store:Pick<Store,'db'>){
 const {db}=store;
 installSchemaPlan(db,[mcpStateSchemaInstallation]);
 return {
  members:(sourceId:string,identity:string)=>{const row=db.prepare("SELECT value_json FROM plugin_kv WHERE plugin_id='mcp-import' AND namespace=? AND key=?").get(sourceId,identity);return row?String(JSON.parse(String(row.value_json)).members):undefined;},
  save:(sourceId:string,identity:string,members:string)=>{
   const now=new Date().toISOString();
   db.prepare("INSERT INTO plugin_kv(plugin_id,namespace,key,value_json,updated_at) VALUES('mcp-import',?,?,?,?) ON CONFLICT(plugin_id,namespace,key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at").run(sourceId,identity,JSON.stringify({members}),now);
  },
  transaction:(publish:()=>void)=>{db.exec('BEGIN IMMEDIATE');try{publish();db.exec('COMMIT');}catch(error){if(db.isTransaction){db.exec('ROLLBACK');}throw error;}},
 };
}
export type McpImportState=ReturnType<typeof mcpImportState>;
