import en_shared from './en/shared.json' with { type: 'json' };
import en_server from './en/server.json' with { type: 'json' };
import ja_shared from './ja/shared.json' with { type: 'json' };
import ja_server from './ja/server.json' with { type: 'json' };
import fr_shared from './fr/shared.json' with { type: 'json' };
import fr_server from './fr/server.json' with { type: 'json' };
import de_shared from './de/shared.json' with { type: 'json' };
import de_server from './de/server.json' with { type: 'json' };
import es_shared from './es/shared.json' with { type: 'json' };
import es_server from './es/server.json' with { type: 'json' };
import ru_shared from './ru/shared.json' with { type: 'json' };
import ru_server from './ru/server.json' with { type: 'json' };
export default {
  en: { ...en_shared, ...en_server },
  ja: { ...ja_shared, ...ja_server },
  fr: { ...fr_shared, ...fr_server },
  de: { ...de_shared, ...de_server },
  es: { ...es_shared, ...es_server },
  ru: { ...ru_shared, ...ru_server },
};
