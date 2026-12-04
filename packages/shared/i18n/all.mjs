import en_shared from './en/shared.json' with { type: 'json' };
import en_web from './en/web.json' with { type: 'json' };
import en_desktop from './en/desktop.json' with { type: 'json' };
import en_server from './en/server.json' with { type: 'json' };
import en_android from './en/android.json' with { type: 'json' };
import ja_shared from './ja/shared.json' with { type: 'json' };
import ja_web from './ja/web.json' with { type: 'json' };
import ja_desktop from './ja/desktop.json' with { type: 'json' };
import ja_server from './ja/server.json' with { type: 'json' };
import ja_android from './ja/android.json' with { type: 'json' };
import fr_shared from './fr/shared.json' with { type: 'json' };
import fr_web from './fr/web.json' with { type: 'json' };
import fr_desktop from './fr/desktop.json' with { type: 'json' };
import fr_server from './fr/server.json' with { type: 'json' };
import fr_android from './fr/android.json' with { type: 'json' };
import de_shared from './de/shared.json' with { type: 'json' };
import de_web from './de/web.json' with { type: 'json' };
import de_desktop from './de/desktop.json' with { type: 'json' };
import de_server from './de/server.json' with { type: 'json' };
import de_android from './de/android.json' with { type: 'json' };
import es_shared from './es/shared.json' with { type: 'json' };
import es_web from './es/web.json' with { type: 'json' };
import es_desktop from './es/desktop.json' with { type: 'json' };
import es_server from './es/server.json' with { type: 'json' };
import es_android from './es/android.json' with { type: 'json' };
import ru_shared from './ru/shared.json' with { type: 'json' };
import ru_web from './ru/web.json' with { type: 'json' };
import ru_desktop from './ru/desktop.json' with { type: 'json' };
import ru_server from './ru/server.json' with { type: 'json' };
import ru_android from './ru/android.json' with { type: 'json' };
export default {
  en: { ...en_shared, ...en_web, ...en_desktop, ...en_server, ...en_android },
  ja: { ...ja_shared, ...ja_web, ...ja_desktop, ...ja_server, ...ja_android },
  fr: { ...fr_shared, ...fr_web, ...fr_desktop, ...fr_server, ...fr_android },
  de: { ...de_shared, ...de_web, ...de_desktop, ...de_server, ...de_android },
  es: { ...es_shared, ...es_web, ...es_desktop, ...es_server, ...es_android },
  ru: { ...ru_shared, ...ru_web, ...ru_desktop, ...ru_server, ...ru_android },
};
