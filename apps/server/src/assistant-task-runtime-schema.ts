import type {SchemaInstallation} from './schema-installation.js';
import {installUnifiedStorageSchema} from './unified-storage.js';

/** Assistant task runtime pins now reside in `assistant_control_state` (kind='assistant_task_runtime'). */
export const assistantTaskRuntimeSchemaInstallation={
 owner:'assistant-task-runtime',requires:[],
 prerequisites:[{owner:'task-records',objects:[{type:'table',name:'task_records'}]}],
 install:db=>{installUnifiedStorageSchema(db);db.exec(`DROP TABLE IF EXISTS assistant_task_runtime;
  DROP TRIGGER IF EXISTS assistant_task_runtime_deleted;`);},
} as const satisfies SchemaInstallation;
