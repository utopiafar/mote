import type {DatabaseSync} from 'node:sqlite';
import type {SchemaInstallation} from './schema-installation.js';
import {installUnifiedStorageSchema} from './unified-storage.js';

/** Developer events & deliveries now reside in `plugin_control_state` (kinds: developer_event, developer_delivery). */
export const developerAccessSchemaInstallation={owner:'developer-access',requires:[],install:developerAccessSchema} as const satisfies SchemaInstallation;

function developerAccessSchema(db:DatabaseSync){
 installUnifiedStorageSchema(db);
 db.exec(`DROP TABLE IF EXISTS developer_events;
  DROP TABLE IF EXISTS developer_deliveries;
  CREATE UNIQUE INDEX IF NOT EXISTS plugin_control_state_dev_del_uniq ON plugin_control_state(item_id,content_text) WHERE kind='developer_delivery';`);
}
