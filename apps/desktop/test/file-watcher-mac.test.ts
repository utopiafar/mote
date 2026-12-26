import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { FileWatcher, type FileWatchEvent, type WatchTarget } from '../src/file-watcher';

// Drive both native inputs independently, including on hosts without the addon.
// The generated write in file-watcher.test.ts uses the real platform backend.
vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

let target: WatchTarget;
let helper: string;
let watcher: FileWatcher;
let events: FileWatchEvent[];
const stop = vi.fn();
const watch = vi.fn((_path: string, _listener: (path: string, flags: number) => void) => stop);

beforeEach(async () => {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'mote-mac-watch-')));
  target = { sourceId: 'local-generated', path };
  helper = join(path, 'mote-helper');
  events = [];
  watcher = new FileWatcher(event => events.push(event), 'darwin', {
    developmentHelper: helper,
    loadFsevents: async () => ({ constants: { ItemRemoved: 1, ItemRenamed: 2 }, watch }),
  });
});

afterEach(async () => {
  watcher.close();
  vi.clearAllMocks();
  await rm(target.path, { recursive: true, force: true });
});

it('keeps one recursive stream without a startup error before the Swift helper is built', async () => {
  await watcher.setTargets([target]);
  await watcher.setTargets([target]);
  expect(spawn).not.toHaveBeenCalled();
  expect(watch).toHaveBeenCalledExactlyOnceWith(target.path, expect.any(Function));
  expect(events).toEqual([]);
  const emit = watch.mock.calls[0]![1], path = join(target.path, 'nested', 'fixture.txt');
  emit(path, 0);
  emit(path, 2);
  await watcher.setTargets([]);
  expect(stop).toHaveBeenCalledTimes(1);
  emit(path, 1); // Queued callback from the retired stream.
  expect(events).toEqual(['change', 'rename'].map(kind => ({
    sourceId: target.sourceId, root: target.path, backend: 'fsevents', path, kind,
  })));
});

it('reports a failed recursive subscription even in an unbuilt checkout', async () => {
  watch.mockImplementationOnce(() => { throw new Error('generated FSEvents failure'); });
  await watcher.setTargets([target]);
  expect(events).toEqual([{ sourceId: target.sourceId, root: target.path, backend: 'fsevents', kind: 'error' }]);
  expect(spawn).not.toHaveBeenCalled();
});

it('reports a helper startup failure and still owns the recursive stream until close', async () => {
  await writeFile(helper, 'generated helper placeholder');
  vi.mocked(spawn).mockImplementationOnce(() => { throw new Error('generated spawn failure'); });
  await watcher.setTargets([target]);
  expect(events).toEqual([{ sourceId: target.sourceId, root: target.path, backend: 'fsevents', kind: 'error' }]);
  await watcher.setTargets([target]);
  expect(watch).toHaveBeenCalledTimes(1);
  expect(stop).not.toHaveBeenCalled();
  watcher.close();
  expect(stop).toHaveBeenCalledTimes(1);
});

it('waits for vnode registration, delivers changes and reports helper loss without replacing FSEvents', async () => {
  await writeFile(helper, 'generated helper placeholder');
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn() });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcess);
  const request = new Promise<{ id: number; path: string }>(resolve => {
    child.stdin.once('data', line => resolve(JSON.parse(line.toString())));
  });
  let armed = false;
  const opening = watcher.setTargets([target]).then(() => { armed = true; });
  const { id, path } = await request;
  expect(path).toBe(target.path);
  expect(spawn).toHaveBeenCalledWith(helper, ['watch-roots'], expect.any(Object));
  expect(armed).toBe(false);
  child.stdout.write(`ready ${id}\n`);
  await opening;
  expect(events).toEqual([]);
  child.stdout.write(`change ${id}\n`);
  child.emit('exit', 1);
  await watcher.setTargets([target]);
  expect(watch).toHaveBeenCalledTimes(1);
  watch.mock.calls[0]![1](join(path, 'generated.txt'), 0);
  expect(events.map(event => event.kind)).toEqual(['change', 'error', 'change']);
  watcher.close();
  expect(stop).toHaveBeenCalledTimes(1);
});
