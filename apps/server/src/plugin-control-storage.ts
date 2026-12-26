import type {ActionDeviceCapability,ActionCapabilityDraft,ActionGrant} from '@mote/shared';
import {PluginCrashLoopGuard} from './plugins/plugin-guardrails.js';
import type {ResolvedPluginRelease} from './plugin-release.js';
import {ACTIONS_REVISION,PLUGIN_BUILDS_REVISION,bumpProjectionRevision} from './projection-revisions.js';
import {lockEvidence} from './pg-evidence.js';
import {sha256,StoreError,type EvidenceStore as Store} from './evidence-store.js';
import type {PluginControlRuntime,PluginCommandReceipt,BuildInstance} from './plugins/plugin-control-store.js';

const observedBuilds=new WeakMap<Store,Map<string,BuildInstance|undefined>>();

/** The vault owns the transaction and checks both leases before completion.
 * A command receipt acknowledges a committed intent, never a runtime effect. */
export function createVaultPluginControlStore(store:Store,current:()=>void):PluginControlRuntime{
  current();
  const db=store.db;
  const observed=observedBuilds.get(store)??new Map<string,BuildInstance|undefined>();
  observedBuilds.set(store,observed);
  async function read<T>(run:()=>Promise<T>){
    current();
    const value=await run();
    current();
    return value;
  }
  function write<T>(run:()=>Promise<T>){
    current();
    return db.transaction(async tx=>{
      await lockEvidence(tx,['plugin:control']);
      return read(run);
    },{maxRetries:0});
  }
  async function revision(){
    const row=await db.get<{value:string}>("SELECT value FROM runtime_state WHERE key='plugin-center-revision'");
    return Number(row?.value??1);
  }
  async function bump(){
    await db.run(`INSERT INTO runtime_state AS r(key,value) VALUES('plugin-center-revision','2')
      ON CONFLICT(key) DO UPDATE SET value=(r.value::bigint+1)::text,updated_at=now()`);
    await bumpProjectionRevision(db,PLUGIN_BUILDS_REVISION);
  }
  const control:PluginControlRuntime={
    boot:new PluginCrashLoopGuard(db,{current}),
    publishActivation:write,
    onCommitted:effect=>{current();db.afterCommit(effect);},
    savePreview:value=>write(async()=>{
      const id=value.preview.id;
      await db.run(`INSERT INTO plugin_control_state(id,item_id,kind,revision,content_text,metadata_json,current)
        VALUES($1,$2,'plugin_release_preview','1','',$3,true)`,['prp:'+id,id,value]);
    }),
    preview:id=>read(async()=>{
      const row=await db.get<{metadata_json:ResolvedPluginRelease}>(
        "SELECT metadata_json FROM plugin_control_state WHERE id=$1 AND kind='plugin_release_preview'",['prp:'+id]);
      if(!row)throw new StoreError('Resolve the plugin release again before installing',409);
      return row.metadata_json;
    }),
    revision:()=>read(revision),
    bump:()=>write(bump),
    command(kind,input,expected,apply){
      const fingerprint=sha256(JSON.stringify({kind,...input})),id=input.operationId;
      return write(async()=>{
        const prior=await db.get("SELECT content_text FROM plugin_control_state WHERE id=$1 AND kind='plugin_command'",['pcmd:'+id]);
        if(prior){
          if(prior.content_text!==fingerprint)throw new StoreError('Plugin command identity conflict',409);
          return false;
        }
        if(input.expectedRevision!==await expected())throw new StoreError('Plugin settings changed; refresh before applying',409);
        current();
        await apply();
        current();
        await bump();
        const receipt:PluginCommandReceipt={operationId:id,kind,revision:await revision()};
        await db.run(`INSERT INTO plugin_control_state(id,item_id,kind,content_text,metadata_json)
          VALUES($1,$2,'plugin_command',$3,'{}'),($4,$2,'plugin_control_receipt','',$5)`,
          ['pcmd:'+id,id,fingerprint,'prc:'+id,JSON.stringify(receipt)]);
        return true;
      });
    },
    receipt:id=>read(async()=>(await db.get<{metadata_json:PluginCommandReceipt}>(
      "SELECT metadata_json FROM plugin_control_state WHERE id=$1 AND kind='plugin_control_receipt'",['prc:'+id]))?.metadata_json),
    build:id=>read(async()=>(await db.get<{metadata_json:BuildInstance}>(
      "SELECT metadata_json FROM plugin_control_state WHERE id=$1 AND kind='plugin_build_instance'",['pbi:'+id]))?.metadata_json),
    async observeBuild(id){
      if(db.inTransaction)throw new StoreError('Attach a plugin observer outside its write transaction',409);
      await write(async()=>{
        const initial=await control.build(id);
        db.afterCommit(()=>observed.set(id,initial));
      });
      return ()=>{current();return structuredClone(observed.get(id));};
    },
    builds:()=>read(async()=>(await db.all<{metadata_json:BuildInstance}>(
      "SELECT metadata_json FROM plugin_control_state WHERE kind='plugin_build_instance' ORDER BY control_seq")).map(row=>row.metadata_json)),
    saveBuild:value=>write(async()=>{
      const json=JSON.stringify(value);
      const change=await db.run(`INSERT INTO plugin_control_state AS p(id,item_id,kind,metadata_json)
        VALUES($1,$2,'plugin_build_instance',$3) ON CONFLICT(id) DO UPDATE
        SET metadata_json=excluded.metadata_json,updated_at=clock_timestamp()
        WHERE p.metadata_json IS DISTINCT FROM excluded.metadata_json`,['pbi:'+value.id,value.id,json]);
      if(observed.has(value.id)){
        const id=value.id;
        db.afterCommit(()=>observed.set(id,JSON.parse(json)));
      }
      if(change.changes)await bumpProjectionRevision(db,PLUGIN_BUILDS_REVISION);
    }),
  };
  return Object.freeze(control);
}

type ActionRecord={device:ActionDeviceCapability;draft:ActionCapabilityDraft;grant:ActionGrant};
const capabilityKeys={
  device:{kind:'action_dev_cap',prefix:'adc:'},
  draft:{kind:'action_cap_draft',prefix:'acd:'},
  grant:{kind:'action_cap_grant',prefix:'acg:'},
};

/** Device declarations, reviewed drafts and execution grants share the
 * plugin control journal. An operation receipt commits with its transition. */
export class ActionCapabilityStorage {
 constructor(private readonly store:Store){}
 async get<K extends keyof ActionRecord>(type:K,id:string){
  const {prefix,kind}=capabilityKeys[type];
  const row=await this.store.db.get<{metadata_json:ActionRecord[K]}>(
    'SELECT metadata_json FROM plugin_control_state WHERE id=$1 AND kind=$2',[prefix+id,kind]);
  return row?.metadata_json;
 }
 async list<K extends keyof ActionRecord>(type:K){
  const rows=await this.store.db.all<{metadata_json:ActionRecord[K]}>(
    'SELECT metadata_json FROM plugin_control_state WHERE kind=$1 ORDER BY item_id',[capabilityKeys[type].kind]);
  return rows.map(row=>row.metadata_json);
 }
 async save<K extends keyof ActionRecord>(type:K,id:string,value:ActionRecord[K]){
  const {prefix,kind}=capabilityKeys[type];
  await this.store.db.run(`INSERT INTO plugin_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
    VALUES($1,$2,$3,'1','',$4,true,now(),now()) ON CONFLICT(id) DO UPDATE SET
    metadata_json=excluded.metadata_json,updated_at=excluded.updated_at`,[prefix+id,id,kind,value]);
  await bumpProjectionRevision(this.store.db,ACTIONS_REVISION);
 }
 async command<T>(kind:string,input:{operationId:string;expectedRevision:number},work:()=>Promise<T>):Promise<T>{
  const db=this.store.db,fingerprint=sha256(JSON.stringify([kind,input]));
  return await db.transaction(async tx=>{
   await lockEvidence(tx,['actions:proposals']);
   const prior=await db.get("SELECT revision AS fingerprint,content_text AS receipt FROM plugin_control_state WHERE id=$1 AND kind='action_cap_cmd'",['acc:'+input.operationId]);
   if(prior){if(prior.fingerprint!==fingerprint)throw new StoreError('Capability operation identity conflicts with its original request',409);return JSON.parse(String(prior.receipt)) as T;}
   if(input.expectedRevision===Number.MAX_SAFE_INTEGER)throw new StoreError('Capability revision is exhausted',503);
   const result=await work(),receipt=JSON.stringify(result),now=new Date().toISOString();
   await db.run("INSERT INTO plugin_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'action_cap_cmd',$3,$4,'{}',true,$5,$6)",['acc:'+input.operationId,input.operationId,fingerprint,receipt,now,now]);return result;
  });
 }
}
