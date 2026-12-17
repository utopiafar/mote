#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { migrateVaultV1ToV2 } from '../apps/server/src/storage-v2-migrator.js';

const { values } = parseArgs({
  options: {
    data: { type: 'string' },
    db: { type: 'string', default: 'mote.sqlite' },
    'dry-run': { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  },
  strict: true,
});

const usage = 'Usage: node --import tsx scripts/migrate-v2.ts --data /path/to/vault [--db mote.sqlite] [--dry-run]';
if (values.help || !values.data) {
  console.info(usage);
  process.exit(values.help ? 0 : 1);
}

const report = await migrateVaultV1ToV2(values.data, {
  dbFile: values.db,
  dryRun: values['dry-run'],
});
console.info(JSON.stringify(report, null, 2));
