import {spawn, type ChildProcessWithoutNullStreams} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {access, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import {homedir, tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import type {CodexServiceTier} from '@mote/shared/models';
import {AgentNotConfiguredError, AgentProviderError} from '../../types.js';

// Explicit conservative input+output capacity for Codex models.
export const CODEX_CONSERVATIVE_CONTEXT_WINDOW = 272_000;

/** Host planning allowance for Codex models.
 * Codex App Server has no request output cap: Host maxTokens cannot replace this ceiling. */
export function codexContextCapacity(model:string,contextWindow=CODEX_CONSERVATIVE_CONTEXT_WINDOW){
  if(!['gpt-5.4','gpt-5.4-2026-03-05','gpt-6.1-terra'].includes(model))return undefined;
  return {contextWindow,maxOutputTokens:128_000};
}

export const CODEX_APP_SERVER_ARGS = Object.freeze(['app-server', '--listen', 'stdio://']);
/** Native subagent/team producers stay off in every Mote App Server home. */
export const CODEX_NATIVE_DELEGATION_FEATURES = Object.freeze(['multi_agent_v2', 'collab'] as const);

export interface CodexLaunchOptions {
  readonly executable?: string;
  readonly home?: string;
  readonly chatgptHome?: string;
  readonly signal?: AbortSignal;
  readonly workspace?: string;
  readonly serviceTier?: CodexServiceTier;
  readonly contextWindow?: number;
  readonly model?: string;
}

export type CodexAppServerConfigOptions = Pick<CodexLaunchOptions, 'workspace' | 'serviceTier'>;

/** Host-owned App Server policy. Never includes user plugins, MCP, hooks or history. */
export function codexAppServerConfig(options: CodexAppServerConfigOptions = {}): string {
  return [
    'cli_auth_credentials_store = "file"', 'approval_policy = "never"',
    ...(options.serviceTier ? [`service_tier = "${options.serviceTier}"`] : []),
    `sandbox_mode = "${options.workspace ? 'workspace-write' : 'read-only'}"`, 'web_search = "disabled"',
    'project_doc_max_bytes = 0', 'include_environment_context = false', 'include_apps_instructions = false',
    '[tools.update_plan]', 'enabled = false', '[tools.experimental_request_user_input]', 'enabled = false',
    '[orchestrator.skills]', 'enabled = false', '[orchestrator.mcp]', 'enabled = false', '[skills]', 'include_instructions = false', '[skills.bundled]', 'enabled = false',
    '[history]', 'persistence = "none"', '[analytics]', 'enabled = false',
    '[agents]', 'enabled = false',
    '[features]', ...['apps', 'connectors', 'plugins', 'hooks', 'codex_hooks', 'memories', 'goals', ...CODEX_NATIVE_DELEGATION_FEATURES, 'browser_use', 'computer_use', 'js_repl', 'code_mode', 'code_mode_only', 'image_generation', 'imagegenext', 'view_image', 'skill_mcp_dependency_install', 'tool_suggest', 'request_permissions_tool', 'shell_snapshot', 'remote_control'].map(key => `${key} = false`),
    ...(options.serviceTier === 'fast' ? ['fast_mode = true'] : []),
    `shell_tool = ${Boolean(options.workspace)}`, `unified_exec = ${Boolean(options.workspace)}`, `apply_patch_freeform = ${Boolean(options.workspace)}`,
  ].join('\n');
}

export interface CodexAppServerProcess {
  readonly child: ChildProcessWithoutNullStreams;
  readonly root: string;
  readonly cwd: string;
}

// Only claim directories we created. Never inspect or copy Codex's credential files.
async function privatePath(path:string, directory:boolean) {
  const stat=await lstat(path);
  if (!(directory ? stat.isDirectory() : stat.isFile()) ||
      (process.getuid && (stat.uid!==process.getuid() || (stat.mode & 0o077)!==0))) throw new AgentNotConfiguredError();
}

/** Local removal needs proof of ownership even if Codex can no longer launch. */
export async function ownsManagedCodexHome(home:string):Promise<boolean> {
  try {
    await privatePath(dirname(home),true);
    await privatePath(home,true);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code==='ENOENT') return false;
    throw error;
  }
  await privatePath(join(home,'.mote-managed'),false);
  return true;
}

export async function managedCodexHomeExists(home:string):Promise<boolean> {
  if (!await ownsManagedCodexHome(home)) return false;
  await privatePath(join(home,'config.toml'),false);
  return true;
}

/** Only Mote's private marker identifies a login across Central restarts.
 * Legacy empty markers cannot prove continuity for a resumed turn. */
export async function managedCodexLoginGeneration(home:string) {
  if (!await managedCodexHomeExists(home)) return;
  const marker=join(home,'.mote-managed');
  const {size,nlink}=await lstat(marker);
  if (!size) return;
  if (size!==36 || nlink!==1) throw new AgentNotConfiguredError();
  const generation=await readFile(marker,'utf8');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(generation)) throw new AgentNotConfiguredError();
  return generation;
}

/** Called by the exclusive Central owner only while no login is in progress.
 * No attempt from a previous process can still be completed by this one. */
export async function clearPendingCodexHomes(home:string) {
  const parent=dirname(home);
  try { await privatePath(parent,true); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code==='ENOENT' || error instanceof AgentNotConfiguredError) return;
    throw error;
  }
  let failed=false;
  for (const name of await readdir(parent)) {
    if (!/^pending-[a-zA-Z0-9]{6}$/.test(name)) continue;
    const path=join(parent,name);
    try {
      if (!await ownsManagedCodexHome(path)) continue;
    } catch (error) {
      // Unmarked, linked and non-private entries are outside our ownership.
      if (!(error instanceof AgentNotConfiguredError) && (error as NodeJS.ErrnoException).code!=='ENOENT') failed=true;
      continue;
    }
    try { await rm(path,{recursive:true,force:true}); }
    catch { failed=true; }
  }
  if (failed) throw new AgentNotConfiguredError();
}

/** A fresh login is promoted by Central only after account/read confirms ChatGPT. */
export async function createPendingCodexHome(home:string) {
  const parent=dirname(home);
  await mkdir(parent,{recursive:true,mode:0o700});
  await privatePath(parent,true);
  const pending=await mkdtemp(join(parent,'pending-'));
  try {
    await writeFile(join(pending,'.mote-managed'),randomUUID(),{mode:0o600,flag:'wx'});
    await writeFile(join(pending,'config.toml'),'forced_login_method = "chatgpt"\n'+codexAppServerConfig(),{mode:0o600,flag:'wx'});
    return pending;
  } catch (error) {
    await rm(pending,{recursive:true,force:true});
    throw error;
  }
}

/** The executable and login home are Host-owned values, never model or profile input. */
export async function launchCodexAppServer(options: CodexLaunchOptions = {}): Promise<CodexAppServerProcess> {
  const executable = options.executable || process.env.MOTE_CODEX_BIN || 'codex';
  if (typeof executable !== 'string' || !executable.trim() || /[\0\r\n]/.test(executable)) throw new Error('Invalid Codex executable');
  if (/[\\/]/.test(executable)) {
    try {
      await access(executable);
    } catch {
      throw new AgentProviderError({category: 'permanent', code: 'provider_failed', executionStarted: false}, {source: 'runtime', stage: 'startup', code: 'ENOENT', modelId: options.model});
    }
  }
  const root = await mkdtemp(join(tmpdir(), 'mote-codex-'));
  try {
    const home = join(root, 'home'), cwd = options.workspace ?? join(root, 'workspace');
    await mkdir(home, {mode: 0o700});
    if (!options.workspace) await mkdir(cwd, {mode: 0o700});
    const env: NodeJS.ProcessEnv = {PATH: process.env.PATH, HOME: home, CODEX_HOME: home, TMPDIR: tmpdir()};
    const args:string[]=[...CODEX_APP_SERVER_ARGS];
    if (options.chatgptHome !== undefined) {
      if (!options.chatgptHome || !await managedCodexHomeExists(options.chatgptHome)) throw new AgentNotConfiguredError();
      // Codex owns persistence and refresh. HOME stays temporary and no key variables are inherited.
      env.CODEX_HOME=options.chatgptHome;
      if (options.workspace) for (const feature of ['shell_tool','unified_exec','apply_patch_freeform']) args.push('-c','features.'+feature+'=true');
      if (options.serviceTier==='fast') args.push('-c','features.fast_mode=true');
    } else {
      const authHome = resolve(options.home ?? process.env.MOTE_CODEX_HOME ?? process.env.CODEX_HOME ?? join(homedir(), '.codex'));
      try {
        await access(join(authHome, 'auth.json'));
        await symlink(join(authHome, 'auth.json'), join(home, 'auth.json'));
      } catch {
        throw new AgentNotConfiguredError();
      }
      await writeFile(join(home, 'config.toml'), codexAppServerConfig(options), {mode: 0o600});
    }
    for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy', 'SystemRoot']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    options.signal?.throwIfAborted();
    const child = spawn(executable, args, {cwd, env, stdio: 'pipe'});
    return {child, root, cwd};
  } catch (error) {
    await rm(root, {recursive: true, force: true}).catch(() => {});
    throw error;
  }
}
