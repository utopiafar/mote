import en_shared from './en/shared.json' with { type: 'json' };
import en_desktop from './en/desktop.json' with { type: 'json' };
import ja_shared from './ja/shared.json' with { type: 'json' };
import ja_desktop from './ja/desktop.json' with { type: 'json' };
import fr_shared from './fr/shared.json' with { type: 'json' };
import fr_desktop from './fr/desktop.json' with { type: 'json' };
import de_shared from './de/shared.json' with { type: 'json' };
import de_desktop from './de/desktop.json' with { type: 'json' };
import es_shared from './es/shared.json' with { type: 'json' };
import es_desktop from './es/desktop.json' with { type: 'json' };
import ru_shared from './ru/shared.json' with { type: 'json' };
import ru_desktop from './ru/desktop.json' with { type: 'json' };
export default {
  en: { ...en_shared, ...en_desktop },
  ja: { ...ja_shared, ...ja_desktop },
  fr: { ...fr_shared, ...fr_desktop },
  de: { ...de_shared, ...de_desktop },
  es: { ...es_shared, ...es_desktop },
  ru: { ...ru_shared, ...ru_desktop },
};
