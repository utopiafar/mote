import type {DatabaseSync} from 'node:sqlite';
import type {SchemaInstallation} from './schema-installation.js';
import {installUnifiedStorageSchema} from './unified-storage.js';

const capture={owner:'unified-storage',objects:[{type:'table' as const,name:'items'}]};
const fileVersions={owner:'unified-storage',objects:[{type:'table' as const,name:'file_control_state'}]};

/** FileProcessing-owned media intent and work guard metadata lives in `file_control_state` and `pipeline_work_queue`. */
export const fileProcessingMediaIntentsSchemaInstallation={owner:'file',requires:[],prerequisites:[capture],install:fileProcessingMediaIntentsSchema} as const satisfies SchemaInstallation;
export const fileDiarizationOverridesSchemaInstallation={owner:'file',requires:[],prerequisites:[fileVersions],install:fileDiarizationOverridesSchema} as const satisfies SchemaInstallation;
export const fileConfigurationSnapshotsSchemaInstallation={owner:'file',requires:[],prerequisites:[capture],install:fileConfigurationSnapshotsSchema} as const satisfies SchemaInstallation;
export const fileSummaryPagesSchemaInstallation={owner:'file',requires:[],prerequisites:[fileVersions],install:fileSummaryPagesSchema} as const satisfies SchemaInstallation;
export const fileSemanticWithdrawalsSchemaInstallation={owner:'file',requires:[],prerequisites:[fileVersions],install:fileSemanticWithdrawalsSchema} as const satisfies SchemaInstallation;
/** Durable identities for media worker execution receipts live in `file_control_state` + `runtime_state`. */
export const mediaExecutionCallsSchemaInstallation={owner:'file',requires:[],install:mediaExecutionCallsSchema} as const satisfies SchemaInstallation;

function fileProcessingMediaIntentsSchema(db:DatabaseSync){installUnifiedStorageSchema(db);db.exec('DROP TABLE IF EXISTS media_model_intents;');}
function fileDiarizationOverridesSchema(db:DatabaseSync){installUnifiedStorageSchema(db);db.exec('DROP TABLE IF EXISTS file_diarization_overrides;');}
function fileConfigurationSnapshotsSchema(db:DatabaseSync){installUnifiedStorageSchema(db);db.exec('DROP TABLE IF EXISTS file_configuration_snapshots;');}
function fileSummaryPagesSchema(db:DatabaseSync){installUnifiedStorageSchema(db);db.exec('DROP TABLE IF EXISTS file_summary_pages;');}
function fileSemanticWithdrawalsSchema(db:DatabaseSync){installUnifiedStorageSchema(db);db.exec('DROP TABLE IF EXISTS file_semantic_withdrawals; DROP TABLE IF EXISTS file_semantic_calls;');}
function mediaExecutionCallsSchema(db:DatabaseSync){installUnifiedStorageSchema(db);db.exec('DROP TABLE IF EXISTS media_execution_instance; DROP TABLE IF EXISTS media_execution_calls;');}
