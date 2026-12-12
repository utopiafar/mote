import type {SchemaInstallation} from './schema-installation.js';
import {installUnifiedStorageSchema} from './unified-storage.js';

/** Assistant task runtime pins now reside in unified `item_artifacts` (kind='assistant_task_runtime'). */
export const assistantTaskRuntimeSchemaInstallation={
 owner:'assistant-task-runtime',requires:[],
 prerequisites:[{owner:'task-records',objects:[{type:'table',name:'task_records'}]}],
 install:db=>{installUnifiedStorageSchema(db);db.exec(`DROP TABLE IF EXISTS assistant_task_runtime;
  CREATE TRIGGER IF NOT EXISTS assistant_task_runtime_deleted AFTER DELETE ON task_records BEGIN
   DELETE FROM item_artifacts WHERE id='atr:'||old.id AND kind='assistant_task_runtime';
  END;`);},
} as const satisfies SchemaInstallation;
