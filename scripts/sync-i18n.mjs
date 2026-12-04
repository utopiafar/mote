import assert from 'node:assert/strict';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
const root = new URL('../', import.meta.url);
const locales = ['en', 'ja', 'fr', 'de', 'es', 'ru'];
const namespaces = ['shared', 'android'];
const outDir = new URL('apps/android/app/build/generated/i18nAssets/', root);
if (!process.argv.includes('--check')) await mkdir(outDir, {recursive: true});
for (const locale of locales) {
  const catalog = {};
  for (const ns of namespaces) {
    Object.assign(catalog, JSON.parse(await readFile(new URL(`packages/shared/i18n/${locale}/${ns}.json`, root), 'utf8')));
  }
  const output = JSON.stringify(catalog, null, 2) + '\n';
  const target = new URL(`i18n-${locale}.json`, outDir);
  if (process.argv.includes('--check')) {
    try { assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), catalog); }
    catch { throw Error(`Run node scripts/sync-i18n.mjs to update the Android ${locale} catalog`); }
  } else await writeFile(target, output);
}
