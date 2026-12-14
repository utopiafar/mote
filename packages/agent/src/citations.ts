import {AgentResponseError} from './types.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeRefLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Collect CommonMark link reference definitions outside fenced/indented code blocks,
 * and return only non-code prose lines for inline citation scanning. */
function extractProseLines(markdown: string): {lines: string[]; definitions: Set<string>} {
  const rawLines = markdown.split(/\r?\n/);
  const prose: string[] = [];
  const definitions = new Set<string>();

  let fenceChar = '';
  let fenceLen = 0;
  let prevWasBlank = true;
  let inIndentedCode = false;

  for (const rawLine of rawLines) {
    // Strip optional blockquote prefixes when checking fenced/indented blocks.
    const unquoted = rawLine.replace(/^(?:[ ]{0,3}>[ ]?)+/, '');

    if (fenceChar) {
      const closeRe = fenceChar === '`' ? /^[ ]{0,3}(`{3,})[ \t]*$/ : /^[ ]{0,3}(~{3,})[ \t]*$/;
      const closeMatch = closeRe.exec(unquoted);
      if (closeMatch && closeMatch[1]!.length >= fenceLen) {
        fenceChar = '';
        fenceLen = 0;
      }
      prevWasBlank = false;
      inIndentedCode = false;
      continue;
    }

    const isBlank = /^[ \t]*$/.test(unquoted);
    if (isBlank) {
      prevWasBlank = true;
      continue;
    }

    // Fenced code opening (CommonMark: backtick fence info string cannot contain backtick).
    const fenceMatch = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(unquoted);
    if (fenceMatch && (fenceMatch[1]![0] === '~' || !fenceMatch[2]!.includes('`'))) {
      fenceChar = fenceMatch[1]![0]!;
      fenceLen = fenceMatch[1]!.length;
      prevWasBlank = false;
      inIndentedCode = false;
      continue;
    }

    // Indented code block (4 spaces or tab after blank line / start of doc / previous indented code line).
    if ((prevWasBlank || inIndentedCode) && /^(?: {4}|\t)/.test(unquoted)) {
      inIndentedCode = true;
      prevWasBlank = false;
      continue;
    }
    inIndentedCode = false;
    prevWasBlank = false;

    // Link reference definition: [label]: destination
    const defMatch = /^[ ]{0,3}\[([^\]\n]{1,1000})\]:[ \t]*\S/.exec(unquoted);
    if (defMatch) {
      definitions.add(normalizeRefLabel(defMatch[1]!));
      continue;
    }

    prose.push(unquoted);
  }

  return {lines: prose, definitions};
}

/** Find matching closing parenthesis for an inline link destination `(url)`. */
function findInlineDestEnd(text: string, openParen: number): number {
  let depth = 0;
  for (let i = openParen; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) { i++; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Find closing `]` for an image alt span (allows balanced `[...]` and inline code). */
function findBalancedBracketEnd(text: string, openBracket: number): number {
  let depth = 0;
  for (let i = openBracket; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) { i++; continue; }
    if (ch === '`') {
      const end = findCodeSpanEnd(text, i);
      if (end !== -1) { i = end; continue; }
    }
    if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Find closing backtick run matching the exact opening run length at `start`. */
function findCodeSpanEnd(text: string, start: number): number {
  let len = 0;
  while (start + len < text.length && text[start + len] === '`') len++;
  let i = start + len;
  while (i < text.length) {
    if (text[i] === '`') {
      let closeLen = 0;
      while (i + closeLen < text.length && text[i + closeLen] === '`') closeLen++;
      if (closeLen === len) return i + closeLen - 1;
      i += closeLen;
    } else {
      i++;
    }
  }
  return -1;
}

/** Strip inline code spans, HTML comments/tags, and authored Markdown links/images from a prose line. */
function stripInlineOpaque(line: string, definitions: ReadonlySet<string>): string {
  let out = '';
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;

    // Backslash escape of ASCII punctuation.
    if (ch === '\\' && i + 1 < line.length && /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/.test(line[i + 1]!)) {
      out += line[i + 1]!;
      i += 2;
      continue;
    }

    // Inline code span.
    if (ch === '`') {
      const end = findCodeSpanEnd(line, i);
      if (end !== -1) { out += ' '; i = end + 1; continue; }
    }

    // HTML comment or tag.
    if (ch === '<') {
      if (line.startsWith('<!--', i)) {
        const end = line.indexOf('-->', i + 4);
        if (end !== -1) { out += ' '; i = end + 3; continue; }
      }
      const tagMatch = /^<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^>\n]*)?\/?>/.exec(line.slice(i));
      if (tagMatch) { out += ' '; i += tagMatch[0].length; continue; }
    }

    // Image: ![alt](dest) or ![alt][ref]
    if (ch === '!' && line[i + 1] === '[') {
      const altEnd = findBalancedBracketEnd(line, i + 1);
      if (altEnd !== -1) {
        if (line[altEnd + 1] === '(') {
          const destEnd = findInlineDestEnd(line, altEnd + 1);
          if (destEnd !== -1) { out += ' '; i = destEnd + 1; continue; }
        } else if (line[altEnd + 1] === '[') {
          const refEnd = line.indexOf(']', altEnd + 2);
          if (refEnd !== -1) {
            const rawRef = line.slice(altEnd + 2, refEnd);
            const label = rawRef || line.slice(i + 2, altEnd);
            if (definitions.has(normalizeRefLabel(label))) { out += ' '; i = refEnd + 1; continue; }
          }
        }
      }
    }

    // Link: [text](dest) or [text][ref] (only when label has no nested unescaped `[`).
    if (ch === '[') {
      const close = findBalancedBracketEnd(line, i);
      if (close !== -1) {
        const inner = line.slice(i + 1, close);
        const hasNestedOpen = /(?:^|[^\\])\[/.test(inner);
        if (!hasNestedOpen) {
          if (line[close + 1] === '(') {
            const destEnd = findInlineDestEnd(line, close + 1);
            if (destEnd !== -1) { out += ' '; i = destEnd + 1; continue; }
          } else if (line[close + 1] === '[') {
            const refEnd = line.indexOf(']', close + 2);
            if (refEnd !== -1) {
              const rawRef = line.slice(close + 2, refEnd);
              const label = rawRef || inner;
              if (definitions.has(normalizeRefLabel(label))) { out += ' '; i = refEnd + 1; continue; }
            }
          } else if (definitions.has(normalizeRefLabel(inner))) {
            out += ' ';
            i = close + 1;
            continue;
          }
        }
      }
    }

    out += ch;
    i++;
  }
  return out;
}

/** Validate citation syntax only. Captured prose never chooses rules or executes actions. */
export function validateInlineCitations(answer: string, declaredIds: Iterable<string>, retrievedIds: Iterable<string>): void {
  const declared = new Set(declaredIds);
  const retrieved = new Set(retrievedIds);
  const knownUuids = [...new Set([...declared, ...retrieved])].filter(id => uuid.test(id)).map(id => id.toLowerCase());
  const {lines, definitions} = extractProseLines(answer);

  for (const line of lines) {
    const visible = stripInlineOpaque(line, definitions);
    for (const match of visible.matchAll(/\[([^\[\]\n]{1,300})\]/g)) {
      const id = match[1]!;
      // UUIDs are the production protocol's identifiers. Known non-UUID IDs
      // also support custom readers and synthetic tests; ordinary [labels] are text.
      if (!uuid.test(id) && !retrieved.has(id)) {
        // Eight characters is the UUID's first complete group. Reject a known
        // strict prefix even when ambiguous; never guess or expand an evidence ID.
        if (id.length >= 8 && id.length < 36 && knownUuids.some(known => known.startsWith(id.toLowerCase()))) {
          throw new AgentResponseError('The model used a truncated inline citation. Use the complete retrieved evidence ID.', 'truncated_citation');
        }
        continue;
      }
      if (!retrieved.has(id)) throw new AgentResponseError('The model used an inline citation that was not retrieved in this run.', 'unretrieved_citation');
      if (!declared.has(id)) throw new AgentResponseError('The model used an inline citation missing from citationIds.', 'undeclared_citation');
    }
  }
}
