import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_EVENT_LOOP_BUDGET_MS, scheduleNextTick, yieldTurn } from '../src/event-loop-yield.js';
import { EvidenceStore } from '../src/evidence-store.js';
import { installUnifiedStorageSchema } from '../src/unified-storage.js';

function busyWaitMs(ms: number) {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    // intentional synchronous slice to exhaust the event-loop yield budget
  }
}

test('yieldTurn escalates to setTimeout(0) once the shared turn budget is exhausted', async () => {
  assert.equal(DEFAULT_EVENT_LOOP_BUDGET_MS, 15);
  let timerFired = false;
  let timerFiredAtIteration = -1;
  const timer = setTimeout(() => {
    timerFired = true;
  }, 0);
  try {
    // Prime a burst, then run continuous 2ms synchronous slices separated by
    // yieldTurn. A pure setImmediate chain would starve pending timer/poll turns;
    // once the 15ms burst budget expires, yieldTurn escalates to setTimeout(0).
    await yieldTurn();
    for (let i = 0; i < 40; i++) {
      busyWaitMs(2);
      await yieldTurn();
      if (timerFired) {
        timerFiredAtIteration = i;
        break;
      }
    }
  } finally {
    clearTimeout(timer);
  }
  assert.ok(timerFired, 'pending timer callback should not be starved by yieldTurn');
  assert.ok(timerFiredAtIteration <= 15, `expected timer to fire promptly, fired at iteration ${timerFiredAtIteration}`);
});

test('yieldTurn keeps resolving under mock.timers setTimeout during a sustained burst', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await yieldTurn();
    busyWaitMs(20);
    await yieldTurn();
  } finally {
    t.mock.timers.reset();
  }
});

test('yieldTurn honors AbortSignal and scheduleNextTick can be cancelled', async () => {
  const preAborted = new AbortController();
  preAborted.abort(new Error('already-aborted'));
  await assert.rejects(() => yieldTurn(undefined, { signal: preAborted.signal }), /already-aborted/);

  const controller = new AbortController();
  busyWaitMs(20);
  const pending = yieldTurn(undefined, { signal: controller.signal });
  controller.abort(new Error('cancelled-mid-yield'));
  await assert.rejects(() => pending, /cancelled-mid-yield/);

  let ran = false;
  const cancel = scheduleNextTick(() => {
    ran = true;
  }, 0);
  cancel();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(ran, false);
});

test('Clean v2 json_each batch lookups drive from json_each/PK instead of scanning multi-kind tables', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-plan-test-'));
  const store = new EvidenceStore(dir, { dataDir: dir });
  try {
    const db: DatabaseSync = store.db;
    installUnifiedStorageSchema(db);
    const now = new Date().toISOString();
    const insertMs = db.prepare(
      'INSERT INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
    );
    const insertEl = db.prepare(
      'INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES(?,?,?,?,?,?,?)',
    );
    db.exec('BEGIN IMMEDIATE');
    try {
      for (let i = 0; i < 400; i++) {
        const anchor = `anchor-${i}`;
        insertMs.run(`me:${anchor}`, `mat-${i % 20}`, 'material_evidence', 'rev-1', anchor, '{"block_id":"b0"}', 1, now, now);
        insertEl.run('material_anchor', anchor, 'item', `item-${i}`, 'evidence', '{}', now);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    const encoded = JSON.stringify(['anchor-1', 'anchor-2', 'anchor-3']);
    const plan = (sql: string) =>
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(encoded) as Array<{ detail: string }>).map(r => r.detail);

    const cases: Array<{ name: string; sql: string; mustMatch: RegExp[]; mustNotMatch: RegExp[] }> = [
      {
        name: 'materials contextsForEvidence anchors',
        sql: "SELECT e.content_text AS id,e.item_id AS material_id FROM json_each(?) wanted CROSS JOIN material_state e ON e.id='me:'||wanted.value AND e.kind='material_evidence'",
        mustMatch: [/^SCAN wanted VIRTUAL TABLE/, /SEARCH e USING INDEX sqlite_autoindex_material_state_1 \(id=\?\)/],
        mustNotMatch: [/material_state_kind/],
      },
      {
        name: 'materials contextsForEvidence evidence_links',
        sql: "SELECT d.owner_id,d.target_id FROM json_each(?) wanted CROSS JOIN evidence_links d ON d.owner_type='material_anchor' AND d.owner_id=wanted.value AND d.target_type='item' AND d.role='evidence'",
        mustMatch: [/^SCAN wanted VIRTUAL TABLE/, /SEARCH d USING .*owner_type=\? AND owner_id=\?/],
        mustNotMatch: [/evidence_links_owner_role \(owner_type=\?\)/],
      },
      {
        name: 'evidence-reader contextDependenciesAllowed anchors',
        sql: "SELECT e.content_text FROM json_each(?) wanted CROSS JOIN material_state e ON e.id='me:'||wanted.value AND e.kind='material_evidence' CROSS JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head' CROSS JOIN material_state r ON r.id='mr:'||e.item_id||'@'||e.revision AND r.kind='material_revision' WHERE h.current=1",
        mustMatch: [/^SCAN wanted VIRTUAL TABLE/, /SEARCH e USING INDEX sqlite_autoindex_material_state_1 \(id=\?\)/],
        mustNotMatch: [/material_state_kind/],
      },
      {
        name: 'file-attachments fileAttachmentVersions',
        sql: "SELECT wanted.value FROM json_each(?) wanted CROSS JOIN file_control_state v ON v.kind='file_version' AND v.id IN ('fv:'||wanted.value,(SELECT 'fv:'||item_id FROM item_chunks WHERE id=wanted.value AND json_extract(metadata_json,'$.artifact_id') IS NOT NULL))",
        mustMatch: [/^SCAN wanted VIRTUAL TABLE/, /SEARCH v USING INDEX sqlite_autoindex_file_control_state_1 \(id=\?\)/],
        mustNotMatch: [/file_control_state_kind/],
      },
      {
        name: 'file-evidence browseFilePreviewMetadata',
        sql: "SELECT v.item_id FROM json_each(?) wanted CROSS JOIN file_control_state v ON v.id='fv:'||wanted.value AND v.kind='file_version'",
        mustMatch: [/^SCAN wanted VIRTUAL TABLE/, /SEARCH v USING INDEX sqlite_autoindex_file_control_state_1 \(id=\?\)/],
        mustNotMatch: [/file_control_state_kind/],
      },
      {
        name: 'evidence-reader memorySourceRevokedIds',
        sql: "SELECT DISTINCT d.owner_id FROM json_each(?) wanted CROSS JOIN evidence_links d ON d.owner_type='memory' AND d.owner_id=wanted.value AND d.target_type IN ('item','capture') AND d.role='evidence'",
        mustMatch: [/^SCAN wanted VIRTUAL TABLE/, /SEARCH d USING .*owner_type=\? AND owner_id=\?/],
        mustNotMatch: [/evidence_links_owner_role \(owner_type=\?\)/],
      },
      {
        name: 'evidence-store invalidate material_evidence UPDATE (+kind)',
        sql: "UPDATE material_state SET current=0 WHERE +kind='material_evidence' AND current=1 AND id IN (SELECT 'me:'||value FROM json_each(?))",
        mustMatch: [/SEARCH material_state USING INDEX sqlite_autoindex_material_state_1 \(id=\?\)/],
        mustNotMatch: [/material_state_kind/],
      },
      {
        name: 'evidence_links capture reverse lookup (+owner_type)',
        sql: "SELECT DISTINCT json_extract(metadata_json,'$.material_id') FROM evidence_links WHERE +owner_type='material_rev' AND target_type='capture' AND target_id IN (SELECT 'capture:'||value FROM json_each(?))",
        mustMatch: [/SEARCH evidence_links USING INDEX evidence_links_target \(target_type=\? AND target_id=\?\)/],
        mustNotMatch: [/PRIMARY KEY \(owner_type=\?\)/],
      },
    ];

    for (const c of cases) {
      const details = plan(c.sql);
      const joined = details.join(' | ');
      for (const rx of c.mustMatch) {
        assert.ok(details.some(d => rx.test(d)), `${c.name}: expected ${rx} in [${joined}]`);
      }
      for (const rx of c.mustNotMatch) {
        assert.ok(!details.some(d => rx.test(d)), `${c.name}: unexpected ${rx} in [${joined}]`);
      }
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
