import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import type {SourceStore} from '../../src/sources.js';
import {escapeLiteral} from 'pg';
import type {StateLimits,StateStore} from '@mote/shared/plugin-contracts';
import type {TestContext} from 'node:test';
import type {HostScope} from '../../src/runtime-scope.js';
import type {EvidenceStore as Store} from '../../src/evidence-store.js';
import {createVaultInstanceState,InstanceState} from '../../src/plugin-instance-state-storage.js';
import {createVaultPluginControlStore} from '../../src/plugin-control-storage.js';
import {Context} from '@deepseek-ai/cordis';
import type {FastifyInstance} from 'fastify';
import {registerConnectors,type ConnectorContext,type ConnectorTestDependencies} from '../../src/connectors/index.js';
import type {ConnectorManifest} from '../../src/connectors/registry.js';

/** An isolated PostgreSQL fixture is its own trusted storage owner. Production
 * obtains these capabilities from the live Vault assembly instead. */
export function testInstanceState(store:Store,scope:HostScope,limits?:StateLimits,sourceKinds:readonly string[]=[]){
  return createVaultInstanceState(store,scope,()=>store.assertOpen(),limits,sourceKinds);
}

// Checkpoint payloads are stored as serialized text inside the JSONB
// envelope so their original byte count and digest survive a round trip.
export async function rejectCheckpoint(store:Store,key:string,processed:number){
  await store.db.exec(`
    CREATE FUNCTION reject_checkpoint() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'generated checkpoint failure'; END $$;
    CREATE TRIGGER reject_checkpoint BEFORE UPDATE ON plugin_control_state FOR EACH ROW
      WHEN (NEW.kind='plugin_instance_state' AND NEW.content_text=${escapeLiteral(key)}
        AND ((NEW.metadata_json->>'json')::jsonb->>'processed')::int=${processed})
      EXECUTE FUNCTION reject_checkpoint()`);
  return ()=>store.db.exec('DROP TRIGGER reject_checkpoint ON plugin_control_state; DROP FUNCTION reject_checkpoint()');
}

/** Install before activation binds the private state methods to its facade. */
export function holdNextCheckpoint(t:TestContext,checkpointKey:string){
  const compareAndSet=InstanceState.prototype.compareAndSet;
  let armed=true,enter!:(condition:Parameters<StateStore['compareAndSet']>[3])=>void,release!:()=>void;
  const entered=new Promise<Parameters<StateStore['compareAndSet']>[3]>(resolve=>enter=resolve);
  const gate=new Promise<void>(resolve=>release=resolve);
  t.mock.method(InstanceState.prototype,'compareAndSet',async function(this:InstanceState,...args:Parameters<StateStore['compareAndSet']>){
    const [key,,value,condition]=args;
    if(armed&&key===checkpointKey&&value&&typeof value==='object'&&'processed' in value&&value.processed===1){
      armed=false;enter(condition);await gate;
    }
    return compareAndSet.apply(this,args);
  });
  return {entered,release};
}
export function testPluginControl(store:Store){return createVaultPluginControlStore(store,()=>store.assertOpen());}
export function testPluginStorage(store:Store){
  return {
    controlForScope:(scope:HostScope)=>createVaultPluginControlStore(store,()=>{store.assertOpen();scope.assertCurrent();}),
    stateForScope:(scope:HostScope,sourceKinds:readonly string[])=>testInstanceState(store,scope,undefined,sourceKinds),
  };
}

/** Older connector fixtures supply their context directly. Give the actual
 * current registration entrypoint its own generated Cordis owner and storage. */
export async function testRegisterConnectors(app:FastifyInstance,context:ConnectorContext,testing?:ConnectorTestDependencies,manifests:readonly ConnectorManifest[]=[]){
  const owner=new Context();app.addHook('onClose',()=>owner.fiber.dispose());
  try{return await registerConnectors(app,owner,context,testPluginStorage(context.store),testing,manifests);}
  catch(error){await owner.fiber.dispose();throw error;}
}

// Exercise real committed transitions and rollback from the UI without
// teaching the browser tests the storage layout of sources and checkpoints.
export async function watchSourceEnables(store:Store,kind:string){
  await store.db.exec(`CREATE TABLE generated_enable_modes(seq bigint GENERATED ALWAYS AS IDENTITY,mode text);
    CREATE FUNCTION generated_enable_mode() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.kind=${escapeLiteral(kind)} AND NEW.enabled AND (TG_OP='INSERT' OR NOT OLD.enabled) THEN
        INSERT INTO generated_enable_modes(mode) VALUES(NEW.config_json->>'initialSync');
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER generated_mode AFTER INSERT OR UPDATE ON sources FOR EACH ROW EXECUTE FUNCTION generated_enable_mode()`);
  return async()=>(await store.db.all<{mode:string}>('SELECT mode FROM generated_enable_modes ORDER BY seq')).map(row=>row.mode);
}

export async function failSourceWrite(store:Store,kind:string,stateKey:string,failure:'selection'|'mode'|'enable'|'pause',id?:string){
  const table=failure==='selection'?'plugin_control_state':'sources';
  const condition=failure==='selection'?
    `NEW.kind='plugin_instance_state' AND NEW.content_text=${escapeLiteral(stateKey)}
     AND jsonb_array_length(((NEW.metadata_json->>'json')::jsonb)->'selected')>0`:
    failure==='pause'?`NEW.id=${escapeLiteral(id!)} AND NOT NEW.enabled`:
      `NEW.kind=${escapeLiteral(kind)} AND ${failure==='enable'?'NEW.enabled':"NEW.config_json->>'initialSync'='new_only'"}`;
  await store.db.exec(`CREATE FUNCTION generated_failure() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'generated write failure'; END $$;
    CREATE TRIGGER generated_write_failure BEFORE UPDATE ON ${table} FOR EACH ROW WHEN (${condition}) EXECUTE FUNCTION generated_failure()`);
  return ()=>store.db.exec(`DROP TRIGGER generated_write_failure ON ${table}; DROP FUNCTION generated_failure()`);
}

// Check persistence independently of the in-memory connector under test.
export async function savedPluginState(store:Store,key:string){
  const row=await store.db.get<{json:string}>(
    "SELECT metadata_json->>'json' AS json FROM plugin_control_state WHERE kind='plugin_instance_state' AND content_text=$1",[key]);
  return row?JSON.parse(row.json):undefined;
}
export async function savedStateText(store:Store,key:string){
  const rows=await store.db.all<{json:string}>(
    "SELECT metadata_json->>'json' AS json FROM plugin_control_state WHERE kind='plugin_instance_state' AND content_text=$1",[key]);
  assert.ok(rows.length,'expected persisted state for '+key);
  return rows.map(row=>row.json).join('\n');
}
export async function savedBuildsText(store:Store){
  const rows=await store.db.all<{json:string}>("SELECT metadata_json::text AS json FROM plugin_control_state WHERE kind='plugin_build_instance'");
  assert.ok(rows.length,'expected at least one persisted build');
  return rows.map(row=>row.json).join('\n');
}
export async function seedCheckpoint(store:Store,ownerKey:string,key:string,value:unknown,at:string){
  const owner=await store.db.get<{item_id:string}>(
    "SELECT item_id FROM plugin_control_state WHERE kind='plugin_instance_state' AND content_text=$1",[ownerKey]);
  assert.ok(owner);
  const id='pis:'+createHash('sha256').update(JSON.stringify([...JSON.parse(owner.item_id),key])).digest('hex');
  const json=JSON.stringify(value);
  await store.db.run(`INSERT INTO plugin_control_state(id,item_id,kind,revision,content_text,metadata_json,created_at,updated_at)
    VALUES($1,$2,'plugin_instance_state','1',$3,$4,$5,$5)`,[id,owner.item_id,key,{json,bytes:Buffer.byteLength(json)},at]);
}
export async function stateSizes(store:Store,key?:string){
  const rows=await store.db.all<{bytes:number}>(`SELECT (metadata_json->>'bytes')::int AS bytes
    FROM plugin_control_state WHERE kind='plugin_instance_state'
    AND ($1::text IS NULL OR content_text=$1 OR starts_with(content_text,$1||'.scan.'))`,[key??null]);
  return {n:rows.length,maximum:Math.max(...rows.map(r=>r.bytes)),total:rows.reduce((sum,r)=>sum+r.bytes,0)};
}
export async function currentSourceItems(sources:SourceStore,sourceId:string){
  const seen=new Set<string>();
  let cursor:string|undefined;
  do{
    const page=await sources.listItems({sourceId,cursor,limit:200});
    for(const item of page.items){
      assert.ok(!seen.has(item.externalId),'source page repeated a current item');seen.add(item.externalId);
    }
    cursor=page.nextCursor??undefined;
  }while(cursor);
  const stored=await sources.store.db.get<{n:number}>(
    "SELECT COUNT(*) n FROM connector_sync_state WHERE kind='source_head' AND item_id=$1",[sourceId]);
  assert.equal(stored?.n,seen.size,'every persisted head must also be readable through source pages');
  return seen.size;
}
export async function organizerDiagnostics(store:Store,id:string){
  return {
    groups:await store.db.all("SELECT * FROM pipeline_work_queue WHERE kind='mo_group' AND item_id=$1",[id]),
    steps:await store.db.all("SELECT state,error,COUNT(*) n FROM jobs GROUP BY state,error"),
  };
}
