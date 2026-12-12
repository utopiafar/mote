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
  members:(sourceId:string,identity:string)=>{const row=db.prepare("SELECT content_text AS members FROM item_artifacts WHERE id=? AND kind='mcp_import_manifest'").get(`mim:${sourceId}:${identity}`);return row?String(row.members):undefined;},
  save:(sourceId:string,identity:string,members:string)=>{
   const now=new Date().toISOString();
   db.prepare("INSERT INTO item_artifacts(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'mcp_import_manifest',?,?,'{}',1,?,?) ON CONFLICT(id) DO UPDATE SET content_text=excluded.content_text,updated_at=excluded.updated_at").run(`mim:${sourceId}:${identity}`,sourceId,identity,members,now,now);
  },
  transaction:(publish:()=>void)=>{db.exec('BEGIN IMMEDIATE');try{publish();db.exec('COMMIT');}catch(error){if(db.isTransaction){db.exec('ROLLBACK');}throw error;}},
 };
}
export type McpImportState=ReturnType<typeof mcpImportState>;
