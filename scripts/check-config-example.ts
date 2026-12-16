import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import YAML from 'yaml';
import { isConfigSecretPath } from '@mote/shared/config-file';
import { parseConfigDocument, repositoryRoot } from '../apps/server/src/config.js';

export interface ConfigExampleValidationResult {
  readonly file: string;
  readonly domains: readonly string[];
}

const ENV_REFERENCE = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;

function collectDroppedKeys(raw: unknown, normalized: unknown, path: string[] = [], out: string[] = []): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const target = normalized && typeof normalized === 'object' && !Array.isArray(normalized)
    ? (normalized as Record<string, unknown>)
    : undefined;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const nextPath = [...path, key];
    if (!target || !Object.hasOwn(target, key)) {
      out.push(nextPath.join('.'));
      continue;
    }
    collectDroppedKeys(value, target[key], nextPath, out);
  }
  return out;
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

export function validateConfigExampleText(rawText: string, file = 'mote.example.yaml'): ConfigExampleValidationResult {
  const parsedRaw = YAML.parse(rawText) as Record<string, unknown> | null;
  if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
    throw new Error(`${file}: expected a top-level YAML mapping`);
  }

  const normalized = parseConfigDocument(rawText, {});
  const dropped = collectDroppedKeys(parsedRaw, normalized);
  if (dropped.length > 0) {
    throw new Error(`${file}: contains retired or stripped keys: ${dropped.join(', ')}`);
  }

  const secrets = collectLiteralSecrets(parsedRaw);
  if (secrets.length > 0) {
    throw new Error(`${file}: contains literal secret values at: ${secrets.join(', ')}`);
  }

  const server = normalized.server as { host?: string; token?: string } | undefined;
  if (!server?.host || !['localhost', '127.0.0.1', '[::1]'].includes(server.host)) {
    throw new Error(`${file}: server.host must be loopback, got "${server?.host ?? ''}"`);
  }
  if (server.token) {
    throw new Error(`${file}: server.token must remain unset in the shipped example`);
  }

  const models = normalized.models as {
    deployment?: { model?: string; apiKey?: string };
    profiles?: unknown[];
    embedding?: { model?: string; apiKey?: string };
  } | undefined;
  if (models?.deployment?.model || models?.deployment?.apiKey || (models?.profiles?.length ?? 0) > 0 || models?.embedding?.model || models?.embedding?.apiKey) {
    throw new Error(`${file}: must not ship preconfigured models or model credentials`);
  }

  const domains = Object.keys(parsedRaw).filter(key => key !== 'version' && key !== 'revision');
  return { file, domains };
}

export function validateConfigExampleFile(file = resolve(repositoryRoot, 'mote.example.yaml')): ConfigExampleValidationResult {
  const rawText = readFileSync(file, 'utf8');
  return validateConfigExampleText(rawText, file);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const result = validateConfigExampleFile();
  console.log(`check:config-example ok (${result.file}; domains: ${result.domains.join(', ')})`);
}
