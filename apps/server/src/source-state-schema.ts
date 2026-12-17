import type {DatabaseSync} from 'node:sqlite';
import type {SchemaInstallation} from './schema-installation.js';
import {installUnifiedStorageSchema} from './unified-storage.js';

/** Source context annotations are stored in the unified `context_annotations` table. */
export const sourceContextSchemaInstallation={owner:'source-context',requires:[],
 prerequisites:[{owner:'source',objects:[{type:'table',name:'source_connections'}]}],
 install:(db:DatabaseSync)=>{installUnifiedStorageSchema(db);},
} as const satisfies SchemaInstallation;

/** Source pipeline bindings, config, and work are stored in connector_sync_state and pipeline_work_queue. */
export const sourcePipelineSchemaInstallation={owner:'source-pipeline',requires:[],
 install:(db:DatabaseSync)=>{installUnifiedStorageSchema(db);},
} as const satisfies SchemaInstallation;
