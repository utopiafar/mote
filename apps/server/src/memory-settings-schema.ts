import type {DatabaseSync} from 'node:sqlite';
import type {SchemaInstallation} from './schema-installation.js';
import {installUnifiedStorageSchema} from './unified-storage.js';

/** Owner recipe selections now reside in unified `item_artifacts` (kind='memory_recipe_setting'). */
export const memoryRecipeSettingsSchemaInstallation={
 owner:'memory-recipe-settings',requires:[],
 install:memoryRecipeSettingsSchema,
} as const satisfies SchemaInstallation;

function memoryRecipeSettingsSchema(db:DatabaseSync){
 installUnifiedStorageSchema(db);
 db.exec('DROP TABLE IF EXISTS memory_recipe_settings;');
 if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='source_connections'").get()){
  db.exec(`CREATE TRIGGER IF NOT EXISTS memory_recipe_source_deleted AFTER DELETE ON source_connections BEGIN
   DELETE FROM item_artifacts WHERE kind='memory_recipe_setting' AND item_id=old.id;
  END;`);
 }
}
