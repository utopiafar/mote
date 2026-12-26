import {createTestPgDatabase} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { DEFAULT_EVENT_LOOP_BUDGET_MS, scheduleNextTick, yieldTurn } from '../src/event-loop-yield.js';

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

test('bounded evidence batches probe native identity indexes instead of scanning multi-kind tables', async t => {
  const {db, close} = await createTestPgDatabase();
  t.after(close);
  // SQLite json_each and forced join order become input arrays or JSONB
  // record sets. Exercise the planner without disabling sequential scans.
  await db.exec(`
    INSERT INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
      SELECT 'me:anchor-'||n,'mat-'||n,'material_evidence','1','anchor-'||n,'{"block_id":"b0"}',true,now(),now()
        FROM generate_series(1,12000) n;
    INSERT INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
      SELECT 'mh:mat-'||n,'mat-'||n,'material_head','1','source','{}',true,now(),now() FROM generate_series(1,12000) n;
    INSERT INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
      SELECT 'mr:mat-'||n||'@1','mat-'||n,'material_revision','1','','{"sequence":1}',true,now(),now() FROM generate_series(1,12000) n;
    INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role)
      SELECT owner,'anchor-'||n,CASE WHEN owner='material_rev' THEN 'capture' ELSE 'item' END,'item-'||n,'evidence'
        FROM generate_series(1,12000) n CROSS JOIN unnest(ARRAY['material_anchor','memory','material_rev']) owner;
    INSERT INTO items(id,kind,occurred_at) SELECT 'anchor-'||n,'file',now() FROM generate_series(1,4000) n;
    INSERT INTO files(id,revision,mime,manifest)
      SELECT id,'1','image/png','{"item":{"document":{"attachmentOf":{}}}}' FROM items;
    INSERT INTO item_chunks(id,item_id,seq,content_text,metadata_json)
      SELECT 'chunk-'||id,id,0,'generated','{"artifact_id":"generated"}' FROM items;
    INSERT INTO file_control_state(id,item_id,kind,revision,current,created_at,updated_at)
      SELECT 'fv:'||id,id,'file_version','1',true,now(),now() FROM items;
    ANALYZE material_state; ANALYZE evidence_links; ANALYZE files; ANALYZE item_chunks; ANALYZE file_control_state`);
  const anchors=['anchor-1','anchor-2','anchor-3'];
  const wanted='jsonb_array_elements_text($1::jsonb) wanted';
  const cases:[string,string,string[],unknown][]=[
    ['material context',`SELECT e.content_text,e.item_id FROM ${wanted}
      JOIN material_state e ON e.id='me:'||wanted.value AND e.kind='material_evidence'`,['material_state_pkey'],JSON.stringify(anchors)],
    ['material lineage',`SELECT d.owner_id,d.target_id FROM ${wanted}
      JOIN evidence_links d ON d.owner_type='material_anchor' AND d.owner_id=wanted.value AND d.target_type='item' AND d.role='evidence'`,['(?:evidence_links_role|evidence_links_pkey)'],JSON.stringify(anchors)],
    ['current anchor',`SELECT e.content_text FROM unnest($1::text[]) wanted(value)
      JOIN material_state e ON e.id='me:'||wanted.value AND e.kind='material_evidence'
      JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head'
      JOIN material_state r ON r.id='mr:'||e.item_id||'@'||e.revision AND r.kind='material_revision' WHERE h.current`,['material_state_pkey'],anchors],
    ['file or chunk attachment',`SELECT w.id,f.id FROM unnest($1::text[]) w(id)
      LEFT JOIN item_chunks c ON c.id=w.id AND c.artifact_id IS NOT NULL LEFT JOIN files direct ON direct.id=w.id
      JOIN files f ON f.id=coalesce(direct.id,c.item_id) WHERE f.manifest#>'{item,document,attachmentOf}' IS NOT NULL`,
      ['item_chunks_pkey','files_pkey'],[...anchors,'chunk-anchor-4']],
    ['file preview',`SELECT v.item_id FROM unnest($1::text[]) wanted(value)
      JOIN file_control_state v ON v.id='fv:'||wanted.value AND v.kind='file_version'`,['file_control_state_pkey'],anchors],
    ['memory revocation',`SELECT DISTINCT d.owner_id FROM ${wanted}
      JOIN evidence_links d ON d.owner_type='memory' AND d.owner_id=wanted.value AND d.target_type IN ('item','capture') AND d.role='evidence'`,['(?:evidence_links_role|evidence_links_pkey)'],JSON.stringify(anchors)],
    ['material retirement',"UPDATE material_state SET current=false,updated_at=now() WHERE kind='material_evidence' AND content_text=ANY($1)",['material_anchor'],anchors],
    ['capture reverse lookup',`SELECT DISTINCT metadata_json->>'material_id' FROM evidence_links
      WHERE owner_type='material_rev' AND target_type='capture' AND target_id=ANY($1)`,['evidence_links_target'],['item-1','item-2','item-3']],
  ];
  for (const [name,sql,indexes,values] of cases) {
    const plan=(await db.all('EXPLAIN (ANALYZE, BUFFERS) '+sql,[values])).map(row=>row['QUERY PLAN']).join('\n');
    for(const index of indexes)assert.match(plan,new RegExp('(?:using |on )'+index+'\\b'),name+'\n'+plan);
    assert.doesNotMatch(plan,/Seq Scan on (material_state|evidence_links|file_control_state|files|item_chunks)\b/,name+'\n'+plan);
    if(sql.includes('JOIN evidence_links'))assert.match(plan,/Index Cond: .*owner_type.*owner_id/,plan);
    if(name==='capture reverse lookup')assert.match(plan,/Index Cond: .*target_type.*target_id/,plan);
  }
});
