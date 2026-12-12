import type {DatabaseSync} from 'node:sqlite';
import type {SchemaInstallation} from './schema-installation.js';
import {installUnifiedStorageSchema} from './unified-storage.js';

/** Source archive metadata is stored in unified items & item_artifacts. */
export const sourceArchiveSchemaInstallation={owner:'source-archive',requires:[],
 install:(db:DatabaseSync)=>{installUnifiedStorageSchema(db);},
} as const satisfies SchemaInstallation;

/** Source context declarations are stored in unified item_artifacts. */
export const sourceContextSchemaInstallation={owner:'source-context',requires:[],
 prerequisites:[{owner:'source',objects:[{type:'table',name:'source_connections'}]}],
 install:(db:DatabaseSync)=>{installUnifiedStorageSchema(db);},
} as const satisfies SchemaInstallation;

/** Source pipeline bindings, config, and work are stored in unified item_artifacts. */
export const sourcePipelineSchemaInstallation={owner:'source-pipeline',requires:[],
 install:(db:DatabaseSync)=>{installUnifiedStorageSchema(db);},
} as const satisfies SchemaInstallation;
