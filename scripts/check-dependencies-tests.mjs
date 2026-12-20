import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

test('dev dependency check reports missing packages and accepts hoisted, types-only and unbuilt workspace packages', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mote-dependencies-'));
  try {
    const workspace = join(root, 'apps/server');
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, 'package.json'), JSON.stringify({
      name: '@fixture/server', dependencies: { '@fixture/runtime': '1', '@fixture/shared': '1' },
      devDependencies: { '@types/fixture': '1' },
    }));
    const run = () => spawnSync(process.execPath, [fileURLToPath(new URL('./check-dependencies.mjs', import.meta.url))], { cwd: workspace, encoding: 'utf8' });
    const missing = run();
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /@fixture\/runtime, @fixture\/shared, @types\/fixture/);
    assert.match(missing.stderr, /npm ci from the repository root/);
    for (const name of ['@fixture/runtime', '@types/fixture']) {
      const directory = join(root, 'node_modules', name);
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, 'package.json'), JSON.stringify({ name, exports: {} }));
    }
    const shared = join(root, 'packages/shared');
    await mkdir(shared, { recursive: true });
    await writeFile(join(shared, 'package.json'), JSON.stringify({ name: '@fixture/shared', main: 'dist/index.js' }));
    await symlink(shared, join(root, 'node_modules/@fixture/shared'), 'dir');
    const installed = run();
    assert.equal(installed.status, 0, installed.stderr);
    assert.equal(installed.stderr, '');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('architecture gates reject business triggers, ambient fields in persistence, and retired v1 tables while allowing pure FTS5 triggers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mote-arch-gate-'));
  const script = fileURLToPath(new URL('./check-dependencies.mjs', import.meta.url));
  const run = () => spawnSync(process.execPath, [script, '--architecture', `--root=${root}`], { encoding: 'utf8' });
  try {
    await mkdir(join(root, 'apps/server/src'), { recursive: true });
    await mkdir(join(root, 'packages/shared/src'), { recursive: true });
    await writeFile(join(root, 'apps/server/src/unified-storage.ts'), `
      // comment mentioning ownerIdentity and captures is ignored
      export const sql = \`
        DROP TRIGGER IF EXISTS captures_fts_insert;
        DROP TABLE IF EXISTS captures;
        DROP TABLE IF EXISTS settings;
        CREATE TRIGGER IF NOT EXISTS items_v2_fts_ai AFTER INSERT ON items BEGIN SELECT 1; END;
        CREATE TRIGGER IF NOT EXISTS memories_fts_unified_insert AFTER INSERT ON memories BEGIN SELECT 1; END;
        SELECT * FROM material_state WHERE kind='material_evidence';
      \`;
    `);
    await writeFile(join(root, 'apps/server/src/context-annotations.ts'), 'export const ok = 1;\n');
    await writeFile(join(root, 'packages/shared/src/material-context.ts'), 'export const attributionContextSchema = z.object({ ownerRelation: z.string() });\n');
    await writeFile(join(root, 'packages/shared/src/fingerprints.ts'), `
      export interface ContentHashInput { text?: string; }
      export function computeContentHash(input: ContentHashInput) { return input.text ?? ''; }
      export interface InputStampInput { contentHash: string; }
      export function computeInputStamp(input: InputStampInput) { return input.contentHash; }
      export interface AmbientContextSlice { ownerIdentity?: unknown; }
    `);
    const clean = run();
    assert.equal(clean.status, 0, clean.stderr);

    await writeFile(join(root, 'apps/server/src/bad.ts'), `
      const a = "CREATE TRIGGER biz_cascade AFTER DELETE ON items BEGIN DELETE FROM memories; END;";
      const b = "SELECT id FROM captures WHERE id=?";
      const c = "UPDATE settings SET value='x' WHERE key='k'";
      const d = "CREATE TABLE file_versions(capture_id TEXT)";
      const e = "SELECT * FROM material_heads JOIN item_artifacts ON 1=1";
      const f = hasTable(db, 'memory_dependencies');
    `);
    await writeFile(join(root, 'apps/server/src/context-annotations.ts'), 'export const bad = { voiceprintSpeakers: [] };\n');
    await writeFile(join(root, 'packages/shared/src/fingerprints.ts'), `
      export interface ContentHashInput { text?: string; callParticipantContext?: unknown; }
      export function computeContentHash(input: ContentHashInput) { return input.text ?? ''; }
      export interface InputStampInput { contentHash: string; }
      export function computeInputStamp(input: InputStampInput) { return input.contentHash; }
    `);
    const bad = run();
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /gate-1:zero-business-triggers.*biz_cascade/);
    assert.match(bad.stderr, /gate-2:ambient-isolation.*voiceprintSpeakers/);
    assert.match(bad.stderr, /gate-2:ambient-isolation.*callParticipantContext/);
    assert.match(bad.stderr, /gate-3:single-track-v2.*"captures"/);
    assert.match(bad.stderr, /gate-3:single-track-v2.*"settings"/);
    assert.match(bad.stderr, /gate-3:single-track-v2.*"file_versions"/);
    assert.match(bad.stderr, /gate-3:single-track-v2.*"material_heads"/);
    assert.match(bad.stderr, /gate-3:single-track-v2.*"item_artifacts"/);
    assert.match(bad.stderr, /gate-3:single-track-v2.*"memory_dependencies"/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('performance gates reject raw setImmediate and new large-table JSON scans while allowing centralized yields and ratchet decreases', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mote-perf-arch-gate-'));
  const script = fileURLToPath(new URL('./check-dependencies.mjs', import.meta.url));
  const run = () => spawnSync(process.execPath, [script, '--architecture', `--root=${root}`], { encoding: 'utf8' });
  try {
    const source = join(root, 'apps/server/src');
    await mkdir(source, { recursive: true });
    await writeFile(join(source, 'event-loop-yield.ts'), `
      export const yieldTurn = () => new Promise(resolve => setImmediate(resolve));
    `);
    await writeFile(join(source, 'memory.ts'), `
      // A registered file may reduce its baseline (28 here) to one.
      export const legacy = "SELECT id FROM memories WHERE json_extract(json,'$.kind')=?";
    `);
    await writeFile(join(source, 'safe.ts'), `
      // setImmediate() in a comment and JSON on another table are not violations.
      export const ordinary = "SELECT payload FROM items WHERE id=?";
      export const unrelated = "SELECT json_extract(payload,'$.kind') FROM plugin_kv";
    `);
    const clean = run();
    assert.equal(clean.status, 0, clean.stderr);
    assert.match(clean.stdout, /no-raw-setImmediate/);
    assert.match(clean.stdout, /no-new-hot-json-scan/);

    await writeFile(join(source, 'bad-performance.ts'), `
      export const later = () => new Promise(resolve => setImmediate(resolve));
      export const scan = "SELECT id FROM items WHERE json_extract(payload_json,'$.kind')=?";
    `);
    const bad = run();
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /gate-4:no-raw-setImmediate.*bad-performance\.ts/);
    assert.match(bad.stderr, /gate-5:no-new-hot-json-scan.*bad-performance\.ts.*increased from 0 to 1/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
