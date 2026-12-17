import type {DatabaseSync} from 'node:sqlite';
import {materialHeadsPrerequisite} from './material-schema.js';
import type {SchemaInstallation} from './schema-installation.js';
import {installUnifiedStorageSchema} from './unified-storage.js';

/** Plugin release previews now reside in `plugin_control_state` (kind='plugin_release_preview'). */
export const pluginReleasePreviewsSchemaInstallation={owner:'plugin-release-previews',requires:[],install:pluginReleasePreviewsSchema} as const satisfies SchemaInstallation;

/** Developer events & deliveries now reside in `plugin_control_state` (kinds: developer_event, developer_delivery). */
export const developerAccessSchemaInstallation={owner:'developer-access',requires:[],install:developerAccessSchema} as const satisfies SchemaInstallation;

/** Outbound export ledger now resides in `outbound_exports` (kinds: outbound_export_item, outbound_export_instance). */
export const outboundExportSchemaInstallation={owner:'outbound-export',requires:[],prerequisites:[materialHeadsPrerequisite],install:outboundExportSchema} as const satisfies SchemaInstallation;

function pluginReleasePreviewsSchema(db:DatabaseSync){
 installUnifiedStorageSchema(db);
 db.exec('DROP TABLE IF EXISTS plugin_release_previews;');
}

function developerAccessSchema(db:DatabaseSync){
 installUnifiedStorageSchema(db);
 db.exec(`DROP TABLE IF EXISTS developer_events;
  DROP TABLE IF EXISTS developer_deliveries;
  CREATE UNIQUE INDEX IF NOT EXISTS plugin_control_state_dev_del_uniq ON plugin_control_state(item_id,content_text) WHERE kind='developer_delivery';`);
}

function outboundExportSchema(db:DatabaseSync){
 installUnifiedStorageSchema(db);
 db.exec(`DROP TRIGGER IF EXISTS outbound_export_material_delete;
  DROP TABLE IF EXISTS outbound_export_items;
  DROP TABLE IF EXISTS outbound_export_instances;
  DELETE FROM outbound_exports WHERE kind='outbound_export_item'
   AND NOT EXISTS(SELECT 1 FROM material_heads WHERE id=outbound_exports.item_id);`);
}
