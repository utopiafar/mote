import type { Answer } from '../../api';

export interface CitationSourceGroup {
  label: string;
  count: number;
}

function stripLoneSurrogates(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text[i] + text[i + 1];
        i++;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      // Drop unpaired low surrogate from truncated legacy JSON escapes.
    } else {
      out += text[i];
    }
  }
  return out;
}

function truncateCodePoints(text: string, maxChars: number): string {
  const chars = Array.from(stripLoneSurrogates(text));
  return chars.length > maxChars ? chars.slice(0, maxChars).join('').trimEnd() + '…' : chars.join('');
}

function decodeSpeechJsonLine(line: string): string | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return;
  try {
    const parsed = JSON.parse(trimmed) as { speaker?: unknown; text?: unknown };
    if (typeof parsed.text === 'string' && parsed.text.trim()) {
      const speaker = typeof parsed.speaker === 'string' ? parsed.speaker.trim() : '';
      return speaker ? `${speaker}: ${parsed.text.trim()}` : parsed.text.trim();
    }
  } catch {
    // Legacy citations truncated mid-JSON by the server excerpt cap still expose
    // readable speaker/text JSON fields before the cut.
    const textMatch = /"text"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(trimmed);
    if (!textMatch?.[1]) return;
    const unescape = (raw: string) =>
      stripLoneSurrogates(
        raw
          .replace(/\\(["\\/])/g, '$1')
          .replace(/\\n/g, ' ')
          .replace(/\\t/g, ' ')
          .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
          .replace(/\\u[0-9a-fA-F]{0,3}$/, ''),
      );
    const text = unescape(textMatch[1]).replace(/\\+$/, '').trim();
    if (!text) return;
    const speakerMatch = /"speaker"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(trimmed);
    const speaker = speakerMatch?.[1] ? unescape(speakerMatch[1]).trim() : '';
    return speaker ? `${speaker}: ${text}` : text;
  }
}

/**
 * Normalize citation excerpts for calm display, cleaning both current and
 * persisted legacy coding/recording boilerplate without altering stored bytes.
 */
export function cleanCitationExcerpt(raw?: string, maxChars = 96): string {
  if (!raw) return '';
  let text = raw.replace(/\r\n?/g, '\n').trim();
  if (!text) return '';

  // Remove coding dialogue document prologues and turn metadata headers.
  const lines = text.split('\n');
  const cleanedLines: string[] = [];
  let inPrologue = true;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (inPrologue && /^#\s+Coding dialogue\b/i.test(trimmed)) continue;
    if (inPrologue && /^(?:Project|Session|Source|Provider|Workspace|Repository|Started|Updated|Untrusted evidence):\s/i.test(trimmed)) {
      continue;
    }
    inPrologue = false;
    if (/^##\s+(?:user|assistant|system|tool)\b/i.test(trimmed)) continue;
    if (/^Event:\s/i.test(trimmed)) continue;
    const speech = decodeSpeechJsonLine(trimmed);
    cleanedLines.push(speech ?? trimmed);
  }

  let normalized = cleanedLines.join(' ').replace(/\s+/g, ' ').trim();
  if (!normalized) normalized = text.replace(/\s+/g, ' ').trim();

  // Strip inline coding-session metadata prefixes if a legacy excerpt was flattened to one line.
  normalized = normalized
    .replace(/^#\s+Coding dialogue\s*(?:\([^)]*\))?\s*/i, '')
    .replace(/^(?:(?:Project|Session|Source|Provider|Workspace|Repository|Started|Updated):\s*\S+(?:\s+\([^)]*\))?\s*)+/i, '')
    .replace(/(?:^|\s)##\s+(?:user|assistant|system|tool)\s*(?:·\s*[^\s]+(?:\s+[^\s]+)?)?\s*/gi, ' ')
    .replace(/\bEvent:\s*[A-Za-z0-9_.:/-]+\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!normalized) normalized = text.replace(/\s+/g, ' ').trim();
  return truncateCodePoints(normalized, maxChars);
}

/** Format a concise display label for a citation source. */
export function formatCitationTitle(appName?: string): string {
  if (!appName) return '';
  return appName.replace(/\s+/g, ' ').trim();
}

/** Group citations by normalized source title, ordered by count descending. */
export function groupCitationSources(
  citations: readonly Pick<Answer['citations'][number], 'appName'>[],
  fallbackLabel: string,
): CitationSourceGroup[] {
  const counts = new Map<string, number>();
  for (const citation of citations) {
    const label = formatCitationTitle(citation.appName) || fallbackLabel;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([label, count]) => ({ label, count }))
    .sort((a, b) => b.count - a.count);
}
