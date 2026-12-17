import type {DatabaseSync} from 'node:sqlite';
import type {SchemaInstallation} from './schema-installation.js';

/** Activated only at the existing insight-runs.ts constructor boundary. */
export const insightRunsSchemaInstallation={owner:'insight-runs',requires:[],
 install:insightRunsSchema,
} as const satisfies SchemaInstallation;

function insightRunsSchema(db:DatabaseSync){
 db.exec('CREATE TABLE IF NOT EXISTS insight_runs(id TEXT PRIMARY KEY,request_hash TEXT NOT NULL,json TEXT NOT NULL)');
}
