import '../../server/scripts/test-environment.mjs';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import sharp from 'sharp';
import {syncBatchResponseSchema, type SyncBatchResponse} from '@mote/shared';
import {buildApp} from '../../server/src/app.js';
import type {ConfigurationPlatformOptions} from '../../server/src/config.js';

// Real Fastify, production SQLite/files and Kotlin transport. Only the inputs are generated.
const root = fileURLToPath(new URL('../../../', import.meta.url));
const directory = await mkdtemp(join(tmpdir(), 'mote-sync-batch-'));
const token = randomBytes(32).toString('hex');
const config: ConfigurationPlatformOptions = {
  path: join(directory, 'mote.yaml'), privateCredential: {token, tokenPath:'generated-only'},
  initialDocument: {version:1, revision:0, storage:{dataDir:join(directory, 'data'), maxExportBytes:10_000_000},
    server:{host:'127.0.0.1', port:0, allowedOrigins:[]}, execution:{insightIntervalHours:0},
    models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},
      embedding:{model:'',baseUrl:'',apiKey:''}}, diagnostics:{enabled:false}},
};
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
let central: Awaited<ReturnType<typeof buildApp>> | undefined;
let child: ReturnType<typeof spawn> | undefined;
const stop = () => {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGTERM'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
try {
  const screen = await sharp({create:{width:96, height:144, channels:3, background:'#3972ac'}}).png().toBuffer();
  const small = Buffer.from('Generated inline original\n');
  const large = randomBytes(2 * 1024 * 1024 + 17);
  for (const [name, bytes] of Object.entries({'screen.png':screen, 'small.txt':small, 'large.bin':large})) {
    await writeFile(join(directory, name), bytes, {mode:0o600});
  }
  central = await buildApp(config, {backgroundWorker:false, agent:{configured:false,
    async query() { throw Error('No model in the sync batch contract'); }, async close() {}}});
  await central.sources.register({id:'generated-sync-files', name:'Generated files', kind:'local-files',
    deviceId:'generated-sync-phone', platform:'android'});
  const replies: unknown[] = [];
  const uploads: string[] = [];
  // Observe before Fastify compresses replies. Never change the response sent to OkHttp.
  central.app.addHook('preSerialization', async (request, reply, payload) => {
    if (request.url === '/api/sync/batch') {
      assert.equal(request.headers['content-type'], 'application/x-ndjson');
      assert.equal(request.headers['content-encoding'], 'gzip');
      assert.equal(reply.statusCode, 200);
      replies.push(payload);
    }
    if (request.method === 'PUT' && request.url.startsWith('/api/sync/blobs/')) {
      assert.equal(reply.statusCode, 201);
      uploads.push(request.url.split('/').at(-1)!);
    }
    return payload;
  });
  const origin = await central.app.listen({host:'127.0.0.1', port:0});
  // Exercise the credential an Android phone actually receives through pairing.
  const invitation = await central.app.inject({method:'POST', url:'/api/connections/invitations',
    headers:{authorization:'Bearer ' + token}, payload:{serverUrl:origin, label:'Generated sync fixture', deviceId:'generated-sync-phone'}});
  assert.equal(invitation.statusCode, 200);
  const grant = await central.app.inject({method:'POST', url:'/api/connections/redeem',
    payload:{code:invitation.json().invitation.code, deviceId:'generated-sync-phone', deviceName:'Generated phone', platform:'android'}});
  assert.equal(grant.statusCode, 200);
  assert.equal(grant.json().scope, 'owner');
  assert.notEqual(grant.json().token, token);
  child = spawn(join(root, 'apps/android/gradlew'), ['-p','apps/android','--no-daemon','--offline',
    ':app:testDebugUnitTest','--rerun','--tests','dev.mote.collector.SyncCentralContractTest'], {
    cwd:root, stdio:'inherit', detached:process.platform !== 'win32',
    env:{...process.env, MOTE_SYNC_CONTRACT_ORIGIN:origin, MOTE_SYNC_CONTRACT_TOKEN:grant.json().token, MOTE_SYNC_CONTRACT_INPUT:directory},
  });
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(stop, 15 * 60_000);
    child!.once('error', reject);
    child!.once('close', (code, signal) => {
      clearTimeout(timeout);
      if (code !== 0) reject(Error('Sync contract Gradle failed (' + (signal ?? code) + ')'));
      else resolve();
    });
  });
  const report = await readFile(join(root,
    'apps/android/app/build/test-results/testDebugUnitTest/TEST-dev.mote.collector.SyncCentralContractTest.xml'), 'utf8');
  assert.match(report, /<testcase name="realCentralPersistsAllKindsAndAcknowledgesTheSameFiveRevisionsTwice"/);
  for (const key of ['skipped','failures','errors']) assert.ok(report.includes(key + '="0"'), key);
  assert.deepEqual(uploads, [hash(large)], 'only the missing large original needs a PUT');
  const batches: SyncBatchResponse[] = replies.map(reply => syncBatchResponseSchema.parse(reply));
  assert.equal(batches.length, 3, 'first POST, repair POST and duplicate replay');
  const [first, repair, replay] = batches;
  assert.deepEqual(first.missingBlobs, [hash(large)]);
  assert.deepEqual(first.failed, [{kind:'file', id:'large.bin', code:409, error:'missing_blob', retryable:false}]);
  assert.deepEqual(first.acked.map(a => a.kind), ['capture','capture','file','source_item']);
  assert.deepEqual(repair.acked.map(a => a.kind), ['file']);
  assert.deepEqual(first.lanUrls, []);
  for (const batch of [repair, replay]) {
    assert.deepEqual(batch.failed, []);
    assert.deepEqual(batch.missingBlobs, []);
    assert.deepEqual(batch.lanUrls, []);
  }
  assert.deepEqual(first.duplicates, []);
  assert.deepEqual(repair.duplicates, []);
  const [text, image, inline, source] = first.acked;
  const [blob] = repair.acked;
  const all = [text, image, inline, blob, source];
  assert.ok(all.every(a => !a.duplicate));
  assert.deepEqual(replay.acked, all.map(a => ({...a, duplicate:true})));
  assert.deepEqual(replay.duplicates, replay.acked);

  const {store, files, sources} = central;
  assert.equal((await store.stats()).captures, 5);
  assert.equal((await store.evidence([text.id]))[0].ocrText, 'Generated text body');
  const shot = (await store.evidence([image.id]))[0];
  assert.equal(shot.source, 'screen');
  assert.equal(shot.blobHash, hash(screen));
  assert.deepEqual(await store.assets.read(hash(screen)), screen);
  for (const [ack, original] of [[inline, small], [blob, large]] as const) {
    assert.equal((await files.version(ack.id)).object_hash, hash(original));
    assert.deepEqual(await store.assets.read(hash(original)), original);
  }
  assert.equal((await sources.getSource('generated-sync-notes')).name, 'Generated notes');
  assert.equal((await store.evidence([source.id]))[0].ocrText, 'Generated source body');
  console.log('Real Central ' + first.serverVersion + ' passed 3 gzip NDJSON POSTs, 5 stored and 5 replay duplicates.');
  console.log('Verified text, PNG, inline file, ' + large.length + '-byte file and source item with 1 blob PUT.');
} finally {
  process.removeListener('SIGINT', stop);
  process.removeListener('SIGTERM', stop);
  stop();
  try { await central?.app.close(); } finally { await rm(directory, {recursive:true, force:true}); }
}
