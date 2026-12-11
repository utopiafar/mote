import en_shared from './en/shared.json' with { type: 'json' };
import en_desktop from './en/desktop.json' with { type: 'json' };
export default {
  en: { ...en_shared, ...en_desktop },
};
