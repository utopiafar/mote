import catalogs from '@mote/shared/i18n/desktop';
import { registerCatalog } from './i18n.js';

for (const [locale, catalog] of Object.entries(catalogs) as [keyof typeof catalogs, Record<string, string>][]) {
  registerCatalog(locale, catalog);
}
