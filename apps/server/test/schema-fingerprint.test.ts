import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync,mkdtempSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import type {PgExecutor} from '../src/pg-database.js';
import {createTestPgDatabase} from './helpers/pg-test-harness.js';
import {schemaSnapshot} from './helpers/pg-catalog.js';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';

const SNAPSHOT_FILE=fileURLToPath(new URL('./fixtures/schema-fingerprint.json',import.meta.url));
// Only additive changes to guarded core asset tables or a deliberate backend_epoch reset may regenerate it:
// MOTE_UPDATE_SCHEMA_FINGERPRINT=1 npm run test:file -w @mote/server -- test/schema-fingerprint.test.ts
const UPDATE_ENV='MOTE_UPDATE_SCHEMA_FINGERPRINT';

/** Durable owner-asset tables whose DDL must remain backwards-compatible within
 * one backend_epoch. Ephemeral job/queue/delegation tables, FTS shadow tables,
 * derived indexes, triggers and views are deliberately excluded so refactors can
 * retire obsolete derived infrastructure without wiping the user's vault. */
// Keep the inventory independent of the installer. Epoch 8 consolidates captures,
// files and source revisions into items and their content and evidence relations.
export const CORE_ASSET_TABLES=new Set(`
  runtime_state schema_meta change_sequences changes devices sources connections
  assets asset_references files file_control_state materials material_state
  items item_chunks item_outputs item_cold_payloads evidence_links context_annotations
  coding_session_events coding_session_revisions connector_sync_state outbound_exports
  memories memory_checkpoints memory_input_plans memory_input_authorizations memory_deletions
  memory_lifecycle_events memory_provider_evidence_revocations memory_events memory_control_state
  conversations conversation_turns conversation_messages conversation_runs conversation_retired_roots conversation_retired_turn_roots
  task_records assistant_cards assistant_card_versions assistant_card_feedback
  assistant_card_feedback_evidence assistant_card_feedback_context assistant_commitments assistant_commitment_events
  assistant_matters assistant_routines assistant_routine_occurrences assistant_change_log assistant_change_state
  assistant_control_state owner_questions owner_question_replies todos actions external_calendar_actions action_meta
  action_proposals action_semantic_checkpoints action_targets action_chunk_changes plugin_center plugin_instance_state
  plugin_kv plugin_control_state hotwords hotword_entries hotword_aliases voiceprints voiceprint_profiles voiceprint_samples
  insights usage_events model_usage model_prices
`.trim().split(/\s+/));

export type SchemaObjectRow={type:string;name:string;sql:string};
export type FingerprintedSchemaObject={type:string;name:string;fingerprint:string};
export type SchemaSnapshot={backend_epoch:string;objects:FingerprintedSchemaObject[]};
export type SchemaObjectComparison={
  changed:FingerprintedSchemaObject[];
  removed:FingerprintedSchemaObject[];
  added:FingerprintedSchemaObject[];
};
export type SchemaComparison=SchemaObjectComparison&{
  previousEpoch:string;
  currentEpoch:string;
  epochChanged:boolean;
};

type SqlToken={kind:'word'|'quoted'|'symbol';value:string};

const isWordStart=(value:string)=>/[A-Za-z0-9_$]/.test(value)||value.charCodeAt(0)>127;
const isWordPart=(value:string)=>isWordStart(value);
const objectKey=(object:FingerprintedSchemaObject)=>`${object.type}\0${object.name}`;
const objectLabel=(object:FingerprintedSchemaObject)=>`${object.type}:${object.name}`;
const objectLabels=(objects:FingerprintedSchemaObject[])=>objects.map(objectLabel).join(', ');

/** Schema SQL is stored exactly as written. Tokenizing first keeps literal
 * whitespace unchanged while removing formatting differences between runs and
 * SQLite's own rewritten CREATE statements. */
function tokenizeSchemaSql(sql:string):SqlToken[]{
  const tokens:SqlToken[]=[];
  for(let index=0;index<sql.length;){
    const char=sql[index]!;
    if(/\s/.test(char)){index++;continue;}
    if(char==='-'&&sql[index+1]==='-'){
      index+=2;while(index<sql.length&&sql[index]!=='\n')index++;
      continue;
    }
    if(char==='/'&&sql[index+1]==='*'){
      index+=2;while(index<sql.length&&!(sql[index]==='*'&&sql[index+1]==='/'))index++;
      index=Math.min(sql.length,index+2);
      continue;
    }
    if(char==="'"||char==='"'||char==='`'||char==='['){
      const close=char==='['?']':char;
      let value=char;index++;
      while(index<sql.length){
        const next=sql[index]!;value+=next;index++;
        if(next!==close)continue;
        if(close!==']'&&sql[index]===close){value+=sql[index]!;index++;continue;}
        break;
      }
      tokens.push({kind:'quoted',value});
      continue;
    }
    if(isWordStart(char)){
      let value=char;index++;
      while(index<sql.length&&isWordPart(sql[index]!)){value+=sql[index]!;index++;}
      tokens.push({kind:'word',value});
      continue;
    }
    const pair=sql.slice(index,index+2);
    if(['||','<<','>>','<=','>=','==','!=','<>'].includes(pair)){
      tokens.push({kind:'symbol',value:pair});index+=2;
      continue;
    }
    tokens.push({kind:'symbol',value:char});index++;
  }
  return tokens;
}

export function normalizeSchemaSql(sql:string):string{
  const tokens=tokenizeSchemaSql(sql);
  let normalized='';
  for(const [index,token] of tokens.entries()){
    const previous=tokens[index-1];
    if(!previous){normalized=token.value;continue;}
    const separate=previous.kind!=='symbol'&&token.kind!=='symbol';
    const pair=`${previous.value.slice(-1)}${token.value[0]}`;
    const commentBoundary=previous.kind==='symbol'&&token.kind==='symbol'&&(pair==='--'||pair==='/*'||pair==='*/');
    normalized+=(separate||commentBoundary?' ':'')+token.value;
  }
  return normalized;
}

export function fingerprintSchemaObject(object:SchemaObjectRow):FingerprintedSchemaObject{
  if(typeof object.type!=='string'||!object.type||typeof object.name!=='string'||!object.name||typeof object.sql!=='string'){
    throw new Error('Schema object is missing its type, name or SQL');
  }
  const fingerprint=createHash('sha256')
    .update(JSON.stringify([object.type,object.name,normalizeSchemaSql(object.sql)]))
    .digest('hex');
  return {type:object.type,name:object.name,fingerprint};
}

export async function collectSchemaSnapshot(
  db:PgExecutor,
  backendEpoch:string,
  guardedTables:ReadonlySet<string>=CORE_ASSET_TABLES,
):Promise<SchemaSnapshot>{
  // pg_catalog supplies ordered columns, defaults, generated expressions and
  // constraints. Keep the two supported embedding storage modes equivalent.
  const vector=await db.get("SELECT 1 FROM pg_extension WHERE extname='vector'");
  const rows=(await schemaSnapshot(db))
    .filter(row=>row.type==='r'&&guardedTables.has(row.name))
    .map(({name,columns,constraints})=>{
      const types=columns.map((column:string)=>vector?column.replace(/^\(embedding,vector,/, '(embedding,real[],'):column);
      return {type:'table',name,sql:JSON.stringify([types,constraints])};
    });
  const present=new Set(rows.map(row=>row.name));
  const missing=[...guardedTables].filter(name=>!present.has(name)).sort();
  if(missing.length)throw new Error(`Guarded core asset table(s) missing from vault schema: ${missing.join(', ')}`);
  return {
    backend_epoch:backendEpoch,
    objects:rows.map(fingerprintSchemaObject).sort((left,right)=>objectKey(left)<objectKey(right)?-1:objectKey(left)>objectKey(right)?1:0),
  };
}

export function compareSchemaObjects(previous:readonly FingerprintedSchemaObject[],current:readonly FingerprintedSchemaObject[]):SchemaObjectComparison{
  const previousByKey=new Map(previous.map(object=>[objectKey(object),object]));
  const currentByKey=new Map(current.map(object=>[objectKey(object),object]));
  return {
    changed:current.filter(object=>previousByKey.has(objectKey(object))&&previousByKey.get(objectKey(object))!.fingerprint!==object.fingerprint),
    removed:previous.filter(object=>!currentByKey.has(objectKey(object))),
    added:current.filter(object=>!previousByKey.has(objectKey(object))),
  };
}

export function compareSchemaSnapshots(previous:SchemaSnapshot,current:SchemaSnapshot):SchemaComparison{
  if(previous.backend_epoch!==current.backend_epoch){
    return {previousEpoch:previous.backend_epoch,currentEpoch:current.backend_epoch,epochChanged:true,changed:[],removed:[],added:[]};
  }
  return {
    previousEpoch:previous.backend_epoch,
    currentEpoch:current.backend_epoch,
    epochChanged:false,
    ...compareSchemaObjects(previous.objects,current.objects),
  };
}

export function schemaComparisonError(comparison:SchemaComparison):string|undefined{
  if(comparison.epochChanged){
    return `Schema snapshot backend_epoch ${comparison.previousEpoch} does not match the vault backend_epoch ${comparison.currentEpoch}; reset the schema snapshot with ${UPDATE_ENV}=1`;
  }
  const problems:string[]=[];
  if(comparison.changed.length)problems.push(`Existing schema object(s) changed without a backend_epoch bump; bump backend_epoch and reset the schema snapshot: ${objectLabels(comparison.changed)}`);
  if(comparison.removed.length)problems.push(`Existing schema object(s) were removed without a backend_epoch bump; bump backend_epoch and reset the schema snapshot: ${objectLabels(comparison.removed)}`);
  if(comparison.added.length)problems.push(`New schema object(s); update the schema snapshot with ${UPDATE_ENV}=1: ${objectLabels(comparison.added)}`);
  return problems.length?problems.join('\n'):undefined;
}

function readSchemaSnapshot(path:string):SchemaSnapshot|undefined{
  if(!existsSync(path))return undefined;
  const raw=JSON.parse(readFileSync(path,'utf8')) as Partial<SchemaSnapshot>;
  if(typeof raw.backend_epoch!=='string'||!Array.isArray(raw.objects))throw new Error(`Invalid schema snapshot fixture: ${path}`);
  const objects=raw.objects.map(value=>{
    const object=value as Partial<FingerprintedSchemaObject>;
    if(typeof object.type!=='string'||typeof object.name!=='string'||typeof object.fingerprint!=='string'){
      throw new Error(`Invalid schema snapshot object in ${path}`);
    }
    return {type:object.type,name:object.name,fingerprint:object.fingerprint};
  });
  return {backend_epoch:raw.backend_epoch,objects};
}

/** Update mode may grow the snapshot, but it never rewrites an existing
 * fingerprint: that change requires a deliberate backend_epoch reset. */
export function updateSchemaSnapshot(path:string,previous:SchemaSnapshot|undefined,current:SchemaSnapshot){
  if(previous&&previous.backend_epoch===current.backend_epoch){
    const comparison=compareSchemaSnapshots(previous,current);
    if(comparison.changed.length||comparison.removed.length){
      throw new Error(`Refusing to update the schema snapshot at ${path}: ${schemaComparisonError(comparison)}`);
    }
  }
  const temporary=`${path}.tmp`;
  writeFileSync(temporary,`${JSON.stringify(current,null,2)}\n`);
  renameSync(temporary,path);
}

function fixtureConfig(directory:string):ConfigurationPlatformOptions{
  return {path:(directory)+'/mote.yaml',privateCredential:{token:'generated-schema-fingerprint-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'fixture',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
}

function generatedSnapshot(backend_epoch:string,objects:SchemaObjectRow[]):SchemaSnapshot{
  return {
    backend_epoch,
    objects:objects.map(fingerprintSchemaObject).sort((left,right)=>objectKey(left)<objectKey(right)?-1:objectKey(left)>objectKey(right)?1:0),
  };
}

const table=(name:string,sql:string):SchemaObjectRow=>({type:'table',name,sql});

test('G3-01: a newly created vault matches the committed schema fingerprint snapshot',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-schema-fingerprint-'));
  const app=await buildApp(fixtureConfig(directory),{
    backgroundWorker:false,
    agent:{configured:false,close:async()=>{},query:async()=>{throw Error('Generated schema fingerprint fixtures never query a model');}},
  });
  t.after(async()=>{await app.app.close();rmSync(directory,{recursive:true,force:true});});
  await app.app.ready();
  await app.store.stats();
  const epoch=(await app.store.db.get("SELECT value FROM runtime_state WHERE key='backend_epoch'"))?.value;
  assert.equal(epoch,'8','A new vault must persist its backend_epoch');
  const current=await collectSchemaSnapshot(app.store.db,epoch);
  assert.equal(current.objects.length,CORE_ASSET_TABLES.size,'Every guarded core user asset table must have a fingerprint');
  assert.ok(current.objects.every(object=>object.type==='table'&&/^[a-f0-9]{64}$/.test(object.fingerprint)),'Every guarded core asset table needs a table fingerprint');
  const previous=readSchemaSnapshot(SNAPSHOT_FILE);
  if(process.env[UPDATE_ENV]==='1'){
    updateSchemaSnapshot(SNAPSHOT_FILE,previous,current);
    return;
  }
  assert.ok(previous,`Schema fingerprint snapshot is missing; create it with ${UPDATE_ENV}=1`);
  const error=schemaComparisonError(compareSchemaSnapshots(previous,current));
  assert.equal(error,undefined,error);
});

test('G3-02: whitespace and line breaks do not change a schema fingerprint',()=>{
  const compact=fingerprintSchemaObject(table('generated_table',"CREATE TABLE generated_table(id TEXT PRIMARY KEY,body TEXT NOT NULL DEFAULT 'a  b',score INTEGER CHECK(score>=0))"));
  const formatted=fingerprintSchemaObject(table('generated_table',`
    CREATE   TABLE generated_table (
      id TEXT PRIMARY KEY,
      body TEXT NOT NULL DEFAULT 'a  b',
      score INTEGER CHECK ( score >= 0 )
    )
  `));
  assert.equal(formatted.fingerprint,compact.fingerprint);
  const differentLiteral=fingerprintSchemaObject(table('generated_table',"CREATE TABLE generated_table(id TEXT PRIMARY KEY,body TEXT NOT NULL DEFAULT 'a b',score INTEGER CHECK(score>=0))"));
  assert.notEqual(differentLiteral.fingerprint,compact.fingerprint,'Normalization must not erase meaningful literal whitespace');
});

test('G3-03: adding a column to an existing table without an epoch bump names the table and asks for a new epoch',()=>{
  const previous=generatedSnapshot('7',[table('generated_table','CREATE TABLE generated_table(id TEXT PRIMARY KEY)')]);
  const current=generatedSnapshot('7',[table('generated_table','CREATE TABLE generated_table(id TEXT PRIMARY KEY,added TEXT)')]);
  assert.deepEqual(compareSchemaObjects(previous.objects,current.objects).changed.map(objectLabel),['table:generated_table']);
  const error=schemaComparisonError(compareSchemaSnapshots(previous,current));
  assert.ok(error);assert.match(error,/table:generated_table/);assert.match(error,/bump backend_epoch/);
});

test('G3-04: removing an existing object without an epoch bump fails for the same reason',()=>{
  const previous=generatedSnapshot('7',[table('generated_removed','CREATE TABLE generated_removed(id TEXT)')]);
  const current=generatedSnapshot('7',[]);
  assert.deepEqual(compareSchemaObjects(previous.objects,current.objects).removed.map(objectLabel),['table:generated_removed']);
  const error=schemaComparisonError(compareSchemaSnapshots(previous,current));
  assert.ok(error);assert.match(error,/table:generated_removed/);assert.match(error,/bump backend_epoch/);
});

test('G3-05: a new object asks for a snapshot update instead of an epoch bump',()=>{
  const previous=generatedSnapshot('7',[table('generated_existing','CREATE TABLE generated_existing(id TEXT)')]);
  const current=generatedSnapshot('7',[
    table('generated_existing','CREATE TABLE generated_existing(id TEXT)'),
    table('generated_addition','CREATE TABLE generated_addition(id TEXT)'),
  ]);
  assert.deepEqual(compareSchemaObjects(previous.objects,current.objects).added.map(objectLabel),['table:generated_addition']);
  const error=schemaComparisonError(compareSchemaSnapshots(previous,current));
  assert.ok(error);assert.match(error,/New schema object/);assert.match(error,/table:generated_addition/);
  assert.match(error,/update the schema snapshot/);assert.doesNotMatch(error,/bump backend_epoch/);
});

test('G3-06: unguarded derived tables, indexes and triggers can evolve without forcing an epoch bump',async t=>{
  const {db,close}=await createTestPgDatabase({empty:true});
  t.after(close);
  await db.exec(`CREATE TABLE captures(id TEXT PRIMARY KEY);
    CREATE TABLE ephemeral_queue(id TEXT PRIMARY KEY);
    CREATE INDEX ephemeral_idx ON captures(id);
    CREATE FUNCTION generated_insert() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RETURN NEW; END $$;
    CREATE TRIGGER ephemeral_trg AFTER INSERT ON captures FOR EACH ROW EXECUTE FUNCTION generated_insert()`);
  const snapshot=()=>collectSchemaSnapshot(db,'8',new Set(['captures']));
  const before=await snapshot();
  await db.exec('DROP TRIGGER ephemeral_trg ON captures; DROP INDEX ephemeral_idx; DROP TABLE ephemeral_queue; CREATE TABLE new_derived_cache(id TEXT PRIMARY KEY)');
  assert.equal(schemaComparisonError(compareSchemaSnapshots(before,await snapshot())),undefined);
  await assert.rejects(collectSchemaSnapshot(db,'8',new Set(['captures','missing_core_table'])),/missing_core_table/);
  await db.exec('ALTER TABLE captures ADD CONSTRAINT nonempty CHECK (length(id)>0)');
  assert.deepEqual(compareSchemaSnapshots(before,await snapshot()).changed.map(row=>row.name),['captures']);
});

test('G3-07: an epoch change ignores the old snapshot and compares against the new epoch',()=>{
  const oldSnapshot=generatedSnapshot('7',[table('generated_table','CREATE TABLE generated_table(id TEXT)')]);
  const current=generatedSnapshot('8',[table('generated_table','CREATE TABLE generated_table(id TEXT,added TEXT)')]);
  const reset=compareSchemaSnapshots(oldSnapshot,current);
  assert.equal(reset.epochChanged,true);assert.deepEqual(reset.changed,[]);assert.deepEqual(reset.removed,[]);assert.deepEqual(reset.added,[]);
  assert.match(schemaComparisonError(reset)!,/backend_epoch 7/);assert.match(schemaComparisonError(reset)!,/backend_epoch 8/);
  const freshSnapshot=generatedSnapshot('8',[table('generated_table','CREATE TABLE generated_table(id TEXT)')]);
  assert.deepEqual(compareSchemaSnapshots(freshSnapshot,current).changed.map(objectLabel),['table:generated_table']);
});

test('G3-08: update mode refuses to write a changed existing fingerprint under the same epoch',t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-schema-snapshot-update-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const path=join(directory,'schema-fingerprint.json');
  const previous=generatedSnapshot('7',[
    table('generated_existing','CREATE TABLE generated_existing(id TEXT)'),
    {type:'index',name:'generated_index',sql:'CREATE INDEX generated_index ON generated_existing(id)'},
  ]);
  writeFileSync(path,`${JSON.stringify(previous,null,2)}\n`);
  const current=generatedSnapshot('7',[
    table('generated_existing','CREATE TABLE generated_existing(id TEXT,changed TEXT)'),
    {type:'index',name:'generated_index',sql:'CREATE INDEX generated_index ON generated_existing(id)'},
    table('generated_new','CREATE TABLE generated_new(id TEXT)'),
  ]);
  const previousEnvironment=process.env[UPDATE_ENV];
  process.env[UPDATE_ENV]='1';
  try{
    assert.throws(()=>updateSchemaSnapshot(path,previous,current),error=>{
      const message=String((error as Error).message);
      return /Refusing to update/.test(message)&&/table:generated_existing/.test(message)&&/bump backend_epoch/.test(message);
    });
  }finally{
    if(previousEnvironment===undefined)delete process.env[UPDATE_ENV];
    else process.env[UPDATE_ENV]=previousEnvironment;
  }
  assert.deepEqual(JSON.parse(readFileSync(path,'utf8')),previous,'The refused update must leave the snapshot untouched');
});

test('G3 update: update mode appends new objects and resets the snapshot for a new epoch',t=>{
  const directory=mkdtempSync(join(tmpdir(),'mote-schema-snapshot-reset-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const path=join(directory,'schema-fingerprint.json');
  const previous=generatedSnapshot('7',[table('generated_existing','CREATE TABLE generated_existing(id TEXT)')]);
  writeFileSync(path,`${JSON.stringify(previous,null,2)}\n`);
  const addition=generatedSnapshot('7',[
    table('generated_existing','CREATE TABLE generated_existing(id TEXT)'),
    table('generated_new','CREATE TABLE generated_new(id TEXT)'),
  ]);
  updateSchemaSnapshot(path,previous,addition);
  assert.deepEqual(JSON.parse(readFileSync(path,'utf8')),addition);
  const nextEpoch=generatedSnapshot('8',[table('generated_existing','CREATE TABLE generated_existing(id TEXT,added TEXT)')]);
  updateSchemaSnapshot(path,addition,nextEpoch);
  assert.deepEqual(JSON.parse(readFileSync(path,'utf8')),nextEpoch);
});
