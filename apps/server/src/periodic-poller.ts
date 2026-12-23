/** Shared interval-bucketed background poller for Central server domains.
 * Tasks with the same period (e.g. 5000ms) share one unref'd timer while
 * preserving per-task non-overlapping execution, error isolation and immediate
 * disposal when a plugin stops. */
interface Bucket {
  timer: ReturnType<typeof setInterval>;
  tasks: Set<() => void>;
}

const buckets = new Map<number, Bucket>();

function scheduleBucketTask(intervalMs: number, work: () => unknown | Promise<unknown>): () => void {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) throw new RangeError('Invalid poll interval');
  let running = false;
  let active = true;
  const tick = () => {
    if (!active || running) return;
    running = true;
    void Promise.resolve().then(() => active ? work() : undefined).catch(() => {}).finally(() => { running = false; });
  };
  let bucket = buckets.get(intervalMs);
  if (!bucket) {
    const tasks = new Set<() => void>();
    const timer = setInterval(() => {
      for (const task of [...tasks]) {
        try { task(); } catch { /* Isolated per task. */ }
      }
    }, intervalMs);
    timer.unref?.();
    bucket = { timer, tasks };
    buckets.set(intervalMs, bucket);
  }
  bucket.tasks.add(tick);
  return () => {
    if (!active) return;
    active = false;
    const current = buckets.get(intervalMs);
    if (!current) return;
    current.tasks.delete(tick);
    if (current.tasks.size === 0) {
      clearInterval(current.timer);
      buckets.delete(intervalMs);
    }
  };
}

export const periodicPoller = {
  schedule: scheduleBucketTask,
};

/** Re-evaluate cheap, live readiness before submitting any discovery RPC. */
export function schedulePeriodicTask(intervalMs: number, work: () => unknown | Promise<unknown>, whenDue?: () => boolean): () => void {
  return periodicPoller.schedule(intervalMs, () => !whenDue || whenDue() ? work() : undefined);
}

/** Diagnostic/test helper reporting active interval buckets and task counts. */
export function activePeriodicPollerStats(): ReadonlyMap<number, number> {
  return new Map([...buckets.entries()].map(([ms, bucket]) => [ms, bucket.tasks.size]));
}
