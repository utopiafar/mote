import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {ContextToolError} from '../tool-errors.js';

export const REPORT_FILE_SLOT_LIMITS = Object.freeze({
  markdown: 60_000,
  html: 120_000,
});

export type HostReportFileSlot = keyof typeof REPORT_FILE_SLOT_LIMITS;

export interface HostReportFilesSnapshot {
  readonly markdown?: string;
  readonly html?: string;
}

export interface HostReportFileWriteResult {
  readonly ok: true;
  readonly slot: HostReportFileSlot;
  readonly chars: number;
}

/** Host-jailed single-file output channel for large report artifacts.
 * Only fixed slots ('markdown' -> report.md, 'html' -> report.html) inside an
 * isolated per-run temporary directory are writable; the model never supplies a
 * filesystem path and cannot read or write outside this jail. */
export interface HostReportFileChannel {
  write(slot: unknown, content: unknown, append?: unknown): HostReportFileWriteResult;
  edit(slot: unknown, oldText: unknown, newText: unknown): HostReportFileWriteResult;
  read(): HostReportFilesSnapshot;
  cleanup(): void;
}

export const REPORT_FILE_TOOL_NAMES = Object.freeze(['write_report_file', 'edit_report_file'] as const);

export const REPORT_FILE_TOOLS: [string, string, Record<string, Record<string, unknown>>][] = [
  [
    'write_report_file',
    'Write or append the complete report content to the host-locked report slot ("markdown" or "html"). Prefer this tool over escaping large Markdown/HTML inside JSON. No file path is accepted; the host owns the isolated temporary file and validates all citations on completion.',
    {
      slot: {type: 'string', enum: ['markdown', 'html'], required: true, description: 'Target report slot ("markdown" or "html")'},
      content: {type: 'string', required: true, description: 'Raw UTF-8 Markdown or static HTML content (no JSON escaping)'},
      append: {type: 'boolean', description: 'Append to the existing slot instead of replacing it (default false)'},
    },
  ],
  [
    'edit_report_file',
    'Replace one exact unique substring inside an already written host-locked report slot ("markdown" or "html") without rewriting the whole file.',
    {
      slot: {type: 'string', enum: ['markdown', 'html'], required: true, description: 'Target report slot ("markdown" or "html")'},
      old_text: {type: 'string', required: true, description: 'Exact non-empty substring that appears once in the slot'},
      new_text: {type: 'string', required: true, description: 'Replacement text'},
    },
  ],
];

function assertSlot(slot: unknown): HostReportFileSlot {
  if (slot === 'markdown' || slot === 'html') return slot;
  throw new ContextToolError('invalid_tool_arguments', 'slot must be "markdown" or "html".', 'correct_arguments');
}

export function createHostReportFiles(limits?: Partial<Record<HostReportFileSlot, number>>): HostReportFileChannel {
  const dir = mkdtempSync(join(tmpdir(), 'mote-report-'));
  const files: Readonly<Record<HostReportFileSlot, string>> = Object.freeze({
    markdown: join(dir, 'report.md'),
    html: join(dir, 'report.html'),
  });
  const maxChars: Readonly<Record<HostReportFileSlot, number>> = Object.freeze({
    markdown: limits?.markdown ?? REPORT_FILE_SLOT_LIMITS.markdown,
    html: limits?.html ?? REPORT_FILE_SLOT_LIMITS.html,
  });
  let closed = false;

  const resolvePath = (slot: HostReportFileSlot): string => {
    if (closed) throw new ContextToolError('bridge_closing', 'Report output directory is closed.', 'stop');
    const target = files[slot];
    if (dirname(target) !== dir) throw new ContextToolError('tool_permission_denied', 'Invalid host report slot path.', 'stop');
    return target;
  };

  return {
    write(rawSlot, rawContent, rawAppend) {
      const slot = assertSlot(rawSlot);
      if (typeof rawContent !== 'string') {
        throw new ContextToolError('invalid_tool_arguments', 'content must be a string.', 'correct_arguments');
      }
      if (rawAppend !== undefined && typeof rawAppend !== 'boolean') {
        throw new ContextToolError('invalid_tool_arguments', 'append must be a boolean when provided.', 'correct_arguments');
      }
      const target = resolvePath(slot);
      const existing = rawAppend && existsSync(target) ? readFileSync(target, 'utf8') : '';
      const next = existing + rawContent;
      const limit = maxChars[slot];
      if (next.length > limit) {
        throw new ContextToolError(
          'invalid_tool_arguments',
          `Report slot "${slot}" exceeds the ${limit}-character host limit (${next.length} chars). Shorten the content and retry.`,
          'correct_arguments',
        );
      }
      writeFileSync(target, next, {encoding: 'utf8', mode: 0o600});
      return {ok: true, slot, chars: next.length};
    },
    edit(rawSlot, rawOldText, rawNewText) {
      const slot = assertSlot(rawSlot);
      if (typeof rawOldText !== 'string' || !rawOldText.length) {
        throw new ContextToolError('invalid_tool_arguments', 'old_text must be a non-empty string.', 'correct_arguments');
      }
      if (typeof rawNewText !== 'string') {
        throw new ContextToolError('invalid_tool_arguments', 'new_text must be a string.', 'correct_arguments');
      }
      const target = resolvePath(slot);
      if (!existsSync(target)) {
        throw new ContextToolError('invalid_tool_arguments', `Report slot "${slot}" has not been written yet; call write_report_file first.`, 'correct_arguments');
      }
      const existing = readFileSync(target, 'utf8');
      const first = existing.indexOf(rawOldText);
      if (first === -1) {
        throw new ContextToolError('invalid_tool_arguments', `old_text was not found verbatim in report slot "${slot}".`, 'correct_arguments');
      }
      if (existing.indexOf(rawOldText, first + 1) !== -1) {
        throw new ContextToolError('invalid_tool_arguments', `old_text matched multiple locations in report slot "${slot}"; supply a longer unique substring.`, 'correct_arguments');
      }
      const next = existing.slice(0, first) + rawNewText + existing.slice(first + rawOldText.length);
      const limit = maxChars[slot];
      if (next.length > limit) {
        throw new ContextToolError(
          'invalid_tool_arguments',
          `Edited report slot "${slot}" exceeds the ${limit}-character host limit (${next.length} chars).`,
          'correct_arguments',
        );
      }
      writeFileSync(target, next, {encoding: 'utf8', mode: 0o600});
      return {ok: true, slot, chars: next.length};
    },
    read() {
      if (closed) return Object.freeze({});
      const markdown = existsSync(files.markdown) ? readFileSync(files.markdown, 'utf8') : undefined;
      const html = existsSync(files.html) ? readFileSync(files.html, 'utf8') : undefined;
      return Object.freeze({
        ...(markdown !== undefined ? {markdown} : {}),
        ...(html !== undefined ? {html} : {}),
      });
    },
    cleanup() {
      if (closed) return;
      closed = true;
      try { rmSync(dir, {recursive: true, force: true}); } catch {}
    },
  };
}
