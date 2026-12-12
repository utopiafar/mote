import en_shared from './en/shared.json' with { type: 'json' };
import en_server from './en/server.json' with { type: 'json' };
export default {
  en: { ...en_shared, ...en_server },
};
