import type {DatabaseSync} from 'node:sqlite';
import type {SchemaInstallation} from './schema-installation.js';
import {installUnifiedStorageSchema} from './unified-storage.js';

/** Owner recipe selections reside in `memory_control_state` (kind='memory_recipe_setting'). */
export const memoryRecipeSettingsSchemaInstallation={
 owner:'memory-recipe-settings',requires:[],
 install:memoryRecipeSettingsSchema,
} as const satisfies SchemaInstallation;

function memoryRecipeSettingsSchema(db:DatabaseSync){
 installUnifiedStorageSchema(db);
 db.exec('DROP TRIGGER IF EXISTS memory_recipe_source_deleted; DROP TABLE IF EXISTS memory_recipe_settings;');
}
