import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { watch as nativeWatch } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';

/** The libuv backends used by Node's fs.watch on the supported platforms. */
export type FileWatchBackend = 'fsevents' | 'inotify' | 'read-directory-changes' | 'native';
export type FileWatchEvent = { sourceId: string; root: string; path?: string; backend: FileWatchBackend; kind: 'change' | 'rename' | 'error' };
export type FileWatchListener = (event: FileWatchEvent) => void;
export interface WatchTarget { sourceId: string; path: string }
type ActiveWatcher = { targetPath: string; identity?: string; close: () => void | Promise<void> };
const rootIdentity = async (path: string): Promise<string | undefined> => { try { const info = await lstat(path); return info.isSymbolicLink() ? undefined : `${info.dev}:${info.ino}`; } catch { return undefined; } };
type FseventsModule = {
  constants: { ItemRemoved: number; ItemRenamed: number };
  watch: (path: string, listener: (path: string, flags: number) => void) => () => void | Promise<void>;
};

// Keep the import indirect so other platforms can build without the macOS addon.
async function loadFsevents(): Promise<FseventsModule> {
  const optionalModule = 'fsevents';
  return await import(optionalModule) as unknown as FseventsModule;
}

// One helper per active watcher, with one kernel subscription per selected
// root. FSEvents continues to provide recursive paths below those roots.
class MacRootEvents {
  private next = 0;
  private child?: ChildProcessByStdio<Writable, Readable, null>;
  private readonly subscriptions = new Map<number, (event: string) => void>();

  constructor(private readonly developmentHelper = join(__dirname, '..', 'native', 'bin', 'mote-helper')) {}

  private async helperPath() {
    if (process.resourcesPath && !process.defaultApp) return join(process.resourcesPath, 'native', 'mote-helper');
    // A source checkout can run before the Swift build. Only the extra vnode
    // subscription is absent in that case. Packaged installations require it.
    try { await lstat(this.developmentHelper); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    return this.developmentHelper;
  }

  private start(helper: string) {
    const child = spawn(helper, ['watch-roots'], {stdio: ['pipe','pipe','ignore'], env: {PATH:'/usr/bin:/bin'}});
    const lines = createInterface({input:child.stdout});
    lines.on('line', line => {
      const [event, id] = line.split(' ');
      if (child === this.child) this.subscriptions.get(Number(id))?.(event);
    });
    const failed = () => {
      if (child !== this.child) return;
      this.child = undefined;
      for (const notify of this.subscriptions.values()) notify('error');
      this.subscriptions.clear();
      child.kill();
    };
    child.once('error', failed);
    child.once('exit', failed);
    child.stdin.on('error', failed);
    return child;
  }

  async watch(path:string, notify:(kind:'change'|'error')=>void) {
    if (!this.child) {
      const helper = await this.helperPath();
      if (!helper) return;
      this.child = this.start(helper);
    }
    const child = this.child;
    const id = ++this.next;
    const close = () => {
      if (!this.subscriptions.delete(id) || child !== this.child) return;
      if (this.subscriptions.size) child.stdin.write(JSON.stringify({id})+'\n');
      else { this.child = undefined; child.stdin.end(); }
    };
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => { close(); notify('error'); resolve(); }, 3000);
      this.subscriptions.set(id, event => {
        if (event === 'change') { notify('change'); return; }
        clearTimeout(timer);
        if (event !== 'ready') { close(); notify('error'); }
        resolve();
      });
      child.stdin.write(JSON.stringify({id,path})+'\n');
    });
    return close;
  }
}

export function fileWatchBackend(platform = process.platform): FileWatchBackend {
  if (platform === 'darwin') return 'fsevents';
  if (platform === 'linux') return 'inotify';
  if (platform === 'win32') return 'read-directory-changes';
  return 'native';
}

/**
 * Thin platform-neutral wrapper around Node/libuv's native filesystem watcher.
 * It deliberately reports only a dirty source. The reconciliation scanner owns
 * path validation, filtering, metadata comparison and content reads.
 */
export class FileWatcher {
  private readonly roots: MacRootEvents;
  private generation = 0;
  private readonly watchers = new Map<string, ActiveWatcher>();
  private readonly backend: FileWatchBackend;
  /** Overlapping reconciliation runs must not both observe a missing entry
   * and open a second native watcher for the same source. */
  private targets: Promise<void> = Promise.resolve();
  constructor(private readonly listener: FileWatchListener, platform = process.platform,
    private readonly mac: { loadFsevents?: typeof loadFsevents; developmentHelper?: string } = {}) {
    this.backend = fileWatchBackend(platform);
    this.roots = new MacRootEvents(mac.developmentHelper);
  }
  get platformBackend(): FileWatchBackend { return this.backend; }

  setTargets(targets: readonly WatchTarget[]): Promise<void> {
    const generation = this.generation;
    const next = this.targets.then(() => generation === this.generation ? this.applyTargets(targets, generation) : undefined);
    this.targets = next.catch(() => undefined);
    return next;
  }

  private async applyTargets(targets: readonly WatchTarget[], generation: number): Promise<void> {
    const desired = new Map(targets.map(target => [target.sourceId, target]));
    for (const sourceId of [...this.watchers.keys()]) if (!desired.has(sourceId)) this.closeSource(sourceId);
    for (const target of desired.values()) {
      const existing = this.watchers.get(target.sourceId);
      // A mount can return at the same path with a different device/inode. The
      // old watcher then reports another root, so reopen and ask for one
      // recoverable verification; the scanner still decides about absence.
      if (existing?.targetPath === target.path) {
        const identity = await rootIdentity(target.path);
        if (existing.identity === undefined || existing.identity === identity) continue;
        if (identity !== undefined) this.listener({ sourceId: target.sourceId, root: target.path, backend: this.backend, kind: 'rename' });
      }
      if (existing) this.closeSource(target.sourceId);
      if (generation !== this.generation) return;
      await this.openSource(target);
      if (generation !== this.generation) { this.closeSource(target.sourceId); return; }
    }
  }

  closeSource(sourceId: string): void {
    const watcher = this.watchers.get(sourceId);
    if (!watcher) return;
    this.watchers.delete(sourceId);
    void Promise.resolve(watcher.close()).catch(() => undefined);
  }

  close(): void { this.generation++; for (const sourceId of [...this.watchers.keys()]) this.closeSource(sourceId); }

  private async openSource(target: WatchTarget): Promise<void> {
    let selected: string;
    try {
      const info = await lstat(target.path);
      if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) throw new Error('watch target is not a regular path');
      selected = await realpath(target.path);
      if (selected !== target.path) throw new Error('watch target changed');
    } catch {
      this.listener({ sourceId: target.sourceId, root: target.path, backend: this.backend, kind: 'error' });
      return;
    }
    try {
      const info = await lstat(selected);
      if (this.backend === 'fsevents') {
        const fsevents = await (this.mac.loadFsevents ?? loadFsevents)();
        let closed = false;
        const stop = fsevents.watch(selected, (path: string, flags: number) => {
          if (closed) return;
          const kind = flags & (fsevents.constants.ItemRemoved | fsevents.constants.ItemRenamed) ? 'rename' : 'change';
          this.listener({ sourceId: target.sourceId, root: selected, path, backend: this.backend, kind });
        });
        // Own the stream before awaiting the companion. A failed helper must
        // neither leak this subscription nor cause a second recursive watch.
        let closeRoot: (() => void) | undefined;
        this.watchers.set(target.sourceId, { targetPath: target.path, identity: `${info.dev}:${info.ino}`,
          close: () => { closed = true; closeRoot?.(); return stop(); } });
        closeRoot = await this.roots.watch(selected, kind => {
          if (!closed) this.listener({ sourceId: target.sourceId, root: selected, backend: this.backend, kind });
        });
        if (closed) closeRoot?.();
        return;
      }
      const watcher = nativeWatch(selected, { persistent: false, recursive: info.isDirectory() }, (eventType, filename) => {
          const path = filename || undefined;
          this.listener({ sourceId: target.sourceId, root: selected, ...(path ? { path } : {}), backend: this.backend, kind: eventType === 'rename' ? 'rename' : 'change' });
        });
      const active: ActiveWatcher = { targetPath: target.path, identity: `${info.dev}:${info.ino}`, close: () => watcher.close() };
      watcher.on('error', () => {
        this.closeSource(target.sourceId);
        this.listener({ sourceId: target.sourceId, root: selected, backend: this.backend, kind: 'error' });
      });
      this.watchers.set(target.sourceId, active);
    } catch {
      this.listener({ sourceId: target.sourceId, root: selected, backend: this.backend, kind: 'error' });
    }
  }
}
