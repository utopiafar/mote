import type {DatabaseSync} from 'node:sqlite';
import type {SchemaInstallation} from './schema-installation.js';
import {installUnifiedStorageSchema} from './unified-storage.js';

/** Source context annotations are stored in the unified `context_annotations` table. */
export const sourceContextSchemaInstallation={owner:'source-context',requires:[],
 prerequisites:[{owner:'source',objects:[{type:'table',name:'source_connections'}]}],
 install:(db:DatabaseSync)=>{installUnifiedStorageSchema(db);db.exec("DELETE FROM item_artifacts WHERE kind='source_context_declaration'");},
} as const satisfies SchemaInstallation;

/** Source pipeline bindings, config, and work are stored in unified item_artifacts. */
export const sourcePipelineSchemaInstallation={owner:'source-pipeline',requires:[],
 install:(db:DatabaseSync)=>{installUnifiedStorageSchema(db);},
} as const satisfies SchemaInstallation;
