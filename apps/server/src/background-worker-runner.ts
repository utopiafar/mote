import { AsyncResource } from 'node:async_hooks';
import { existsSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import {
  type BackgroundWorkerRequest,
  type BackgroundWorkerResponseMap,
  type MainToWorkerMessage,
  type WorkerToMainMessage,
} from './background-worker-protocol.js';

export interface BackgroundWorkerRunnerOptions {
  readonly name?: string;
  readonly maxWorkers?: number;
  readonly maxQueued?: number;
  readonly idleTimeoutMs?: number;
  readonly defaultTimeoutMs?: number;
  readonly baseRestartBackoffMs?: number;
  readonly maxRestartBackoffMs?: number;
  readonly maxConsecutiveCrashes?: number;
  readonly cancelGraceMs?: number;
  readonly terminateOnAbort?: boolean;
}

export interface BackgroundWorkerRunOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly terminateOnAbort?: boolean;
}

export interface BackgroundWorkerHealth {
  readonly ok: true;
  readonly threadId: number;
  readonly uptimeMs: number;
  readonly sqliteConnections: number;
  readonly journalMode: string | null;
  readonly queryOnly: boolean;
  readonly restartCount: number;
  readonly consecutiveCrashes: number;
}

export interface BackgroundWorkerStats {
  readonly name: string;
  readonly activeWorkers: number;
  readonly inFlight: number;
  readonly queued: number;
  readonly restartCount: number;
  readonly consecutiveCrashes: number;
  readonly lastThreadId: number | null;
  readonly closed: boolean;
}

type PendingTask = {
  readonly id: number;
  readonly payload: BackgroundWorkerRequest;
  readonly signal?: AbortSignal;
  readonly timeoutMs: number;
  readonly terminateOnAbort: boolean;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
  settled: boolean;
  slot?: WorkerSlot;
  abortListener?: () => void;
  timeoutTimer?: ReturnType<typeof setTimeout>;
  cancelTimer?: ReturnType<typeof setTimeout>;
  cancelled?: Error;
  backoffTimer?: ReturnType<typeof setTimeout>;
};

type WorkerSlot = {
  readonly worker: Worker;
  readonly tasks: Map<number, PendingTask>;
  threadId: number | null;
  closing: boolean;
  exited: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
  exitPromise: Promise<void>;
  resolveExit: () => void;
};

function makeAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'The operation was aborted');
  err.name = 'AbortError';
  return err;
}

function makeTimeoutError(timeoutMs: number): Error {
  const err = new Error(`background_worker_timeout_${timeoutMs}ms`);
  err.name = 'TimeoutError';
  return err;
}

function resolveWorkerLaunch(): { url: URL; execArgv: string[] } {
  const isTsSource = import.meta.url.endsWith('.ts') || import.meta.url.endsWith('.mts');
  if (isTsSource) {
    const tsEntry = new URL('./background-worker-entry.ts', import.meta.url);
    if (existsSync(tsEntry)) {
      let tsxLoader = 'tsx';
      try {
        if (typeof import.meta.resolve === 'function') {
          tsxLoader = import.meta.resolve('tsx');
        }
      } catch {
        tsxLoader = 'tsx';
      }
      return { url: tsEntry, execArgv: ['--import', tsxLoader] };
    }
  }
  const jsEntry = new URL('./background-worker-entry.js', import.meta.url);
  return { url: jsEntry, execArgv: [] };
}

/** Manages one or more isolated `worker_threads.Worker` instances that execute
 * heavy synchronous SQLite scans, vector searches, and insight planning off the
 * HTTP main thread. Supports health checks, timeouts, cancellation, bounded
 * exponential crash recovery, and clean shutdown with zero leaked handles. */
export class BackgroundWorkerRunner {
  readonly name: string;
  private readonly maxWorkers: number;
  private readonly maxQueued: number;
  private readonly idleTimeoutMs: number;
  private readonly defaultTimeoutMs: number;
  private readonly baseRestartBackoffMs: number;
  private readonly maxRestartBackoffMs: number;
  private readonly maxConsecutiveCrashes: number;
  private readonly cancelGraceMs: number;
  private readonly terminateOnAbortDefault: boolean;

  private readonly slots = new Set<WorkerSlot>();
  private readonly queue: PendingTask[] = [];
  private readonly waitingBackoff = new Set<PendingTask>();
  private nextId = 1;
  private closed = false;
  private restartCount = 0;
  private consecutiveCrashes = 0;
  private nextRestartAt = 0;
  private lastThreadId: number | null = null;
  private closePromise: Promise<void> | undefined;

  constructor(options: BackgroundWorkerRunnerOptions = {}) {
    this.name = options.name ?? 'mote-background-worker';
    this.maxQueued = Math.max(1, Math.floor(options.maxQueued ?? 64));
    this.maxWorkers = Math.max(1, Math.min(4, Math.floor(options.maxWorkers ?? 1)));
    this.idleTimeoutMs = Math.max(1_000, options.idleTimeoutMs ?? 60_000);
    this.defaultTimeoutMs = Math.max(100, options.defaultTimeoutMs ?? 60_000);
    this.baseRestartBackoffMs = Math.max(1, options.baseRestartBackoffMs ?? 50);
    this.maxRestartBackoffMs = Math.max(this.baseRestartBackoffMs, options.maxRestartBackoffMs ?? 5_000);
    this.maxConsecutiveCrashes = Math.max(1, options.maxConsecutiveCrashes ?? 5);
    this.cancelGraceMs = Math.max(10, options.cancelGraceMs ?? 100);
    this.terminateOnAbortDefault = options.terminateOnAbort ?? false;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  stats(): BackgroundWorkerStats {
    let inFlight = 0;
    for (const slot of this.slots) inFlight += slot.tasks.size;
    return {
      name: this.name,
      activeWorkers: this.slots.size,
      inFlight,
      queued: this.queue.length + this.waitingBackoff.size,
      restartCount: this.restartCount,
      consecutiveCrashes: this.consecutiveCrashes,
      lastThreadId: this.lastThreadId,
      closed: this.closed,
    };
  }

  async healthCheck(signal?: AbortSignal, timeoutMs = 5_000): Promise<BackgroundWorkerHealth> {
    const res = await this.run({ type: 'ping' }, { signal, timeoutMs });
    return {
      ...res,
      restartCount: this.restartCount,
      consecutiveCrashes: this.consecutiveCrashes,
    };
  }

  run<TReq extends BackgroundWorkerRequest>(
    payload: TReq,
    options: BackgroundWorkerRunOptions = {},
  ): Promise<BackgroundWorkerResponseMap[TReq['type']]> {
    if (this.closed) {
      return Promise.reject(new Error('background_worker_closed'));
    }
    if (options.signal?.aborted) {
      return Promise.reject(makeAbortError(options.signal));
    }
    if (this.consecutiveCrashes >= this.maxConsecutiveCrashes && this.slots.size === 0) {
      return Promise.reject(new Error('background_worker_unavailable'));
    }
    if (this.queue.length + this.waitingBackoff.size >= this.maxQueued) {
      return Promise.reject(new Error('background_worker_queue_full'));
    }
    const timeoutMs = Math.max(1, options.timeoutMs ?? this.defaultTimeoutMs);
    const terminateOnAbort = options.terminateOnAbort ?? this.terminateOnAbortDefault;
    return new Promise((resolve, reject) => {
      const task: PendingTask = {
        id: this.nextId++,
        payload,
        signal: options.signal,
        timeoutMs,
        terminateOnAbort,
        // Worker events, external aborts and shutdown can run in another
        // request. All settlement paths use these two task-local callbacks.
        resolve: AsyncResource.bind(resolve, 'BackgroundWorker.resolve') as PendingTask['resolve'],
        reject: AsyncResource.bind(reject, 'BackgroundWorker.reject'),
        settled: false,
      };
      if (options.signal) {
        const onAbort = () => this.cancelTask(task, makeAbortError(options.signal));
        task.abortListener = onAbort;
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
      task.timeoutTimer = setTimeout(() => {
        this.cancelTask(task, makeTimeoutError(timeoutMs));
      }, timeoutMs);
      task.timeoutTimer.unref();

      this.queue.push(task);
      this.pump();
    });
  }

  /** Intentionally terminate one active worker WITHOUT setting `closing` so crash
   * recovery tests exercise the exact unexpected-exit path and bounded backoff. */
  async simulateCrashForTest(): Promise<boolean> {
    const slot = this.slots.values().next().value;
    if (!slot) return false;
    const exited = slot.exitPromise;
    await slot.worker.terminate();
    await exited;
    return true;
  }

  /** Reset consecutive crash budget after an explicit caller recovery trigger. */
  resetCrashBudget(): void {
    this.consecutiveCrashes = 0;
    this.nextRestartAt = 0;
  }

  close(): Promise<void> {
    return this.closePromise ??= this.shutdown();
  }

  private async shutdown(): Promise<void> {
    this.closed = true;
    const closedErr = new Error('background_worker_closed');
    while (this.queue.length > 0) {
      const task = this.queue.shift()!;
      this.rejectTask(task, closedErr);
    }
    for (const task of [...this.waitingBackoff]) {
      this.waitingBackoff.delete(task);
      this.rejectTask(task, closedErr);
    }
    const closingSlots = [...this.slots];
    this.slots.clear();
    await Promise.allSettled(closingSlots.map(slot => this.closeSlotGracefully(slot, closedErr)));
  }

  private async closeSlotGracefully(slot: WorkerSlot, reason: Error): Promise<void> {
    slot.closing = true;
    clearTimeout(slot.idleTimer);
    slot.idleTimer = undefined;
    for (const task of [...slot.tasks.values()]) {
      slot.tasks.delete(task.id);
      this.rejectTask(task, reason);
    }
    if (slot.exited) return;
    slot.worker.ref();
    try {
      const msg: MainToWorkerMessage = { kind: 'shutdown' };
      slot.worker.postMessage(msg);
    } catch {
      try { await slot.worker.terminate(); } catch { /* ignore */ }
      return;
    }
    const forceTimer = setTimeout(() => {
      if (!slot.exited) void slot.worker.terminate().catch(() => {});
    }, 250);
    try {
      await slot.exitPromise;
    } finally {
      clearTimeout(forceTimer);
    }
  }

  private cleanupTaskTimers(task: PendingTask): void {
    if (task.timeoutTimer) {
      clearTimeout(task.timeoutTimer);
      task.timeoutTimer = undefined;
    }
    if (task.cancelTimer) {
      clearTimeout(task.cancelTimer);
      task.cancelTimer = undefined;
    }
    if (task.backoffTimer) {
      clearTimeout(task.backoffTimer);
      task.backoffTimer = undefined;
    }
    if (task.signal && task.abortListener) {
      task.signal.removeEventListener('abort', task.abortListener);
      task.abortListener = undefined;
    }
  }

  private resolveTask(task: PendingTask, value: unknown): void {
    if (task.settled) return;
    task.settled = true;
    task.slot = undefined;
    this.cleanupTaskTimers(task);
    task.resolve(value);
  }

  private rejectTask(task: PendingTask, error: unknown): void {
    if (task.settled) return;
    task.settled = true;
    task.slot = undefined;
    this.cleanupTaskTimers(task);
    task.reject(error);
  }

  private cancelTask(task: PendingTask, reason: Error): void {
    if (task.settled) return;
    const queueIdx = this.queue.indexOf(task);
    if (queueIdx !== -1) {
      this.queue.splice(queueIdx, 1);
      this.rejectTask(task, reason);
      return;
    }
    if (this.waitingBackoff.has(task)) {
      this.waitingBackoff.delete(task);
      this.rejectTask(task, reason);
      return;
    }
    const slot = task.slot;
    if (!slot || slot.exited) {
      this.rejectTask(task, reason);
      return;
    }
    try {
      const cancelMsg: MainToWorkerMessage = { kind: 'cancel', id: task.id };
      slot.worker.postMessage(cancelMsg);
    } catch { /* ignore */ }

    if (task.terminateOnAbort) {
      slot.tasks.delete(task.id);
      this.rejectTask(task, reason);
      this.terminateSlot(slot, false, new Error('background_worker_cancelled'));
      return;
    }

    if (task.cancelTimer) return;
    task.cancelled = reason;
    task.cancelTimer = setTimeout(() => {
      if (task.settled) return;
      slot.tasks.delete(task.id);
      this.rejectTask(task, reason);
      this.terminateSlot(slot, false, new Error('background_worker_cancelled'));
    }, this.cancelGraceMs);
    task.cancelTimer.unref();
  }

  private findIdleSlot(): WorkerSlot | undefined {
    for (const slot of this.slots) {
      if (!slot.closing && !slot.exited && slot.tasks.size === 0) return slot;
    }
    return undefined;
  }

  private pump(): void {
    if (this.closed) return;
    while (this.queue.length > 0) {
      const idle = this.findIdleSlot();
      if (idle) {
        const task = this.queue.shift()!;
        this.dispatch(idle, task);
        continue;
      }
      if (this.slots.size >= this.maxWorkers) break;
      if (this.consecutiveCrashes >= this.maxConsecutiveCrashes) {
        const err = new Error('background_worker_unavailable');
        while (this.queue.length > 0) {
          this.rejectTask(this.queue.shift()!, err);
        }
        break;
      }
      const waitMs = this.nextRestartAt - Date.now();
      if (waitMs > 0) {
        const task = this.queue.shift()!;
        this.waitingBackoff.add(task);
        task.backoffTimer = setTimeout(() => {
          task.backoffTimer = undefined;
          if (!this.waitingBackoff.delete(task) || task.settled || this.closed) return;
          this.queue.unshift(task);
          this.pump();
        }, waitMs);
        break;
      }
      const slot = this.spawnSlot();
      const task = this.queue.shift()!;
      this.dispatch(slot, task);
    }
  }

  private spawnSlot(): WorkerSlot {
    const launch = resolveWorkerLaunch();
    const worker = new Worker(launch.url, {
      execArgv: launch.execArgv,
      name: this.name,
    });
    worker.unref();
    let resolveExit!: () => void;
    const exitPromise = new Promise<void>(resolve => {
      resolveExit = resolve;
    });
    const slot: WorkerSlot = {
      worker,
      tasks: new Map(),
      threadId: null,
      closing: false,
      exited: false,
      exitPromise,
      resolveExit,
    };
    this.slots.add(slot);

    worker.on('message', (message: WorkerToMainMessage) => {
      if (!message || typeof message !== 'object') return;
      if (message.kind === 'ready') {
        slot.threadId = message.threadId;
        this.lastThreadId = message.threadId;
        return;
      }
      const task = slot.tasks.get(message.id);
      if (!task) return;
      slot.tasks.delete(message.id);
      slot.threadId = message.threadId;
      this.lastThreadId = message.threadId;
      this.consecutiveCrashes = 0;
      this.nextRestartAt = 0;

      if (task.cancelled) {
        this.rejectTask(task, task.cancelled);
      } else if (message.kind === 'result') {
        this.resolveTask(task, message.result);
      } else {
        const err = new Error(message.error.message);
        err.name = message.error.name || 'Error';
        if (message.error.code) (err as Error & { code?: string }).code = message.error.code;
        if (message.error.statusCode) Object.assign(err, { statusCode: message.error.statusCode });
        this.rejectTask(task, err);
      }
      this.afterSlotTaskSettled(slot);
    });

    worker.once('error', error => {
      this.handleSlotExit(slot, true, error instanceof Error ? error : new Error(String(error)));
    });
    worker.once('exit', code => {
      const unexpected = !slot.closing && !this.closed && code !== 0;
      const err = new Error(`background_worker_exited_${code}`);
      this.handleSlotExit(slot, unexpected, err);
    });

    return slot;
  }

  private terminateSlot(slot: WorkerSlot, unexpected: boolean, reason: Error): void {
    if (!unexpected) slot.closing = true;
    clearTimeout(slot.idleTimer);
    slot.idleTimer = undefined;
    this.slots.delete(slot);
    for (const task of [...slot.tasks.values()]) {
      slot.tasks.delete(task.id);
      this.rejectTask(task, reason);
    }
    if (!slot.exited) {
      void slot.worker.terminate().catch(() => {});
    }
    this.pump();
  }

  private handleSlotExit(slot: WorkerSlot, unexpected: boolean, reason: Error): void {
    if (slot.exited) return;
    slot.exited = true;
    slot.resolveExit();
    clearTimeout(slot.idleTimer);
    slot.idleTimer = undefined;
    this.slots.delete(slot);

    if (unexpected && !this.closed && !slot.closing) {
      this.restartCount++;
      this.consecutiveCrashes++;
      const delay = Math.min(this.maxRestartBackoffMs, this.baseRestartBackoffMs * 2 ** (this.consecutiveCrashes - 1));
      this.nextRestartAt = Date.now() + delay;
    }

    for (const task of [...slot.tasks.values()]) {
      slot.tasks.delete(task.id);
      this.rejectTask(task, reason);
    }
    if (!this.closed) this.pump();
  }

  private dispatch(slot: WorkerSlot, task: PendingTask): void {
    if (task.settled) {
      this.afterSlotTaskSettled(slot);
      return;
    }
    if (task.signal?.aborted) {
      this.rejectTask(task, makeAbortError(task.signal));
      this.afterSlotTaskSettled(slot);
      return;
    }
    clearTimeout(slot.idleTimer);
    slot.idleTimer = undefined;
    slot.tasks.set(task.id, task);
    task.slot = slot;
    slot.worker.ref();
    try {
      const msg: MainToWorkerMessage = { kind: 'request', id: task.id, payload: task.payload };
      slot.worker.postMessage(msg);
    } catch (error) {
      slot.tasks.delete(task.id);
      this.rejectTask(task, error);
      this.terminateSlot(slot, true, error instanceof Error ? error : new Error(String(error)));
    }
  }

  private afterSlotTaskSettled(slot: WorkerSlot): void {
    if (slot.closing || slot.exited || this.closed) return;
    if (slot.tasks.size === 0) {
      slot.worker.unref();
      this.scheduleIdleShutdown(slot);
    }
    this.pump();
  }

  private scheduleIdleShutdown(slot: WorkerSlot): void {
    clearTimeout(slot.idleTimer);
    slot.idleTimer = setTimeout(() => {
      if (slot.closing || slot.exited || slot.tasks.size > 0) return;
      slot.closing = true;
      this.slots.delete(slot);
      try {
        slot.worker.postMessage({ kind: 'shutdown' } satisfies MainToWorkerMessage);
      } catch {
        void slot.worker.terminate().catch(() => {});
        return;
      }
      const force = setTimeout(() => {
        if (!slot.exited) void slot.worker.terminate().catch(() => {});
      }, 250);
      force.unref();
      void slot.exitPromise.finally(() => clearTimeout(force));
    }, this.idleTimeoutMs);
    slot.idleTimer.unref();
  }
}
