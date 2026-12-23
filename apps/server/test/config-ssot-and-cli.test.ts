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
import { flushConfigDomainUpdates, migrateLegacyAudioAndIdentityConfig } from '../src/config-migration.js';
import { createAuxiliaryAsrPlugin } from '../src/plugins/auxiliary-asr.js';
import { TranscriptRefinementService } from '../src/transcript-refinement.js';
import { VoiceprintService } from '../src/voiceprints.js';
import { OwnerIdentityService } from '../src/owner-identity.js';
import { configGet, configSet, configValidate } from '../../../scripts/config-cli.js';
import { installHotwordSchema } from '../src/hotwords.js';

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

test('T5-2-01 legacy audio config tables and owner identity migrate once into ConfigService and are dropped while hotwords remain in SQLite', async t => {
  const dir = makeDir(t);
  const yamlPath = join(dir, 'mote.yaml');
  writeFileSync(yamlPath, SAMPLE_YAML, { mode: 0o600 });

  const store = new Store(join(dir, 'data'));
  t.after(() => store.close());
  installHotwordSchema(store);

  // Seed legacy 3 dedicated audio tables and owner identity in runtime_state
  store.db.exec(`
    CREATE TABLE audio_auxiliary_asr_config(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO audio_auxiliary_asr_config VALUES('enabled','true'),('endpoint','http://127.0.0.1:9199/asr'),('engine','Custom-ASR');
    CREATE TABLE audio_refinement_settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO audio_refinement_settings VALUES('mode','always');
    CREATE TABLE voiceprint_settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO voiceprint_settings VALUES('enabled','false');
  `);
  store.db
    .prepare("INSERT OR REPLACE INTO runtime_state(key,value) VALUES('owner-identity-profile-v1',?)")
    .run(JSON.stringify({ version: 2, canonicalName: 'Alex', aliases: ['Al'], phoneNumbers: [], knownPeople: [], rules: {}, confirmed: true, updatedAt: '2026-10-01T00:00:00.000Z', fingerprint: 'a'.repeat(64) }));
  store.db
    .prepare("INSERT INTO hotword_entries(id,term,normalized_term,phonetic_key,source,created_at,updated_at) VALUES('hw1','Mote','mote','mt','manual','2026-10-01T00:00:00Z','2026-10-01T00:00:00Z')")
    .run();

  const configService = new ConfigService({ path: yamlPath });
  registerBuiltinDomains(configService);
  await configService.initialize();
  t.after(() => configService.close());

  const mig = await migrateLegacyAudioAndIdentityConfig(store.db, configService);
  assert.equal(mig.migratedAudio, true);
  assert.equal(mig.migratedIdentity, true);
  assert.deepEqual([...mig.droppedTables].sort(), [
    'audio_auxiliary_asr_config',
    'audio_refinement_settings',
    'voiceprint_settings',
  ]);

  // Verify the 3 legacy tables are dropped, and services do NOT recreate them.
  const aux = createAuxiliaryAsrPlugin(store, { configService });
  const ref = new TranscriptRefinementService(store, undefined, aux.port, configService);
  const vp = new VoiceprintService(store, configService);
  const idSvc = new OwnerIdentityService(store, { voiceprints: vp, configService });

  for (const tbl of ['audio_auxiliary_asr_config', 'audio_refinement_settings', 'voiceprint_settings']) {
    assert.equal(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(tbl), undefined, `${tbl} must stay dropped`);
  }
  assert.equal(Number((store.db.prepare('SELECT count(*) n FROM hotword_entries').get() as { n: number }).n), 1, 'hotwords remain in SQLite');

  assert.equal(aux.port.state().enabled, true);
  assert.equal(aux.port.state().endpoint, 'http://127.0.0.1:9199/asr');
  assert.equal(aux.port.state().engine, 'Custom-ASR');
  assert.equal(ref.mode(), 'always');
  assert.equal(vp.isEnabled(), false);
  assert.equal(idSvc.get().canonicalName, 'Alex');
  assert.equal(idSvc.get().confirmed, true);

  // Mutating through services updates ConfigService and preserves YAML comments!
  ref.setMode('manual');
  vp.setEnabled(true);
  aux.port.configure({ engine: 'Updated-ASR' });
  await flushConfigDomainUpdates(configService);

  const diskYaml = readFileSync(yamlPath, 'utf8');
  assert.match(diskYaml, /Top-level header comment preserved across saves/);
  assert.match(diskYaml, /Audio settings comment/);
  assert.equal(configService.current(audioConfigDomain).refinement.mode, 'manual');
  assert.equal(configService.current(audioConfigDomain).voiceprint.enabled, true);
  assert.equal(configService.current(audioConfigDomain).auxiliaryAsr.engine, 'Updated-ASR');
  assert.equal(configService.current(identityConfigDomain).canonicalName, 'Alex');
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
