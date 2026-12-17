import type {SchemaInstallation} from './schema-installation.js';
import {RUNTIME_STATE_DDL} from './unified-storage.js';

/** Installs the single owner background-model switch row, drops the 5 retired
 * formal ledger tables, and cleans up retired triggers and step overrides idempotently. */
export const backgroundModelAuthorizationSchemaInstallation={
  owner:'background-model-authorization',requires:[],
  install(db){
    db.exec(`DROP TRIGGER IF EXISTS assistant_change_original;
      DROP TRIGGER IF EXISTS assistant_change_archive_supersede;
      DROP TABLE IF EXISTS background_model_step_authority;
      DROP TABLE IF EXISTS background_model_trigger_claims;
      DROP TABLE IF EXISTS background_model_work;
      DROP TABLE IF EXISTS background_model_lineage;
      DROP TABLE IF EXISTS background_model_receipts;
      DROP TABLE IF EXISTS background_model_authorization;
      ${RUNTIME_STATE_DDL}
      DELETE FROM runtime_state WHERE key='background_model_step_overrides';`);
    const json=JSON.stringify({revision:0,state:'on',excludedSourceIds:[]});
    db.prepare("INSERT OR IGNORE INTO runtime_state(key,value) VALUES('background-model-authorization',?)").run(json);
  },
} as const satisfies SchemaInstallation;
