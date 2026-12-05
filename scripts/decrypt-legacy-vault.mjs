import { createDecipheriv, createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { LEGACY_ENCRYPTED_COLUMNS, hasLegacyEncryptedSqliteState } from '../apps/server/src/legacy-encryption-check.mjs';

const USAGE = 'Stop the central server first. Usage: node scripts/decrypt-legacy-vault.mjs --data <dataDir> [--key <64-hex>] [--dry-run]';

/** Managed subdirectories that stored flat/nested `.aes` content chunks or batches. */
const MANAGED_CONTENT_ROOTS = [
  ['files', 'objects'],
  ['files', 'uploads'],
  ['import-uploads'],
  ['source-archive'],
  ['cache', 'thumbnails'],
];

const HASH_RE = /^[a-f0-9]{64}$/;
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SEALED_APP_AES_RE = /^(?:manifest|0|[1-9][0-9]*)\.aes$/;
const STREAM_CHUNK_BYTES = 64 * 1024;
const SQLITE_BATCH_SIZE = 500;

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const owned = uid => !process.getuid || uid === process.getuid();

function assertOrdinaryFile(path) {
  const info = lstatSync(path);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || !owned(info.uid) || realpathSync(path) !== path) {
    throw new Error(`Expected ordinary private file without links: ${path}`);
  }
  return info;
}

function assertOptionalOrdinaryFile(path) {
  let info;
  try { info = lstatSync(path); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || !owned(info.uid) || realpathSync(path) !== path) {
    throw new Error(`Expected ordinary private file without links: ${path}`);
  }
  return info;
}

function assertOrdinaryDir(path) {
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink() || !owned(info.uid) || realpathSync(path) !== path) {
    throw new Error(`Expected ordinary directory without symlinks: ${path}`);
  }
  return info;
}

function readExact(fd, buffer, length, position) {
  let offset = 0;
  while (offset < length) {
    const n = readSync(fd, buffer, offset, length - offset, position + offset);
    if (n <= 0) throw new Error('Unexpected end of file while reading');
    offset += n;
  }
}

function writeAll(fd, buffer) {
  let offset = 0;
  while (offset < buffer.length) {
    const n = writeSync(fd, buffer, offset, buffer.length - offset);
    if (n <= 0) throw new Error('Short write while writing decrypted content');
    offset += n;
  }
}

/** Stream-decrypt an AES-256-GCM `.aes` file in constant 64 KiB memory, calling
 * `onChunk(chunk)` for each plaintext slice and verifying the GCM auth tag. */
function streamDecryptAesFile(aesPath, key, onChunk) {
  if (!key) throw new Error('Encrypted content requires its original 64-hex key');
  const info = assertOrdinaryFile(aesPath);
  const fd = openSync(aesPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== info.dev || opened.ino !== info.ino || opened.size < 28) {
      throw new Error(`Encrypted file is invalid or changed during read: ${aesPath}`);
    }
    const iv = Buffer.alloc(12);
    const tag = Buffer.alloc(16);
    readExact(fd, iv, 12, 0);
    readExact(fd, tag, 16, opened.size - 16);
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);

    const payloadBytes = opened.size - 28;
    const input = Buffer.allocUnsafe(Math.min(STREAM_CHUNK_BYTES, Math.max(1, payloadBytes)));
    let remaining = payloadBytes;
    let position = 12;
    while (remaining > 0) {
      const toRead = Math.min(input.length, remaining);
      readExact(fd, input, toRead, position);
      position += toRead;
      remaining -= toRead;
      const plain = decipher.update(input.subarray(0, toRead));
      if (plain.length && onChunk) onChunk(plain);
    }
    const finalChunk = decipher.final();
    if (finalChunk.length && onChunk) onChunk(finalChunk);
    return payloadBytes;
  } finally {
    closeSync(fd);
  }
}

/** Stream-compare two files byte-for-byte in constant 64 KiB memory. */
function filesByteEqual(pathA, pathB) {
  const fdA = openSync(pathA, constants.O_RDONLY | constants.O_NOFOLLOW);
  const fdB = openSync(pathB, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const statA = fstatSync(fdA);
    const statB = fstatSync(fdB);
    if (!statA.isFile() || !statB.isFile() || statA.size !== statB.size) return false;
    const bufA = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    const bufB = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let pos = 0;
    while (pos < statA.size) {
      const len = Math.min(STREAM_CHUNK_BYTES, statA.size - pos);
      readExact(fdA, bufA, len, pos);
      readExact(fdB, bufB, len, pos);
      if (!bufA.subarray(0, len).equals(bufB.subarray(0, len))) return false;
      pos += len;
    }
    return true;
  } finally {
    closeSync(fdA);
    closeSync(fdB);
  }
}

/** Stream-verify that `aesPath` decrypts validly, and if `plainPath` already exists,
 * verify in O(1) memory that `plainPath` is ordinary and byte-identical to the decrypted bytes. */
function verifyAesFile(aesPath, plainPath, key) {
  const existingInfo = assertOptionalOrdinaryFile(plainPath);
  if (!existingInfo) {
    streamDecryptAesFile(aesPath, key);
    return;
  }
  const plainFd = openSync(plainPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(plainFd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== existingInfo.dev || opened.ino !== existingInfo.ino) {
      throw new Error(`Expected ordinary private file without links: ${plainPath}`);
    }
    let pos = 0;
    let mismatch = false;
    const compareBuf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    const totalPlain = streamDecryptAesFile(aesPath, key, chunk => {
      if (mismatch) return;
      if (pos + chunk.length > opened.size) {
        mismatch = true;
        return;
      }
      let offset = 0;
      while (offset < chunk.length) {
        const len = Math.min(compareBuf.length, chunk.length - offset);
        readExact(plainFd, compareBuf, len, pos);
        if (!compareBuf.subarray(0, len).equals(chunk.subarray(offset, offset + len))) {
          mismatch = true;
          return;
        }
        pos += len;
        offset += len;
      }
    });
    if (mismatch || pos !== opened.size || totalPlain !== opened.size) {
      throw new Error(`Conflicting .plain and .aes files detected; both preserved: ${plainPath}`);
    }
  } finally {
    closeSync(plainFd);
  }
}

/** Stream-decrypt `aesPath` to a temporary file in O(1) memory, atomically place it at
 * `plainPath` via `linkSync` (re-verifying byte equality on `EEXIST`), then unlink `aesPath`. */
function convertAesFileStreaming(aesPath, plainPath, key) {
  const temp = `${plainPath}.${randomUUID()}.tmp`;
  let tempFd;
  try {
    tempFd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    streamDecryptAesFile(aesPath, key, chunk => writeAll(tempFd, chunk));
    fsyncSync(tempFd);
    closeSync(tempFd);
    tempFd = undefined;

    let created = false;
    try {
      linkSync(temp, plainPath);
      created = true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }

    if (!created) {
      // Never unlink authentic ciphertext unless plainPath is an ordinary, byte-identical file.
      assertOrdinaryFile(plainPath);
      if (!filesByteEqual(temp, plainPath)) {
        throw new Error(`Conflicting .plain and .aes files detected; both preserved: ${plainPath}`);
      }
    }

    unlinkSync(temp);
    if (created) {
      const parent = openSync(dirname(plainPath), 'r');
      try { fsyncSync(parent); } finally { closeSync(parent); }
    }
    unlinkSync(aesPath);
    const parent = openSync(dirname(aesPath), 'r');
    try { fsyncSync(parent); } finally { closeSync(parent); }
  } finally {
    if (tempFd !== undefined) closeSync(tempFd);
    try { unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function openAesBuffer(key, raw) {
  if (!key || raw.length < 28) throw new Error('Encrypted content requires its original 64-hex key');
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(-16));
  return Buffer.concat([decipher.update(raw.subarray(12, -16)), decipher.final()]);
}

function loadKey(dataDir, keyHex) {
  const candidate = keyHex ?? process.env.MOTE_DATA_KEY;
  if (candidate) {
    const trimmed = candidate.trim();
    if (!/^[a-f0-9]{64}$/i.test(trimmed)) throw new Error('Encryption key must be 64 hexadecimal characters');
    return Buffer.from(trimmed, 'hex');
  }
  const keyFile = join(dataDir, 'content-key');
  if (assertOptionalOrdinaryFile(keyFile)) {
    const trimmed = readFileSync(keyFile, 'utf8').trim();
    if (!/^[a-f0-9]{64}$/i.test(trimmed)) throw new Error('Invalid stored content-key file');
    return Buffer.from(trimmed, 'hex');
  }
  return undefined;
}

function assertServerStopped(dataDir) {
  const pidPath = join(dataDir, 'server.pid');
  if (!assertOptionalOrdinaryFile(pidPath)) return;
  const pid = Number(readFileSync(pidPath, 'utf8').trim());
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('Invalid server.pid; inspect before decrypting');
  try {
    process.kill(pid, 0);
    throw new Error('Central server is still running. Stop it before running decrypt-legacy-vault.');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

function collectAesFiles(root) {
  const found = [];
  try { lstatSync(root); } catch (error) { if (error.code === 'ENOENT') return found; throw error; }
  const visit = dir => {
    assertOrdinaryDir(dir);
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const info = lstatSync(full);
      if (info.isSymbolicLink()) throw new Error(`Refusing to follow symlink inside vault: ${full}`);
      if (info.isDirectory()) {
        visit(full);
      } else if (info.isFile() && name.endsWith('.aes')) {
        assertOrdinaryFile(full);
        found.push(full);
      }
    }
  };
  visit(root);
  return found;
}

/** Only sealed `native-applications/<64-hex>/generations/<uuid>/(manifest|<n>).aes` files
 * belong to Mote's encryption envelope; ordinary `working/` SDK workspace files are untouched. */
function collectNativeApplicationAesFiles(root) {
  const found = [];
  try { lstatSync(root); } catch (error) { if (error.code === 'ENOENT') return found; throw error; }
  assertOrdinaryDir(root);
  for (const identity of readdirSync(root)) {
    const identityDir = join(root, identity);
    const info = lstatSync(identityDir);
    if (info.isSymbolicLink()) throw new Error(`Refusing to follow symlink inside vault: ${identityDir}`);
    if (!info.isDirectory() || !HASH_RE.test(identity)) continue;
    assertOrdinaryDir(identityDir);
    const generationsDir = join(identityDir, 'generations');
    let genInfo;
    try { genInfo = lstatSync(generationsDir); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (genInfo.isSymbolicLink() || !genInfo.isDirectory()) {
      throw new Error(`Expected ordinary directory without symlinks: ${generationsDir}`);
    }
    assertOrdinaryDir(generationsDir);
    for (const token of readdirSync(generationsDir)) {
      const tokenDir = join(generationsDir, token);
      const tokenInfo = lstatSync(tokenDir);
      if (tokenInfo.isSymbolicLink()) throw new Error(`Refusing to follow symlink inside vault: ${tokenDir}`);
      if (!tokenInfo.isDirectory() || !UUID_RE.test(token)) continue;
      assertOrdinaryDir(tokenDir);
      for (const name of readdirSync(tokenDir)) {
        const full = join(tokenDir, name);
        const entry = lstatSync(full);
        if (entry.isSymbolicLink()) throw new Error(`Refusing to follow symlink inside vault: ${full}`);
        if (entry.isFile() && SEALED_APP_AES_RE.test(name)) {
          assertOrdinaryFile(full);
          found.push(full);
        }
      }
    }
  }
  return found;
}

function decryptSqliteValue(key, raw, mode) {
  if (mode === 'nested') {
    if (!raw.includes('"aes:')) return undefined;
    const parsed = JSON.parse(raw);
    if (typeof parsed?.private !== 'string' || !parsed.private.startsWith('aes:')) return undefined;
    const plain = openAesBuffer(key, Buffer.from(parsed.private.slice(4), 'base64')).toString('utf8');
    JSON.parse(plain);
    return JSON.stringify({ ...parsed, private: plain });
  }
  if (!raw.startsWith('aes:')) return undefined;
  const plain = openAesBuffer(key, Buffer.from(raw.slice(4), 'base64')).toString('utf8');
  const parsed = JSON.parse(plain);
  if (mode === 'string') {
    if (typeof parsed !== 'string') {
      throw new Error('Expected encrypted string payload in delegation_events.message');
    }
    // Wrap in `json:` so migrated strings (including `aes:...` or `json:...`) stay
    // distinguishable from legacy raw text rows and never trip residual `aes:` checks.
    return `json:${plain}`;
  }
  return plain;
}

function sqliteWhereClause(column, mode) {
  return mode === 'nested'
    ? `typeof("${column}")='text' AND "${column}" LIKE '%"aes:%' AND json_valid("${column}") AND typeof(json_extract("${column}", '$.private'))='text' AND json_extract("${column}", '$.private') LIKE 'aes:%'`
    : `typeof("${column}")='text' AND "${column}" LIKE 'aes:%'`;
}

/** Convert a stopped legacy encrypted Mote vault (.aes files + aes: SQLite envelopes)
 * to the current plaintext format and clear settings.content-key-id. */
export function decryptLegacyVault({ dataDir, keyHex, dryRun = false }) {
  const requestedDir = resolve(dataDir);
  if (lstatSync(requestedDir).isSymbolicLink()) {
    throw new Error(`Expected ordinary directory without symlinks: ${requestedDir}`);
  }
  const resolvedDir = realpathSync(requestedDir);
  assertOrdinaryDir(resolvedDir);
  assertServerStopped(resolvedDir);

  const sqlitePath = join(resolvedDir, 'mote.sqlite');
  assertOrdinaryFile(sqlitePath);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    assertOptionalOrdinaryFile(sqlitePath + suffix);
  }

  const key = loadKey(resolvedDir, keyHex);
  const aesFiles = [
    ...MANAGED_CONTENT_ROOTS.flatMap(parts => collectAesFiles(join(resolvedDir, ...parts))),
    ...collectNativeApplicationAesFiles(join(resolvedDir, 'native-applications')),
  ];

  const db = new DatabaseSync(sqlitePath);
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
    const hasTable = name => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
    const keyId = hasTable('settings')
      ? db.prepare("SELECT value FROM settings WHERE key='content-key-id'").get()?.value
      : undefined;

    if (keyId && (!key || sha256(key) !== keyId)) {
      throw new Error('Vault encryption key mismatch. Supply --key or MOTE_DATA_KEY matching the original content-key.');
    }

    // Pass 1 (O(1) memory): stream-verify every encrypted SQLite row and `.aes` file
    // before mutating anything on disk or in SQLite.
    const activeColumns = [];
    let rowsToConvert = 0;
    for (const [table, column, mode] of LEGACY_ENCRYPTED_COLUMNS) {
      if (!hasTable(table)) continue;
      const columns = db.prepare(`PRAGMA table_info("${table}")`).all().map(c => c.name);
      if (!columns.includes(column)) continue;
      const where = sqliteWhereClause(column, mode);
      let count = 0;
      for (const row of db.prepare(`SELECT rowid AS row_id, "${column}" AS value FROM "${table}" WHERE ${where}`).iterate()) {
        const next = decryptSqliteValue(key, String(row.value), mode);
        if (next !== undefined) count++;
      }
      if (count > 0) {
        activeColumns.push({ table, column, mode, where });
        rowsToConvert += count;
      }
    }

    for (const aesPath of aesFiles) {
      verifyAesFile(aesPath, `${aesPath.slice(0, -4)}.plain`, key);
    }

    // Pass 2: stream-convert files in O(1) memory, then update SQLite in bounded batches
    // inside one atomic transaction with a residual-state post-check.
    let rowsConverted = rowsToConvert;
    if (!dryRun) {
      for (const aesPath of aesFiles) {
        convertAesFileStreaming(aesPath, `${aesPath.slice(0, -4)}.plain`, key);
      }

      if (rowsToConvert > 0 || keyId) {
        rowsConverted = 0;
        db.exec('BEGIN IMMEDIATE');
        try {
          for (const { table, column, mode, where } of activeColumns) {
            const batchStmt = db.prepare(
              `SELECT rowid AS row_id, "${column}" AS value FROM "${table}" WHERE ${where} AND rowid > ? ORDER BY rowid LIMIT ${SQLITE_BATCH_SIZE}`,
            );
            const updateStmt = db.prepare(
              `UPDATE "${table}" SET "${column}"=? WHERE rowid=? AND "${column}"=?`,
            );
            let lastRowId = -1;
            for (;;) {
              const batch = batchStmt.all(lastRowId);
              if (!batch.length) break;
              for (const row of batch) {
                lastRowId = Number(row.row_id);
                const raw = String(row.value);
                const next = decryptSqliteValue(key, raw, mode);
                if (next === undefined) continue;
                const res = updateStmt.run(next, row.row_id, raw);
                if (res.changes !== 1) {
                  throw new Error(`Concurrent modification detected while updating ${table}.${column}`);
                }
                rowsConverted++;
              }
            }
          }
          if (keyId) db.prepare("DELETE FROM settings WHERE key='content-key-id'").run();
          if (hasLegacyEncryptedSqliteState(db)) {
            throw new Error('Residual encrypted SQLite state detected after migration; rolling back.');
          }
          db.exec('COMMIT');
        } catch (error) {
          if (db.isTransaction) db.exec('ROLLBACK');
          throw error;
        }
      }
    }

    return {
      dataDir: resolvedDir,
      dryRun,
      filesConverted: aesFiles.length,
      rowsConverted,
      keyIdCleared: Boolean(keyId),
      alreadyPlain: aesFiles.length === 0 && rowsConverted === 0 && !keyId,
    };
  } finally {
    db.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.info(USAGE);
    process.exit(0);
  }
  const valueOf = flag => {
    const idx = args.indexOf(flag);
    if (idx < 0) return undefined;
    const next = args[idx + 1];
    if (!next || next.startsWith('--')) throw new Error(USAGE);
    return next;
  };
  const dataDir = valueOf('--data');
  if (!dataDir) {
    console.error(USAGE);
    process.exit(1);
  }
  const result = decryptLegacyVault({
    dataDir,
    keyHex: valueOf('--key'),
    dryRun: args.includes('--dry-run'),
  });
  console.info(JSON.stringify(result, null, 2));
}
