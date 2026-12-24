import {testPluginControl} from './fixtures/plugin-storage.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {ExecutionEngine} from '../src/execution-engine.js';
import {GitHubPluginReleases} from '../src/plugin-release.js';
import {PluginCenter} from '../src/plugin-center.js';
import {Connections} from '../src/connections.js';
import {SourceStore} from '../src/sources.js';
import {DeveloperAccessHost} from '../src/developer-access.js';
import {MaterialStore} from '../src/materials.js';
import {OutboundExportHost} from '../src/plugins/outbound-export-host.js';
import {createTestPgDatabase,openTestStore} from './helpers/pg-test-harness.js';
import {checkInstallRetry,schemaSnapshot} from './helpers/pg-catalog.js';
import {installPgEpoch8Schema} from '../src/pg-schema.js';

const repoRoot=resolve(dirname(fileURLToPath(import.meta.url)),'../../..');
// Table/trigger fingerprints are now the typed scoped rows, their indexes,
// constraints and the absence of business triggers. Compare the full catalog
// (including defaults and predicates) across retry and service construction.
const surfaces=[
 {table:'plugin_control_state',kinds:['plugin_release_preview']},
 {table:'plugin_control_state',kinds:['developer_event','developer_delivery']},
 {table:'outbound_exports',kinds:['outbound_export_item','outbound_export_instance']},
] as const;
for(const {table,kinds} of surfaces){
 test(`epoch owns the storage for ${kinds.join(', ')} and retries without changing definitions`,async t=>{
  const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
  await installPgEpoch8Schema(db);
  const before=await schemaSnapshot(db),relation=before.find(row=>row.name===table)!;
  assert.equal(relation.type,'r');assert.deepEqual(relation.triggers,[]);
  assert.deepEqual(await db.all(`SELECT column_name AS name,udt_name AS type FROM information_schema.columns
    WHERE table_schema=current_schema() AND table_name=$1 AND is_nullable='NO' ORDER BY ordinal_position`,[table]),[
    ['id','text'],['item_id','text'],['kind','text'],['revision','text'],['content_text','text'],['metadata_json','jsonb'],
    ['current','bool'],['created_at','timestamptz'],['updated_at','timestamptz'],...(table==='plugin_control_state'?[['control_seq','int8']]:[]),
  ].map(([name,type])=>({name,type})));
  for(const [name,keys] of [['item','(item_id, kind, current)'],['kind','(kind, updated_at DESC)']]){
   assert.ok(before.find(row=>row.name===table+'_'+name)?.definition.endsWith(keys));
  }
  for(const name of ['plugin_release_previews','developer_deliveries','developer_events','outbound_export_items','outbound_export_instances'])
    assert.ok(!before.some(row=>row.name===name),name);
  await db.run(`INSERT INTO ${table}(id,item_id,kind) SELECT k,'generated',k FROM unnest($1::text[]) k`,[kinds]);
  await assert.rejects(db.run(`INSERT INTO ${table}(id,item_id,kind) VALUES('wrong','generated',$1)`,
    [table==='outbound_exports'?'plugin_release_preview':'outbound_export_item']),{code:'23514'});
  await installPgEpoch8Schema(db);assert.deepEqual(await schemaSnapshot(db),before);
  assert.deepEqual((await db.all(`SELECT kind FROM ${table} ORDER BY kind`)).map(row=>row.kind),[...kinds].sort());
 });

 test(`outer rollback removes ${kinds.join(', ')} storage and the same handle reinstalls it`,async t=>{
  const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
  const before=await schemaSnapshot(db),rollback=Error('generated caller rollback');
  let installed:Awaited<ReturnType<typeof schemaSnapshot>>=[];
  await assert.rejects(db.transaction(async()=>{
    await installPgEpoch8Schema(db);assert.equal(db.inTransaction,true);installed=await schemaSnapshot(db);
    assert.ok(installed.some(row=>row.name===table));
    await db.run(`INSERT INTO ${table}(id,item_id,kind) SELECT k,'generated',k FROM unnest($1::text[]) k`,[kinds]);
    throw rollback;
  }),error=>error===rollback);
  assert.deepEqual(await schemaSnapshot(db),before);await installPgEpoch8Schema(db);
  assert.deepEqual(await schemaSnapshot(db),installed);assert.deepEqual(await db.all(`SELECT * FROM ${table}`),[]);
 });
}

test('late developer delivery DDL refusal preserves the caller and retry enforces endpoint uniqueness',async t=>{
 const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
 await checkInstallRetry(db,'plugin_delivery',true);
 const insert=(id:string)=>db.run("INSERT INTO plugin_control_state(id,item_id,kind,content_text) VALUES($1,'event','developer_delivery','endpoint')",[id]);
 await insert('first');await assert.rejects(insert('second'),{code:'23505',constraint:'plugin_delivery'});
});

test('top-level outbound-export DDL failure leaves no partial group and the same handle retries',async t=>{
 const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
 await checkInstallRetry(db,'outbound_exports_kind',false);
});

test('PluginCenter uses installed release previews and resolve uses that exact table',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-plugin-surface-center-')),store=await openTestStore(directory),before=await schemaSnapshot(store.db);
 const plugins=new PluginCenter(store,new ExecutionEngine(store),new GitHubPluginReleases(join(directory,'packages'),async url=>{throw Error('generated transport must stay unused: '+url);},repoRoot),testPluginControl(store));
 t.after(async()=>{await plugins.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 assert.deepEqual(await schemaSnapshot(store.db),before);
 const preview=await plugins.resolve({repository:'mote/official-markdown-export',tag:'v0.1.0'});
 assert.equal(preview.installable,true);
 const stored=await store.db.get("SELECT metadata_json::text AS json FROM plugin_control_state WHERE kind='plugin_release_preview' AND id=$1", ['prp:'+preview.id]) as {json:string}|undefined;
 assert.ok(stored,'resolve writes the preview consumed by install');
 assert.equal(JSON.parse(String(stored.json)).preview.id,preview.id);
});

test('DeveloperAccessHost uses the installed epoch and inventory reads deliveries',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-plugin-surface-developer-')),store=await openTestStore(directory),before=await schemaSnapshot(store.db);
 const connections=new Connections(store,new SourceStore(store)),host=new DeveloperAccessHost({store,connections});
 t.after(async()=>{await host.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 assert.deepEqual(await schemaSnapshot(store.db),before);
 assert.deepEqual((await host.inventory()).deliveries,[],'inventory reads the empty delivery table without starting a timer or network work');
});

test('OutboundExportHost uses the installed epoch and status reads the instance cursor',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-plugin-surface-outbound-')),store=await openTestStore(directory),before=await schemaSnapshot(store.db);
 const materials=new MaterialStore(store),host=new OutboundExportHost({store,materials,repoRoot,dataDir:directory,home:directory,sourceKind:()=>undefined,intervalMs:3_600_000});
 t.after(async()=>{await host.close();await store.close();rmSync(directory,{recursive:true,force:true});});
 assert.deepEqual(await schemaSnapshot(store.db),before);
 assert.deepEqual(await host.status('generated-instance'),{instanceId:'generated-instance',active:false,targetConfigured:false,scopeSourceIds:[],lastSyncAt:undefined,lastError:undefined,exported:0,conflicts:[],issues:['outbound_target_not_configured','outbound_scope_empty']});
});
