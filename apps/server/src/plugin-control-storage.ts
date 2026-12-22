import type {DatabaseSync} from 'node:sqlite';
import {PLUGIN_BUILDS_REVISION,bumpProjectionRevision} from './projection-revisions.js';
import {installSchemaPlan,type SchemaInstallation} from './schema-installation.js';
import {sha256,StoreError,type EvidenceStore as Store} from './evidence-store.js';
import type {PluginControlStore as PluginControlAccess,PluginCommand,PluginCommandReceipt,BuildInstance} from './plugins/plugin-control-store.js';

export const pluginControlSchemaInstallation={owner:'plugin-control',requires:[],install:pluginControlSchema} as const satisfies SchemaInstallation;

/** The control constructor retains its original four-table and seed closure. */
function pluginControlSchema(db:DatabaseSync){db.exec(`
    DROP TABLE IF EXISTS plugin_center;
    DROP TABLE IF EXISTS plugin_commands;
    DROP TABLE IF EXISTS plugin_control_receipts;
    DROP TABLE IF EXISTS plugin_build_instances;
    INSERT OR IGNORE INTO runtime_state(key,value) VALUES('plugin-center-revision','1');
  `);}

/** One vault transaction owns CAS, intent identity and its acknowledgement.
 * Runtime effects occur only after COMMIT; receipts never assert their completion.
 * These feature-owned tables install before app.ready(). */
class PluginControlStore {
  constructor(private readonly store:Store){installSchemaPlan(store.db,[pluginControlSchemaInstallation]);}
  revision(){return Number(this.store.db.prepare("SELECT value FROM runtime_state WHERE key='plugin-center-revision'").get()!.value);}
  bump(){
    this.store.db.prepare("UPDATE runtime_state SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT) WHERE key='plugin-center-revision'").run();
    bumpProjectionRevision(this.store.db,PLUGIN_BUILDS_REVISION);
  }
  command(kind:string,input:PluginCommand,revision:()=>number,apply:()=>void){
    const fingerprint=sha256(JSON.stringify({kind,...input})),db=this.store.db;db.exec('BEGIN IMMEDIATE');
    try{
      const prior=db.prepare("SELECT content_text AS fingerprint FROM plugin_control_state WHERE id=? AND kind='plugin_command'").get(`pcmd:${input.operationId}`);
      if(prior){if(prior.fingerprint!==fingerprint)throw new StoreError('Plugin command identity conflict',409);db.exec('COMMIT');return false;}
      if(input.expectedRevision!==revision())throw new StoreError('Plugin settings changed; refresh before applying',409);
      apply();this.bump();
      const receipt:PluginCommandReceipt={operationId:input.operationId,kind,revision:this.revision()},json=JSON.stringify(receipt),now=new Date().toISOString();
      db.prepare("INSERT INTO plugin_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'plugin_command','1',?,'{}',1,?,?)").run(`pcmd:${input.operationId}`,input.operationId,fingerprint,now,now);
      db.prepare("INSERT INTO plugin_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'plugin_control_receipt','1','',?,1,?,?)").run(`prc:${input.operationId}`,input.operationId,json,now,now);
      db.exec('COMMIT');return true;
    }catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
  }
  receipt(operationId:string):PluginCommandReceipt|undefined{
    const row=this.store.db.prepare("SELECT metadata_json AS json FROM plugin_control_state WHERE id=? AND kind='plugin_control_receipt'").get(`prc:${operationId}`);return row?JSON.parse(String(row.json)):undefined;
  }
  build(id:string):BuildInstance|undefined{
    const row=this.store.db.prepare("SELECT metadata_json AS json FROM plugin_control_state WHERE id=? AND kind='plugin_build_instance'").get(`pbi:${id}`);return row?JSON.parse(String(row.json)):undefined;
  }
  builds():BuildInstance[]{return this.store.db.prepare("SELECT metadata_json AS json FROM plugin_control_state WHERE kind='plugin_build_instance' ORDER BY rowid").all().map(row=>JSON.parse(String(row.json)));}
  saveBuild(value:BuildInstance){
    const json=JSON.stringify(value),prior=this.store.db.prepare("SELECT metadata_json AS json FROM plugin_control_state WHERE id=? AND kind='plugin_build_instance'").get(`pbi:${value.id}`);
    if(prior?.json===json)return;
    const now=new Date().toISOString();
    this.store.db.prepare("INSERT INTO plugin_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'plugin_build_instance','1','',?,1,?,?) ON CONFLICT(id) DO UPDATE SET metadata_json=excluded.metadata_json,updated_at=excluded.updated_at").run(`pbi:${value.id}`,value.id,json,now,now);
    bumpProjectionRevision(this.store.db,PLUGIN_BUILDS_REVISION);
  }
}

/** The Vault retains the real repository. Control consumers receive frozen
 * operations and cannot recover its Store through a public field or prototype. */
export function createVaultPluginControlStore(store:Store,current:()=>void):PluginControlAccess {
  current();const control=new PluginControlStore(store);
  return Object.freeze({
    revision(){current();return control.revision();},
    bump(){current();control.bump();},
    command(kind: string,input:PluginCommand,revision:()=>number,apply:()=>void){current();return control.command(kind,input,()=>{current();return revision();},()=>{current();apply();current();});},
    receipt(operationId:string){current();return control.receipt(operationId);},
    build(id:string){current();return control.build(id);},
    builds(){current();return control.builds();},
    saveBuild(value:BuildInstance){current();control.saveBuild(value);},
  });
}
