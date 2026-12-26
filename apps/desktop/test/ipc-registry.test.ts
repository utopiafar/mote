import {describe, expect, it} from 'vitest';
import {
  IpcRegistry, electronIpcRouter,
  type IpcCallerView, type IpcInvokeResult, type IpcMainLike, type IpcRouter,
} from '../src/ipc-registry.js';

function makeRouter() {
  const handlers = new Map<string, (view: IpcCallerView, args: readonly unknown[]) => unknown>();
  const removed: string[] = [];
  const router: IpcRouter = {
    handle(channel, listener) {
      if (handlers.has(channel)) throw new Error(`duplicate ${channel}`);
      handlers.set(channel, listener);
    },
    removeHandler(channel) {
      handlers.delete(channel);
      removed.push(channel);
    },
  };
  return {
    router,
    removed,
    invoke: (channel: string, view: IpcCallerView, args: readonly unknown[] = []) =>
      handlers.get(channel)?.(view, args) as Promise<IpcInvokeResult> | undefined,
    has: (channel: string) => handlers.has(channel),
  };
}

describe('IpcRegistry', () => {
  it('enforces sender identity, main frame, window role and exact frame URL', async () => {
    const fake = makeRouter();
    const host = new IpcRegistry(fake.router);
    host.registerWindow(7, 'main');
    host.registerWindow(8, 'quick-note');
    const pageUrl = 'file:///generated/index.html';
    let calls = 0;
    host.handle({
      channel: 'mote:test-op',
      windowRoles: ['main'],
      roleFrameUrls: {main: [pageUrl]},
    }, (_view, args) => { calls++; return args[0]; });

    expect(await fake.invoke('mote:test-op', {senderId: 99, frameIsMain: true, windowRole: 'main', frameUrl: pageUrl}))
      .toEqual({ok: false, denial: 'unknown-sender'});
    expect(await fake.invoke('mote:test-op', {senderId: 7, frameIsMain: false, windowRole: 'main', frameUrl: pageUrl}))
      .toEqual({ok: false, denial: 'subframe'});
    expect(await fake.invoke('mote:test-op', {senderId: 8, frameIsMain: true, windowRole: 'quick-note', frameUrl: pageUrl}))
      .toEqual({ok: false, denial: 'wrong-window'});
    expect(await fake.invoke('mote:test-op', {senderId: 7, frameIsMain: true, windowRole: 'main', frameUrl: 'file:///evil.html'}))
      .toEqual({ok: false, denial: 'wrong-window'});
    expect(calls).toBe(0);

    expect(await fake.invoke('mote:test-op', {senderId: 7, frameIsMain: true, windowRole: 'main', frameUrl: pageUrl}, ['ok']))
      .toEqual({ok: true, value: 'ok'});
    expect(calls).toBe(1);

    host.unregisterWindow(7);
    expect(await fake.invoke('mote:test-op', {senderId: 7, frameIsMain: true, windowRole: 'main', frameUrl: pageUrl}))
      .toEqual({ok: false, denial: 'unknown-sender'});
  });

  it('rejects duplicate channels and drains durable work before running disposers on quit', async () => {
    const fake = makeRouter();
    const host = new IpcRegistry(fake.router);
    host.registerWindow(7, 'main');
    host.handle({channel: 'mote:dup'}, () => 'ok');
    expect(() => host.handle({channel: 'mote:dup'}, () => 'again')).toThrow(/already registered/);

    const order: string[] = [];
    let releaseDrain!: () => void;
    const gate = new Promise<void>(resolve => { releaseDrain = resolve; });
    host.onQuit(async () => {
      order.push('drain-start');
      await gate;
      order.push('drain-end');
    });
    host.defer(() => { order.push('dispose'); });

    const quitting = host.requestQuit();
    expect(host.signal.aborted).toBe(true);
    expect(host.requestQuit()).toBe(quitting);
    expect(await fake.invoke('mote:dup', {senderId:7,frameIsMain:true,windowRole:'main'}))
      .toEqual({ok:false,denial:'closing'});
    expect(() => host.handle({channel: 'mote:late'}, () => 'no')).toThrow(/shutting down/);
    releaseDrain();
    await quitting;
    expect(fake.has('mote:dup')).toBe(false);
    expect(fake.removed).toEqual(['mote:dup']);
    expect(order).toEqual(['drain-start', 'drain-end', 'dispose']);
  });

  it('keeps the closing fence until the last renderer and the durable drains both finish', async () => {
    const fake = makeRouter(), host = new IpcRegistry(fake.router);
    const view = {senderId:7,frameIsMain:true,windowRole:'main'} as const;
    let calls = 0;
    const read = Promise.withResolvers<string>(), closed = Promise.withResolvers<void>();
    host.registerWindow(7,'main');
    for (const channel of ['content-local','get-status','update-status']) {
      host.handle({channel}, () => { calls++; return read.promise; });
    }
    host.onQuit(async () => { await closed.promise; host.unregisterWindow(7); });
    const accepted = fake.invoke('content-local',view);
    const quitting = host.requestQuit();
    read.resolve('already accepted');
    expect(await accepted).toEqual({ok:true,value:'already accepted'});
    for (const channel of ['content-local','get-status','update-status']) {
      expect(await fake.invoke(channel,view)).toEqual({ok:false,denial:'closing'});
    }
    expect(calls).toBe(1);
    expect(fake.removed).toEqual([]);
    closed.resolve();
    await quitting;
    expect(host.windows.size).toBe(0);
    expect(fake.removed).toEqual(['content-local','get-status','update-status']);
  });

  it('electronIpcRouter unwraps ok envelopes and throws on denial', async () => {
    const registered = new Map<string, (event: any, ...args: unknown[]) => unknown>();
    const ipcMain: IpcMainLike = {
      handle(channel, listener) { registered.set(channel, listener); },
      removeHandler(channel) { registered.delete(channel); },
    };
    const host = new IpcRegistry(electronIpcRouter(ipcMain, () => host.windows));
    host.registerWindow(5, 'main');
    host.handle({channel: 'mote:ping'}, (_view, args) => `pong:${args[0]}`);
    const mainFrame = {url: 'file:///generated/index.html'};
    await expect(registered.get('mote:ping')!({sender: {id: 5, mainFrame}, senderFrame: mainFrame}, 'hi')).resolves.toBe('pong:hi');
    await expect(registered.get('mote:ping')!({sender: {id: 99, mainFrame}, senderFrame: mainFrame}, 'hi')).rejects.toThrow('IPC denied: unknown-sender');
  });
});
