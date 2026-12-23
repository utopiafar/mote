import type {DatabaseSync} from 'node:sqlite';
import type {SchemaInstallation} from './schema-installation.js';

export const insightSchemaInstallation={owner:'insight',requires:[],install:insightSchema} as const satisfies SchemaInstallation;

/** Insight owns its persisted results. */
export function insightSchema(db:DatabaseSync){db.exec(`
 CREATE TABLE IF NOT EXISTS insights (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, json TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS insights_feed_time ON insights(julianday(created_at) DESC,id DESC);
`);}
