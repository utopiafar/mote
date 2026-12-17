import type { DatabaseSync } from 'node:sqlite';
import {
  audioConfigDomain,
  identityConfigDomain,
  type AudioConfiguration,
  type IdentityConfiguration,
} from './config.js';
import type { ConfigDomainReference, ConfigService } from './config-service.js';
import type { ZodTypeAny, z } from 'zod';

const pendingWrites = new WeakMap<ConfigService, Promise<void>>();

function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function readKvTable(db: DatabaseSync, table: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!hasTable(db, table)) return out;
  for (const row of db.prepare(`SELECT key, value FROM ${table}`).all() as Array<{ key: string; value: string }>) {
    out.set(String(row.key), String(row.value));
  }
  return out;
}

export function tryReadDomain<T extends ZodTypeAny>(
  configService: ConfigService | undefined,
  domain: ConfigDomainReference<T>,
): z.infer<T> | undefined {
  if (!configService) return undefined;
  try {
    return configService.current(domain);
  } catch {
    return undefined;
  }
}

/** Serialize an async `ConfigService.update` patch with conflict retry so synchronous
 * domain mutators remain race-free without deadlocking or losing updates. */
export function enqueueConfigDomainUpdate<T extends ZodTypeAny>(
  configService: ConfigService,
  domain: ConfigDomainReference<T>,
  computeNext: (current: z.infer<T>) => z.infer<T>,
): Promise<void> {
  const prev = pendingWrites.get(configService) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      for (let attempt = 0; attempt < 5; attempt++) {
        let current: z.infer<T>;
        try {
          current = configService.current(domain);
        } catch {
          return;
        }
        const updated = computeNext(current);
        try {
          await configService.update(domain.id, updated, configService.revision);
          return;
        } catch (error) {
          const code = (error as { code?: string } | undefined)?.code;
          if (code === 'config_conflict' || code === 'config_revision_conflict') continue;
          return;
        }
      }
    });
  pendingWrites.set(configService, next);
  return next;
}

export async function flushConfigDomainUpdates(configService: ConfigService): Promise<void> {
  const pending = pendingWrites.get(configService);
  if (pending) await pending.catch(() => {});
}

export interface LegacyConfigMigrationResult {
  readonly migratedAudio: boolean;
  readonly migratedIdentity: boolean;
  readonly droppedTables: readonly string[];
}

/** One-time idempotent migration from legacy SQLite single-purpose config tables
 * (`audio_auxiliary_asr_config`, `audio_refinement_settings`, `voiceprint_settings`)
 * and `settings['owner-identity-profile-v1']` into `ConfigService` (`mote.yaml`),
 * then drops the 3 retired audio config tables.
 * `hotword_entries` and `hotword_aliases` are domain data and remain in SQLite. */
export async function migrateLegacyAudioAndIdentityConfig(
  db: DatabaseSync,
  configService: ConfigService,
): Promise<LegacyConfigMigrationResult> {
  const droppedTables: string[] = [];
  let migratedAudio = false;
  let migratedIdentity = false;

  const currentAudio = tryReadDomain(configService, audioConfigDomain);
  if (currentAudio) {
    const auxRows = readKvTable(db, 'audio_auxiliary_asr_config');
    const refRows = readKvTable(db, 'audio_refinement_settings');
    const vpRows = readKvTable(db, 'voiceprint_settings');
    if (auxRows.size > 0 || refRows.size > 0 || vpRows.size > 0) {
      const defaults = audioConfigDomain.schema.parse({});
      const next: AudioConfiguration = {
        auxiliaryAsr: {
          enabled:
            currentAudio.auxiliaryAsr.enabled !== defaults.auxiliaryAsr.enabled
              ? currentAudio.auxiliaryAsr.enabled
              : auxRows.has('enabled')
                ? auxRows.get('enabled') === 'true'
                : currentAudio.auxiliaryAsr.enabled,
          endpoint:
            currentAudio.auxiliaryAsr.endpoint !== defaults.auxiliaryAsr.endpoint
              ? currentAudio.auxiliaryAsr.endpoint
              : auxRows.get('endpoint') || currentAudio.auxiliaryAsr.endpoint,
          engine:
            currentAudio.auxiliaryAsr.engine !== defaults.auxiliaryAsr.engine
              ? currentAudio.auxiliaryAsr.engine
              : auxRows.get('engine') || currentAudio.auxiliaryAsr.engine,
          apiKey:
            currentAudio.auxiliaryAsr.apiKey !== defaults.auxiliaryAsr.apiKey
              ? currentAudio.auxiliaryAsr.apiKey
              : auxRows.get('apiKey') || currentAudio.auxiliaryAsr.apiKey,
        },
        refinement: {
          mode: (() => {
            if (currentAudio.refinement.mode !== defaults.refinement.mode) return currentAudio.refinement.mode;
            const raw = refRows.get('mode');
            if (raw === 'auto' || raw === 'always' || raw === 'manual' || raw === 'off') return raw;
            return currentAudio.refinement.mode;
          })(),
        },
        voiceprint: {
          enabled:
            currentAudio.voiceprint.enabled !== defaults.voiceprint.enabled
              ? currentAudio.voiceprint.enabled
              : vpRows.has('enabled')
                ? vpRows.get('enabled') !== 'false'
                : currentAudio.voiceprint.enabled,
        },
      };
      if (JSON.stringify(next) !== JSON.stringify(currentAudio)) {
        await enqueueConfigDomainUpdate(configService, audioConfigDomain, () => next);
        migratedAudio = true;
      }
    }
    for (const table of ['audio_auxiliary_asr_config', 'audio_refinement_settings', 'voiceprint_settings']) {
      if (hasTable(db, table)) {
        db.exec(`DROP TABLE IF EXISTS ${table}`);
        droppedTables.push(table);
      }
    }
  }

  const currentIdentity = tryReadDomain(configService, identityConfigDomain);
  if (currentIdentity && !currentIdentity.confirmed && currentIdentity.version === 0 && hasTable(db, 'runtime_state')) {
    const row = db
      .prepare("SELECT value FROM runtime_state WHERE key='owner-identity-profile-v1'")
      .get() as { value?: string } | undefined;
    if (row?.value) {
      try {
        const parsed = identityConfigDomain.schema.parse(JSON.parse(row.value)) as IdentityConfiguration;
        if (parsed.version > 0 || parsed.confirmed || parsed.canonicalName) {
          await enqueueConfigDomainUpdate(configService, identityConfigDomain, () => parsed);
          migratedIdentity = true;
        }
      } catch {
        /* ignore corrupt legacy row */
      }
    }
  }

  return { migratedAudio, migratedIdentity, droppedTables };
}
