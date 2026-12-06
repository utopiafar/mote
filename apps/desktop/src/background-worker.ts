import {DESKTOP_STORAGE_VERSION} from './storage-format';
import '@mote/shared/i18n-desktop';
import {spoolOriginal,spoolBytes,originalPart} from './original-spool';
import {sourceState} from './source-state-store';
import { moteText, configureLocale, type Locale } from '@mote/shared/i18n';
import {scanCodingAgent} from './coding-agents';
import {compressionPreview} from './compression-preview';
import { parentPort } from 'node:worker_threads';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import sharp from 'sharp';
import { maskBitmap } from './privacy';
import { validateRecord, validateImage, type QueueArchive, type QueueRecord } from './queue';
import { QUEUE_DB_FILENAME } from './queue-db';
import type { BackgroundRequest, WorkProgress } from './background';
import { encodeLocalContent, readLocalContent } from './local-content';

type WorkerSignal = Pick<AbortSignal,'aborted'|'throwIfAborted'> & {beginCommit:()=>void};
async function execute(request: BackgroundRequest, progress: (value: WorkProgress) => void,signal?:WorkerSignal): Promise<unknown> {
  switch (request.kind) {
    case 'spool-original': return spoolOriginal(request.path,request.directory,request.expected);
    case 'spool-bytes': return spoolBytes(request.bytes,request.directory);
    case 'original-part': return originalPart(request.spool,request.part);
    case 'source-state': return sourceState(request.path,request.patches);
    case 'coding-scan': return scanCodingAgent(request.root,request.provider,request.options,request.checkpoint,signal);
    case 'compression-preview': return compressionPreview(request.quality,request.maxSide);
    case 'browse': {
      const rows = request.records.filter(record => record.at >= request.after && record.at < request.before)
        .sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id));
      return { ids: rows.slice(request.offset, request.offset + request.limit).map(record => record.id), total: rows.length };
    }
    case 'json-read': {
      try { return JSON.parse((await readLocalContent(request.path)).toString('utf8')); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
    }
    case 'json-write': {
      const body = JSON.stringify(request.value);
      const encoded = encodeLocalContent(body);
      if (request.maximum !== undefined && encoded.length > request.maximum) throw new Error(moteText("来源待同步队列已满，恢复网络后重试"));
      await mkdir(dirname(request.path), { recursive: true, mode: 0o700 });
      const temporary = request.path + '.' + randomUUID() + '.tmp';
      try {
        const handle = await open(temporary, 'wx', 0o600);
        try { await handle.writeFile(encoded); await handle.sync(); } finally { await handle.close(); }
        await rename(temporary, request.path);
        if (process.platform !== 'win32') { const directory = await open(dirname(request.path), 'r'); try { await directory.sync(); } finally { await directory.close(); } }
      } finally { await unlink(temporary).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }); }
      return;
    }
    case 'hash': return createHash('sha256').update(request.bytes).digest('hex');
    case 'mask': return maskBitmap(Buffer.from(request.bytes), request.width, request.height, request.rectangles);
    case 'jpeg': {
      const bytes = Buffer.from(request.bytes);
      if (bytes.length !== request.width * request.height * 4) throw new Error(moteText("截图像素格式不正确"));
      // Electron supplies BGRA; libvips raw input expects RGBA.
      for (let i = 0; i < bytes.length; i += 4) { const blue = bytes[i]; bytes[i] = bytes[i + 2]; bytes[i + 2] = blue; }
      return sharp(bytes, { raw: { width: request.width, height: request.height, channels: 4 } }).removeAlpha().jpeg({ quality: request.quality }).toBuffer();
    }
    case 'preview': {
      let image = sharp(Buffer.from(request.bytes), { limitInputPixels: 16_777_216 }).rotate();
      if (request.thumbnail) image = image.resize(480, 480, { fit: 'inside', withoutEnlargement: true });
      return `data:image/jpeg;base64,${(await image.jpeg({ quality: request.thumbnail ? 70 : 90 }).toBuffer()).toString('base64')}`;
    }
    case 'archive-export': {
      signal?.throwIfAborted();
      const dbPath = join(request.directory, QUEUE_DB_FILENAME);
      let hasSqlite = false;
      try {
        const info = await lstat(dbPath);
        if (!info.isFile() || info.isSymbolicLink()) throw new Error(moteText("截图存储目录不完整，连接原磁盘后重试"));
        hasSqlite = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') hasSqlite = false;
        else throw error;
      }
      const temporary = `${request.path}.${randomUUID()}.tmp`;
      signal?.throwIfAborted();
      const file = await open(temporary, 'wx', 0o600);
      const blobs = new Set<string>();
      let db: DatabaseSync | undefined;
      try {
        await file.writeFile(`{"format":"mote-desktop-queue","version":${DESKTOP_STORAGE_VERSION},"records":[`);
        if (hasSqlite) {
          db = new DatabaseSync(dbPath, { readOnly: true });
          const total = Number((db.prepare('SELECT COUNT(*) AS n FROM records').get() as { n: number }).n);
          const pageStmt = db.prepare('SELECT record_json FROM records ORDER BY seq ASC LIMIT ? OFFSET ?');
          const batchSize = 500;
          let written = 0;
          for (let offset = 0; offset < total; offset += batchSize) {
            signal?.throwIfAborted();
            const rows = pageStmt.all(batchSize, offset) as { record_json: string }[];
            for (const row of rows) {
              signal?.throwIfAborted();
              const record = validateRecord(JSON.parse(row.record_json));
              signal?.throwIfAborted();
              if (record.blobHash) blobs.add(record.blobHash);
              await file.writeFile((written ? ',' : '') + JSON.stringify(record));
              written++;
              progress({ message: moteText("正在导出记录"), completed: written, total });
            }
          }
          db.close();
          db = undefined;
        } else {
          const names = (await readdir(join(request.directory, 'events'))).filter(name => /^[0-9a-f-]{36}\.json$/i.test(name));
          for (let i = 0; i < names.length; i++) {
            signal?.throwIfAborted();
            const record = validateRecord(JSON.parse((await readLocalContent(join(request.directory, 'events', names[i]))).toString('utf8')));
            signal?.throwIfAborted();
            if (record.blobHash) blobs.add(record.blobHash);
            await file.writeFile((i ? ',' : '') + JSON.stringify(record));
            progress({ message: moteText("正在导出记录"), completed: i + 1, total: names.length });
          }
        }
        signal?.throwIfAborted();
        await file.writeFile('],"blobs":{');
        let count = 0;
        for (const hash of blobs) {
          signal?.throwIfAborted();
          const bytes = await readLocalContent(join(request.directory, 'blobs', hash + '.jpg')); validateImage(bytes, hash);
          signal?.throwIfAborted();
          await file.writeFile((count ? ',' : '') + JSON.stringify(hash) + ':' + JSON.stringify(bytes.toString('base64')));
          progress({ message: moteText("正在导出图片"), completed: ++count, total: blobs.size });
        }
        signal?.throwIfAborted();
        await file.writeFile('}}'); await file.sync();
      } catch (error) {
        if (db) { try { db.close(); } catch { /* ignore */ } }
        await file.close();
        await unlink(temporary).catch(() => {});
        throw error;
      }
      await file.close();
      try {
        // The CAS is the commit boundary: cancellation that wins it leaves the
        // existing destination untouched; after it the rename owns the result.
        signal?.beginCommit();
        progress({message:moteText("正在导出队列"),phase:'committing'});
        await rename(temporary, request.path);
        progress({message:moteText("导出文件已生成"),phase:'committed'});
      } catch (error) { await unlink(temporary).catch(() => {}); throw error; }
      return;
    }
    case 'archive-prepare': {
      progress({ message: moteText("正在读取和解析备份") });
      const input = await open(request.path, 'r');
      let archive: QueueArchive;
      try {
        if ((await input.stat()).size > 360 * 1024 * 1024) throw new Error(moteText("备份超过 360 MiB，使用完整 queue 文件夹迁移"));
        archive = JSON.parse(await input.readFile('utf8')) as QueueArchive;
      } finally { await input.close(); }
      if (archive?.format !== 'mote-desktop-queue' || archive.version !== DESKTOP_STORAGE_VERSION || !Array.isArray(archive.records) || archive.records.length > 1_000_000 || !archive.blobs || typeof archive.blobs !== 'object') throw new Error(moteText("不是 Mote 电脑端队列备份"));
      await mkdir(join(request.staging, 'events'), { mode: 0o700 });
      await mkdir(join(request.staging, 'blobs'), { mode: 0o700 });
      const unique = new Map<string, QueueRecord>(), images = new Map<string, number>();
      for (let i = 0; i < archive.records.length; i++) {
        const record = validateRecord(archive.records[i]);
        if (record.blobHash) {
          if (!images.has(record.blobHash)) {
            const encoded = archive.blobs[record.blobHash];
            if (typeof encoded !== 'string' || encoded.length > 8 * 1024 * 1024 * 1.4) throw new Error(moteText("备份图片缺失或太大"));
            const bytes = Buffer.from(encoded, 'base64'); validateImage(bytes, record.blobHash);
            await writeFile(join(request.staging, 'blobs', record.blobHash + '.jpg'), bytes, { mode: 0o600 });
            images.set(record.blobHash, bytes.length);
          }
          if (images.get(record.blobHash) !== record.blobBytes) throw new Error(moteText("备份图片长度不匹配"));
        }
        const prior = unique.get(record.event.id);
        if (prior && (prior.blobHash !== record.blobHash || JSON.stringify(prior.event) !== JSON.stringify(record.event))) throw new Error(moteText("备份包含冲突的事件 ID"));
        if (!prior) {
          unique.set(record.event.id, record);
          await writeFile(join(request.staging, 'events', record.event.id + '.json'), JSON.stringify({ ...record, attempts: 0, nextAttemptAt: 0 }), { mode: 0o600 });
        }
        if (i % 100 === 0 || i + 1 === archive.records.length) progress({ message: moteText("正在校验备份"), completed: i + 1, total: archive.records.length });
      }
      return unique.size;
    }
  }
}
let chain = Promise.resolve();
parentPort!.on('message', ({ id, request, locale,cancellation,progressAck }: { locale?: Locale; id: number; request: BackgroundRequest;cancellation?:SharedArrayBuffer;progressAck?:boolean }) => {
  chain = chain.then(async () => {
    let lastProgress = 0;
    try {
      configureLocale(() => locale ?? 'zh-CN');
      const flag=cancellation?new Int32Array(cancellation):undefined;
      const signal:WorkerSignal|undefined=flag?{
        get aborted(){return Atomics.load(flag,0)===1;},
        throwIfAborted(){if(Atomics.load(flag,0)===1)throw new DOMException('Background operation cancelled','AbortError');},
        beginCommit(){if(Atomics.compareExchange(flag,0,0,2)!==0)throw new DOMException('Background operation cancelled','AbortError');},
      }:undefined;
      const value = await execute(request, progress => {
        const now = Date.now(); if (!progress.phase && now - lastProgress < 100 && progress.completed !== progress.total) return;
        lastProgress = now;
        const sequence=progressAck&&flag?Atomics.load(flag,1):undefined;
        parentPort!.postMessage({ id, progress });
        // An observed progress callback must run before an abortable export
        // advances, so revocation can win before the final rename.
        if(sequence!==undefined&&flag)Atomics.wait(flag,1,sequence);
      },signal);
      parentPort!.postMessage({ id, value });
    } catch (error) { parentPort!.postMessage({ id, error: error instanceof Error ? error.message : moteText("后台处理失败") }); }
  });
});
