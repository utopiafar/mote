import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EvidenceStore as Store } from '../src/evidence-store.js';
import { ConfigService } from '../src/config-service.js';
import { audioConfigDomain, identityConfigDomain, registerBuiltinDomains } from '../src/config.js';
import { flushConfigDomainUpdates } from '../src/config-migration.js';
import { createAuxiliaryAsrPlugin } from '../src/plugins/auxiliary-asr.js';
import { TranscriptRefinementService } from '../src/transcript-refinement.js';
import { VoiceprintService } from '../src/voiceprints.js';
import { OwnerIdentityService } from '../src/owner-identity.js';
import { configGet, configSet, configValidate } from '../../../scripts/config-cli.js';

const repoRoot = resolve(fileURLToPath(new URL('../../../', import.meta.url)));

function makeDir(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'mote-config-ssot-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const SAMPLE_YAML = `# Top-level header comment preserved across saves
version: 1
revision: 0
server:
  host: 127.0.0.1
  port: 47832
storage:
  dataDir: ./data
# Audio settings comment
audio:
  refinement:
    mode: auto # inline refinement comment
`;

// Epoch 8 refuses the old profile intact. Verify both sides of the former
// one-time migration: no destructive import, then native domain persistence.
test('T5-2-01 refuses legacy audio and identity tables without rewriting hotwords or YAML',async t=>{
  const dir=makeDir(t),path=join(dir,'mote.sqlite'),yaml=join(dir,'mote.yaml');
  writeFileSync(yaml,SAMPLE_YAML,{mode:0o600});
  const {DatabaseSync}=await import('node:sqlite');
  const legacy=new DatabaseSync(path);
  try{legacy.exec(`
    CREATE TABLE audio_auxiliary_asr_config(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO audio_auxiliary_asr_config VALUES('enabled','true'),('endpoint','http://127.0.0.1:9199/asr'),('engine','Custom-ASR');
    CREATE TABLE audio_refinement_settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO audio_refinement_settings VALUES('mode','always');
    CREATE TABLE voiceprint_settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO voiceprint_settings VALUES('enabled','false');
    CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    INSERT INTO settings VALUES('owner-identity-profile-v1','{"version":2,"canonicalName":"Alex","confirmed":true}');
    CREATE TABLE hotword_entries(id TEXT PRIMARY KEY,term TEXT NOT NULL);
    INSERT INTO hotword_entries VALUES('hw1','Mote');
  `);}finally{legacy.close();}
  const original=readFileSync(path);
  for(let attempt=0;attempt<2;attempt++){
    await assert.rejects(Store.open(dir,{databaseUrl:''}),{code:'MOTE_EPOCH8_SQLITE_ARCHIVE_REQUIRED',statusCode:409});
    assert.deepEqual(readFileSync(path),original);
    assert.equal(readFileSync(yaml,'utf8'),SAMPLE_YAML);
  }
});

test('T5-2-01 audio and identity persist in ConfigService, hotwords in PostgreSQL',async t=>{
  const dir=makeDir(t),yamlPath=join(dir,'mote.yaml');
  writeFileSync(yamlPath,SAMPLE_YAML,{mode:0o600});
  const store=await openTestStore(join(dir,'data'));
  t.after(()=>store.close());
  await store.db
    .run("INSERT INTO hotword_entries(id,term,normalized_term,phonetic_key,source,created_at,updated_at) VALUES('hw1','Mote','mote','mt','manual','2026-10-01T00:00:00Z','2026-10-01T00:00:00Z')");

  const configService = new ConfigService({ path: yamlPath });
  registerBuiltinDomains(configService);
  await configService.initialize();
  t.after(() => configService.close());

  await configService.updateMany({
    audio:{auxiliaryAsr:{enabled:true,endpoint:'http://127.0.0.1:9199/asr',engine:'Custom-ASR'},
      refinement:{mode:'always'},voiceprint:{enabled:false}},
    identity:{version:2,canonicalName:'Alex',aliases:['Al'],confirmed:true},
  },configService.revision);

  const aux = createAuxiliaryAsrPlugin(configService);
  const ref = new TranscriptRefinementService(store, undefined, aux.port, configService);
  const vp = new VoiceprintService(store, configService);
  const idSvc = new OwnerIdentityService(store, { voiceprints: vp, configService });

  await idSvc.initialize();
  for (const tbl of ['audio_auxiliary_asr_config', 'audio_refinement_settings', 'voiceprint_settings']) {
    assert.equal(await store.db.get("SELECT 1 FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname=$1", [tbl]), undefined, `${tbl} must stay dropped`);
  }
  assert.equal(Number((await store.db.get('SELECT count(*) n FROM hotword_entries') as { n: number }).n), 1, 'hotwords remain in PostgreSQL');

  assert.equal((await aux.port.state()).enabled, true);
  assert.equal((await aux.port.state()).endpoint, 'http://127.0.0.1:9199/asr');
  assert.equal((await aux.port.state()).engine, 'Custom-ASR');
  assert.equal(await ref.mode(), 'always');
  assert.equal(await vp.isEnabled(), false);
  assert.equal(idSvc.get().canonicalName, 'Alex');
  assert.equal(idSvc.get().confirmed, true);

  // Mutating through services updates ConfigService and preserves YAML comments!
  await ref.setMode('manual');
  await vp.setEnabled(true);
  await aux.port.configure({ engine: 'Updated-ASR' });
  await flushConfigDomainUpdates(configService);

  const diskYaml = readFileSync(yamlPath, 'utf8');
  assert.match(diskYaml, /Top-level header comment preserved across saves/);
  assert.match(diskYaml, /Audio settings comment/);
  assert.equal(configService.current(audioConfigDomain).refinement.mode, 'manual');
  assert.equal(configService.current(audioConfigDomain).voiceprint.enabled, true);
  assert.equal(configService.current(audioConfigDomain).auxiliaryAsr.engine, 'Updated-ASR');
  assert.equal(configService.current(identityConfigDomain).canonicalName, 'Alex');
  const revision=configService.revision;
  await configService.close();
  const reopened=new ConfigService({path:yamlPath});
  registerBuiltinDomains(reopened);
  await reopened.initialize();
  t.after(()=>reopened.close());
  assert.equal(reopened.revision,revision);
  assert.equal(reopened.current(identityConfigDomain).canonicalName,'Alex');
  assert.equal(reopened.current(audioConfigDomain).auxiliaryAsr.engine,'Updated-ASR');
  assert.deepEqual(await store.db.all('SELECT id,term FROM hotword_entries'),[{id:'hw1',term:'Mote'}]);
});

test('T5-2-02 mote config get/set/validate preserves comments, rejects invalid values & literal secrets, and redacts secrets', t => {
  const dir = makeDir(t);
  const yamlPath = join(dir, 'mote.yaml');
  writeFileSync(yamlPath, SAMPLE_YAML, { mode: 0o600 });

  assert.equal(configValidate(yamlPath).valid, true);
  assert.equal(configGet(yamlPath, 'audio.refinement.mode'), 'auto');

  const updated = configSet(yamlPath, 'audio.refinement.mode', '"off"');
  assert.equal(updated.value, 'off');
  assert.equal(updated.revision, 1);
  assert.equal(configGet(yamlPath, 'audio.refinement.mode'), 'off');

  const afterSet = readFileSync(yamlPath, 'utf8');
  assert.match(afterSet, /Top-level header comment preserved across saves/);
  assert.match(afterSet, /Audio settings comment/);

  // Invalid enum value is rejected without touching disk
  assert.throws(() => configSet(yamlPath, 'audio.refinement.mode', '"bogus-mode"'));
  assert.equal(readFileSync(yamlPath, 'utf8'), afterSet);

  // Literal secret value is rejected without touching disk
  assert.throws(() => configSet(yamlPath, 'models.deployment.apiKey', '"sk-live-secret"'), /literal secret/i);
  assert.throws(() => configSet(yamlPath, 'audio.auxiliaryAsr.apiKey', '"aux-secret"'), /literal secret/i);
  assert.equal(readFileSync(yamlPath, 'utf8'), afterSet);

  // ${ENV_VAR} reference is accepted and validated
  configSet(yamlPath, 'audio.auxiliaryAsr.apiKey', '"${MOTE_AUX_ASR_API_KEY}"', { MOTE_AUX_ASR_API_KEY: 'fixture-val' });
  assert.equal(configValidate(yamlPath, { MOTE_AUX_ASR_API_KEY: 'fixture-val' }).valid, true);

  // CLI wrapper via scripts/mote.mjs
  const out = execFileSync(process.execPath, ['scripts/mote.mjs', 'config', 'get', 'audio.refinement.mode', '--file', yamlPath], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, MOTE_AUX_ASR_API_KEY: 'fixture-val' },
  });
  assert.equal(JSON.parse(out.trim()), 'off');
});

test('T5-2-03 mote config CLI reads Epoch 8 server.legacySynchronousQuery cleanly, drops it on normal set, and rejects setting it', t => {
  const dir = makeDir(t);
  const yamlPath = join(dir, 'mote.yaml');
  const legacyYaml = SAMPLE_YAML.replace('  port: 47832\n', '  port: 47832\n  legacySynchronousQuery: true\n');
  writeFileSync(yamlPath, legacyYaml, { mode: 0o600 });

  assert.equal(configValidate(yamlPath).valid, true);
  assert.equal(configGet(yamlPath, 'server.legacySynchronousQuery'), undefined);
  assert.equal(configGet(yamlPath, 'server.port'), 47832);

  assert.throws(() => configSet(yamlPath, 'server.legacySynchronousQuery', 'true'));
  assert.throws(() => configSet(yamlPath, 'server.legacySynchronousQuery', 'false'));
  assert.equal(readFileSync(yamlPath, 'utf8'), legacyYaml);

  const updated = configSet(yamlPath, 'audio.refinement.mode', '"off"');
  assert.equal(updated.value, 'off');
  const saved = readFileSync(yamlPath, 'utf8');
  assert.match(saved, /Top-level header comment preserved across saves/);
  assert.equal(saved.includes('legacySynchronousQuery'), false);
  assert.equal(configValidate(yamlPath).valid, true);
});
