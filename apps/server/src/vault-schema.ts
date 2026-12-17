import type {DatabaseSync} from 'node:sqlite';
import type {SchemaInstallation} from './schema-installation.js';
import {RUNTIME_STATE_DDL} from './unified-storage.js';

export const vaultSchemaInstallation={owner:'vault',requires:[],install:vaultSchema} as const satisfies SchemaInstallation;

/** Vault runtime state (legacy `settings` table retired under Clean v2 1A).
 * The epoch check remains the responsibility of the opening store. */
export function vaultSchema(db:DatabaseSync){db.exec(`
 DROP TABLE IF EXISTS settings;
 ${RUNTIME_STATE_DDL}
`);}
