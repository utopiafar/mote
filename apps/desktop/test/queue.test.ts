import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DurableQueue, imageHash, retryDelay } from '../src/queue';
import { QUEUE_DB_FILENAME } from '../src/queue-db';
import {extendState} from '@mote/shared/state-series';
import { event, image } from './fixtures';

function readSqliteRecord(directory: string, id: string): { event: { id: string; ocrText?: string } } | undefined {
  const db = new DatabaseSync(join(directory, QUEUE_DB_FILENAME), { readOnly: true });
  try {
    const row = db.prepare('SELECT record_json FROM records WHERE id = ?').get(id) as { record_json: string } | undefined;
    return row ? JSON.parse(row.record_json) : undefined;
  } finally {
    db.close();
  }
}

let directory: string;
let queue: DurableQueue;
const limits = { maxQueueBytes: 1024 * 1024, maxQueueEvents: 10 };
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'mote-desktop-queue-test-')); queue = new DurableQueue(directory, limits); await queue.initialize(); });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

describe('durable capture queue', () => {
  it('rejects an unversioned queue without altering its generated records or originals', async () => {
    await queue.enqueue(event(),image);
    const original = readSqliteRecord(directory, event().id);
    await rm(join(directory,'storage-format.json'));
    const reopened=new DurableQueue(directory,limits);
    await expect(reopened.initialize()).rejects.toThrow('Unsupported desktop storage format');
    expect(readSqliteRecord(directory, event().id)).toEqual(original);
    expect(await readFile(join(directory,'blobs',imageHash(image)+'.jpg'))).toEqual(image);
  });
  it('retains the archive ACK origin separately from retry and last-contact timestamps',async()=>{
    queue.stats();
    await queue.syncCheckpoint('2026-09-22T01:00:00Z','2026-09-22T01:01:00Z');
    expect(queue.stats().archiveAcknowledgment).toBeUndefined();
    const ack={at:'2026-09-22T01:02:00Z',origin:'https://fixture.invalid'};
    await queue.syncCheckpoint(ack.at,undefined,ack);expect(queue.stats().archiveAcknowledgment).toEqual(ack);
    const reopened=new DurableQueue(directory,limits);await reopened.initialize();expect(reopened.stats().archiveAcknowledgment).toEqual(ack);
  });
  it('rejects a blank application name before accepting an upload record', async () => {
    for (const appName of ['', '  \t\n']) await expect(queue.enqueue({ ...event(), appName }, image)).rejects.toThrow();
    expect(queue.stats().depth).toBe(0);
    await queue.enqueue({ ...event(), appName: '生成的应用' }, image);
    const restarted = new DurableQueue(directory, limits); await restarted.initialize();
    expect((await restarted.next())?.record.event.appName).toBe('生成的应用');
  });
  it('stores directly readable SQLite records and original JPEG bytes and reopens them without a content decryption key', async () => {
    const original = { ...event(), ocrText: '合成明文记录\n可直接读取的 OCR' };
    await queue.enqueue(original, image);
    const dbPath = join(directory, QUEUE_DB_FILENAME);
    const imagePath = join(directory, 'blobs', `${imageHash(image)}.jpg`);
    expect(readSqliteRecord(directory, original.id)?.event).toEqual(original);
    expect(await readFile(imagePath)).toEqual(image);
    if (process.platform !== 'win32') {
      expect((await stat(dbPath)).mode & 0o777).toBe(0o600);
      expect((await stat(imagePath)).mode & 0o777).toBe(0o600);
    }
    const reopened = new DurableQueue(directory, limits);
    await reopened.initialize();
    expect((await reopened.next())?.record.event).toEqual(original);
    expect(await reopened.imageForBrowser(original.id)).toEqual(image);
  });
  it('pages only matching screenshots and isolates returned records from the durable queue', async () => {
    const first = event(), second = {...event('f50650f0-fb31-4215-90cd-c96dc62d5e93'), capturedAt: '2026-09-14T13:00:00.000Z'};
    await queue.enqueue({...first, capturedAt: '2026-09-14T12:00:00.000Z'}, image);
    await queue.enqueue(second, image);
    const page = await queue.pageForBrowser('2026-09-14T00:00:00.000Z', '2026-09-15T00:00:00.000Z', 0, 1);
    expect(page.total).toBe(2); expect(page.records.map(r => r.event.id)).toEqual([second.id]);
    page.records[0].event.ocrText = 'mutated';
    expect(queue.recordForBrowser(second.id)?.event.ocrText).toBe(second.ocrText);
    expect((await queue.pageForBrowser('2026-09-14T00:00:00.000Z', '2026-09-15T00:00:00.000Z', 1, 1)).records.map(r => r.event.id)).toEqual([first.id]);
    expect((await queue.pageForBrowser('2026-09-15T00:00:00.000Z', '2026-09-16T00:00:00.000Z', 0, 1)).total).toBe(0);
  });
  it('rejects obsolete pending OCR records and old portable archives before any write',async()=>{
    await expect(queue.enqueue({...event(),ocr:{status:'pending'}},image)).rejects.toThrow();
    const archive=await queue.exportArchive();expect(archive.version).toBe(4);
    await expect(queue.importArchive({...archive,version:1})).rejects.toThrow();
    expect(queue.stats().depth).toBe(0);
    expect(await readdir(join(directory,'blobs'))).toEqual([]);
  });
  it('deduplicates identical image bytes while preserving every sampled observation and survives restart', async () => {
    await queue.enqueue(event(), image);
    await queue.enqueue(event('f50650f0-fb31-4215-90cd-c96dc62d5e93'), image);
    expect(queue.stats().depth).toBe(2);
    expect(await readdir(join(directory, 'blobs'))).toHaveLength(1);
    const restored = new DurableQueue(directory, limits); await restored.initialize();
    expect(restored.stats().depth).toBe(2);
    expect((await restored.next())?.image).toEqual(image);
    await restored.acknowledge(event().id,undefined,'https://central.example');
    expect(await readdir(join(directory, 'blobs'))).toHaveLength(1);
    await restored.acknowledge('f50650f0-fb31-4215-90cd-c96dc62d5e93',undefined,'https://central.example');
    expect(await readdir(join(directory,'blobs'))).toHaveLength(1);expect(restored.stats().depth).toBe(0);expect(restored.contentRecords()).toHaveLength(2);expect(await restored.imageForBrowser(event().id)).toEqual(image);
  });
  it('uses stable event IDs idempotently and rejects conflicting content', async () => {
    expect(await queue.enqueue(event(), image)).toBe(true);
    expect(await queue.enqueue(event(), image)).toBe(false);
    await expect(queue.enqueue({ ...event(), ocrText: 'changed' }, image)).rejects.toThrow('相同事件 ID');
    expect(queue.stats().depth).toBe(1);
  });
  it('serializes concurrent appends and ignores retired count settings without dropping old observations', async () => {
    queue.setConnection({ ...limits, maxQueueEvents: 1 });
    const results = await Promise.allSettled([queue.enqueue(event(), image), queue.enqueue(event('f50650f0-fb31-4215-90cd-c96dc62d5e93'), image)]);
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(queue.stats().depth).toBe(2);
  });
  it('counts all saved bytes while ignoring retired byte settings', async () => {
    queue.setConnection({ ...limits, maxQueueBytes: 20 });
    await expect(queue.enqueue(event(),image)).resolves.toBe(true);expect(queue.stats().bytes).toBeGreaterThan(20);expect(await readdir(join(directory,'blobs'))).toHaveLength(1);
  });
  it('persists retry scheduling across a crash and preserves unchanged retry payload', async () => {
    await queue.enqueue(event(), image);
    const original = await queue.next(0);
    await queue.failed(event().id, 1000, () => 0.5);
    const restored = new DurableQueue(directory, limits); await restored.initialize();
    expect(await restored.next(2999)).toBeUndefined();
    const retry = await restored.next(3000);
    expect(retry?.record.event).toEqual(original?.record.event);
    expect(retry?.image).toEqual(original?.image);
    expect(retry?.record.attempts).toBe(1);
    await restored.resetRetries();
    expect(await restored.next(0)).toBeDefined();
    expect(retryDelay(100, () => 0.5)).toBe(15 * 60000);
  });
  it('exports portable sanitized data and imports only after all hashes validate', async () => {
    await queue.enqueue(event(), image);
    const archive = await queue.exportArchive();
    expect(archive.blobs[imageHash(image)]).toBe(image.toString('base64'));
    expect(await queue.importArchive(archive)).toBe(0);
    const target = new DurableQueue(join(directory, 'target'), limits); await target.initialize();
    const invalid = structuredClone(archive); invalid.blobs[imageHash(image)] = Buffer.from('corrupted').toString('base64');
    await expect(target.importArchive(invalid)).rejects.toThrow();
    expect(target.stats().depth).toBe(0);
    expect(await target.importArchive(archive)).toBe(1);
    expect((await target.next())?.image).toEqual(image);
  });
  it('rejects excluded events and filesystem path IDs before writing', async () => {
    await expect(queue.enqueue({ ...event(), privacy: { ...event().privacy, excluded: true } } as never, image)).rejects.toThrow();
    await expect(queue.enqueue({ ...event(), id: '../outside' }, image)).rejects.toThrow();
    expect(queue.stats().depth).toBe(0);
  });
  it('cleans crash leftovers, while failing closed on corrupted durable records', async () => {
    const orphanHash = imageHash(image);
    await writeFile(join(directory, 'blobs', `${orphanHash}.jpg`), image);
    await writeFile(join(directory, 'blobs', 'interrupted.tmp'), 'partial');
    await queue.initialize();
    expect(await readdir(join(directory, 'blobs'))).toHaveLength(0);
    await queue.enqueue(event(), image);
    await writeFile(join(directory, 'blobs', `${orphanHash}.jpg`), Buffer.from('corrupt'));
    const restored = new DurableQueue(directory, limits);
    await expect(restored.initialize()).rejects.toThrow();
    expect(readSqliteRecord(directory, event().id)?.event.id).toBe(event().id);
  });
});

  it('persists and exports notes without synthetic blobs, retaining original text, mood and stable retries', async () => {
    const note = { ...event(), source: 'note' as const, imageMime: undefined, durationMs: 0, ocrText: '  合成记录\n第二行  ', mood: '平静', privacy: { excluded: false as const, redacted: false, mode: 'none' as const } };
    await queue.enqueue(note); await queue.failed(note.id, 1000, () => .5);
    expect(await readdir(join(directory, 'blobs'))).toEqual([]);
    const restored = new DurableQueue(directory, limits); await restored.initialize();
    expect((await restored.next(3000))?.record.event.ocrText).toBe(note.ocrText);
    expect((await restored.next(3000))?.image).toBeUndefined();
    const archive = await restored.exportArchive(); expect(archive.blobs).toEqual({});
    const target = new DurableQueue(join(directory, 'notes-target'), limits); await target.initialize();
    expect(await target.importArchive(archive)).toBe(1); expect(await target.importArchive(archive)).toBe(0);
    expect((await target.next())?.record.event.mood).toBe('平静');
    await target.acknowledge(note.id,undefined,'https://central.example'); expect(target.stats().depth).toBe(0);
    await expect(queue.enqueue(note, image)).rejects.toThrow('不得包含');
  });

it('keeps activity metadata durable but rejects all content fields and content-only capture parameters before disk', async () => {
  const { imageMime, ocrText, ...base } = event();
  const activity = { ...base, source: 'activity' as const, privacy: { excluded: false as const, redacted: false, mode: 'none' as const, collection: 'activity' as const }, metadata: { version: 1 as const, observedAt: base.capturedAt, capture: { intervalMs: 15000 }, device: { osVersion: 'synthetic' } } };
  await queue.enqueue(activity); await queue.failed(activity.id, 1000, () => .5);
  const reopened = new DurableQueue(directory, limits); await reopened.initialize(); expect((await reopened.next(3000))?.record.event).toEqual(extendState(undefined,activity)); expect(await readdir(join(directory, 'blobs'))).toEqual([]);
  for (const key of ['ocrText', 'imageMime', 'imageBase64', 'mood', 'title', 'windowTitle', 'provenance']) await expect(queue.enqueue({ ...activity, [key]: 'forbidden fixture' } as never)).rejects.toThrow();
  for (const key of ['width', 'height', 'displayScale', 'maskCount', 'ocrEnabled']) await expect(queue.enqueue({ ...activity, metadata: { ...activity.metadata, capture: { [key]: key === 'ocrEnabled' ? true : 1 } } } as never)).rejects.toThrow();
  await expect(queue.enqueue({ ...activity, metadata: { ...activity.metadata, state: { serialNumber: 'not allowed' } } } as never)).rejects.toThrow();
  await expect(queue.enqueue(activity, image)).rejects.toThrow('不得包含');
});

it('retains generated Mac notification observations across queue reload and metadata export', async () => {
  const base=event(),at=base.capturedAt;
  const notification={...base,source:'notification' as const,imageMime:undefined,ocr:undefined,ocrText:'',durationMs:0,
    privacy:{excluded:false as const,redacted:false,mode:'none' as const,collection:'content' as const},
    metadata:{version:1 as const,observedAt:at,collector:{method:'accessibility' as const},observation:{sessionId:base.id,elapsedRealtimeMs:1},notification:{action:'posted' as const,notificationKey:'ab'.repeat(32),postedAt:at,ongoing:false,groupSummary:false,text:'Generated notification'}}};
  await queue.enqueue(notification);
  const restored=new DurableQueue(directory,limits);await restored.initialize();
  expect((await restored.next())?.record.event.metadata?.notification?.text).toBe('Generated notification');
  expect(restored.exportMetadata().records[0].source).toBe('notification');
});

it('persists compacted observations across restart and ignores an acknowledgement for an older prefix',async()=>{
  const base=event(), first={...base,source:'activity' as const,privacy:{excluded:false as const,redacted:false,mode:'none' as const,collection:'activity' as const}};
  delete first.imageMime;delete first.ocrText;delete first.ocr;
  first.capturedAt='2026-09-17T00:00:00.000Z';first.durationMs=0;
  await queue.enqueue(first);await queue.enqueue({...first,id:crypto.randomUUID(),capturedAt:'2026-09-17T00:00:05.000Z',durationMs:5000});
  const restarted=new DurableQueue(directory,limits);await restarted.initialize();
  expect((await restarted.next())?.record.event.stateSeries?.samples).toHaveLength(2);
  await restarted.acknowledge(first.id,1,'https://central.example');expect(restarted.stats().depth).toBe(1);
});

it('packs stable snapshots without acknowledging other records when a receipt is partial', async () => {
  const a = event(), b = event('00000000-0000-4000-8000-000000000077');
  await queue.enqueue(a, image); await queue.enqueue(b, image);
  const batch = await queue.nextBatch(25, Date.now());
  expect(batch.map(item => item.record.event.id).sort()).toEqual([a.id, b.id].sort());
  await queue.acknowledge(a.id,undefined,'https://central.example');
  expect((await queue.nextBatch()).map(item => item.record.event.id)).toEqual([b.id]);
  const reopened = new DurableQueue(directory, limits); await reopened.initialize();
  expect((await reopened.next())?.record.event.id).toBe(b.id);
});

it('rejects contradictory sampled channel records before durable writes',async()=>{
 const base=event(),selected={duration:true,screenshots:false,structured:false};
 await expect(queue.enqueue({...base,durationMs:0,metadata:{version:1,observedAt:base.capturedAt,captureObservation:{id:base.id,selected}}},image)).rejects.toThrow();
 expect(queue.stats().depth).toBe(0);expect(readSqliteRecord(directory, base.id)).toBeUndefined();expect(await readdir(join(directory,'blobs'))).toEqual([]);
});

it('preserves structured media facts and retry state through restart without duration or pixels',async()=>{
 const base=event(),selected={duration:false,screenshots:false,structured:true};
 const media={...base,appId:'com.google.Chrome',source:'media' as const,durationMs:0,imageMime:undefined,ocr:undefined,ocrText:'',privacy:{excluded:false as const,redacted:false,mode:'none' as const,collection:'content' as const},metadata:{version:1 as const,observedAt:base.capturedAt,captureObservation:{id:base.id,selected},collector:{method:'browser_dom' as const},media:{status:'available' as const,sessions:[{sessionId:'generated-media',appId:'com.google.Chrome',appName:base.appName,appVisibility:'foreground' as const,playbackType:'local' as const,playbackState:'playing' as const,title:'Generated media title',positionMs:3000}]}}};
 await queue.enqueue(media);await queue.failed(base.id,Date.now(),()=>0.5);
 const reopened=new DurableQueue(directory,limits);await reopened.initialize();const stored=reopened.recordForHistory(base.id);expect(stored?.event.metadata).toEqual(media.metadata);expect(stored?.attempts).toBe(1);expect(stored?.nextAttemptAt).toBeGreaterThan(Date.now());expect(await readdir(join(directory,'blobs'))).toEqual([]);
 await expect(reopened.enqueue({...media,id:crypto.randomUUID(),durationMs:5000})).rejects.toThrow();
 await expect(reopened.enqueue({...media,id:crypto.randomUUID(),metadata:{...media.metadata,media:{...media.metadata.media,unexpected:true}}} as any)).rejects.toThrow();
 expect(reopened.stats().depth).toBe(1);
});
