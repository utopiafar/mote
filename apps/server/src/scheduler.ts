import { randomUUID } from 'node:crypto';
import { activePeriodicPollerStats, schedulePeriodicTask } from './periodic-poller.js';

export interface ScheduledTaskInfo {
  readonly id: string;
  readonly name: string;
  readonly intervalMs: number;
  readonly runs: number;
  readonly errors: number;
  readonly lastRunAt: number | null;
  readonly lastError: string | null;
}

interface RegisteredTask {
  id: string;
  name: string;
  intervalMs: number;
  runs: number;
  errors: number;
  lastRunAt: number | null;
  lastError: string | null;
  dispose: () => void;
}

/** Single central background scheduler for server plugins and connectors.
 * Delegates underlying OS timers to the bucketed unref'd `periodic-poller`
 * so business plugins and connectors never spawn stray `setInterval` loops. */
export class CentralScheduler {
  private readonly tasks = new Map<string, RegisteredTask>();

  register(name: string, intervalMs: number, work: () => unknown | Promise<unknown>): () => void {
    const id = `${name}:${randomUUID().slice(0, 8)}`;
    const entry: RegisteredTask = {
      id,
      name,
      intervalMs,
      runs: 0,
      errors: 0,
      lastRunAt: null,
      lastError: null,
      dispose: () => {},
    };
    const cancel = schedulePeriodicTask(intervalMs, async () => {
      entry.runs++;
      entry.lastRunAt = Date.now();
      try {
        await work();
        entry.lastError = null;
      } catch (error) {
        entry.errors++;
        entry.lastError = error instanceof Error ? error.message : String(error);
      }
    });
    entry.dispose = () => {
      cancel();
      this.tasks.delete(id);
    };
    this.tasks.set(id, entry);
    return entry.dispose;
  }

  list(): ScheduledTaskInfo[] {
    return [...this.tasks.values()].map(t => ({
      id: t.id,
      name: t.name,
      intervalMs: t.intervalMs,
      runs: t.runs,
      errors: t.errors,
      lastRunAt: t.lastRunAt,
      lastError: t.lastError,
    }));
  }

  bucketStats(): ReadonlyMap<number, number> {
    return activePeriodicPollerStats();
  }

  closeAll(): void {
    for (const task of [...this.tasks.values()]) {
      task.dispose();
    }
  }
}

export const scheduler = new CentralScheduler();
