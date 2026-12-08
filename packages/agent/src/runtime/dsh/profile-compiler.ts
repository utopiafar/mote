import {IMAGE_MAX_BYTES,IMAGE_MAX_PIXELS} from '@mote/shared';
import {DEFAULT_MODEL_MAX_TOKENS} from '@mote/shared/models';
import {SYSTEM_PROMPT} from '../../instructions.js';
import {modelRuntimeEntries, harnessPrivacyEntries, validateModelOptions} from '../../models/provider-registry.js';
import type {AgentOptions} from '../../types.js';

export const DSH_RUNTIME_ID = 'mote.runtime.dsh';
/** Native subagent and child-workflow producers are disabled even when a profile
 * or the SDK default would otherwise load them. Delegation uses Host controls. */
export const DSH_NATIVE_DELEGATION_PLUGINS = Object.freeze([
  'subagent',
  'subagent-spawn-in-process',
  'subagent-fork-in-process',
  'tool-subagent',
  'tool-subagent-fork',
  'tool-subagent-control',
  'tool-subagent-list-agents',
  'workflow-ptc',
  'tool-workflow',
  'tool-ralph',
] as const);
export class DshProfileError extends Error {
  constructor(readonly code: 'dsh_profile_invalid') {
    super(code); this.name = 'DshProfileError';
  }
}

/** Static ESM entrypoints only. No source rewriting, executable YAML or query paths. */
export function createRuntimePatch(
  pluginPath: string, model: string, baseUrl?: string,
  reasoningEffort?: AgentOptions['reasoningEffort'], maxTokens = DEFAULT_MODEL_MAX_TOKENS,
  connection: Pick<AgentOptions, 'protocol' | 'provider' | 'requestTimeoutMs' | 'contextWindow'> = {}, systemPrompt = SYSTEM_PROMPT,
): string {
  validateModelOptions({...connection, model, baseUrl, reasoningEffort, maxTokens});
  return JSON.stringify([
    ...['persistent-bash', 'persistent-pwsh', 'terminal-bash', 'terminal-pwsh', 'pty', 'subprocess', 'mcp-resources', ...DSH_NATIVE_DELEGATION_PLUGINS].map(id => ({id, disabled: true})),
    ...harnessPrivacyEntries(),
    {id: 'system-prompt', config: {includeHarnessIdentity: false, includeRuntimeContext: false, personaPrefix: systemPrompt}},
    ...modelRuntimeEntries({...connection, model, baseUrl, reasoningEffort, maxTokens}),
    {id: 'sdk-jsonrpc-server', inject: ['sdkAppStartup', 'loader', 'moteReady']},
    {insert: [
      // Mote admits an original by encoded bytes and decoded pixels below. The
      // attachment default of 8192 px per side would reject long screenshots
      // before read_image could deliver them, so bind both limits to the same
      // product contract; request-time normalization still scales the image to
      // the provider budget.
      {id: 'mote-attachments', name: import.meta.resolve('@deepseek-ai/dsh-attachment-local'), config: {maxImageBytes: IMAGE_MAX_BYTES, maxImagePixels: IMAGE_MAX_PIXELS, maxImageDimension: IMAGE_MAX_PIXELS, maxMessageImageBytes: 33554432}},
      {id: 'mote-skills', name: import.meta.resolve('@deepseek-ai/dsh-skill')},
      {id: 'mote-context', name: pluginPath},
    ]},
  ], null, 2);
}
