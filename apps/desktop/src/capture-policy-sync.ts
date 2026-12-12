import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  capturePolicySchema,
  defaultCapturePolicy,
  type CapturePolicy,
  type UiRule,
} from '@mote/shared';
import type { Config } from './contracts';
import { connectionToken } from './login-session';

const SYNC_INTERVAL_MS = 5 * 60 * 1000;

export interface CachedCapturePolicyEnvelope {
  readonly revision: number;
  readonly etag: string;
  readonly fetchedAtMs: number;
  readonly policy: CapturePolicy;
}

/**
 * Decoupled, lightweight notification filter driven purely by Central policy config.
 * Ships empty by default so capture core has no hardcoded heuristic filtering.
 */
export function shouldDropNotificationByFilter(
  appId: string,
  text: string,
  filter: CapturePolicy['notificationFilter'],
): boolean {
  if (!appId) return true;
  if (filter.excludedAppIds.includes(appId)) return true;
  if (!filter.blockedPatterns.length || !text.trim()) return false;
  for (const raw of filter.blockedPatterns) {
    const pattern = raw.trim();
    if (!pattern || pattern.length > 200) continue;
    let matched = false;
    if (pattern.length >= 2 && pattern.startsWith('/') && pattern.endsWith('/')) {
      try {
        matched = new RegExp(pattern.slice(1, -1), 'i').test(text);
      } catch {
        matched = false;
      }
    } else {
      matched = text.toLowerCase().includes(pattern.toLowerCase());
    }
    if (matched) return true;
  }
  return false;
}

/**
 * Synchronizes Central's unified capture policy (`GET /api/capture-policy?platform=macos`)
 * with ETag revalidation and caches it locally in the desktop profile directory.
 *
 * Security invariants:
 * - Central exclusions can only add privacy protections (never weaken local exclusions).
 * - Local custom `uiPageRules` override Central rules with the same ID.
 * - Network/parse failures fail safe to the last valid cached policy or built-in defaults.
 */
export class CapturePolicyStore {
  private envelope: CachedCapturePolicyEnvelope;
  private loaded = false;
  private inFlight?: Promise<boolean>;
  private readonly cachePath?: string;

  constructor(directory?: string, initialPolicy?: CapturePolicy) {
    this.cachePath = directory ? join(directory, 'capture-policy.json') : undefined;
    this.envelope = {
      revision: 0,
      etag: '',
      fetchedAtMs: 0,
      policy: initialPolicy ? capturePolicySchema.parse(initialPolicy) : defaultCapturePolicy(),
    };
  }

  async load(): Promise<void> {
    if (this.loaded || !this.cachePath) {
      this.loaded = true;
      return;
    }
    this.loaded = true;
    try {
      const raw = JSON.parse(await readFile(this.cachePath, 'utf8')) as Partial<CachedCapturePolicyEnvelope>;
      if (raw && raw.policy) {
        const parsed = capturePolicySchema.parse(raw.policy);
        this.envelope = {
          revision: typeof raw.revision === 'number' && Number.isSafeInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0,
          etag: typeof raw.etag === 'string' ? raw.etag : '',
          fetchedAtMs: typeof raw.fetchedAtMs === 'number' && Number.isFinite(raw.fetchedAtMs) ? raw.fetchedAtMs : 0,
          policy: parsed,
        };
      }
    } catch {
      // Missing or invalid cache falls back safely to defaults.
    }
  }

  current(): CapturePolicy {
    return this.envelope.policy;
  }

  meta(): { revision: number; etag: string; fetchedAtMs: number } {
    return {
      revision: this.envelope.revision,
      etag: this.envelope.etag,
      fetchedAtMs: this.envelope.fetchedAtMs,
    };
  }

  setPolicy(policy: CapturePolicy, revision = 0, etag = '', fetchedAtMs = Date.now()): void {
    this.envelope = {
      revision,
      etag,
      fetchedAtMs,
      policy: capturePolicySchema.parse(policy),
    };
  }

  /** Local custom rules override Central starter/synced rules with the same ID. */
  effectiveRulePacks(localRules: readonly UiRule[]): UiRule[] {
    const centralMacRules = this.envelope.policy.rulePacks.filter(rule => rule.platform === 'macos');
    if (!centralMacRules.length) return [...localRules];
    if (!localRules.length) return [...centralMacRules];
    const localIds = new Set(localRules.map(rule => rule.id));
    return [...localRules, ...centralMacRules.filter(rule => !localIds.has(rule.id))];
  }

  /** Excluded macOS apps pushed by Central (empty until Central policy has been synced/loaded). */
  syncedExcludedApps(): readonly string[] {
    return this.envelope.fetchedAtMs > 0 ? this.envelope.policy.excludedApps.macos : [];
  }

  /** Union of Central excluded macOS apps and local config exclusions (never weakens local privacy). */
  isCentralExcludedApp(appId: string): boolean {
    return Boolean(appId && this.syncedExcludedApps().includes(appId));
  }

  shouldDropNotification(appId: string, text: string): boolean {
    if (this.isCentralExcludedApp(appId)) return true;
    return shouldDropNotificationByFilter(appId, text, this.envelope.policy.notificationFilter);
  }

  async syncIfDue(
    config: Pick<Config, 'serverUrl' | 'token' | 'authSignedOut' | 'authExpiresAt' | 'syncPaused'>,
    options?: { force?: boolean; signal?: AbortSignal; nowMs?: number },
  ): Promise<boolean> {
    if (config.syncPaused || !config.serverUrl) return false;
    const token = connectionToken(config as Config);
    if (!token) return false;
    await this.load();
    const nowMs = options?.nowMs ?? Date.now();
    if (!options?.force && this.envelope.fetchedAtMs > 0 && nowMs - this.envelope.fetchedAtMs < SYNC_INTERVAL_MS) {
      return false;
    }
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.doSync(config.serverUrl, token, nowMs, options?.signal).finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  async settle(): Promise<void> {
    await this.inFlight?.catch(() => undefined);
  }

  private async doSync(serverUrl: string, token: string, nowMs: number, signal?: AbortSignal): Promise<boolean> {
    try {
      const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
      if (this.envelope.etag) headers['If-None-Match'] = this.envelope.etag;
      const fetchSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000);
      const response = await fetch(`${serverUrl.replace(/\/+$/, '')}/api/capture-policy?platform=macos`, {
        method: 'GET',
        headers,
        signal: fetchSignal,
      });
      if (response.status === 304) {
        await response.body?.cancel().catch(() => undefined);
        if (signal?.aborted) return false;
        this.envelope = { ...this.envelope, fetchedAtMs: nowMs };
        await this.persist();
        return true;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return false;
      }
      const body = await response.json() as { revision?: unknown; etag?: unknown; policy?: unknown };
      if (signal?.aborted) return false;
      if (!body || typeof body !== 'object' || !body.policy) return false;
      const policy = capturePolicySchema.parse(body.policy);
      const revision = typeof body.revision === 'number' && Number.isSafeInteger(body.revision) && body.revision >= 0 ? body.revision : this.envelope.revision;
      const etag = typeof body.etag === 'string' ? body.etag : (response.headers.get('etag') ?? '');
      this.envelope = { revision, etag, fetchedAtMs: nowMs, policy };
      await this.persist();
      return true;
    } catch {
      return false;
    }
  }

  private async persist(): Promise<void> {
    if (!this.cachePath) return;
    try {
      await mkdir(dirname(this.cachePath), { recursive: true, mode: 0o700 });
      const tmp = `${this.cachePath}.tmp`;
      await writeFile(tmp, JSON.stringify(this.envelope), { mode: 0o600 });
      await rename(tmp, this.cachePath);
    } catch {
      // Cache persistence is best-effort.
    }
  }
}
