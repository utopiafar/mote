/** Provider-specific host context envelope filtering for the legacy server-side
 * Coding source recipe (removed in T3-3 once Coding sessions migrate to `conversation`). */
export function codingHostEnvelope(provider: string, text: string): boolean {
  if (provider !== 'codex') return false;
  const value = text.trim();
  const envelope = (body: string, tag: string) =>
    body.startsWith(`<${tag}>`) && body.endsWith(`</${tag}>`) && body.indexOf(`</${tag}>`) === body.length - tag.length - 3;
  if (/^<external_codex_apps_open_page>\s*\{[\s\S]*\}\s*<\/external_codex_apps_open_page>$/.test(value)) {
    try {
      const body = JSON.parse(value.slice(value.indexOf('>') + 1, value.lastIndexOf('</')));
      return body !== null && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length === 1 && ('page_id' in body) && (body.page_id === null || typeof body.page_id === 'string');
    } catch {
      return false;
    }
  }
  if (['environment_context', 'browser_context', 'browser_ambient_context'].some(tag => envelope(value, tag))) return true;
  const agents = /^# AGENTS\.md instructions for [^\r\n]+\r?\n\s*<INSTRUCTIONS>/.exec(value);
  if (!agents) return false;
  const close = value.indexOf('</INSTRUCTIONS>', agents[0].length);
  if (close < 0) return false;
  const suffix = value.slice(close + '</INSTRUCTIONS>'.length).trim();
  return !suffix || envelope(suffix, 'environment_context');
}

export function codingDialogueText(coding: { role: string; provider: string }, text: string): string {
  if (coding.role !== 'user' || coding.provider !== 'codex') return text;
  let value = text;
  for (;;) {
    const agents = /^\s*# AGENTS\.md instructions for [^\r\n]+\r?\n\s*<INSTRUCTIONS>/.exec(value);
    if (agents) {
      const end = value.indexOf('</INSTRUCTIONS>', agents[0].length);
      if (end < 0) break;
      value = value.slice(end + '</INSTRUCTIONS>'.length).trimStart();
      continue;
    }
    const match = /^\s*<(environment_context|browser_context|browser_ambient_context|in-app-browser-context|external_codex_apps_open_page)(?:\s[^>]*)?>/.exec(value);
    if (!match) break;
    const close = `</${match[1]}>`, end = value.indexOf(close, match[0].length);
    if (end < 0) break;
    value = value.slice(end + close.length).trimStart();
  }
  return value;
}
