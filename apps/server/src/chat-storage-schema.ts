import type {DatabaseSync} from 'node:sqlite';
import type {SchemaInstallation} from './schema-installation.js';

// Each helper contains only its original DDL. The public consumer keeps its
// storage registration, private history repair and recovery outside installation.

class QueryRunStorage {
 constructor(db:DatabaseSync){db.exec('CREATE TABLE IF NOT EXISTS query_runs(id TEXT PRIMARY KEY,request_hash TEXT NOT NULL,json TEXT NOT NULL)');}
}

export const queryRunSchemaInstallation={
 owner:'query-run-storage',requires:[],
 install(db:DatabaseSync){new QueryRunStorage(db);},
} as const satisfies SchemaInstallation;
