import catalogs from '@mote/shared/i18n/all';
import { registerCatalog } from './i18n.js';

for (const [locale, catalog] of Object.entries(catalogs) as [keyof typeof catalogs, Record<string, string>][]) {
  registerCatalog(locale, catalog);
}
export { catalogs };
