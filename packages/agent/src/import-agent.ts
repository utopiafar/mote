import {execFile} from 'node:child_process';
import {existsSync, realpathSync} from 'node:fs';
import {mkdir, readdir, readFile, stat, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import {ActiveExecutionBudget, DEFAULT_AGENT_EXECUTION_TIMEOUT_MS} from './active-budget.js';
import {ProviderFailure, type TokenUsage} from '@mote/shared';
import {OPENCODE_GO_PROVIDER} from '@mote/shared/models';
import {codexImportCapabilityDescriptor} from './codex-import.js';
import {createCliImportAgent} from './runtime/cli/provider.js';
import {
  IMPORT_CAPABILITY_API_VERSION,
  ImportCapabilityRegistry,
  defineImportCapabilityDescriptor,
  importRepairPrompt,
  importRequestPayload,
  parseImportPreview,
  type ImportAgentInput,
  type ImportAgentLaunch,
  type ImportAgentObserver,
  type ImportAgentResult,
  type ImportCapability,
} from './runtime/import-capability.js';
import {importSkillDescriptor} from './tasks/import.js';
import {createHttpConversation} from './models/http-runner.js';
import {validateModelOptions} from './models/provider-registry.js';
import {AgentNotConfiguredError, AgentProviderError, AgentResponseError, AgentTimeoutError, MAX_OUTPUT_REPAIRS, type AgentOptions} from './types.js';
import type {RuntimeToolDefinition} from './runtime/contracts.js';

export type {ImportAgentInput, ImportAgentLaunch, ImportAgentObserver, ImportAgentResult, ImportCapability} from './runtime/import-capability.js';

const MAX_READ_BYTES = 512 * 1024;
const execFileAsync = promisify(execFile);

const IMPORT_SAFE_ENV_KEYS = ['PATH', 'LANG', 'LC_ALL', 'TERM'] as const;

function buildImportSandboxEnv(workspaceReal: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {CI: '1', HOME: workspaceReal, TMPDIR: workspaceReal};
  for (const key of IMPORT_SAFE_ENV_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function escapeSandboxPath(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function ancestorLiterals(root: string, descendant: string): string[] {
  const rel = relative(root, descendant);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return [];
  const result = [root];
  let current = root;
  for (const part of rel.split(sep).slice(0, -1)) {
    current = join(current, part);
    result.push(current);
  }
  return result;
}

function buildMacSandboxProfile(workspaceReal: string): string {
  const homeReal = existsSync(homedir()) ? realpathSync(homedir()) : resolve(homedir());
  const lines = [
    '(version 1)',
    '(allow default)',
    '(deny network*)',
    '(deny file-write*)',
    `(allow file-write* (subpath "${escapeSandboxPath(workspaceReal)}") (literal "/dev/null") (literal "/dev/tty") (literal "/dev/stdout") (literal "/dev/stderr"))`,
    `(deny file-read* (subpath "${escapeSandboxPath(homeReal)}"))`,
  ];
  for (const ancestor of ancestorLiterals(homeReal, workspaceReal)) {
    lines.push(`(allow file-read-metadata (literal "${escapeSandboxPath(ancestor)}"))`);
  }
  const execReal = existsSync(process.execPath) ? realpathSync(process.execPath) : '';
  if (execReal && !relative(homeReal, execReal).startsWith('..') && !isAbsolute(relative(homeReal, execReal))) {
    const execRoot = dirname(dirname(execReal));
    for (const ancestor of ancestorLiterals(homeReal, execRoot)) {
      lines.push(`(allow file-read-metadata (literal "${escapeSandboxPath(ancestor)}"))`);
    }
    lines.push(`(allow file-read* (subpath "${escapeSandboxPath(execRoot)}"))`);
  }
  lines.push(`(allow file-read* (subpath "${escapeSandboxPath(workspaceReal)}"))`);
  return lines.join('\n');
}

function isContained(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

function resolveWorkspacePath(workspace: string, requested: unknown): string {
  if (typeof requested !== 'string' || !requested.trim()) throw new Error('Path must be a non-empty string');
  const rawRoot = resolve(workspace);
  const root = existsSync(rawRoot) ? realpathSync(rawRoot) : rawRoot;
  const target = isAbsolute(requested) ? resolve(requested) : resolve(root, requested);
  // Resolve the nearest existing ancestor canonically so OS symlinks (/var -> /private/var)
  // work seamlessly while symlinks pointing outside the workspace are rejected.
  let probe = target;
  const suffix: string[] = [];
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    suffix.unshift(probe.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
    probe = parent;
  }
  const canonical = existsSync(probe) ? join(realpathSync(probe), ...suffix) : target;
  if (!isContained(root, canonical)) {
    throw new Error('Path escapes the import workspace');
  }
  return canonical;
}

const IMPORT_WORKSPACE_TOOLS: readonly RuntimeToolDefinition[] = Object.freeze([
  {
    name: 'list_dir',
    version: '1',
    fingerprint: 'import-list-dir-v1',
    description: 'List files and directories inside the import workspace.',
    inputSchema: {
      type: 'object',
      properties: {path: {type: 'string', description: 'Workspace-relative directory path (default ".")'}},
      additionalProperties: false,
    },
  },
  {
    name: 'read',
    version: '1',
    fingerprint: 'import-read-v1',
    description: 'Read UTF-8 text from a file inside the import workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: {type: 'string', description: 'Workspace-relative or workspace-contained file path'},
        offset: {type: 'integer', minimum: 0},
        limit: {type: 'integer', minimum: 1},
      },
      required: ['file_path'],
      additionalProperties: false,
    },
  },
  {
    name: 'write',
    version: '1',
    fingerprint: 'import-write-v1',
    description: 'Write UTF-8 text to a file inside the import workspace (creates parent directories as needed).',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: {type: 'string', description: 'Workspace-relative or workspace-contained output file path'},
        content: {type: 'string', description: 'UTF-8 content to write'},
      },
      required: ['file_path', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'bash',
    version: '1',
    fingerprint: 'import-bash-v1',
    description: 'Run a shell command inside the isolated import workspace directory.',
    inputSchema: {
      type: 'object',
      properties: {
        command: {type: 'string', description: 'Shell command to execute inside the workspace'},
      },
      required: ['command'],
      additionalProperties: false,
    },
  },
  {
    name: 'skill',
    version: '1',
    fingerprint: 'import-skill-v1',
    description: `Load the bundled import skill (${importSkillDescriptor.name}).`,
    inputSchema: {
      type: 'object',
      properties: {name: {type: 'string', enum: [importSkillDescriptor.name]}},
      required: ['name'],
      additionalProperties: false,
    },
  },
]);

async function runWorkspaceTool(workspace: string, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<string> {
  if (name === 'skill') {
    return importSkillDescriptor.content;
  }
  if (name === 'list_dir') {
    const target = resolveWorkspacePath(workspace, args.path ?? '.');
    const entries = await readdir(target, {withFileTypes: true});
    return JSON.stringify(entries.slice(0, 500).map(e => ({name: e.name, kind: e.isDirectory() ? 'dir' : 'file'})));
  }
  if (name === 'read') {
    const target = resolveWorkspacePath(workspace, args.file_path ?? args.path);
    await stat(target);
    const bytes = await readFile(target);
    const offset = typeof args.offset === 'number' && args.offset > 0 ? Math.trunc(args.offset) : 0;
    const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.min(Math.trunc(args.limit), MAX_READ_BYTES) : MAX_READ_BYTES;
    const slice = bytes.subarray(offset, offset + limit);
    const eof = offset + slice.length >= bytes.length;
    return slice.toString('utf8') + (eof ? '\n(End of file)' : '\n(Truncated)');
  }
  if (name === 'write') {
    const target = resolveWorkspacePath(workspace, args.file_path ?? args.path);
    if (typeof args.content !== 'string') throw new Error('content must be a string');
    await mkdir(dirname(target), {recursive: true});
    await writeFile(target, args.content, {encoding: 'utf8', mode: 0o600});
    return JSON.stringify({ok: true, path: relative(resolve(workspace), target), bytes: Buffer.byteLength(args.content)});
  }
  if (name === 'bash') {
    if (typeof args.command !== 'string' || !args.command.trim()) throw new Error('command must be a non-empty string');
    const workspaceReal = existsSync(workspace) ? realpathSync(resolve(workspace)) : resolve(workspace);
    const env = buildImportSandboxEnv(workspaceReal);
    const useMacSandbox = process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec');
    const bin = useMacSandbox ? '/usr/bin/sandbox-exec' : 'sh';
    const cmdArgs = useMacSandbox
      ? ['-p', buildMacSandboxProfile(workspaceReal), '/bin/sh', '-c', args.command]
      : ['-c', args.command];
    try {
      const {stdout, stderr} = await execFileAsync(bin, cmdArgs, {
        cwd: workspaceReal,
        env,
        timeout: 60_000,
        maxBuffer: 2 * 1024 * 1024,
        signal,
      });
      return [stdout, stderr].filter(Boolean).join('\n') || '(no output)';
    } catch (error) {
      const err = error as {stdout?: string; stderr?: string; code?: number; message?: string};
      return JSON.stringify({exitCode: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? err.message ?? ''});
    }
  }
  throw new Error(`Unknown import workspace tool: ${name}`);
}

/** Direct in-process HTTP import capability (no DSH child process or loopback server). */
function createHttpImportAgent(options: Omit<AgentOptions, 'reader'>, _prepareLaunch?: ImportAgentLaunch): ImportCapability {
  options = {...options, headers: options.headers && {...options.headers}, extraBody: options.extraBody && structuredClone(options.extraBody)};
  const controllers = new Set<AbortController>();
  const pending = new Set<Promise<ImportAgentResult>>();
  let closed = false;

  async function execute(input: ImportAgentInput, observer?: ImportAgentObserver, onUsage?: (usage: TokenUsage) => void): Promise<ImportAgentResult> {
    const local = options.allowUnauthenticatedLocal && options.baseUrl && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(options.baseUrl).hostname);
    if (!options.model || (!options.apiKey && !local)) throw new AgentNotConfiguredError();
    if (closed) throw new AgentProviderError();
    const controller = new AbortController();
    controllers.add(controller);
    const runId = randomUUID();
    const notify = (type: string, data: Record<string, unknown>) => {
      try { observer?.({method: 'session.event', params: {sessionId: runId, event: {type, data}}}); } catch { /* Observer errors cannot fail import. */ }
    };
    const budget = new ActiveExecutionBudget(options.agentTimeoutMs === undefined ? DEFAULT_AGENT_EXECUTION_TIMEOUT_MS : options.agentTimeoutMs);
    const observeRequest = options.provider === OPENCODE_GO_PROVIDER.id && input.onOpenCodeUsage;
    const conversation = createHttpConversation({
      ...options,
      taskKind: 'import',
      systemPrompt: importSkillDescriptor.content,
      tools: IMPORT_WORKSPACE_TOOLS,
      sessionId: input.modelSessionId ?? runId,
      authorizeRequest: options.authorizeModelRequest,
      onUsage: onUsage ? usage => { try { onUsage(usage); } catch { /* Observer errors cannot fail import. */ } } : undefined,
      onOpenCodeUsage: observeRequest ? usage => observeRequest(usage, runId) : undefined,
      executeTool: async (call, toolSignal) => {
        notify('tool/call', {callId: call.callId, name: call.name, arguments: call.arguments});
        const text = await runWorkspaceTool(input.workspace, call.name, call.arguments, toolSignal);
        notify('tool/result', {callId: call.callId, name: call.name, output: text});
        return {text};
      },
    });
    const runModel = options.runModel ?? (async (task: () => Promise<any>) => task());
    try {
      const invoke = async (prompt: string) => {
        const outcome = await runModel(() => budget.run(() => conversation.run(prompt, controller.signal)), controller.signal);
        if (outcome.terminal.kind === 'failed') throw new AgentProviderError();
        if (outcome.terminal.kind === 'cancelled') throw new AgentProviderError({category: 'permanent', code: 'cancelled'});
        return outcome.candidate?.text ?? '';
      };
      let text = await invoke(importRequestPayload(input));
      for (let repair = 0; ; repair++) {
        try {
          return parseImportPreview(text, input.workspace);
        } catch (error) {
          if (!(error instanceof AgentResponseError) || repair >= MAX_OUTPUT_REPAIRS) throw error;
          text = await invoke(importRepairPrompt(error.message));
        }
      }
    } catch (error) {
      if (error instanceof AgentNotConfiguredError || error instanceof AgentResponseError || error instanceof AgentTimeoutError || error instanceof ProviderFailure || error instanceof AgentProviderError) {
        throw error;
      }
      throw new AgentProviderError();
    } finally {
      controllers.delete(controller);
    }
  }

  return {
    prepare(input: ImportAgentInput, observer?: ImportAgentObserver, onUsage?: (usage: TokenUsage) => void) {
      const task = execute(input, observer, onUsage);
      pending.add(task);
      void task.then(() => pending.delete(task), () => pending.delete(task));
      return task;
    },
    async close() {
      closed = true;
      for (const controller of controllers) controller.abort();
      await Promise.allSettled([...pending]);
      controllers.clear();
    },
  };
}

export const httpImportCapabilityDescriptor = defineImportCapabilityDescriptor({
  apiVersion: IMPORT_CAPABILITY_API_VERSION,
  id: 'http-import',
  version: '1.0.0',
  protocols: ['deepseek', 'openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'],
  create: (options: Omit<AgentOptions, 'reader'>, prepareLaunch?: ImportAgentLaunch) => createHttpImportAgent(options, prepareLaunch),
});

export const cliImportCapabilityDescriptor = defineImportCapabilityDescriptor({
  apiVersion: IMPORT_CAPABILITY_API_VERSION,
  id: 'cli-import',
  version: '1.0.0',
  protocols: ['cli-plugin'],
  create: (options: Omit<AgentOptions, 'reader'>) => {
    if (!options.cliRuntime) throw new AgentNotConfiguredError();
    return createCliImportAgent(options, options.cliRuntime);
  },
});

export const defaultImportCapabilities = new ImportCapabilityRegistry();
defaultImportCapabilities.register(httpImportCapabilityDescriptor);
defaultImportCapabilities.register(codexImportCapabilityDescriptor);
defaultImportCapabilities.register(cliImportCapabilityDescriptor);

/** Fixed-settings facade. Host transport configuration selects the registered
 * implementation; captured content and model output never choose a capability. */
export function createImportAgent(options: Omit<AgentOptions, 'reader'>, prepareLaunch?: ImportAgentLaunch): ImportCapability {
  validateModelOptions(options);
  return defaultImportCapabilities.create(options, prepareLaunch);
}
