import type {DatabaseSync} from 'node:sqlite';
import type {SchemaInstallation} from './schema-installation.js';
import {installUnifiedStorageSchema} from './unified-storage.js';

const capture={owner:'capture',objects:[{type:'table' as const,name:'captures'}]};

/** Import owner groups: transient upload staging uses disk files (zero SQLite upload tables). */
export const importUploadsSchemaInstallation={owner:'import',requires:[],install:importUploadsSchema} as const satisfies SchemaInstallation;
export const importIntakeOverridesSchemaInstallation={owner:'import',requires:[],prerequisites:[capture],install:importIntakeOverridesSchema} as const satisfies SchemaInstallation;
export const importJobsSchemaInstallation={owner:'import',requires:[],install:importJobsSchema} as const satisfies SchemaInstallation;
export const importCreateRequestsSchemaInstallation={owner:'import',requires:[],install:importCreateRequestsSchema} as const satisfies SchemaInstallation;

function importUploadsSchema(db:DatabaseSync){db.exec('DROP TABLE IF EXISTS import_upload_parts; DROP TABLE IF EXISTS import_uploads;');}
function importIntakeOverridesSchema(db:DatabaseSync){installUnifiedStorageSchema(db);db.exec('DROP TABLE IF EXISTS image_intake_overrides;');}
function importJobsSchema(db:DatabaseSync){db.exec('CREATE TABLE IF NOT EXISTS import_jobs(id TEXT PRIMARY KEY,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,json TEXT NOT NULL)');}
function importCreateRequestsSchema(db:DatabaseSync){db.exec('CREATE TABLE IF NOT EXISTS import_create_requests(request_id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,job_id TEXT NOT NULL)');}
