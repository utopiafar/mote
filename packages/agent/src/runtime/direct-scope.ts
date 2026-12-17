import type {
  Awaitable,
  PluginScope,
  ScopeIdentity,
  ServiceBinding,
  ServiceLease,
  ServiceRef,
} from '@mote/shared/plugin-contracts';

export interface DirectScope extends PluginScope {
  stop(reason?: unknown): void;
  close(): Promise<void>;
}

class ScopeStoppedError extends DOMException {
  readonly kind = 'scope_stopped' as const;
  constructor(message = 'Runtime scope stopped') {
    super(message, 'AbortError');
  }
}

const defaultScopeStop = () => new ScopeStoppedError();

/** Minimal per-run abort and LIFO cleanup scope without a Cordis/PluginHost container. */
export function createDirectScope(identity: ScopeIdentity): DirectScope {
  const controller = new AbortController();
  const disposers: Array<() => Awaitable<void>> = [];
  let disposed = false;
  let closing: Promise<void> | undefined;

  const stop = (reason: unknown = defaultScopeStop()) => {
    if (!controller.signal.aborted) controller.abort(reason);
  };

  const assertCurrent = () => {
    if (controller.signal.aborted) throw controller.signal.reason;
    if (disposed) throw new DOMException('Runtime scope is closed', 'AbortError');
  };

  const defer = (dispose: () => Awaitable<void>) => {
    if (disposed) throw new DOMException('Runtime scope is closed', 'AbortError');
    disposers.push(dispose);
  };

  const close = () => {
    if (closing) return closing;
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    closing = new Promise<void>((done, failed) => {
      resolve = done;
      reject = failed;
    });
    // Publish the promise before abort listeners can re-enter close().
    void (async () => {
      stop();
      const errors: unknown[] = [];
      while (disposers.length) {
        try {
          await disposers.pop()!();
        } catch (error) {
          errors.push(error);
        }
      }
      disposed = true;
      if (errors.length) throw new AggregateError(errors, 'Runtime scope disposal failed');
    })().then(resolve, reject);
    return closing;
  };

  return {identity, signal: controller.signal, assertCurrent, defer, stop, close};
}

/** Static frozen binding metadata for direct Host-owned runtime/model/output instances. */
export function createDirectBinding(
  service: ServiceRef,
  scope: ScopeIdentity,
  contributionId = service.id,
  revision = 0,
): ServiceBinding {
  return Object.freeze({
    service: Object.freeze({id: service.id, apiVersion: service.apiVersion}),
    provider: Object.freeze({scope, contributionId}),
    revision,
  });
}

/** Lightweight direct ServiceLease without Cordis context or Proxy indirection. */
export function createDirectLease<T>(
  value: T,
  binding: ServiceBinding,
  ownerSignal?: AbortSignal,
): ServiceLease<T> {
  const releaseController = new AbortController();
  const signal = ownerSignal ? AbortSignal.any([ownerSignal, releaseController.signal]) : releaseController.signal;
  let released = false;
  let releasing: Promise<void> | undefined;

  const assertCurrent = () => {
    if (ownerSignal?.aborted) {
      throw ownerSignal.reason ?? new DOMException('Service owner is closed', 'AbortError');
    }
    if (released || releaseController.signal.aborted) {
      throw new DOMException('Service lease is released', 'AbortError');
    }
  };

  return Object.freeze({
    binding,
    signal,
    assertCurrent,
    get value() {
      assertCurrent();
      return value;
    },
    release() {
      released = true;
      if (!releaseController.signal.aborted) {
        releaseController.abort(new DOMException('Service lease is released', 'AbortError'));
      }
      return releasing ??= Promise.resolve();
    },
  });
}
