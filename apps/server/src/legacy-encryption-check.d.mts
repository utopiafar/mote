import type { DatabaseSync } from 'node:sqlite';

export declare const LEGACY_ENCRYPTION_ERROR: string;
export declare const LEGACY_ENCRYPTED_COLUMNS: readonly (readonly [table: string, column: string, mode: 'top' | 'nested' | 'string'])[];
export declare function hasLegacyEncryptedSqliteState(db: DatabaseSync): boolean;
