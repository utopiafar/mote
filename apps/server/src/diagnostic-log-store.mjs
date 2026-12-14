import { constants } from 'node:fs';
import { mkdir, open, readdir, rename, lstat, unlink, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { LOG_CHANNELS, logRetentionFromDocument, MAX_LOG_FILE_BYTES } from './log-retention-config.mjs';

const dailyPattern = /^(central|supervisor)\.(error|warn|info|debug|trace)\.(\d{4}-\d{2}-\d{2})\.(\d{3,})\.ndjson$/;
const legacyPattern = /^(central|supervisor)\.(error|warn|info|debug|trace)\.(\d{13})\.(\d{13})\.([a-f0-9-]{36})\.ndjson$/;
const priority = ['trace', 'debug', 'info', 'warn', 'error'];

function parseLogName(name) {
  let m = dailyPattern.exec(name);
  if (m) {
    return {
      name, family: m[1], channel: m[2], day: m[3], seq: Number(m[4]),
      firstAt: `${m[3]}T00:00:00.000Z`, lastAt: `${m[3]}T23:59:59.999Z`, legacy: false,
    };
  }
  m = legacyPattern.exec(name);
  if (m) {
    return {
      name, family: m[1], channel: m[2], day: new Date(Number(m[4])).toISOString().slice(0, 10), seq: 0,
      firstAt: new Date(Number(m[3])).toISOString(), lastAt: new Date(Number(m[4])).toISOString(), legacy: true,
    };
  }
  return null;
}

function compareLogFiles(a, b) {
  return b.day.localeCompare(a.day)
    || b.lastAt.localeCompare(a.lastAt)
    || (b.seq ?? 0) - (a.seq ?? 0)
    || (b.modifiedAt ?? 0) - (a.modifiedAt ?? 0)
    || b.name.localeCompare(a.name);
}

const conflict = () => Object.assign(new Error('Log cleanup selection changed; preview again'), { statusCode: 409 });

/** Lightweight daily-rotated NDJSON log store (no SQLite lock file, no per-line renames).
 * Central writes `central.*` files and supervisor writes `supervisor.*` files,
 * serialized in-process with symlink protection (O_NOFOLLOW) and 0o600 permissions. */
export class DiagnosticLogStore {
  constructor(directory, options = {}) {
    this.directory = directory;
    this.family = options.family ?? 'central';
    if (!['central', 'supervisor'].includes(this.family)) throw Error('Invalid log family');
    const defaults = logRetentionFromDocument({});
    this.policy = {
      ...defaults,
      ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)),
      retention: { ...defaults.retention, ...options.retention },
    };
    this.now = options.now ?? (() => new Date());
    this.serial = Promise.resolve();
    this.files = [];
    this.lastCleanup = null;
    this.deletedFiles = 0;
    this.deletedBytes = 0;
    this.dropped = 0;
    this.diskPressure = false;
    this.current = new Map();
    this.otherBytes = 0;
    this.inventoried = false;
  }

  enqueue(task) {
    const result = this.serial.then(async () => {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      return await task();
    });
    this.serial = result.catch(() => {});
    return result;
  }

  async inventory() {
    const previous = new Map(this.files.map(f => [f.name, f]));
    const files = [];
    this.otherBytes = 0;
    const nowMs = this.now().getTime();
    for (const name of await readdir(this.directory)) {
      const parsed = parseLogName(name);
      if (!parsed) {
        if (/\.(?:log|ndjson|gz|tmp)$/.test(name) || ['central.lock', 'retention-state.json'].includes(name)) {
          try {
            const s = await lstat(join(this.directory, name));
            if (s.isFile()) this.otherBytes += s.size;
          } catch (e) { if (e.code !== 'ENOENT') throw e; }
        }
        continue;
      }
      try {
        const f = await open(join(this.directory, name), constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const s = await f.stat();
          if (s.isFile() && (s.mode & 0o777) !== 0o600) await f.chmod(0o600);
          if (s.isFile()) {
            const prev = previous.get(name);
            let firstAt = parsed.firstAt;
            let lastAt = parsed.lastAt;
            if (!parsed.legacy) {
              if (prev && prev.bytes === s.size && prev.modifiedAt === s.mtimeMs) {
                firstAt = prev.firstAt;
                lastAt = prev.lastAt;
              } else {
                const dayStart = Date.parse(`${parsed.day}T00:00:00.000Z`);
                const dayEnd = Date.parse(`${parsed.day}T23:59:59.999Z`);
                const ceiling = Math.max(dayStart, Math.min(dayEnd, nowMs));
                const clamped = Math.min(ceiling, Math.max(dayStart, Math.floor(s.mtimeMs)));
                lastAt = new Date(clamped).toISOString();
              }
            }
            files.push({
              name, family: parsed.family, channel: parsed.channel,
              firstAt, lastAt,
              bytes: s.size, modifiedAt: s.mtimeMs, day: parsed.day, seq: parsed.seq, legacy: parsed.legacy,
            });
          }
        } finally { await f.close(); }
      } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    files.sort(compareLogFiles);
    this.files = files;
    this.inventoried = true;
    return files;
  }

  async readState() {
    let file;
    try {
      file = await open(join(this.directory, 'retention-state.json'), constants.O_RDONLY | constants.O_NOFOLLOW);
      if ((await file.stat()).size > 1024) return null;
      const v = JSON.parse(await file.readFile('utf8')).lastCleanup;
      if (v && ['expired', 'channel_capacity', 'total_capacity', 'disk_pressure', 'manual'].includes(v.reason)
        && LOG_CHANNELS.includes(v.channel) && typeof v.at === 'string' && /^\d{4}-\d\d-\d\dT/.test(v.at)
        && Number.isFinite(Date.parse(v.at)) && Number.isSafeInteger(v.files) && v.files >= 0
        && Number.isSafeInteger(v.bytes) && v.bytes >= 0) {
        return { at: v.at, reason: v.reason, channel: v.channel, files: v.files, bytes: v.bytes };
      }
      return null;
    } catch (error) {
      if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
      throw error;
    } finally { await file?.close(); }
  }

  async saveState() {
    const previous = await this.readState();
    if (previous && (!this.lastCleanup || previous.at > this.lastCleanup.at)) this.lastCleanup = previous;
    const path = join(this.directory, 'retention-state.json');
    const temp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    const before = await lstat(path).then(s => s.isFile() ? s.size : 0, e => e.code === 'ENOENT' ? 0 : Promise.reject(e));
    const text = JSON.stringify({ lastCleanup: this.lastCleanup });
    const file = await open(temp, constants.O_CREAT | constants.O_TRUNC | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try {
      await file.chmod(0o600);
      await file.writeFile(text);
    } finally { await file.close(); }
    await rename(temp, path);
    this.otherBytes += Buffer.byteLength(text) - before;
  }

  async init() {
    await this.enqueue(async () => {
      // Remove legacy lock files left by older releases so restarts never stall.
      for (const stale of ['retention.lock', 'retention-mutex.sqlite']) {
        await unlink(join(this.directory, stale)).catch(() => {});
      }
      const deletedBefore = this.deletedFiles;
      await this.inventory();
      this.lastCleanup = await this.readState();
      await this.prune();
      if (this.deletedFiles > deletedBefore) await this.saveState();
    });
  }

  async remove(file, reason) {
    try { await unlink(join(this.directory, file.name)); }
    catch (e) { if (e.code === 'ENOENT') return; throw e; }
    this.files = this.files.filter(f => f.name !== file.name);
    for (const [channel, current] of this.current) if (current.name === file.name) this.current.delete(channel);
    this.deletedFiles++;
    this.deletedBytes += file.bytes;
    this.lastCleanup = {
      at: this.now().toISOString(), reason, channel: file.channel,
      files: this.deletedFiles, bytes: this.deletedBytes,
    };
  }

  async prune(incoming) {
    const now = this.now().getTime();
    for (const file of [...this.files]) {
      if (Date.parse(file.lastAt) <= now - this.policy.retention[file.channel].days * 86400000) {
        await this.remove(file, 'expired');
      }
    }
    for (const channel of LOG_CHANNELS) {
      let bytes = this.files.filter(f => f.channel === channel).reduce((n, f) => n + f.bytes, 0)
        + (incoming?.channel === channel ? incoming.bytes : 0);
      for (const file of [...this.files].reverse().filter(f => f.channel === channel)) {
        if (bytes <= this.policy.retention[channel].maxBytes) break;
        await this.remove(file, 'channel_capacity');
        bytes -= file.bytes;
      }
    }
    const reserve = Math.min(4096, Math.floor(this.policy.maxTotalBytes / 4));
    let bytes = this.files.reduce((n, f) => n + f.bytes, 0) + this.otherBytes + reserve + (incoming?.bytes ?? 0);
    for (const channel of priority) {
      for (const file of [...this.files].reverse().filter(f => f.channel === channel && (!incoming || priority.indexOf(channel) <= priority.indexOf(incoming.channel)))) {
        if (bytes <= this.policy.maxTotalBytes) break;
        await this.remove(file, 'total_capacity');
        bytes -= file.bytes;
      }
    }
    const fs = await statfs(this.directory);
    this.diskPressure = fs.bavail * fs.bsize < (this.policy.minFreeBytes ?? 1024 * 1024 * 1024);
    if (this.diskPressure) {
      for (const file of [...this.files].reverse().filter(f => f.channel === 'trace' || f.channel === 'debug')) {
        await this.remove(file, 'disk_pressure');
      }
    }
    return this.files.reduce((n, f) => n + f.bytes, 0) + this.otherBytes + reserve + (incoming?.bytes ?? 0) <= this.policy.maxTotalBytes;
  }

  nextSegmentName(channel, day) {
    let maxSeq = 0;
    for (const f of this.files) {
      if (f.family === this.family && f.channel === channel && f.day === day && !f.legacy && (f.seq ?? 0) > maxSeq) {
        maxSeq = f.seq;
      }
    }
    const seq = maxSeq + 1;
    return { seq, name: `${this.family}.${channel}.${day}.${String(seq).padStart(3, '0')}.ndjson` };
  }

  async append(records) {
    return this.enqueue(async () => {
      const written = [];
      if (!records.length) return written;
      const deletedBefore = this.deletedFiles;
      const reserve = Math.min(4096, Math.floor(this.policy.maxTotalBytes / 4));
      let batchBytes = 0;
      for (const record of records) {
        if (typeof record?.line === 'string') batchBytes += Buffer.byteLength(record.line);
      }
      const cachedTotal = this.files.reduce((n, f) => n + f.bytes, 0) + this.otherBytes + reserve;
      const needsInventory = !this.inventoried || cachedTotal + batchBytes > this.policy.maxTotalBytes
        || this.files.some(f => f.family !== this.family);
      if (needsInventory) await this.inventory();
      await this.prune();
      let pending = null;
      const flushPending = async () => {
        if (!pending) return;
        const job = pending;
        pending = null;
        const path = join(this.directory, job.target.name);
        // Clear cached active segment before writing so any failed/partial write
        // forces cold-pickup tail validation and rotation on the next append.
        this.current.delete(job.channel);
        let modifiedAt;
        try {
          const file = await open(path, constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
          try {
            if (job.isNew) await file.chmod(0o600);
            await file.writeFile(job.chunks.length === 1 ? job.chunks[0] : job.chunks.join(''));
            modifiedAt = (await file.stat()).mtimeMs;
          } finally { await file.close(); }
        } catch (error) {
          this.inventoried = false;
          throw error;
        }
        const next = {
          name: job.target.name, family: this.family, channel: job.channel, day: job.day, seq: job.target.seq, legacy: false,
          firstAt: job.firstAt, lastAt: job.lastAt, bytes: job.baseBytes + job.bytes, modifiedAt,
        };
        this.files = this.files.filter(f => f.name !== job.target.name);
        this.files.unshift(next);
        this.files.sort(compareLogFiles);
        this.current.set(job.channel, next);
      };
      for (const record of records) {
        const { channel, line, at } = record;
        if (!LOG_CHANNELS.includes(channel) || !Number.isFinite(Date.parse(at)) || !line.endsWith('\n')) {
          await flushPending();
          throw Error('Invalid diagnostic record');
        }
        const bytes = Buffer.byteLength(line);
        const limit = Math.min(this.policy.maxBytes, this.policy.retention[channel].maxBytes, this.policy.maxTotalBytes);
        if (bytes > limit || (this.diskPressure && (channel === 'trace' || channel === 'debug'))) {
          await flushPending();
          this.dropped++;
          written.push(null);
          continue;
        }
        const pendingBytes = pending?.bytes ?? 0;
        const pendingSameChannel = pending?.channel === channel ? pending.bytes : 0;
        const totalWithIncoming = this.files.reduce((n, f) => n + f.bytes, 0) + this.otherBytes + reserve + pendingBytes + bytes;
        const channelWithIncoming = this.files.filter(f => f.channel === channel).reduce((n, f) => n + f.bytes, 0) + pendingSameChannel + bytes;
        if (totalWithIncoming > this.policy.maxTotalBytes || channelWithIncoming > this.policy.retention[channel].maxBytes) {
          await flushPending();
          if (!(await this.prune({ channel, bytes }))) {
            this.dropped++;
            written.push(null);
            continue;
          }
        }
        const day = at.slice(0, 10);
        if (pending && pending.channel === channel && pending.day === day && pending.baseBytes + pending.bytes + bytes <= limit) {
          pending.chunks.push(line);
          pending.bytes += bytes;
          if (at < pending.firstAt) pending.firstAt = at;
          if (at > pending.lastAt) pending.lastAt = at;
          written.push(pending.target.name);
          continue;
        }
        await flushPending();
        let current = this.current.get(channel);
        if (!current) {
          current = this.files.find(f => f.family === this.family && f.channel === channel && !f.legacy && f.day === day);
          // On cold pickup of an existing segment, start a new segment if the file does not end with a newline.
          if (current && current.bytes > 0) {
            const tail = await open(join(this.directory, current.name), constants.O_RDONLY | constants.O_NOFOLLOW);
            try {
              const byte = Buffer.alloc(1);
              const size = (await tail.stat()).size;
              if (size && (await tail.read(byte, 0, 1, size - 1)).bytesRead && byte[0] !== 10) current = undefined;
            } finally { await tail.close(); }
          }
        }
        if (current && (!this.files.some(f => f.name === current.name) || current.legacy || current.day !== day || current.bytes + bytes > limit)) {
          current = undefined;
        }
        const target = current
          ? { name: current.name, seq: current.seq }
          : this.nextSegmentName(channel, day);
        pending = {
          channel, day, target, isNew: !current,
          baseBytes: current?.bytes ?? 0, bytes,
          firstAt: current ? (at < current.firstAt ? at : current.firstAt) : at,
          lastAt: current ? (at > current.lastAt ? at : current.lastAt) : at,
          chunks: [line],
        };
        written.push(target.name);
      }
      await flushPending();
      const totalAfter = this.files.reduce((n, f) => n + f.bytes, 0) + this.otherBytes + reserve;
      if (totalAfter > this.policy.maxTotalBytes) await this.prune();
      if (this.deletedFiles > deletedBefore) await this.saveState();
      return written;
    });
  }

  async refresh() {
    await this.enqueue(async () => {
      const deletedBefore = this.deletedFiles;
      await this.inventory();
      await this.prune();
      if (this.deletedFiles > deletedBefore) await this.saveState();
    });
    return this.snapshot();
  }

  snapshot() {
    return {
      totalBytes: this.files.reduce((n, f) => n + f.bytes, 0) + this.otherBytes,
      unmanagedBytes: this.otherBytes,
      maxTotalBytes: this.policy.maxTotalBytes,
      files: this.files.map(({ day: _d, seq: _s, legacy: _l, ...f }, index) => ({ ...f, index })),
      channels: LOG_CHANNELS.map(channel => {
        const files = this.files.filter(f => f.channel === channel);
        return {
          channel, ...this.policy.retention[channel],
          bytes: files.reduce((n, f) => n + f.bytes, 0),
          oldestAt: files.length ? files.reduce((a, f) => f.firstAt < a ? f.firstAt : a, files[0].firstAt) : null,
          newestAt: files[0]?.lastAt ?? null,
        };
      }),
      lastCleanup: this.lastCleanup,
      deletedFiles: this.deletedFiles,
      deletedBytes: this.deletedBytes,
      droppedEvents: this.dropped,
      diskPressure: this.diskPressure,
    };
  }

  async preview(kind) {
    if (!['trace', 'all'].includes(kind)) throw Error('Invalid cleanup kind');
    return this.enqueue(async () => {
      await this.inventory();
      const files = this.files
        .filter(f => kind === 'all' || f.channel === 'trace')
        .map(({ day: _d, seq: _s, legacy: _l, ...f }) => ({ ...f }));
      return {
        kind, files,
        bytes: files.reduce((n, f) => n + f.bytes, 0),
        oldestAt: files.length ? files.reduce((v, f) => f.firstAt < v ? f.firstAt : v, files[0].firstAt) : null,
        newestAt: files[0]?.lastAt ?? null,
      };
    });
  }

  async clear(plan) {
    if (!plan || !['trace', 'all'].includes(plan.kind) || !Array.isArray(plan.files) || plan.files.length > 100000) throw conflict();
    return this.enqueue(async () => {
      await this.inventory();
      const selected = [], seen = new Set();
      for (const file of plan.files) {
        if (!file || seen.has(file.name) || !parseLogName(file.name)
          || (plan.kind === 'trace' && !file.name.startsWith('central.trace.') && !file.name.startsWith('supervisor.trace.'))) {
          throw conflict();
        }
        const actual = this.files.find(f => f.name === file.name);
        if (!actual || actual.bytes !== file.bytes || actual.firstAt !== file.firstAt || actual.lastAt !== file.lastAt) {
          throw conflict();
        }
        seen.add(file.name);
        selected.push(actual);
      }
      // Check and remove foreign-family segments first, re-verifying size/mtime
      // immediately before unlink (best-effort without a cross-process lock file).
      selected.sort((a, b) => Number(a.family === this.family) - Number(b.family === this.family));
      for (const file of selected) {
        if (file.family !== this.family) {
          let stat;
          try { stat = await lstat(join(this.directory, file.name)); }
          catch (e) { if (e.code === 'ENOENT') throw conflict(); throw e; }
          if (!stat.isFile() || stat.size !== file.bytes || stat.mtimeMs !== file.modifiedAt) throw conflict();
        }
        await this.remove(file, 'manual');
      }
      await this.saveState();
      return { deletedFiles: selected.length, deletedBytes: selected.reduce((n, f) => n + f.bytes, 0) };
    });
  }

  settled() { return this.serial; }

  async read(index, read, missing) {
    const opened = await this.enqueue(async () => {
      await this.inventory();
      const isValidName = typeof index === 'string' && (Boolean(parseLogName(index)) || /^[a-f0-9-]{36}$/.test(index));
      if (typeof index === 'number' ? !Number.isSafeInteger(index) || index < 0 : !isValidName) {
        throw Object.assign(new Error('Invalid log file'), { statusCode: 400 });
      }
      const info = typeof index === 'number'
        ? this.files[index]
        : this.files.find(f => f.name === index || (f.legacy && f.name.split('.')[4] === index));
      if (!info) return null;
      const file = await open(join(this.directory, info.name), constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const s = await file.stat();
        if (s.size > MAX_LOG_FILE_BYTES) throw Error('Log exceeds read limit');
        return { file, size: s.size };
      } catch (e) { await file.close(); throw e; }
    });
    if (!opened) return missing();
    try { return await read(opened.file, opened.size); }
    finally { await opened.file.close(); }
  }
}
