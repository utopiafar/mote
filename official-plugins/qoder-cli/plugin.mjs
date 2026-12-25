import {execFile} from 'node:child_process';
import {existsSync, realpathSync} from 'node:fs';
import {lstat, rm, rmdir, unlink, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import {promisify} from 'node:util';

const execFileAsync = promisify(execFile);

export const sdkVersion = '0.1.0';

const FRIENDLY_TIER_NAMES = Object.freeze({
  efficient: '经济 · Efficient',
  auto: '自动 · Auto',
  performance: '性能 · Performance',
  ultimate: '极致 · Ultimate',
  fast: '快速 · Fast',
  lite: '轻量 · Lite',
});

const DEFAULT_REASONING_EFFORTS = Object.freeze(['low', 'medium', 'high']);

const FALLBACK_TIERS = Object.freeze([
  {id: 'efficient', name: FRIENDLY_TIER_NAMES.efficient, reasoningEfforts: DEFAULT_REASONING_EFFORTS},
  {id: 'auto', name: FRIENDLY_TIER_NAMES.auto, reasoningEfforts: DEFAULT_REASONING_EFFORTS},
  {id: 'performance', name: FRIENDLY_TIER_NAMES.performance, reasoningEfforts: DEFAULT_REASONING_EFFORTS},
  {id: 'ultimate', name: FRIENDLY_TIER_NAMES.ultimate, reasoningEfforts: DEFAULT_REASONING_EFFORTS},
]);

const ANSI_PATTERN = /\x1B\[[0-?]*[ -/]*[@-~]/g;
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function encodeQoderProjectDir(cwd) {
  return String(cwd).replace(/[^A-Za-z0-9-]/g, '-');
}

function resolveQoderConfigRoot(configuration) {
  const dir = typeof configuration?.configDir === 'string' ? configuration.configDir.trim() : '';
  if (dir) {
    if (/[\0\r\n]/.test(dir)) throw new Error('Invalid qodercli configDir');
    return dir;
  }
  return join(homedir(), '.qoder');
}

function cleanText(raw) {
  return String(raw ?? '').replace(ANSI_PATTERN, '').trim();
}

function resolveExecutable(configuration) {
  const configured = typeof configuration?.executable === 'string' ? configuration.executable.trim() : '';
  if (configured) {
    if (/[\0\r\n]/.test(configured)) throw new Error('Invalid qodercli executable path');
    return configured;
  }
  const candidates = [
    join(homedir(), '.local', 'bin', 'qodercli'),
    join(homedir(), '.qoder', 'bin', 'qodercli'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return 'qodercli';
}

function configDirArgs(configuration) {
  const dir = typeof configuration?.configDir === 'string' ? configuration.configDir.trim() : '';
  if (!dir) return [];
  if (/[\0\r\n]/.test(dir)) throw new Error('Invalid qodercli configDir');
  return ['--config-dir', dir];
}

function qoderAuthEnv() {
  const env = {};
  for (const key of ['QODER_PERSONAL_ACCESS_TOKEN', 'QODER_PERSONAL_ACCESS_TOKEN_FILE', 'QODER_USER_INFO']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

// Discovery runs directly, outside the Agent's isolated invocation host.
function discoveryEnvironment() {
  const env = {...qoderAuthEnv(), CI: '1'};
  for (const key of [
    'PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot',
    'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'COLORTERM', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS',
    'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy',
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function friendlyModelName(id, rawName) {
  const key = id.toLowerCase();
  if (Object.hasOwn(FRIENDLY_TIER_NAMES, key)) {
    return FRIENDLY_TIER_NAMES[key];
  }
  if (rawName && rawName !== id) return rawName;
  return id;
}

function canonicalModelId(rawId) {
  const id = rawId.trim();
  const key = id.toLowerCase();
  if (Object.hasOwn(FRIENDLY_TIER_NAMES, key)) return key;
  return id;
}

function normalizeModelEntry(entry) {
  if (typeof entry === 'string') {
    const raw = entry.trim();
    if (!MODEL_ID_PATTERN.test(raw)) return undefined;
    const id = canonicalModelId(raw);
    return {id, name: friendlyModelName(id), reasoningEfforts: DEFAULT_REASONING_EFFORTS};
  }
  if (!entry || typeof entry !== 'object') return undefined;
  const rawId = entry.id ?? entry.model ?? entry.name ?? entry.modelId;
  if (typeof rawId !== 'string') return undefined;
  const trimmed = rawId.trim();
  if (!MODEL_ID_PATTERN.test(trimmed)) return undefined;
  const id = canonicalModelId(trimmed);
  const display = typeof entry.displayName === 'string'
    ? entry.displayName.trim()
    : typeof entry.label === 'string'
      ? entry.label.trim()
      : typeof entry.description === 'string' && entry.description.trim().length <= 64
        ? `${friendlyModelName(id)} · ${entry.description.trim()}`
        : undefined;
  const efforts = Array.isArray(entry.reasoningEfforts)
    ? entry.reasoningEfforts.filter(v => typeof v === 'string' && /^[a-z]{2,32}$/.test(v))
    : DEFAULT_REASONING_EFFORTS;
  return {
    id,
    name: friendlyModelName(id, display),
    ...(efforts.length ? {reasoningEfforts: efforts} : {}),
    ...(typeof entry.defaultReasoningEffort === 'string' ? {defaultReasoningEffort: entry.defaultReasoningEffort} : {}),
  };
}

/** Parse both structured JSON and table/bullet text emitted by `qodercli --list-models`. */
export function parseQoderModelsOutput(stdout) {
  const text = cleanText(stdout);
  if (!text) return [];
  const items = [];
  const seen = new Set();
  const push = (candidate) => {
    const normalized = normalizeModelEntry(candidate);
    if (!normalized || seen.has(normalized.id)) return;
    seen.add(normalized.id);
    items.push(normalized);
  };

  try {
    const parsed = JSON.parse(text);
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.models)
        ? parsed.models
        : Array.isArray(parsed?.data)
          ? parsed.data
          : Array.isArray(parsed?.items)
            ? parsed.items
            : null;
    if (list) {
      for (const entry of list) push(entry);
      if (items.length) return items;
    }
  } catch {
    // Fall through to text parser.
  }

  const ignoredTokens = new Set([
    'model', 'models', 'name', 'id', 'tier', 'default', 'available', 'custom',
    'description', 'provider', 'status', 'current', 'recommended', 'none', 'not',
  ]);
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^[-=─━┌┐└┘├┤┬┴┼|+]+$/.test(line)) continue;
    if (/^(?:not logged in|available models|default models|new models|custom models|tier|model\s+description|usage:|error:)/i.test(line)) continue;
    if (/:$/.test(line)) continue;
    // Strip leading bullets, checkboxes or active markers (*, -, •, >, ✓, [x])
    const stripped = line.replace(/^(?:[*•·\-–—>✓✔✔︎▶→]|\[[ xX*]\])\s*/, '').trim();
    if (!stripped) continue;
    // Split table columns (|, 2+ spaces, tab, or " - " / " — " / " : ")
    const parts = stripped.includes('|')
      ? stripped.split('|').map(part => part.trim()).filter(Boolean)
      : stripped.split(/\t+|\s{2,}|\s+[-–—:]\s+/).map(part => part.trim()).filter(Boolean);
    const first = (parts[0] ?? '').replace(/[`'"]/g, '').replace(/\s*\([^)]*\)$/, '').trim();
    if (!first || ignoredTokens.has(first.toLowerCase())) continue;
    // If first token itself has spaces (e.g. "efficient (经济)"), extract the leading identifier.
    const token = first.split(/\s+/)[0] ?? '';
    if (!MODEL_ID_PATTERN.test(token) || ignoredTokens.has(token.toLowerCase())) continue;
    const labelTail = parts.slice(1).join(' · ').trim();
    const label = labelTail && labelTail.length <= 80
      ? `${friendlyModelName(token)} · ${labelTail}`
      : friendlyModelName(token);
    push({id: token, name: label});
  }
  return items;
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(block => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('');
}

function normalizeUsage(raw, numTurns) {
  if (!raw || typeof raw !== 'object') return undefined;
  const inputTokens = Number(raw.input_tokens ?? raw.inputTokens ?? raw.prompt_tokens ?? raw.promptTokens);
  const outputTokens = Number(raw.output_tokens ?? raw.outputTokens ?? raw.completion_tokens ?? raw.completionTokens);
  const totalTokens = Number(raw.total_tokens ?? raw.totalTokens);
  const cacheRead = Number(raw.cache_read_input_tokens ?? raw.cacheReadInputTokens ?? raw.cached_tokens);
  const cacheWrite = Number(raw.cache_creation_input_tokens ?? raw.cacheCreationInputTokens);
  const turns = Number(numTurns);
  const requests = Number.isFinite(turns) && turns >= 1 ? Math.trunc(turns) : 1;
  const usage = {};
  if (Number.isFinite(inputTokens) && inputTokens >= 0) usage.inputTokens = Math.trunc(inputTokens);
  if (Number.isFinite(outputTokens) && outputTokens >= 0) usage.outputTokens = Math.trunc(outputTokens);
  if (Number.isFinite(totalTokens) && totalTokens >= 0) usage.totalTokens = Math.trunc(totalTokens);
  else if (usage.inputTokens !== undefined && usage.outputTokens !== undefined) usage.totalTokens = usage.inputTokens + usage.outputTokens;
  if (Number.isFinite(cacheRead) && cacheRead >= 0) usage.cacheReadTokens = Math.trunc(cacheRead);
  if (Number.isFinite(cacheWrite) && cacheWrite >= 0) usage.cacheWriteTokens = Math.trunc(cacheWrite);
  if (usage.inputTokens !== undefined && usage.outputTokens !== undefined) {
    const zeroedTierUsage =
      usage.inputTokens === 0 &&
      usage.outputTokens === 0 &&
      (usage.totalTokens ?? 0) === 0 &&
      (usage.cacheReadTokens ?? 0) === 0 &&
      (usage.cacheWriteTokens ?? 0) === 0;
    usage.requests = requests;
    usage.reportedRequests = zeroedTierUsage ? 0 : requests;
    if (zeroedTierUsage) usage.complete = false;
  }
  return Object.keys(usage).length ? usage : undefined;
}

function detectFinishReason(stopReason) {
  if (typeof stopReason !== 'string' || !stopReason.trim()) return undefined;
  const normalized = stopReason.trim().toLowerCase();
  if (normalized === 'max_tokens' || normalized === 'length' || normalized === 'max_output_tokens') return 'output_limit';
  return 'stop';
}

function classifyError(typeOrMessage) {
  const lower = String(typeOrMessage ?? '').toLowerCase();
  if (/context.*(?:length|window|limit)|too many tokens|maximum context|input.*too.*large|prompt is too long/.test(lower)) return 'context_limit';
  if (/not logged in|authentication|unauthori[sz]ed|invalid.*token|login|401/.test(lower)) return 'auth_required';
  if (/quota|credit|insufficient.*balance|limit exceeded|allowance/.test(lower)) return 'quota_exhausted';
  if (/rate.?limit|too many requests|429|throttl/.test(lower)) return 'rate_limited';
  if (/model.*not.*found|unknown model|unsupported model/.test(lower)) return 'model_unavailable';
  return 'provider_failed';
}

function parseStreamObject(obj) {
  if (!obj || typeof obj !== 'object') return [];
  const events = [];
  if (typeof obj.session_id === 'string' && obj.session_id) {
    events.push({type: 'session', sessionId: obj.session_id});
  } else if (typeof obj.sessionId === 'string' && obj.sessionId) {
    events.push({type: 'session', sessionId: obj.sessionId});
  }

  if ((obj.message?.stop_reason ?? obj.stop_reason) === 'model_context_window_exceeded') {
    return [...events, {type: 'error', code: 'context_limit'}];
  }
  if (obj.type === 'error' || obj.is_error === true || obj.error) {
    const err = obj.error && typeof obj.error === 'object' ? obj.error : undefined;
    const rawMsg = err?.message ?? (typeof obj.error === 'string' ? obj.error : undefined) ?? obj.message ?? obj.result ?? err?.type ?? 'provider_failed';
    const rawType = err?.type ?? err?.code ?? obj.code ?? rawMsg;
    const retryAfter = Number(err?.retry_after_ms ?? obj.retry_after_ms ?? (err?.retry_after ? Number(err.retry_after) * 1000 : NaN));
    events.push({
      type: 'error',
      code: classifyError(`${rawType} ${rawMsg}`),
      ...(Number.isFinite(retryAfter) && retryAfter >= 0 ? {retryAfterMs: Math.trunc(retryAfter)} : {}),
      ...(typeof rawMsg === 'string' ? {message: rawMsg.slice(0, 500)} : {}),
    });
    return events;
  }

  if (obj.type === 'assistant' && obj.message && typeof obj.message === 'object') {
    const text = extractTextFromContent(obj.message.content);
    if (text) events.push({type: 'text', text, mode: 'replace'});
    const finish = detectFinishReason(obj.message.stop_reason ?? obj.stop_reason);
    if (finish) events.push({type: 'finish', reason: finish});
    const usage = normalizeUsage(obj.message.usage ?? obj.usage);
    if (usage) events.push({type: 'usage', usage});
    return events;
  }

  if (obj.type === 'result') {
    const text = typeof obj.result === 'string'
      ? obj.result
      : typeof obj.text === 'string'
        ? obj.text
        : extractTextFromContent(obj.message?.content ?? obj.content);
    if (text) events.push({type: 'text', text, mode: 'replace'});
    const finish = detectFinishReason(obj.stop_reason ?? obj.finish_reason ?? obj.message?.stop_reason);
    if (finish) events.push({type: 'finish', reason: finish});
    const usage = normalizeUsage(obj.usage ?? obj.message?.usage, obj.num_turns);
    if (usage) events.push({type: 'usage', usage});
    return events;
  }

  if (obj.type === 'stream_event' && obj.event && typeof obj.event === 'object') {
    const delta = obj.event.delta;
    if (delta && typeof delta === 'object' && delta.type === 'text_delta' && typeof delta.text === 'string') {
      events.push({type: 'text', text: delta.text, mode: 'append'});
    }
    const finish = detectFinishReason(delta?.stop_reason ?? obj.event.stop_reason);
    if (finish) events.push({type: 'finish', reason: finish});
    const usage = normalizeUsage(obj.event.usage ?? obj.event.message?.usage);
    if (usage) events.push({type: 'usage', usage});
    return events;
  }

  if (obj.type === 'system' && obj.subtype === 'init') {
    events.push({type: 'progress', phase: 'started'});
    return events;
  }

  const fallbackUsage = normalizeUsage(obj.usage);
  if (fallbackUsage) events.push({type: 'usage', usage: fallbackUsage});
  return events;
}

export const cliRuntimeDriver = Object.freeze({
  apiVersion: 1,
  id: 'mote.official.qoder-cli',
  name: '本机 Qoder CLI',
  description: '使用本机已登录的 qodercli 执行 Mote 任务与资料导入，不转发账号凭据。',
  docsUrl: 'https://docs.qoder.com/cli/quick-start',
  defaultModel: 'efficient',
  capabilities: Object.freeze({
    tools: true,
    images: true,
    importWorkspace: true,
    resumeRepair: true,
    // The host applies the per-instance contextWindow override before planning and invocation.
    contextWindow: 200_000,
    reasoningEfforts: Object.freeze(['auto', 'off', 'low', 'medium', 'high']),
  }),

  async probe(configuration, signal) {
    const command = resolveExecutable(configuration);
    const args = [...configDirArgs(configuration), 'status', '-o', 'json'];
    try {
      const {stdout, stderr} = await execFileAsync(command, args, {
        env: discoveryEnvironment(),
        signal,
        maxBuffer: 512 * 1024,
      });
      const text = cleanText(stdout);
      try {
        const parsed = JSON.parse(text);
        const loggedIn = Boolean(parsed?.logged_in ?? parsed?.loggedIn);
        const version = typeof parsed?.version === 'string' ? parsed.version : undefined;
        return loggedIn
          ? {ok: true, loggedIn: true, ...(version ? {version} : {})}
          : {ok: false, loggedIn: false, ...(version ? {version} : {}), reason: 'qodercli_not_logged_in'};
      } catch {
        const combined = `${text}\n${cleanText(stderr)}`;
        const notLoggedIn = /not logged in/i.test(combined);
        const versionMatch = /version:\s*([0-9A-Za-z._+-]+)/i.exec(combined);
        return notLoggedIn
          ? {ok: false, loggedIn: false, ...(versionMatch ? {version: versionMatch[1]} : {}), reason: 'qodercli_not_logged_in'}
          : {ok: true, loggedIn: true, ...(versionMatch ? {version: versionMatch[1]} : {})};
      }
    } catch (error) {
      if (error && typeof error === 'object' && error.code === 'ENOENT') {
        return {ok: false, loggedIn: false, reason: 'qodercli_not_found'};
      }
      const stderrText = error && typeof error === 'object' ? cleanText(error.stderr ?? error.stdout) : '';
      if (/not logged in/i.test(stderrText)) {
        return {ok: false, loggedIn: false, reason: 'qodercli_not_logged_in'};
      }
      return {ok: false, reason: 'qodercli_probe_failed'};
    }
  },

  async listModels(configuration, signal) {
    const command = resolveExecutable(configuration);
    const args = [...configDirArgs(configuration), '--list-models'];
    const {stdout, stderr} = await execFileAsync(command, args, {
      env: discoveryEnvironment(),
      signal,
      maxBuffer: 1024 * 1024,
    });
    const combined = `${cleanText(stdout)}\n${cleanText(stderr)}`;
    if (/not logged in/i.test(combined)) {
      throw new Error('qodercli_not_logged_in');
    }
    const parsed = parseQoderModelsOutput(stdout);
    if (!parsed.length) return [...FALLBACK_TIERS];
    // Keep discovered models in server order, ensuring friendly names on built-in tiers.
    return parsed;
  },

  async buildInvocation(request) {
    const command = resolveExecutable(request.configuration);
    const args = [
      ...configDirArgs(request.configuration),
      '-p',
      '-o', 'stream-json',
      '--setting-sources', '',
      '--settings', JSON.stringify({autoMemoryEnabled: false}),
      '--permission-mode', 'bypass_permissions',
      '--dangerously-skip-permissions',
      '-w', request.cwd,
      '-m', request.model,
    ];

    if (request.resumeSessionId !== undefined) {
      if (typeof request.resumeSessionId !== 'string' || !SESSION_ID_PATTERN.test(request.resumeSessionId)) {
        throw new Error('Invalid qodercli resumeSessionId');
      }
      args.push('--resume', request.resumeSessionId);
    } else if (request.sessionId !== undefined) {
      if (typeof request.sessionId !== 'string' || !SESSION_ID_PATTERN.test(request.sessionId)) {
        throw new Error('Invalid qodercli sessionId');
      }
      args.push('--session-id', request.sessionId);
    }

    if (request.reasoningEffort === 'off') {
      args.push('--thinking', 'disabled');
    } else if (request.reasoningEffort && request.reasoningEffort !== 'auto') {
      args.push('--reasoning-effort', request.reasoningEffort);
    }

    if (typeof request.maxTokens === 'number' && Number.isSafeInteger(request.maxTokens) && request.maxTokens > 0) {
      args.push('--max-output-tokens', String(request.maxTokens));
    }

    let systemPrompt = request.systemPrompt;
    if (request.outputSchema) {
      systemPrompt += `\n\nReturn ONLY one valid JSON object matching this exact JSON Schema (with no surrounding Markdown fences or extra prose):\n${JSON.stringify(request.outputSchema)}`;
    }
    if (systemPrompt.trim()) {
      args.push('--system-prompt', systemPrompt);
    }

    if (request.mode === 'query') {
      // Strictly disable all built-in shell/file/web tools; allow ONLY Mote's ephemeral read-only MCP bridge when tools exist.
      args.push('--tools', '');
      if (request.mcp) {
        args.push(
          '--mcp-config', request.mcp.configPath,
          '--strict-mcp-config',
          '--allowed-mcp-server-names', request.mcp.serverName,
        );
      } else {
        const emptyMcpPath = join(request.tempRoot, 'empty-mcp.json');
        await writeFile(emptyMcpPath, JSON.stringify({mcpServers: {}}), {mode: 0o600});
        args.push('--mcp-config', emptyMcpPath, '--strict-mcp-config');
      }
    } else {
      // Import runs in Mote's private writable workspace without personal MCP servers.
      const emptyMcpPath = join(request.tempRoot, 'empty-mcp.json');
      await writeFile(emptyMcpPath, JSON.stringify({mcpServers: {}}), {mode: 0o600});
      args.push('--mcp-config', emptyMcpPath, '--strict-mcp-config');
    }

    // Pass prompt via stdin to avoid OS argv length limits on large context/memory batches.
    return {
      command,
      args,
      cwd: request.cwd,
      env: qoderAuthEnv(),
      stdin: request.prompt,
    };
  },

  parseStdoutLine(line) {
    const trimmed = cleanText(line);
    if (!trimmed || !trimmed.startsWith('{')) return undefined;
    try {
      return parseStreamObject(JSON.parse(trimmed));
    } catch {
      return undefined;
    }
  },

  parseFinalOutput(stdout, stderr, exitCode) {
    const cleanOut = cleanText(stdout);
    const cleanErr = cleanText(stderr);
    if (cleanOut) {
      try {
        const parsed = JSON.parse(cleanOut);
        const events = parseStreamObject(parsed);
        const err = events.find(event => event.type === 'error');
        const text = events.filter(event => event.type === 'text').map(event => event.text).join('');
        const usage = events.find(event => event.type === 'usage')?.usage;
        const finishReason = [...events].reverse().find(event => event.type === 'finish')?.reason;
        if (err || text || usage || finishReason) {
          return {
            ...(text ? {text} : {}),
            ...(usage ? {usage} : {}),
            ...(finishReason ? {finishReason} : {}),
            ...(err ? {error: err} : {}),
          };
        }
      } catch {
        // Multi-line JSONL already handled by parseStdoutLine, or plain text fallback.
      }
    }
    if (exitCode !== 0) {
      const combined = `${cleanErr}\n${cleanOut}`.trim();
      if (combined) {
        return {error: {type: 'error', code: classifyError(combined), message: combined.slice(0, 500)}};
      }
    }
    return undefined;
  },

  async cleanupSession({sessionId, cwd, configuration}) {
    if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) return;
    if (typeof cwd !== 'string' || !cwd.trim()) return;
    const qoderRoot = resolveQoderConfigRoot(configuration);
    const safeLstat = async (targetPath) => {
      try { return await lstat(targetPath); } catch { return undefined; }
    };
    const isRealDir = async (targetPath) => {
      const st = await safeLstat(targetPath);
      return Boolean(st && st.isDirectory() && !st.isSymbolicLink());
    };
    const isRealFile = async (targetPath) => {
      const st = await safeLstat(targetPath);
      return Boolean(st && st.isFile() && !st.isSymbolicLink());
    };

    // Never follow symlinks when deleting session-env artifacts.
    const sessionEnvRoot = join(qoderRoot, 'session-env');
    if (await isRealDir(sessionEnvRoot)) {
      const envTarget = join(sessionEnvRoot, sessionId);
      if (dirname(envTarget) === sessionEnvRoot && basename(envTarget) === sessionId) {
        const st = await safeLstat(envTarget);
        if (st && !st.isSymbolicLink()) {
          if (st.isDirectory()) await rm(envTarget, {recursive: true, force: true}).catch(() => {});
          else if (st.isFile()) await unlink(envTarget).catch(() => {});
        }
      }
    }

    // Strictly confine project session cleanup to this run's own cwd-encoded
    // project directory. Never scan or touch foreign personal Qoder projects,
    // and never follow symlinked ancestor or target paths.
    const projectsRoot = join(qoderRoot, 'projects');
    if (!(await isRealDir(projectsRoot))) return;

    const encodedCandidates = new Set();
    try { encodedCandidates.add(encodeQoderProjectDir(realpathSync(cwd))); } catch { /* cwd may already be removed */ }
    encodedCandidates.add(encodeQoderProjectDir(cwd));

    for (const encoded of encodedCandidates) {
      if (!encoded || encoded === '.' || encoded === '..' || /[/\\]/.test(encoded)) continue;
      const projectDir = join(projectsRoot, encoded);
      if (dirname(projectDir) !== projectsRoot || basename(projectDir) !== encoded) continue;
      if (!(await isRealDir(projectDir))) continue;

      const jsonlPath = join(projectDir, `${sessionId}.jsonl`);
      const dirPath = join(projectDir, sessionId);
      if (dirname(jsonlPath) !== projectDir || dirname(dirPath) !== projectDir) continue;

      let touched = false;
      if (await isRealFile(jsonlPath)) {
        await unlink(jsonlPath).catch(() => {});
        touched = true;
      }
      if (await isRealDir(dirPath)) {
        await rm(dirPath, {recursive: true, force: true}).catch(() => {});
        touched = true;
      }
      if (touched) {
        // Remove the project folder only when it has no remaining sessions.
        await rmdir(projectDir).catch(() => {});
        return;
      }
    }
  },
});

export const name = 'mote.official.qoder-cli';
export const inject = ['moteAgent'];
export function apply(ctx) {
  ctx.moteAgent.registerCliDriver(cliRuntimeDriver);
}

export default {name, inject, apply};
