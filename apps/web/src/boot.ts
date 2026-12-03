import { configureLocale, getLanguagePreference, negotiateLocale, loadLocale } from '@mote/shared/i18n';

const preference = getLanguagePreference();
const locale = preference === 'system' ? negotiateLocale(navigator.languages) : preference;
configureLocale(() => locale);

// Module-level presentation strings in main's imports must see the loaded catalogs.
// zh-CN is authored inline and needs no catalog chunk fetch before booting main.
if (locale === 'zh-CN') {
  void import('./main');
} else {
  void loadLocale(locale).catch(() => undefined).then(() => import('./main'));
}
