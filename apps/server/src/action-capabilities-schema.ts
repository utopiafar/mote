import type {SchemaInstallation} from './schema-installation.js';
import {installUnifiedStorageSchema} from './unified-storage.js';

/** Capability metadata now resides in unified `item_artifacts` (kinds: action_dev_cap, action_cap_grant, action_cap_draft, action_cap_cmd). */
export const actionCapabilitiesSchemaInstallation={
 owner:'action-capabilities',requires:[],
 install:db=>{installUnifiedStorageSchema(db);db.exec(`
  DROP TABLE IF EXISTS action_device_capabilities;
  DROP TABLE IF EXISTS action_capability_grants;
  DROP TABLE IF EXISTS action_capability_drafts;
  DROP TABLE IF EXISTS action_capability_commands;`);},
} as const satisfies SchemaInstallation;
