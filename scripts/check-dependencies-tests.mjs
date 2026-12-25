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
    await writeFile(join(root,'package.json'),'{}');
    await mkdir(join(root,'official-plugins/example'),{recursive:true});
    await writeFile(join(root,'official-plugins/example/plugin.mjs'),`
      async function scan(ctx,pin){
        if(ctx.sources.getSource('example').enabled)ctx.sources.update('example',{enabled:false});
        ctx.state.compareAndSet('scan',null,{});
        pin.current();
        const reads=ctx.sources,{get:load}=ctx.state;
        if(reads.getItem('example','id'))load('scan');
        ctx.sources['resetCoverage']('example');
        const get=ctx.sources.getSource,{sources:links}=ctx;
        if(get('id'))links.update('id',{});
        ctx['sources'].getSource('id');
        const {db:driver}=ctx;
        driver['db'];
        return ctx.sources.getItem('example','ok');
      }`);
    await writeFile(join(root,'apps/server/src/connection-services.ts'),"import {Client} from 'pg'; store.db.get('SELECT id FROM sources');");
    await writeFile(join(root,'apps/server/src/assistant-followup.ts'),"const obsolete = store['db'];");
    await writeFile(join(root,'apps/server/src/managed-calendar.ts'),"const raw = 'SELECT id FROM action_proposals';");
    await writeFile(join(root,'apps/server/src/usage.ts'),"const raw = 'SELECT json FROM model_usage';");
    await mkdir(join(root,'apps/server/src/plugins'),{recursive:true});
    await writeFile(join(root,'apps/server/src/plugins/plugin-card-context.ts'),"import type {PgDatabase} from '../pg-database.js';");
    await writeFile(join(root,'apps/server/src/conversation-queue.ts'),"const exists = await store.db.get('SELECT id FROM query_runs');");
    await writeFile(join(root,'apps/server/src/conversation-steering.ts'),"const receipt = 'SELECT request_hash FROM query_runs';");
    await mkdir(join(root,'apps/server/test'),{recursive:true});
    await writeFile(join(root,'apps/server/test/unsafe.test.ts'),'await runtime.restoreDatabase(dump);');
    await writeFile(join(root,'apps/server/src/unsafe.ts'),"await db.run('DELETE FROM assets WHERE hash=$1');await db.get('SELECT fence FROM jobs WHERE id=$1');");
    const bad = run();
    assert.match(bad.stderr,/gate-5:vault.*unsafe.test.ts.*restoreDatabase/);
    assert.match(bad.stderr,/gate-5:vault.*unsafe.ts.*DELETE FROM assets/);
    assert.match(bad.stderr,/gate-6:authority.*unsafe.ts.*executionFence/);
    assert.match(bad.stderr,/gate-4:domain-boundary.*missing.*central-kotlin-contract/);
    assert.match(bad.stderr,/gate-4:domain-boundary.*missing.*tsconfig.central-fixtures/);
    assert.match(bad.stderr,/gate-4:domain-boundary.*plugin-card-context.*storage import or SQL/);
    assert.match(bad.stderr,/gate-4:domain-boundary.*conversation-queue.*raw storage access/);
    assert.match(bad.stderr,/gate-4:domain-boundary.*conversation-steering.*storage import or SQL/);
    assert.match(bad.stderr,/gate-4:domain-boundary.*usage\.ts.*storage import or SQL/);
    for(const call of ['getSource','update','compareAndSet','current'])assert.ok(bad.stderr.includes('await or return ')&&bad.stderr.includes('.'+call),bad.stderr);
    for(const access of ['reads.getItem','load',"ctx.sources['resetCoverage']",'get','links.update',"ctx['sources'].getSource"])assert.ok(bad.stderr.includes('await or return '+access),bad.stderr);
    assert.doesNotMatch(bad.stderr,/await or return ctx.sources.getItem/);
    assert.match(bad.stderr,/gate-4:domain-boundary.*connection-services.*storage import/);
    assert.match(bad.stderr,/gate-4:domain-boundary.*raw storage access/);
    assert.match(bad.stderr,/gate-4:domain-boundary.*assistant-followup.*raw storage access/);
    assert.match(bad.stderr,/gate-4:domain-boundary.*managed-calendar.*storage import or SQL/);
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
