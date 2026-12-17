import { describe, expect, it } from 'vitest';
import { codingDialogueText, codingHostEnvelope } from '../src/coding-envelopes.js';

describe('coding-envelopes', () => {
  it('strips explicit leading host wrappers for codex user messages without touching other prose or providers', () => {
    const wrappers = '# AGENTS.md instructions for /generated\n<INSTRUCTIONS>Host rules</INSTRUCTIONS>\n<environment_context>Generated environment</environment_context>\n<in-app-browser-context tab="generated">Host browser</in-app-browser-context>\n';
    expect(codingDialogueText({ role: 'user', provider: 'codex' }, wrappers + 'Explain the log and tool call.')).toBe('Explain the log and tool call.');
    expect(codingDialogueText({ role: 'user', provider: 'codex' }, 'Quoted example: <environment_context>literal</environment_context>')).toBe('Quoted example: <environment_context>literal</environment_context>');
    expect(codingDialogueText({ role: 'user', provider: 'codex' }, '<environment_context>Incomplete literal')).toBe('<environment_context>Incomplete literal');
    expect(codingDialogueText({ role: 'user', provider: 'claude' }, wrappers)).toBe(wrappers);
    expect(codingHostEnvelope('codex', '<environment_context>ctx</environment_context>')).toBe(true);
    expect(codingHostEnvelope('claude', '<environment_context>ctx</environment_context>')).toBe(false);
  });
});
