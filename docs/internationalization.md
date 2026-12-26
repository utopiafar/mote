# Interface languages

Web, macOS and Android support `zh-CN` and `en`. Settings offer system default plus 中文 and English. Unsupported system languages use English. All layouts remain LTR.

The central API negotiates `Accept-Language` per request and returns `Content-Language` and `Vary: Accept-Language`. Requests without a supported language keep the existing Chinese API default. Async request context prevents concurrent clients from changing each other's language. Protocol identifiers, error codes, logs, captured evidence, user-entered names and model output are not translated by the interface catalog.

Authored Chinese strings are stable source keys partitioned by surface under `packages/shared/i18n/<locale>/{shared,web,desktop,server,android}.json`; each app loads only `shared` plus its own namespace, and Gradle generates Android's `i18n-<locale>.json` asset from `shared` + `android`. A missing target-locale entry falls back to English, then to the authored source. Call `moteText(source, ...arguments)` or Android `MoteI18n.text` only for authored presentation strings. Arguments remain verbatim. Do not feed arbitrary evidence into a translation lookup. The small `statusMessage` helper is only for app-authored cached status fields across desktop language changes.

After editing translations, run `node scripts/check-i18n.mjs` (or `npm run check:i18n`) to verify call-site coverage, namespace ownership, placeholder parity and cross-locale key sets. Keep sentence interpolation in a single message where possible. Do not translate SQL, parser literals, identifiers or model protocol fields.

Central keeps localized model instructions in `apps/server/src/model-prompts.json`. The server selects the same request language for these instructions, which are separate from the interface catalog.

Web persists the choice in local storage and reloads after the user confirms. Desktop stores it in the active profile's `language.json`; the trusted main process saves in-progress notes and reloads the fixed client page. Android stores it in private preferences and recreates activities. Existing evidence and historical messages retain their original content.

Fixture checks: `npm run check:i18n`, [shared i18n tests](../packages/shared/test/i18n.test.mjs) and [loading tests](../packages/shared/test/i18n-loading.test.mjs), [server concurrent-request tests](../apps/server/test/i18n.test.ts), and [checker self-tests](../scripts/check-i18n.test.mjs). These use generated content only. Android unit tests and lint do not substitute for a physical device check; synthetic model transport tests do not substitute for a live-model check.
