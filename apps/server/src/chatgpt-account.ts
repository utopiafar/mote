import {rename, rm} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {AgentNotConfiguredError, CodexSession, clearPendingCodexHomes, createPendingCodexHome, managedCodexHomeExists, managedCodexLoginGeneration, ownsManagedCodexHome} from '@mote/agent';
import type {DeviceLoginChallenge, DeviceLoginStatus} from '@mote/shared/models';
import {StoreError} from './evidence-store.js';

const LOGIN_WINDOW_MS = 10 * 60_000;
interface PendingLogin {
  directory: string;
  session: CodexSession;
  expires: number;
  timer: NodeJS.Timeout;
  cancelled: boolean;
}

/** One owner, one managed login. Only the initiating response contains the device code.
 * Serialize short operations, leaving the queue free during interactive approval. */
export class ChatgptAccount {
  private queue = Promise.resolve();
  private generation = new AbortController();
  private generationId: string = randomUUID();
  private pending?: PendingLogin;
  private last: 'signed_out' | 'failed' | 'expired' = 'signed_out';
  private closed = false;

  constructor(private readonly codex: {executable?: string; chatgptHome: string}) {}

  /** A run retains this exact signal, including while waiting for model capacity. */
  get signal() { return this.generation.signal; }
  get login() { return {signal: this.signal, generation: this.generationId}; }

  async prepare() {
    try {
      await clearPendingCodexHomes(this.codex.chatgptHome);
      this.generationId = await managedCodexLoginGeneration(this.codex.chatgptHome) ?? this.generationId;
      return true;
    } catch {
      // Keep every subscription consumer fenced until logout or restart
      // successfully reconciles the managed directory.
      this.invalidate();
      return false;
    }
  }

  private invalidate() {
    this.generation.abort(new AgentNotConfiguredError());
  }

  private renew(id: string = randomUUID()) {
    if (this.closed) return;
    this.generationId = id;
    this.generation = new AbortController();
  }

  private async remove(directory: string) {
    if (await ownsManagedCodexHome(directory)) await rm(directory, {recursive: true, force: true});
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(operation);
    this.queue = next.then(() => {}, () => {});
    return next;
  }

  status(): Promise<DeviceLoginStatus> {
    return this.serialize<DeviceLoginStatus>(async () => {
      if (this.pending) return {status: 'pending'};
      if (this.closed || this.signal.aborted) return {status: 'unavailable'};
      try {
        if (!await managedCodexHomeExists(this.codex.chatgptHome)) return {status: this.last};
        const session = await CodexSession.openChatgpt(this.codex, this.signal);
        try { return await session.readChatgptAccount(); }
        finally { await session.close(); }
      } catch { return {status: 'unavailable'}; }
    });
  }

  start(): Promise<DeviceLoginChallenge> {
    const signal = this.signal;
    return this.serialize(async () => {
      signal.throwIfAborted();
      if (this.closed || this.pending || await managedCodexHomeExists(this.codex.chatgptHome))
        throw new StoreError('chatgpt_login_conflict', 409);
      const directory = await createPendingCodexHome(this.codex.chatgptHome);
      let session: CodexSession | undefined;
      try {
        session = await CodexSession.openChatgpt({...this.codex, chatgptHome: directory}, signal);
        const {challenge, completed} = await session.startDeviceLogin();
        signal.throwIfAborted();
        const timer = setTimeout(() => this.finish(attempt, 'expired'), LOGIN_WINDOW_MS);
        timer.unref();
        const attempt: PendingLogin = {directory, session, expires: Date.now() + LOGIN_WINDOW_MS, timer, cancelled: false};
        this.pending = attempt;
        void completed.then(ok => this.finish(attempt, ok ? 'verify' : 'failed'));
        return challenge;
      } catch (error) {
        this.last = 'failed';
        await session?.cancelDeviceLogin().catch(() => {});
        try { await session?.close(); }
        finally { await this.remove(directory); }
        throw error;
      }
    });
  }

  private finish(attempt: PendingLogin, outcome: 'verify' | 'failed' | 'expired') {
    void this.serialize(async () => {
      if (this.pending !== attempt) return;
      const current = () => !attempt.cancelled && !this.closed && Date.now() < attempt.expires;
      try {
        if (outcome === 'verify' && current()) {
          await attempt.session.readChatgptAccount();
          await attempt.session.close();
          if (await ownsManagedCodexHome(this.codex.chatgptHome)) throw new Error();
          const generation = await managedCodexLoginGeneration(attempt.directory);
          if (!generation) throw new AgentNotConfiguredError();
          if (current()) {
            // No work prepared before approval may borrow the new account.
            this.invalidate();
            await rename(attempt.directory, this.codex.chatgptHome);
            if (!current()) {
              await this.remove(this.codex.chatgptHome);
              this.renew();
              throw new Error();
            }
            this.renew(generation);
            clearTimeout(attempt.timer);
            this.pending = undefined;
            this.last = 'signed_out';
            return;
          }
        }
      } catch { /* A notification alone cannot establish a usable account. */ }
      const expired = outcome === 'expired' || Date.now() >= attempt.expires;
      await this.discard(attempt.cancelled ? 'signed_out' : expired ? 'expired' : 'failed');
    });
  }

  private async discard(status: 'signed_out' | 'expired' | 'failed') {
    const attempt = this.pending;
    if (!attempt) return;
    this.pending = undefined;
    this.last = status;
    clearTimeout(attempt.timer);
    await attempt.session.cancelDeviceLogin().catch(() => {});
    try { await attempt.session.close(); }
    finally { await this.remove(attempt.directory); }
  }

  cancel() {
    // A concurrent verification may still be awaiting account/read or child exit.
    if (this.pending) this.pending.cancelled = true;
    return this.serialize(() => this.discard('signed_out'));
  }

  logout() {
    // Revoke synchronously, before queueing behind any pending account RPC.
    // Runtime abort handlers interrupt their children without waiting for a reply.
    if (this.pending) this.pending.cancelled = true;
    this.invalidate();
    return this.serialize(async () => {
      this.invalidate();
      await this.discard('signed_out');
      const home = this.codex.chatgptHome;
      if (await ownsManagedCodexHome(home)) {
        // Bound the entire best-effort Codex exchange, including initialization.
        // A missing config or an unresponsive CLI cannot prevent local removal.
        try {
          const session = await CodexSession.openChatgpt(this.codex, AbortSignal.timeout(1500));
          try { await session.logoutChatgpt(); }
          finally { await session.close(); }
        } catch { /* Local removal below does not imply remote revocation. */ }
        await this.remove(home);
      }
      await clearPendingCodexHomes(home);
      this.last = 'signed_out';
      this.renew();
      return {status: 'signed_out' as const};
    });
  }

  close() {
    this.closed = true;
    this.invalidate();
    return this.cancel();
  }
}
