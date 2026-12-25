/// <reference lib="es2024.promise" />
import {expectedTables} from './helpers/pg-catalog.js';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {test, type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {
  PgDatabase, allocateSequence, isForeignKeyViolation, isSerializationOrDeadlock, isUniqueViolation, notify,
} from '../src/pg-database.js';
import {ManagedPostgresRuntime, openManagedPostgres, resolvePostgresBinaries} from '../src/pg-runtime.js';
import {PG_EPOCH8_VERSION, installPgEpoch8Schema, listInstalledPgTables} from '../src/pg-schema.js';
import {ALL_SCOPES} from '../src/projection-scopes.js';
import {publishOperations} from '../src/operation-journal.js';
import {StoreError} from '../src/store-error.js';
import {createTestPgDatabase, createTestPgVaultDir} from './helpers/pg-test-harness.js';

async function fixture(t: TestContext, max = 10) {
  const {db, close} = await createTestPgDatabase({max});
  t.after(close);
  return db;
}

function barrier(participants: number) {
  const ready = Promise.withResolvers<void>();
  const timeout = setTimeout(() => ready.reject(new Error('Timed out waiting for concurrent writers')), 5000);
  return () => {
    if (--participants === 0) {
      clearTimeout(timeout);
      ready.resolve();
    }
    return ready.promise;
  };
}

test('private PostgreSQL 18 survives long Unicode paths, adoption, stale PID recovery and durable restart', async t => {
  const root = mkdtempSync('/tmp/mote-pg-path-');
  const dataDir = join(root, 'Application Support', '生成数据'.repeat(14), 'Mote');
  assert.ok(Buffer.byteLength(dataDir) > 104);
  const binaries = resolvePostgresBinaries();
  assert.match(binaries.version, /^18\./);
  assert.deepEqual(resolvePostgresBinaries(binaries.binDir), binaries);
  const options = {dataDir, databaseUrl: '', sharedBuffers: '32MB', maxConnections: 24};
  const runtime = new ManagedPostgresRuntime(options);
  t.after(async () => {
    await runtime.stop();
    rmSync(root, {recursive: true, force: true});
  });
  // A macOS LaunchAgent starts without the locale normally set by Terminal.
  const locale = ['LANG', 'LC_ALL', 'LC_CTYPE'].map(key => [key, process.env[key]] as const);
  try {
    for (const [key] of locale) delete process.env[key];
    await runtime.start();
    for (const [key] of locale) assert.equal(process.env[key], undefined);
  } finally {
    for (const [key, value] of locale) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  assert.equal(runtime.hasPgVector, true);
  assert.equal(await runtime.isReady(), true);
  const socket = runtime.socketDir;
  const file = join(socket, '.s.PGSQL.5432');
  assert.ok(Buffer.byteLength(file) < 80);
  assert.ok(statSync(file).isSocket());
  for (const path of [runtime.pgdata, socket, file]) {
    assert.equal(statSync(path).mode & 0o777, 0o700);
    assert.equal(statSync(path).uid, process.getuid!());
  }
  const db = new PgDatabase(runtime.poolConfig);
  try {
    assert.ok((await db.get<{n:number}>("SELECT cardinality(show_trgm('中文测试')) AS n"))!.n > 0);
    const settings = await db.get(`SELECT current_setting('server_version_num')::int / 10000 AS major,
      current_setting('listen_addresses') AS addresses, inet_server_addr() AS tcp,
      current_setting('unix_socket_directories') AS socket, current_setting('shared_buffers') AS buffers,
      current_setting('max_connections')::int AS connections, current_setting('fsync') AS fsync,
      current_setting('synchronous_commit') AS sync, current_setting('full_page_writes') AS pages`);
    assert.deepEqual(settings, {major: 18, addresses: '', tcp: null, socket, buffers: '32MB',
      connections: 24, fsync: 'on', sync: 'on', pages: 'on'});
    await db.exec("CREATE TABLE durable(id TEXT PRIMARY KEY); INSERT INTO durable VALUES ('survivor')");
    const adopted = await openManagedPostgres(options);
    try {
      assert.equal(adopted.socketDir, socket);
      assert.equal(await adopted.isReady(), true);
      assert.equal((await db.get('SELECT id FROM durable'))?.id, 'survivor');
    } finally {
      await db.close();
      await adopted.stop();
    }
  } finally {
    await db.close();
  }
  await Promise.all([runtime.stop(), runtime.stop()]);
  assert.equal(await runtime.isReady(), false);
  assert.equal(existsSync(socket), false);

  const pidFile = join(runtime.pgdata, 'postmaster.pid');
  const unrelated = `${process.pid}\n${root}\n123\n5432\n${socket}\n`;
  writeFileSync(pidFile, unrelated);
  await assert.rejects(runtime.start(), /another process or cluster/);
  assert.equal(readFileSync(pidFile, 'utf8'), unrelated);
  const deadPid = 2147483646;
  assert.throws(() => process.kill(deadPid, 0), {code: 'ESRCH'});
  writeFileSync(pidFile, `${deadPid}\n${runtime.pgdata}\n123\n5432\n${socket}\n`);
  await runtime.start();
  const restarted = new PgDatabase(runtime.poolConfig);
  try {
    assert.equal(runtime.socketDir, socket);
    assert.deepEqual(await restarted.all('SELECT * FROM durable'), [{id: 'survivor'}]);
  } finally {
    await restarted.close();
  }
  await runtime.stop();
  assert.equal(existsSync(pidFile), false);
  assert.equal(existsSync(socket), false);
});

test('stale cluster restart verifies the new private socket even when pg_ctl returns before readiness',async t=>{
  const dataDir=mkdtempSync(join(tmpdir(),'mote-pg-early-start-'));
  const runtime=new ManagedPostgresRuntime({dataDir,databaseUrl:''});
  const original=runtime.binaries.pgCtl;
  t.after(async()=>{
    runtime.binaries.pgCtl=original;
    await runtime.stop();
    rmSync(dataDir,{recursive:true,force:true});
  });
  await runtime.start();
  await runtime.stop();
  const pidFile=join(runtime.pgdata,'postmaster.pid');
  writeFileSync(pidFile,`2147483646\n${runtime.pgdata}\n${Math.floor(Date.now()/1000)}\n5432\n${runtime.socketDir}\n\n\nready   \n`);
  // Emulate an early pg_ctl success after PID reuse, still starting real PG.
  const early=join(dataDir,'early-pg-ctl');
  writeFileSync(early,'#!/bin/sh\nexec "' + original + '" "$@" -W\n',{mode:0o700});
  runtime.binaries.pgCtl=early;
  await runtime.start();
  runtime.binaries.pgCtl=original;
  assert.equal(await runtime.isReady(),true);
  await runtime.stop();
  assert.equal(existsSync(pidFile),false);
});

test('Epoch 8 rejects SQLite directories without touching the original or sidecars', async t => {
  const dataDir = mkdtempSync('/tmp/mote-pg-archive-');
  t.after(() => rmSync(dataDir, {recursive: true, force: true}));
  const names = ['mote.sqlite', 'mote.sqlite-shm', 'mote.sqlite-wal'];
  for (const name of names) writeFileSync(join(dataDir, name), `generated ${name}`);
  const snapshot = () => readdirSync(dataDir).sort().map(name => {
    const path = join(dataDir, name);
    return [name, readFileSync(path), statSync(path).mtimeMs];
  });
  const before = snapshot();
  await assert.rejects(openManagedPostgres({dataDir, databaseUrl: ''}), error => {
    assert.ok(error instanceof StoreError);
    assert.equal(error.statusCode, 409);
    assert.equal((error as StoreError & {code: string}).code, 'MOTE_EPOCH8_SQLITE_ARCHIVE_REQUIRED');
    assert.match(error.message, /preserved untouched/);
    return true;
  });
  assert.deepEqual(snapshot(), before);
});

test('managed startup refuses a pre-existing socket directory symlink', async t => {
  const dataDir = mkdtempSync('/tmp/mote-pg-socket-');
  const runtime = new ManagedPostgresRuntime({dataDir, databaseUrl: ''});
  const socket = runtime.socketDir;
  t.after(async () => {
    await runtime.stop();
    rmSync(dataDir, {recursive: true, force: true});
  });
  symlinkSync(dataDir, socket);
  try {
    await assert.rejects(runtime.start(), {statusCode: 409});
    assert.equal(existsSync(join(runtime.pgdata, 'PG_VERSION')), false);
  } finally {
    unlinkSync(socket);
  }
});

test('independent template clones, idempotent Epoch 8 schema, all domain tables and indexed materializations', async t => {
  const [db, other] = await Promise.all([fixture(t), fixture(t)]);
  const info = `SELECT current_database() AS name, pg_postmaster_start_time() AS started,
    current_setting('fsync') AS fsync, current_setting('synchronous_commit') AS sync, current_setting('full_page_writes') AS pages`;
  const first = await db.get(info);
  const second = await other.get(info);
  assert.notEqual(first?.name, second?.name);
  assert.deepEqual(first?.started, second?.started);
  assert.deepEqual([first?.fsync, first?.sync, first?.pages], ['off', 'off', 'off']);
  assert.equal(PG_EPOCH8_VERSION, 8);
  assert.deepEqual((await listInstalledPgTables(db)).sort(), expectedTables);
  assert.deepEqual(await db.all('SELECT key, value FROM runtime_state ORDER BY key'),
    [{key: 'backend_epoch', value: '8'}, {key: 'schema_version', value: '8'}]);
  assert.deepEqual(await db.all("SELECT extname FROM pg_extension WHERE extname IN ('pg_trgm','vector') ORDER BY extname"),
    [{extname: 'pg_trgm'}, {extname: 'vector'}]);
  assert.deepEqual(await db.all('SELECT name, value FROM projection_revisions ORDER BY name'),
    [...ALL_SCOPES].sort().map(name => ({name, value: 0})));
  await db.run("UPDATE projection_revisions SET value = 7 WHERE name = 'library'");
  await db.transaction(tx => allocateSequence(tx, 'changes', 4));
  await installPgEpoch8Schema(db, {hasPgVector: true});
  await installPgEpoch8Schema(db);
  assert.deepEqual((await listInstalledPgTables(db)).sort(), expectedTables);
  assert.equal((await db.get("SELECT value FROM projection_revisions WHERE name='library'"))?.value, 7);
  assert.equal((await db.get("SELECT value FROM change_sequences WHERE name='changes'"))?.value, 4);
  assert.equal((await other.get("SELECT value FROM change_sequences WHERE name='changes'"))?.value, 0);
  await db.transaction(async tx => {
    const seq = await allocateSequence(tx, 'memory_events');
    await tx.run("INSERT INTO memory_events(id,item_id,kind,seq) VALUES ('event','artifact','ctx_artifact_event',$1)", [seq]);
  });
  assert.deepEqual(await db.all('SELECT seq FROM memory_events WHERE seq > 0'), [{seq: 1}]);
  const indexed = await db.all<{name: string}>(`SELECT DISTINCT a.attname AS name FROM pg_index i
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
    WHERE i.indrelid = 'items'::regclass AND i.indisvalid`);
  for (const name of ['context_at', 'context_end', 'event_time_basis', 'observation_key', 'search_text',
    'indexable_capture_text', 'image_device_hash', 'screen_image_mode', 'image_policy', 'ocr_status',
    'central_ocr_status', 'catalog_parent', 'historical_followup']) {
    assert.ok(indexed.some(row => row.name === name), `missing indexed column ${name}`);
  }
  assert.deepEqual(await db.all('SELECT * FROM information_schema.triggers WHERE trigger_schema = current_schema()'), []);
  await assert.rejects(db.run("INSERT INTO item_outputs(id,item_id,kind) VALUES ('x','item','file_job')"), {code: '23514'});
  await db.run("UPDATE runtime_state SET value='9' WHERE key='backend_epoch'");
  await assert.rejects(installPgEpoch8Schema(db), {statusCode: 409});
  assert.equal((await db.get("SELECT value FROM runtime_state WHERE key='backend_epoch'"))?.value, '9');
});

test('pool-local type parsing, row counts, SQLSTATE helpers and storage-full errors', async t => {
  const db = await fixture(t);
  assert.deepEqual(await db.get(`SELECT 9007199254740991::bigint AS hi, -9007199254740991::bigint AS lo,
    9007199254740993::bigint AS large, -9007199254740993::bigint AS small,
    '2026-01-01T08:00:00+08:00'::timestamptz AS at, $1::jsonb AS json`, [{array: [true, 7]}]), {
    hi: Number.MAX_SAFE_INTEGER, lo: Number.MIN_SAFE_INTEGER, large: 9007199254740993n, small: -9007199254740993n,
    at: new Date('2026-01-01T00:00:00Z'), json: {array: [true, 7]},
  });
  assert.deepEqual(await db.query('SELECT 1 AS id WHERE false'), {rows: [], rowCount: 0});
  assert.equal(await db.get('SELECT 1 WHERE false'), undefined);
  assert.deepEqual(await db.run("INSERT INTO devices(id) VALUES ('one'), ('two')"), {changes: 2});
  await assert.rejects(db.run("INSERT INTO devices(id) VALUES ('one')"), isUniqueViolation);
  await assert.rejects(db.run("INSERT INTO item_chunks(id,item_id,seq,content_text) VALUES ('x','missing',1,'test')"), isForeignKeyViolation);
  const diskFull = "DO $$ BEGIN RAISE EXCEPTION 'generated full disk' USING ERRCODE = '53100'; END $$";
  const matches = (error: unknown) => {
    assert.ok(error instanceof StoreError);
    assert.equal(error.message, 'PostgreSQL storage is full');
    assert.equal(error.statusCode, 507);
    assert.equal((error.cause as {code: string}).code, '53100');
    return true;
  };
  await assert.rejects(db.exec(diskFull), matches);
  await assert.rejects(db.transaction(tx => tx.exec(diskFull)), matches);
});

test('one-client re-entry, nested savepoint isolation, sibling writes and post-commit hooks', async t => {
  const db = await fixture(t, 1);
  const other = await fixture(t, 1);
  const events: string[] = [];
  const ids = () => db.all<{id: string}>('SELECT id FROM devices ORDER BY id').then(rows => rows.map(r => r.id));
  const result = await db.transaction(async outer => {
    const pid = await outer.get('SELECT pg_backend_pid() AS pid');
    await db.run('INSERT INTO devices(id) VALUES ($1)', ['outer']);
    outer.afterCommit(async () => {
      // This requires both COMMIT and release of the one pool connection.
      assert.deepEqual(await ids(), ['child', 'outer', 'sibling']);
      events.push('outer');
    });
    assert.deepEqual(await db.get('SELECT pg_backend_pid() AS pid'), pid);
    assert.deepEqual(await other.all('SELECT id FROM devices'), []);
    await other.transaction(async tx => {
      await tx.run("INSERT INTO devices(id) VALUES ('separate')");
      assert.deepEqual(await ids(), ['outer']);
    });
    await db.transaction(async child => {
      assert.deepEqual(await child.get('SELECT pg_backend_pid() AS pid'), pid);
      await child.exec("INSERT INTO devices(id) VALUES ('child')");
      child.afterCommit(() => { events.push('child'); });
      await assert.rejects(db.transaction(async inner => {
        outer.afterCommit(() => { events.push('discard'); });
        await inner.run("INSERT INTO devices(id) VALUES ('inner')");
        await db.run("INSERT INTO devices(id) VALUES ('child')");
      }), isUniqueViolation);
      assert.deepEqual(await ids(), ['child', 'outer']);
    });
    await Promise.all([
      assert.rejects(db.transaction(async tx => {
        await tx.run("INSERT INTO devices(id) VALUES ('discard')");
        await db.transaction(async nested => {
          nested.afterCommit(() => { events.push('promoted then rolled back'); });
        });
        await delay(5);
        throw new Error('savepoint abort');
      }), /savepoint abort/),
      db.transaction(async tx => {
        await db.run("INSERT INTO devices(id) VALUES ('sibling')");
        tx.afterCommit(() => { events.push('sibling'); });
      }),
      db.query('SELECT 1'),
    ]);
    assert.deepEqual(events, []);
    return 42;
  });
  assert.equal(result, 42);
  assert.deepEqual(events, ['outer', 'child', 'sibling']);
  await assert.rejects(db.transaction(async tx => {
    tx.afterCommit(() => { events.push('outer rollback'); });
    await db.transaction(async child => {
      child.afterCommit(() => { events.push('child rollback'); });
      await db.exec('DELETE FROM devices');
    });
    throw new Error('outer abort');
  }), /outer abort/);
  await assert.rejects(db.transaction(async tx => {
    tx.afterCommit(() => { events.push('swallowed error'); });
    await assert.rejects(tx.exec("INSERT INTO devices(id) VALUES ('outer')"), isUniqueViolation);
  }), /rolled back/);
  assert.deepEqual(events, ['outer', 'child', 'sibling']);
  assert.deepEqual(await ids(), ['child', 'outer', 'sibling']);
  assert.deepEqual(await other.all('SELECT id FROM devices'), [{id: 'separate'}]);
});

test('parallel async contexts keep the pinned client and hooks of each transaction separate', async t => {
  const db = await fixture(t);
  const allStarted = barrier(10);
  const committed: number[] = [];
  const pids = new Set<number>();
  const writers = Array.from({length: 10}, (_, i) => db.transaction(async tx => {
    const row = await tx.get<{pid: number}>("SELECT pg_backend_pid() AS pid, set_config('mote.writer', $1, true)", [String(i)]);
    pids.add(row!.pid);
    tx.afterCommit(() => { committed.push(i); });
    await db.run('INSERT INTO devices(id) VALUES ($1)', [String(i)]);
    await allStarted();
    const [context, visible] = await Promise.all([
      db.get("SELECT pg_backend_pid() AS pid, current_setting('mote.writer') AS writer"),
      db.all('SELECT id FROM devices'),
    ]);
    assert.deepEqual(context, {pid: row!.pid, writer: String(i)});
    assert.deepEqual(visible, [{id: String(i)}]);
    await db.run("UPDATE devices SET name = 'updated' WHERE id = $1", [String(i)]);
    if (i === 5) throw new Error('writer 5 abort');
  }, {isolation: 'repeatable read', maxRetries: 0}));
  const results = await Promise.allSettled(writers);
  for (const [i, result] of results.entries()) {
    if (i === 5) {
      assert.equal(result.status, 'rejected');
      assert.match(result.reason.message, /writer 5 abort/);
    } else if (result.status === 'rejected') throw result.reason;
  }
  assert.equal(pids.size, 10);
  assert.deepEqual(committed.sort(), [0, 1, 2, 3, 4, 6, 7, 8, 9]);
  assert.equal((await db.get("SELECT count(*) AS n FROM devices WHERE name = 'updated'"))?.n, 9);
});

test('actual serialization conflicts and deadlocks retry only the outer attempt, with a bounded budget', async t => {
  const db = await fixture(t);
  await db.exec('CREATE TABLE counters(id int PRIMARY KEY, n int NOT NULL); INSERT INTO counters VALUES (1,0),(2,0)');
  for (const conflict of ['serialization', 'deadlock']) {
    const meet = barrier(2);
    const attempts = [0, 0];
    const effects: number[] = [];
    const codes: string[] = [];
    await Promise.all([0, 1].map(i => db.transaction(async tx => {
      attempts[i]++;
      tx.afterCommit(() => { effects.push(i); });
      if (conflict === 'deadlock') {
        await tx.exec("SET LOCAL deadlock_timeout = '50ms'");
        await tx.run('UPDATE counters SET n=n+1 WHERE id=$1', [i + 1]);
      } else {
        await tx.get('SELECT n FROM counters WHERE id=1');
      }
      if (attempts[i] === 1) await meet();
      try {
        await db.transaction(async inner => {
          await inner.run('UPDATE counters SET n=n+1 WHERE id=$1', [conflict === 'deadlock' ? 2 - i : 1]);
        });
      } catch (error) {
        assert.ok(isSerializationOrDeadlock(error));
        codes.push((error as {code: string}).code);
        throw error;
      }
    }, {isolation: conflict === 'deadlock' ? 'read committed' : 'serializable', maxRetries: 2})));
    assert.deepEqual(codes, [conflict === 'deadlock' ? '40P01' : '40001']);
    assert.equal(attempts[0] + attempts[1], 3);
    assert.deepEqual(effects.sort(), [0, 1]);
  }
  assert.deepEqual(await db.all('SELECT n FROM counters ORDER BY id'), [{n: 4}, {n: 2}]);
  let attempts = 0;
  await assert.rejects(db.transaction(async tx => {
    attempts++;
    await tx.exec("DO $$ BEGIN RAISE EXCEPTION 'retry exhausted' USING ERRCODE = '40001'; END $$");
  }, {maxRetries: 2}), isSerializationOrDeadlock);
  assert.equal(attempts, 3);
  await assert.rejects(db.transaction(async tx => {
    await tx.run('UPDATE counters SET n=n+1 WHERE id=1');
    tx.afterCommit(() => { throw Object.assign(new Error('hook'), {code: '40001'}); });
  }), /afterCommit/);
  assert.equal((await db.get('SELECT n FROM counters WHERE id=1'))?.n, 5);
});

test('ten concurrent writers allocate gap-free committed cursors and claim distinct jobs with SKIP LOCKED', async t => {
  const db = await fixture(t);
  const writers = Array.from({length: 10}, (_, i) => i);
  const inserted = barrier(10);
  await assert.rejects(db.transaction(async tx => {
    assert.equal(await allocateSequence(tx, 'changes', 3), 3);
    throw new Error('return reservation');
  }), /return reservation/);
  const ids = await Promise.all(writers.map(i => db.transaction(async tx => {
    const id = `job-${i}`;
    await tx.run("INSERT INTO jobs(id,operation_id,kind) VALUES ($1,$1,'fixture')", [id]);
    await inserted();
    assert.equal((await db.run('UPDATE jobs SET priority = $2 WHERE id=$1', [id, i])).changes, 1);
    const seq = await allocateSequence(tx, 'changes');
    // The preceding writer must be visible before we ever obtain its successor.
    assert.equal((await tx.get('SELECT count(*) AS n FROM changes'))?.n, seq - 1);
    if (seq === 1) await delay(25);
    await db.run("INSERT INTO changes(seq,id,operation) VALUES ($1,$2,'upsert')", [seq, id]);
    return seq;
  }, {maxRetries: 0})));
  assert.deepEqual(ids.sort((a, b) => a - b), writers.map(i => i + 1));
  assert.deepEqual(await db.all('SELECT seq FROM changes ORDER BY seq'), writers.map(i => ({seq: i + 1})));
  const ranges = await Promise.all(writers.map(() => db.transaction(tx => allocateSequence(tx, 'new-stream', 2))));
  assert.deepEqual(ranges.sort((a, b) => a - b), writers.map(i => (i + 1) * 2));
  await assert.rejects(db.transaction(tx => allocateSequence(tx, 'changes', -1)), RangeError);

  const claimed = barrier(10);
  const jobs = await Promise.all(writers.map(i => db.transaction(async tx => {
    const row = await tx.get<{id: string}>(`UPDATE jobs SET state = 'running', fence = $1
      WHERE id = (SELECT id FROM jobs WHERE state = 'waiting' AND active AND pool = 'default' AND available_at <= $2
        ORDER BY available_at, priority DESC, created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING id`, [String(i), Date.now()]);
    assert.ok(row);
    await claimed();
    return row.id;
  }, {maxRetries: 0})));
  assert.deepEqual(jobs.sort(), writers.map(i => `job-${i}`));
  assert.equal((await db.get("SELECT count(DISTINCT fence) AS n FROM jobs WHERE state='running'"))?.n, 10);
});

test('trigram GIN search finds two-character Chinese, longer Chinese and English, and vectors rank by cosine', async t => {
  const db = await fixture(t);
  await db.run(`INSERT INTO items(id,kind,occurred_at,search_text,embedding,embedding_model)
    VALUES ('near','capture',now(),'项目会议记录 Project Aurora','[1,0,0]','generated'),
           ('middle','capture',now(),'Aurora roadmap','[1,1,0]','generated'),
           ('far','capture',now(),'无关内容','[0,1,0]','generated')`);
  await db.exec(`INSERT INTO memories(id,search_text) SELECT id,search_text FROM items;
    INSERT INTO item_chunks(id,item_id,seq,content_text) SELECT id,id,1,search_text FROM items`);
  assert.ok((await db.get<{score: number}>("SELECT similarity('会议记录','会议记录汇总') AS score"))!.score > 0);
  for (const [table, column, index] of [
    ['items', 'search_text', 'items_search'], ['memories', 'search_text', 'memories_search'],
    ['item_chunks', 'content_text', 'chunks_search'],
  ]) {
    // Short patterns need exact substring rechecks. Similarity alone would
    // drop a two-character query embedded in a longer document.
    const sql = `SELECT id FROM ${table} WHERE ${column} ILIKE $1 ORDER BY id`;
    assert.deepEqual(await db.all(sql, ['%会议%']), [{id: 'near'}]);
    assert.deepEqual(await db.all(sql, ['%会议记录%']), [{id: 'near'}]);
    assert.deepEqual(await db.all(sql, ['%aUrOrA%']), [{id: 'middle'}, {id: 'near'}]);
    await db.transaction(async tx => {
      await tx.exec('SET LOCAL enable_seqscan=off');
      const plan = await tx.all(`EXPLAIN SELECT id FROM ${table} WHERE ${column} ILIKE $1`, ['%会议记录%']);
      assert.match(JSON.stringify(plan), new RegExp('Bitmap Index Scan on ' + index));
      assert.deepEqual(await tx.all(sql, ['%会议%']), [{id: 'near'}]);
    });
  }
  const rank = await db.all<{id: string; distance: number}>(`SELECT id, embedding <=> $1::vector AS distance
    FROM items WHERE embedding_model = $2 ORDER BY distance`, ['[1,0,0]', 'generated']);
  assert.deepEqual(rank.map(r => r.id), ['near', 'middle', 'far']);
  assert.equal(rank[0].distance, 0);
  assert.ok(Math.abs(rank[1].distance - (1 - 1 / Math.sqrt(2))) < 1e-6);
  assert.equal(rank[2].distance, 1);
});

test('LISTEN uses a dedicated connection and NOTIFY follows commit, savepoint and rollback boundaries', async t => {
  const db = await fixture(t, 2);
  const channel = 'Mote "changes"';
  const received: string[] = [];
  const before = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const sending = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const stop = await db.listen(channel, payload => {
    received.push(payload);
    if (payload === 'before') before.resolve();
    if (payload === 'done') done.resolve();
  });
  const writing = db.transaction(async tx => {
    await notify(tx, channel, '提交');
    await assert.rejects(db.transaction(async nested => {
      await notify(nested, channel, 'discard savepoint');
      throw new Error('rollback savepoint');
    }), /rollback savepoint/);
    sending.resolve();
    await release.promise;
  });
  try {
    await sending.promise;
    // A notification on the other connection is a delivery fence. No arbitrary
    // sleep or polling window is needed to establish silence before commit.
    await notify(db, channel, 'before');
    await before.promise;
    assert.deepEqual(received, ['before']);
  } finally {
    release.resolve();
    await writing;
  }
  await assert.rejects(db.transaction(async () => {
    await notify(db, channel, 'discard transaction');
    throw new Error('rollback transaction');
  }), /rollback transaction/);
  await notify(db, channel, 'done');
  await done.promise;
  assert.deepEqual(received, ['before', '提交', 'done']);
  await stop();
  await stop();
  const pending = await db.listen(channel, () => assert.fail('listener left open'));
  await db.close();
  await pending();
});

test('managed and URL-based custom-format backups restore into independent databases and clusters', async t => {
  const source = await createTestPgVaultDir();
  t.after(source.close);
  const {runtime, db, dir} = source;
  assert.equal(runtime.hasPgVector, true);
  const bytes = Buffer.from([0, 1, 2, 127, 255]);
  await db.run(`INSERT INTO items(id,kind,occurred_at,search_text,payload_json,embedding)
    VALUES ('backup','capture','2026-01-02T00:00:00Z','备份 example',$1,'[1,2,3]')`, [{generated: true}]);
  await db.run(`INSERT INTO item_cold_payloads(item_id,kind,encoding,raw_bytes,payload)
    VALUES ('backup','test','raw',$1,$2)`, [bytes.length, bytes]);
  const rows = `SELECT id, occurred_at, search_text, payload_json, embedding::text, payload
    FROM items JOIN item_cold_payloads ON item_id = id`;
  const expected = await db.all(rows);
  assert.equal(expected.length, 1);
  assert.deepEqual(expected[0].payload, bytes);
  await db.run("INSERT INTO operation_parents(child_id,parent_id) VALUES ('generated-child','generated-parent')");
  await publishOperations(db, ['generated-child']);
  const dump = join(dir, 'managed backup.dump');
  await runtime.dumpDatabase(dump);
  assert.equal(readFileSync(dump).subarray(0, 5).toString(), 'PGDMP');
  assert.equal(statSync(dump).mode & 0o777, 0o600);

  // Exercise URL handling entirely on the generated cluster, even when the
  // shell has a production MOTE_DATABASE_URL configured.
  const url = new URL('postgresql:///isolated_restore');
  url.searchParams.set('host', runtime.socketDir);
  url.searchParams.set('port', String(runtime.poolConfig.port));
  url.searchParams.set('user', runtime.poolConfig.user!);
  const unused = join(dir, 'no-local-cluster');
  const external = await openManagedPostgres({dataDir: unused, databaseUrl: url.href});
  assert.equal(external.hasPgVector, true);
  assert.equal(existsSync(unused), false);
  const original = process.env.MOTE_DATABASE_URL;
  try {
    process.env.MOTE_DATABASE_URL = url.href;
    const fromEnv = await openManagedPostgres({dataDir: unused, databaseUrl: process.env.MOTE_DATABASE_URL});
    assert.equal(fromEnv.databaseName, 'isolated_restore');
    assert.equal(await fromEnv.isReady(), true);
    await fromEnv.stop();
    assert.equal(existsSync(unused), false);
  } finally {
    if (original === undefined) delete process.env.MOTE_DATABASE_URL;
    else process.env.MOTE_DATABASE_URL = original;
  }
  const restored = new PgDatabase(external.poolConfig);
  const secondDump = join(dir, 'external.dump');
  try {
    assert.equal((await restored.get('SELECT current_database() AS name'))?.name, 'isolated_restore');
    await external.restoreDatabase(dump);
    assert.deepEqual(await restored.all(rows), expected);
    await restored.run("UPDATE items SET search_text='second copy'");
    assert.deepEqual(await db.all(rows), expected);
    await external.dumpDatabase(secondDump);
  } finally {
    await restored.close();
    await external.stop();
  }
  assert.equal(await runtime.isReady(), true);
  const destination = await createTestPgVaultDir();
  t.after(destination.close);
  assert.notEqual(destination.runtime.socketDir, runtime.socketDir);
  await destination.db.run("INSERT INTO items(id,kind,occurred_at) VALUES ('removed','test',now())");
  await destination.runtime.restoreDatabase(secondDump);
  assert.deepEqual(await destination.db.all(rows), [{...expected[0], search_text: 'second copy'}]);
  assert.deepEqual(await destination.db.all('SELECT id FROM items'), [{id: 'backup'}]);
  assert.deepEqual((await listInstalledPgTables(destination.db)).sort(), expectedTables);

  assert.deepEqual(await destination.db.all('SELECT * FROM operation_parents'),
    [{child_id: 'generated-child', parent_id: 'generated-parent'}]);
  await publishOperations(destination.db, ['generated-parent']);
  assert.deepEqual(await destination.db.all('SELECT * FROM operation_changes ORDER BY seq'),
    [{seq: 1, operation_id: 'generated-child'}, {seq: 2, operation_id: 'generated-parent'}]);

  await db.exec('CREATE DATABASE without_vector');
  const fallback = new PgDatabase({...runtime.poolConfig, database: 'without_vector'});
  try {
    await installPgEpoch8Schema(fallback, {hasPgVector: false});
    await installPgEpoch8Schema(fallback);
    assert.deepEqual(await fallback.all("SELECT extname FROM pg_extension WHERE extname = 'vector'"), []);
    await fallback.run("INSERT INTO memories(id,embedding) VALUES ('fallback',$1)", [[1, 2, 3]]);
    assert.deepEqual(await fallback.get('SELECT embedding, pg_typeof(embedding)::text AS type FROM memories'),
      {embedding: [1, 2, 3], type: 'real[]'});
  } finally {
    await fallback.close();
  }
});

test('managed tools match PG_VERSION before opening a preserved cluster',t=>{
  const dir=mkdtempSync(join(tmpdir(),'mote-tool-version-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const runtime=new ManagedPostgresRuntime({dataDir:dir});
  mkdirSync(runtime.pgdata);
  const version=join(runtime.pgdata,'PG_VERSION');
  writeFileSync(version,'99');
  assert.throws(()=>runtime.binaries,{code:'MOTE_PG_TOOLS_REQUIRED'});
  assert.deepEqual(readdirSync(runtime.pgdata),['PG_VERSION']);
  assert.equal(readFileSync(version,'utf8'),'99');
  writeFileSync(version,'17');
  const tools=resolvePostgresBinaries();
  const generated=join(dir,'tools17');
  mkdirSync(generated);
  for(const tool of ['initdb','pg_ctl','pg_isready','pg_dump','pg_restore','psql'])symlinkSync(join(tools.binDir,tool),join(generated,tool));
  writeFileSync(join(generated,'postgres'),"#!/bin/sh\necho 'postgres (PostgreSQL) 17.5'\n",{mode:0o700});
  const previous=process.env.MOTE_PG_BIN_DIR;
  try {
    process.env.MOTE_PG_BIN_DIR=generated;
    const matched=new ManagedPostgresRuntime({dataDir:dir,binDir:tools.binDir});
    assert.match(matched.binaries.version,/^17\./);
  }finally{if(previous===undefined)delete process.env.MOTE_PG_BIN_DIR;else process.env.MOTE_PG_BIN_DIR=previous;}
});

for(const legacy of [false,true])test('managed role survives a different filesystem owner and offline dump: '+(legacy?'old node cluster':'fresh cluster'),async t=>{
  const dataDir=mkdtempSync('/tmp/mote-pg-role-'),options={dataDir,databaseUrl:''};
  let runtime=new ManagedPostgresRuntime(options);
  t.after(async()=>{await runtime.stop();rmSync(dataDir,{force:true,recursive:true});});
  if(legacy){
    const {execFileSync}=await import('node:child_process');
    execFileSync(runtime.binaries.initdb,['-D',runtime.pgdata,'--locale=C','-E','UTF8','-U','node','--auth-local=trust','--auth-host=reject'],{stdio:'pipe'});
  }
  await runtime.start();
  const db=new PgDatabase(runtime.poolConfig);
  try{
    assert.equal((await db.get('SELECT current_user AS owner'))?.owner,legacy?'node':'mote');
    await db.exec("CREATE TABLE generated_role_probe AS SELECT 123 AS value");
  }finally{await db.close();await runtime.stop();}
  runtime=await new ManagedPostgresRuntime(options).openForBackup();
  await runtime.dumpDatabase(join(dataDir,'probe.dump'));
  const reopened=new PgDatabase(runtime.poolConfig);
  try{assert.deepEqual(await reopened.get('SELECT * FROM generated_role_probe'),{value:123});}
  finally{await reopened.close();}
});

test('a missing required trigram extension produces a safe installation diagnostic',async t=>{
  const {PgTransaction}=await import('../src/pg-database.js');
  const {db,close}=await createTestPgDatabase({empty:true});t.after(close);
  const query=PgTransaction.prototype.query;
  t.mock.method(PgTransaction.prototype,'query',function(this:InstanceType<typeof PgTransaction>,...args:Parameters<typeof query>){
    if(args[0].includes('CREATE EXTENSION IF NOT EXISTS pg_trgm'))throw Object.assign(Error('generated private package path'),{code:'0A000'});
    return query.apply(this,args);
  });
  await assert.rejects(installPgEpoch8Schema(db),{code:'MOTE_PG_TRGM_REQUIRED'});
});
