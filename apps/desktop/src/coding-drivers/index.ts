import type { CodingProviderDriver } from './types';
import { antigravityDriver } from './antigravity';
import { codexDriver } from './codex';
import { hermesDriver } from './hermes';
import { kimiDriver } from './kimi';
import { openCodeDriver } from './opencode';
import { claudeDriver, qoderDriver } from './qoder';

const SLUG = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;

export class CodingDriverRegistry {
  private readonly drivers = new Map<string, CodingProviderDriver>();

  register(driver: CodingProviderDriver): this {
    if (!SLUG.test(driver.id) || this.drivers.has(driver.id)) {
      throw new Error(`Invalid or duplicate coding provider driver: ${driver.id}`);
    }
    this.drivers.set(driver.id, driver);
    return this;
  }

  get(id: string): CodingProviderDriver | undefined {
    return this.drivers.get(id);
  }

  has(id: string): boolean {
    return this.drivers.has(id);
  }

  list(): CodingProviderDriver[] {
    return [...this.drivers.values()];
  }

  unregister(id: string): boolean {
    return this.drivers.delete(id);
  }
}

export function createDefaultCodingDriverRegistry(): CodingDriverRegistry {
  return new CodingDriverRegistry()
    .register(claudeDriver)
    .register(codexDriver)
    .register(kimiDriver)
    .register(openCodeDriver)
    .register(antigravityDriver)
    .register(qoderDriver)
    .register(hermesDriver);
}

export * from './types';
export { antigravityDriver, claudeDriver, codexDriver, hermesDriver, kimiDriver, openCodeDriver, qoderDriver };
export { codexHistoryDatabasePath } from './codex';
export { hermesDatabasePath } from './hermes';
export { openCodeDatabasePath } from './opencode';
