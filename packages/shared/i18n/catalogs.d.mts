export type CatalogLocale = 'en' | 'ja' | 'fr' | 'de' | 'es' | 'ru';
declare const catalogs: Record<CatalogLocale, Record<string, string>>;
export default catalogs;
