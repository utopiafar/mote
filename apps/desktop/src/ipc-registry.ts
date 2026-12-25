/** Restricted Electron IPC host for Desktop. Every invoke checks sender
 * identity, main-frame origin, host-assigned window role, and exact frame URL
 * before running a handler. Explicit quit fences new IPC, aborts in-flight
 * read/export signals, drains renderers and durable work, then removes handlers. */
export type WindowRole = 'main' | 'quick-note' | 'settings';

export interface IpcCallerView {
  readonly senderId: number;
  readonly frameIsMain: boolean;
  readonly windowRole: WindowRole;
  readonly frameUrl?: string;
}

export type IpcListener = (view: IpcCallerView, args: readonly unknown[]) => unknown;

export interface IpcRouter {
  handle(channel: string, listener: IpcListener): void;
  removeHandler(channel: string): void;
}

export interface IpcHandlerSpec {
  readonly channel: string;
  readonly windowRoles?: readonly WindowRole[];
  readonly roleFrameUrls?: Partial<Record<WindowRole, readonly string[]>>;
  readonly mainFrameOnly?: boolean;
}

export type IpcDenial = 'unknown-sender' | 'subframe' | 'wrong-window' | 'closing';
export type IpcInvokeResult = {readonly ok: true; readonly value: unknown} | {readonly ok: false; readonly denial: IpcDenial};

export interface IpcModuleContext {
  readonly host: IpcRegistry;
  readonly pageUrl: string;
}

export interface IpcModule {
  readonly id: string;
  register(context: IpcModuleContext): void | Promise<void>;
}

export class IpcRegistry {
  #router: IpcRouter;
  #windows = new Map<number, WindowRole>();
  #channels = new Set<string>();
  #drains = new Set<() => unknown>();
  #disposers = new Set<() => void>();
  #abort = new AbortController();
  #closing = false;
  #quitPromise: Promise<void> | null = null;

  constructor(router: IpcRouter) {
    this.#router = router;
  }

  get windows(): ReadonlyMap<number, WindowRole> { return this.#windows; }
  get signal(): AbortSignal { return this.#abort.signal; }

  registerWindow(senderId: number, role: WindowRole): void {
    this.#windows.set(senderId, role);
  }

  unregisterWindow(senderId: number): void {
    this.#windows.delete(senderId);
  }

  handle(spec: IpcHandlerSpec, handler: IpcListener): void {
    if (this.#closing) throw new TypeError('Host is shutting down');
    if (this.#channels.has(spec.channel)) throw new TypeError(`IPC channel already registered: ${spec.channel}`);
    this.#router.handle(spec.channel, (view, args) => this.#invoke(spec, view, handler, args));
    this.#channels.add(spec.channel);
  }

  onQuit(drain: () => unknown): void {
    if (this.#closing) throw new TypeError('Host is shutting down');
    this.#drains.add(drain);
  }

  defer(dispose: () => void): void {
    if (this.#closing) throw new TypeError('Host is shutting down');
    this.#disposers.add(dispose);
  }

  async #invoke(spec: IpcHandlerSpec, view: IpcCallerView, handler: IpcListener, args: readonly unknown[]): Promise<IpcInvokeResult> {
    const denial = this.#check(spec, view);
    if (denial) return {ok: false, denial};
    return {ok: true, value: await handler(view, args)};
  }

  #check(spec: IpcHandlerSpec, view: IpcCallerView): IpcDenial | null {
    if (this.#closing) return 'closing';
    const role = this.#windows.get(view.senderId);
    if (role === undefined) return 'unknown-sender';
    if (spec.mainFrameOnly !== false && !view.frameIsMain) return 'subframe';
    const allowedRoles = spec.windowRoles ?? ['main'];
    if (!allowedRoles.includes(role) || role !== view.windowRole) return 'wrong-window';
    if (spec.roleFrameUrls !== undefined) {
      const urls = spec.roleFrameUrls[role];
      if (urls === undefined || view.frameUrl === undefined || !urls.includes(view.frameUrl)) return 'wrong-window';
    }
    return null;
  }

  requestQuit(): Promise<void> {
    this.#quitPromise ??= this.#doQuit();
    return this.#quitPromise;
  }

  async #doQuit(): Promise<void> {
    this.#closing = true;
    this.#abort.abort();
    const errors: unknown[] = [];
    const drains = [...this.#drains].map(drain => Promise.resolve().then(drain));
    this.#drains.clear();
    const results = await Promise.allSettled(drains);
    for (const result of results) if (result.status === 'rejected') errors.push(result.reason);
    // A window can still dispatch its last poll while it unloads. Keep the
    // closing fence installed until every renderer and durable owner is done.
    for (const channel of [...this.#channels]) {
      try {
        this.#router.removeHandler(channel);
        this.#channels.delete(channel);
      } catch (error) {
        errors.push(error);
      }
    }
    for (const dispose of [...this.#disposers].reverse()) {
      try { dispose(); } catch (error) { errors.push(error); }
    }
    this.#disposers.clear();
    if (errors.length > 0) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'quit cleanup failed');
  }
}

export interface IpcMainEventLike {
  readonly sender: {readonly id: number; readonly mainFrame: unknown};
  readonly senderFrame: {readonly url: string} | null;
}
export interface IpcMainLike {
  handle(channel: string, listener: (event: IpcMainEventLike, ...args: unknown[]) => unknown): void;
  removeHandler(channel: string): void;
}

export function electronIpcRouter(ipcMain: IpcMainLike, windows: () => ReadonlyMap<number, WindowRole>): IpcRouter {
  return {
    handle(channel, listener) {
      ipcMain.handle(channel, async (event, ...args) => {
        const view: IpcCallerView = {
          senderId: event.sender.id,
          frameIsMain: event.senderFrame === event.sender.mainFrame,
          frameUrl: event.senderFrame?.url,
          windowRole: windows().get(event.sender.id) ?? 'main',
        };
        const result = await listener(view, args) as IpcInvokeResult;
        if (!result.ok) throw new Error(`IPC denied: ${result.denial}`);
        return result.value;
      });
    },
    removeHandler(channel) { ipcMain.removeHandler(channel); },
  };
}
