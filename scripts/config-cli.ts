#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { chmodSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { isConfigSecretPath, parseSavedConfigDocument, readConfigFile, serializeConfigDocument } from '@mote/shared/config-file';
import { parseConfigDocument, readConfigDocument } from '../apps/server/src/config.js';
import { stringifyPreservingComments, type ConfigDocument } from '../apps/server/src/config-service.js';

const ENV_REFERENCE = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;

type ConfigFile = ReturnType<typeof readConfigFile>;
const privateFile = (file: ConfigFile) => (file.mode & 0o777) === 0o600 && file.uid === process.getuid?.();

/** Only the native profile created by init may retain its two local credentials.
 * A copy, a template or an arbitrary owner-only YAML file does not qualify. */
function nativeProfile(file: ConfigFile, saved: Record<string, unknown>, candidate: Record<string, unknown>): boolean {
  const directory = dirname(file.configFile);
  const profile = basename(directory);
  if (!privateFile(file) || basename(file.configFile) !== 'mote.yaml') return false;
  for (const document of [saved, candidate]) {
    const server = document.server as Record<string, unknown> | undefined;
    if (server?.runtime !== 'native' || server.hostConfigFile !== file.configFile || server.profile !== profile) return false;
  }
  try {
    const metadata = readConfigFile(join(directory, 'profile.json'));
    if (!privateFile(metadata)) return false;
    const value = JSON.parse(metadata.raw);
    return value.version === 1 && value.runtime === 'native' && value.profile === profile;
  } catch { return false; }
}

function checkSecrets(file: ConfigFile, saved: Record<string, unknown>, candidate = saved): void {
  const local = nativeProfile(file, saved, candidate);
  const secrets = collectLiteralSecrets(candidate).filter(key => {
    if (!local || (key !== 'server.token' && key !== 'media.workerToken')) return true;
    const parts = key.split('.');
    return getAtPath(saved, parts) !== getAtPath(candidate, parts);
  });
  if (secrets.length) {
    throw new Error(`Literal secret values are disallowed in YAML at: ${secrets.join(', ')} (use \${ENV_VAR} references)`);
  }
}

function collectLiteralSecrets(raw: unknown, path: (string | number)[] = [], out: string[] = []): string[] {
  if (Array.isArray(raw)) {
    raw.forEach((entry, index) => collectLiteralSecrets(entry, [...path, index], out));
  } else if (raw && typeof raw === 'object') {
    for (const [key, entry] of Object.entries(raw as Record<string, unknown>)) {
      collectLiteralSecrets(entry, [...path, key], out);
    }
  } else if (
    isConfigSecretPath(path) &&
    raw !== undefined &&
    raw !== null &&
    raw !== '' &&
    !(typeof raw === 'string' && ENV_REFERENCE.test(raw))
  ) {
    out.push(path.join('.'));
  }
  return out;
}

function getAtPath(obj: unknown, parts: readonly string[]): unknown {
  let cursor = obj;
  for (const part of parts) {
    if (cursor === null || cursor === undefined) return undefined;
    if (Array.isArray(cursor)) {
      const idx = Number(part);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cursor.length) return undefined;
      cursor = cursor[idx];
    } else if (typeof cursor === 'object') {
      cursor = (cursor as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return cursor;
}

function redactAtPath(value: unknown, path: (string | number)[]): unknown {
  if (isConfigSecretPath(path) && typeof value === 'string' && value && !ENV_REFERENCE.test(value)) {
    return '[redacted]';
  }
  if (Array.isArray(value)) return value.map((v, i) => redactAtPath(v, [...path, i]));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, redactAtPath(v, [...path, k])]));
  }
  return value;
}

function setAtPath(obj: Record<string, unknown>, parts: readonly string[], value: unknown): void {
  if (!parts.length) throw new Error('Configuration path must not be empty');
  for (const p of parts) {
    if (p === '__proto__' || p === 'constructor' || p === 'prototype') {
      throw new Error(`Disallowed configuration path segment: ${p}`);
    }
  }
  let cursor: Record<string, unknown> = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i]!;
    const next = cursor[key];
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
      cursor[key] = {};
    }
    cursor = cursor[key] as Record<string, unknown>;
  }
  cursor[parts[parts.length - 1]!] = value;
}

function parseValueLiteral(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    if (/^\s*[\[{]/.test(raw)) {
      throw new Error('Invalid JSON value');
    }
    return raw;
  }
}

export function configGet(filePath: string, keyPath: string, env: NodeJS.ProcessEnv = process.env): unknown {
  const parsed = readConfigDocument(filePath, env);
  const parts = keyPath.split('.').filter(Boolean);
  if (!parts.length) return redactAtPath(parsed, []);
  const val = getAtPath(parsed, parts);
  return redactAtPath(val, parts);
}

export function configValidate(filePath: string, env: NodeJS.ProcessEnv = process.env): { valid: true; file: string; revision: number; domains: string[] } {
  const file = readConfigFile(filePath);
  const { raw } = file;
  const savedDocument = parseSavedConfigDocument(raw);
  checkSecrets(file, savedDocument);
  const normalized = readConfigDocument(filePath, env);
  const domains = Object.keys(normalized).filter(k => k !== 'version' && k !== 'revision');
  return { valid: true, file: resolve(filePath), revision: Number(normalized.revision ?? 0), domains };
}

export function configSet(
  filePath: string,
  keyPath: string,
  rawValue: string,
  env: NodeJS.ProcessEnv = process.env,
): { file: string; path: string; value: unknown; revision: number } {
  const abs = resolve(filePath);
  const parts = keyPath.split('.').filter(Boolean);
  if (!parts.length || ['version', 'revision'].includes(parts[0]!)) {
    throw new Error(`Path "${keyPath}" cannot be modified directly`);
  }
  const value = parseValueLiteral(rawValue);
  if (collectLiteralSecrets(value, parts).length) {
    throw new Error(`Refusing to write literal secret at "${keyPath}"; pass a \${ENV_VAR} reference instead`);
  }

  const file = readConfigFile(abs);
  const { raw: beforeText } = file;
  const currentSaved = parseSavedConfigDocument(beforeText);
  const candidate = structuredClone(currentSaved);
  if (candidate.server && typeof candidate.server === 'object' && !Array.isArray(candidate.server)
    && typeof (candidate.server as Record<string, unknown>).legacySynchronousQuery === 'boolean') {
    delete (candidate.server as Record<string, unknown>).legacySynchronousQuery;
  }
  setAtPath(candidate, parts, value);
  candidate.revision = Number(currentSaved.revision ?? 0) + 1;

  // Validate against the exact ConfigService domain Zod schemas before touching disk.
  checkSecrets(file, currentSaved, candidate);
  const serializedCandidate = serializeConfigDocument(candidate);
  parseConfigDocument(serializedCandidate, env);

  // Render preserving comments & formatting of untouched keys.
  const rendered = stringifyPreservingComments(beforeText, candidate as ConfigDocument);
  const tmp = join(dirname(abs), `.mote-config-${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, rendered, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    chmodSync(tmp, 0o600);
    renameSync(tmp, abs);
  } catch (error) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw error;
  }

  return { file: abs, path: keyPath, value: redactAtPath(value, parts), revision: Number(candidate.revision) };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      file: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const usage = 'Usage: node --import tsx scripts/config-cli.ts --file mote.yaml <get <path> | set <path> <json> | validate>';
  const action = positionals[0];
  if (values.help || !action || !values.file) {
    console.info(usage);
    process.exit(values.help ? 0 : 1);
  }
  try {
    if (action === 'get') {
      console.info(JSON.stringify(configGet(values.file, positionals[1] ?? '')));
    } else if (action === 'set') {
      if (!positionals[1] || positionals[2] === undefined) throw new Error(usage);
      console.info(JSON.stringify(configSet(values.file, positionals[1], positionals[2])));
    } else if (action === 'validate') {
      console.info(JSON.stringify(configValidate(values.file)));
    } else {
      throw new Error(usage);
    }
  } catch (error) {
    console.error(`Mote config: ${(error as Error).message}`);
    process.exit(1);
  }
}
