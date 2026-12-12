import { configureLocale, getLanguagePreference, negotiateLocale, loadLocale, type Locale } from '@mote/shared/i18n';

const embedParams = (() => {
  const merged = new URLSearchParams(typeof location !== 'undefined' ? location.search.slice(1) : '');
  const hashQuery = typeof location !== 'undefined' ? location.hash.split('?')[1] ?? '' : '';
  if (hashQuery) {
    for (const [k, v] of new URLSearchParams(hashQuery)) merged.set(k, v);
  }
  return merged;
})();

if (embedParams.get('embed') === 'mobile') {
  try { sessionStorage.setItem('mote.embed', 'mobile'); } catch {}
}
const embedTheme = embedParams.get('theme');
if (embedTheme === 'light' || embedTheme === 'dark') {
  try { sessionStorage.setItem('mote.embed.theme', embedTheme); } catch {}
  document.documentElement.dataset.colorScheme = embedTheme;
} else {
  try {
    const savedTheme = sessionStorage.getItem('mote.embed.theme');
    if (savedTheme === 'light' || savedTheme === 'dark') document.documentElement.dataset.colorScheme = savedTheme;
  } catch {}
}
try {
  if (sessionStorage.getItem('mote.embed') === 'mobile') {
    document.documentElement.dataset.embed = 'mobile';
  }
} catch {}

const embedLang = embedParams.get('lang');
const preference = getLanguagePreference();
const locale: Locale = (embedLang === 'zh-CN' || embedLang === 'en')
  ? embedLang
  : (preference === 'system' ? negotiateLocale(navigator.languages) : preference);
configureLocale(() => locale);

// Module-level presentation strings in main's imports must see the loaded catalogs.
// zh-CN is authored inline and needs no catalog chunk fetch before booting main.
if (locale === 'zh-CN') {
  void import('./main');
} else {
  void loadLocale(locale).catch(() => undefined).then(() => import('./main'));
}
