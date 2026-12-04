import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { uiRulesSchema } from '@mote/shared';

// Canonical single source of truth: adapters/ui/builtin.json.
// The browser renderer bundle replaces this module at build time via apps/desktop/scripts/build.mjs.
export const builtinUiRules = uiRulesSchema.parse(
  JSON.parse(readFileSync(resolve(__dirname, '../../../adapters/ui/builtin.json'), 'utf8')),
);
