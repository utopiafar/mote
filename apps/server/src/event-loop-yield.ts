// Capture native timers at module load so cooperative event-loop yielding keeps
// progressing even when a unit test enables fake timers via mock.timers, and
// use hrtime.bigint() so we never perturb tests spying on performance.now().
const rawSetTimeout = globalThis.setTimeout.bind(globalThis);
const rawClearTimeout = globalThis.clearTimeout.bind(globalThis);
const rawSetImmediate = globalThis.setImmediate.bind(globalThis);
const rawClearImmediate = globalThis.clearImmediate.bind(globalThis);
const rawHrtimeBigint = process.hrtime.bigint.bind(process);
const rawNowMs = () => Number(rawHrtimeBigint()) / 1e6;

/** Continuous check-phase burst budget before yielding a full libuv loop turn
 * (via setTimeout(0)) so HTTP socket I/O and log flushes in uv__io_poll are
 * never starved by back-to-back setImmediate callbacks. */
export const DEFAULT_EVENT_LOOP_BUDGET_MS = 15;

let burstStartedAt: number | undefined;
let pendingImmediates = 0;

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
}

function noteImmediateDone() {
  pendingImmediates--;
  if (pendingImmediates <= 0) {
    pendingImmediates = 0;
    // Allow microtask continuations (e.g. an async loop resuming after
    // `await yieldTurn()`) to enqueue the next immediate in the same turn
    // before declaring the burst over.
    queueMicrotask(() => {
      if (pendingImmediates === 0) burstStartedAt = undefined;
    });
  }
}

/** Schedule a single background callback. Starts a burst on setImmediate so
 * idle single-shot wakes never allocate a Timeout handle or delay deterministic
 * single-turn test flushes; once an unbroken setImmediate chain runs for at
 * least budgetMs, escalates to setTimeout(0) so libuv services uv__io_poll
 * first. Returns a cancel function. */
export function scheduleNextTick(callback: () => void, budgetMs = DEFAULT_EVENT_LOOP_BUDGET_MS): () => void {
  const now = rawNowMs();
  if (burstStartedAt !== undefined && now - burstStartedAt >= budgetMs) {
    burstStartedAt = undefined;
    const timer = rawSetTimeout(() => {
      burstStartedAt = undefined;
      callback();
    }, 0);
    return () => rawClearTimeout(timer);
  }
  if (burstStartedAt === undefined) burstStartedAt = now;
  pendingImmediates++;
  let active = true;
  const immediate = rawSetImmediate(() => {
    if (!active) return;
    active = false;
    try {
      callback();
    } finally {
      noteImmediateDone();
    }
  });
  return () => {
    if (!active) return;
    active = false;
    rawClearImmediate(immediate);
    noteImmediateDone();
  };
}

/** Cooperative turn yield compatible with node:timers/promises setImmediate.
 * Escalates to setTimeout(0) once continuous work in the active setImmediate
 * burst reaches budgetMs (default 15ms). */
export function yieldTurn(
  _value?: undefined,
  options?: {signal?: AbortSignal; budgetMs?: number},
): Promise<void> {
  const signal = options?.signal;
  if (signal?.aborted) return Promise.reject(abortError(signal));
  const budgetMs = options?.budgetMs ?? DEFAULT_EVENT_LOOP_BUDGET_MS;
  return new Promise<void>((resolve, reject) => {
    let cancel: (() => void) | undefined;
    const onAbort = () => {
      cancel?.();
      reject(abortError(signal!));
    };
    if (signal) signal.addEventListener('abort', onAbort, {once: true});
    cancel = scheduleNextTick(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, budgetMs);
  });
}
