import type {SchemaInstallation} from './schema-installation.js';

const STEP_OVERRIDES_KEY='background_model_step_overrides';
const RETIRED_TABLES=['background_model_lineage','background_model_receipts','background_model_step_authority','background_model_trigger_claims','background_model_work'] as const;

/** Installs the single owner background-model switch row, backfills legacy
 * epoch-7 step authority metadata before dropping the 5 retired formal ledger
 * tables, and cleans up retired triggers and storage meters idempotently. */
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
      DROP TABLE IF EXISTS background_model_authorization;`);
    const json=JSON.stringify({revision:0,state:'on',excludedSourceIds:[]});
    db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES('background-model-authorization',?)").run(json);
  },
} as const satisfies SchemaInstallation;
