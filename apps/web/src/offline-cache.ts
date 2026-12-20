/** Bounded IndexedDB-backed SWR persistence cache for high-frequency read-only
 * Central views (activity, memories, goals, ideas, conversations, insights,
 * library, plugin pages). Falls back gracefully to an in-memory map when
 * IndexedDB is unavailable (Node tests, SSR, or private browsing). */
import { useSyncExternalStore } from 'react';

export interface CachedEntry<T = unknown> {
  readonly storageKey: string;
  readonly scope: string;
  readonly key: string;
  readonly data: T;
  readonly etag?: string;
  readonly updatedAt: number;
}

const DB_NAME = 'mote-web-swr-v1';
const STORE_NAME = 'entries';
const DB_VERSION = 1;
const DEFAULT_MAX_ENTRIES = 120;
const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const CACHEABLE_PATH_RE = /^\/api\/(?:nav-state|activity|memories|assistant\/(?:goals|ideas|commitments|matters)|assistant-cards|conversations|insights|library\/(?:browse|catalog)|materials|capture-browser|ui\/plugin-pages|plugins|coding\/uploads|sources|climate-map|context-trees|topics|owner-questions)(?:\/|\?|$)/;

export function isCacheableApiPath(path: string): boolean {
  return CACHEABLE_PATH_RE.test(path);
}

export interface OfflineSwrCache {
  get<T>(scope: string, key: string): Promise<{ data: T; etag?: string; updatedAt: number } | null>;
  set<T>(scope: string, key: string, data: T, etag?: string): Promise<void>;
  delete(scope: string, key: string): Promise<void>;
  clearScope(scope: string): Promise<void>;
  clearAll(): Promise<void>;
}

const compositeKey = (scope: string, key: string) => `${scope}\u0000${key}`;

export function createMemorySwrCache(options?: { maxEntries?: number; maxAgeMs?: number; now?: () => number }): OfflineSwrCache {
  const maxEntries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxAgeMs = options?.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const now = options?.now ?? (() => Date.now());
  const entries = new Map<string, CachedEntry>();

  const prune = () => {
    const cutoff = now() - maxAgeMs;
    for (const [k, v] of entries) {
      if (v.updatedAt < cutoff) entries.delete(k);
    }
    while (entries.size > maxEntries) {
      let oldestKey: string | undefined;
      let oldestAt = Infinity;
      for (const [k, v] of entries) {
        if (v.updatedAt < oldestAt) { oldestAt = v.updatedAt; oldestKey = k; }
      }
      if (!oldestKey) break;
      entries.delete(oldestKey);
    }
  };

  return {
    async get<T>(scope: string, key: string) {
      const k = compositeKey(scope, key);
      const hit = entries.get(k);
      if (!hit) return null;
      if (now() - hit.updatedAt > maxAgeMs) {
        entries.delete(k);
        return null;
      }
      return { data: hit.data as T, ...(hit.etag ? { etag: hit.etag } : {}), updatedAt: hit.updatedAt };
    },
    async set<T>(scope: string, key: string, data: T, etag?: string) {
      const k = compositeKey(scope, key);
      entries.set(k, { storageKey: k, scope, key, data, ...(etag ? { etag } : {}), updatedAt: now() });
      prune();
    },
    async delete(scope: string, key: string) {
      entries.delete(compositeKey(scope, key));
    },
    async clearScope(scope: string) {
      for (const [k, v] of entries) if (v.scope === scope) entries.delete(k);
    },
    async clearAll() {
      entries.clear();
    },
  };
}

export function createIndexedDbSwrCache(options?: { dbName?: string; maxEntries?: number; maxAgeMs?: number; now?: () => number }): OfflineSwrCache {
  const dbName = options?.dbName ?? DB_NAME;
  const maxEntries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxAgeMs = options?.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  const now = options?.now ?? (() => Date.now());
  const fallback = createMemorySwrCache({ maxEntries, maxAgeMs, now });
  let dbPromise: Promise<IDBDatabase | null> | null = null;

  const openDb = (): Promise<IDBDatabase | null> => {
    if (dbPromise) return dbPromise;
    if (typeof indexedDB === 'undefined') {
      dbPromise = Promise.resolve(null);
      return dbPromise;
    }
    dbPromise = new Promise<IDBDatabase | null>(resolve => {
      try {
        const request = indexedDB.open(dbName, DB_VERSION);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            const store = db.createObjectStore(STORE_NAME, { keyPath: 'storageKey' });
            store.createIndex('by_scope', 'scope', { unique: false });
            store.createIndex('by_updatedAt', 'updatedAt', { unique: false });
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => resolve(null);
        request.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return dbPromise;
  };

  const reqPromise = <T>(req: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

  const pruneDb = async (db: IDBDatabase) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const all = await reqPromise(store.getAll() as IDBRequest<CachedEntry[]>);
      const cutoff = now() - maxAgeMs;
      const fresh: CachedEntry[] = [];
      for (const entry of all) {
        if (entry.updatedAt < cutoff) store.delete(entry.storageKey);
        else fresh.push(entry);
      }
      if (fresh.length > maxEntries) {
        fresh.sort((a, b) => a.updatedAt - b.updatedAt);
        for (const stale of fresh.slice(0, fresh.length - maxEntries)) store.delete(stale.storageKey);
      }
    } catch {
      // Best-effort pruning.
    }
  };

  return {
    async get<T>(scope: string, key: string) {
      const db = await openDb();
      if (!db) return fallback.get<T>(scope, key);
      try {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const hit = await reqPromise(tx.objectStore(STORE_NAME).get(compositeKey(scope, key)) as IDBRequest<CachedEntry<T> | undefined>);
        if (!hit) return null;
        if (now() - hit.updatedAt > maxAgeMs) {
          void this.delete(scope, key);
          return null;
        }
        return { data: hit.data, ...(hit.etag ? { etag: hit.etag } : {}), updatedAt: hit.updatedAt };
      } catch {
        return fallback.get<T>(scope, key);
      }
    },
    async set<T>(scope: string, key: string, data: T, etag?: string) {
      const db = await openDb();
      if (!db) { await fallback.set(scope, key, data, etag); return; }
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const entry: CachedEntry<T> = { storageKey: compositeKey(scope, key), scope, key, data, ...(etag ? { etag } : {}), updatedAt: now() };
        await reqPromise(tx.objectStore(STORE_NAME).put(entry));
        void pruneDb(db);
      } catch {
        await fallback.set(scope, key, data, etag);
      }
    },
    async delete(scope: string, key: string) {
      const db = await openDb();
      if (!db) { await fallback.delete(scope, key); return; }
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        await reqPromise(tx.objectStore(STORE_NAME).delete(compositeKey(scope, key)));
      } catch {
        await fallback.delete(scope, key);
      }
    },
    async clearScope(scope: string) {
      await fallback.clearScope(scope);
      const db = await openDb();
      if (!db) return;
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const index = tx.objectStore(STORE_NAME).index('by_scope');
        const keys = await reqPromise(index.getAllKeys(scope));
        for (const k of keys) tx.objectStore(STORE_NAME).delete(k);
      } catch {
        // Best-effort scope clear.
      }
    },
    async clearAll() {
      await fallback.clearAll();
      const db = await openDb();
      if (!db) return;
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        await reqPromise(tx.objectStore(STORE_NAME).clear());
      } catch {
        // Best-effort clear.
      }
    },
  };
}

export const offlineSwrCache: OfflineSwrCache = createIndexedDbSwrCache();

const subscribeOnline = (listener: () => void) => {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener('online', listener);
  window.addEventListener('offline', listener);
  return () => {
    window.removeEventListener('online', listener);
    window.removeEventListener('offline', listener);
  };
};
const getOnlineSnapshot = () => (typeof navigator === 'undefined' ? true : navigator.onLine !== false);

export function useOnlineStatus(): boolean {
  return useSyncExternalStore(subscribeOnline, getOnlineSnapshot, () => true);
}
