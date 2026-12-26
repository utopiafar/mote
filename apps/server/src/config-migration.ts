import type { ConfigDomainReference, ConfigService } from './config-service.js';
import type { ZodTypeAny, z } from 'zod';

const pendingWrites = new WeakMap<ConfigService, Promise<void>>();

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
