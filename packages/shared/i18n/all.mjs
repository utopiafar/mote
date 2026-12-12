import en_shared from './en/shared.json' with { type: 'json' };
import en_web from './en/web.json' with { type: 'json' };
import en_desktop from './en/desktop.json' with { type: 'json' };
import en_server from './en/server.json' with { type: 'json' };
import en_android from './en/android.json' with { type: 'json' };
export default {
  en: { ...en_shared, ...en_web, ...en_desktop, ...en_server, ...en_android },
};
