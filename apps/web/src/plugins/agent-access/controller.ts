/** The inspector owns its tab, scope and deep-linked run across hash changes. */
export type AgentAccessTab = 'catalog' | 'startup' | 'input';

export interface AgentAccessState {
  readonly tab: AgentAccessTab;
  readonly deviceId: string;
  readonly after: string;
  readonly before: string;
  readonly runId: string;
}

export interface AgentAccessScope {
  readonly deviceId?: string;
  readonly after?: string;
  readonly before?: string;
}

export interface AgentAccessSnapshot extends AgentAccessState {
  readonly scope: AgentAccessScope;
  readonly scopeKey: string;
}

export interface AgentAccessControllerOptions {
  readonly window?: Window;
}

const scopeOf = (state: AgentAccessState): AgentAccessScope => ({
  ...(state.deviceId ? { deviceId: state.deviceId } : {}),
  ...(state.after ? { after: new Date(state.after).toISOString() } : {}),
  ...(state.before ? { before: new Date(state.before).toISOString() } : {}),
});

/** Hash-backed page controller. activate subscribes to the route; the page
 * only renders the snapshot and calls update(). */
export class AgentAccessController {
  readonly #window?: Window;
  readonly #listeners = new Set<() => void>();
  #state: AgentAccessState;
  #snapshot: AgentAccessSnapshot;
  #started = false;
  #disposed = false;

  constructor(options: AgentAccessControllerOptions = {}) {
    this.#window = options.window ?? (typeof window === 'undefined' ? undefined : window);
    this.#state = {deviceId: '', after: '', before: '', ...this.#route()};
    this.#snapshot = this.#buildSnapshot();
  }

  getSnapshot = (): AgentAccessSnapshot => this.#snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };

  start(): void {
    if (this.#started || this.#disposed) return;
    this.#started = true;
    this.#window?.addEventListener('hashchange', this.#onHash);
  }

  stop(): void {
    if (!this.#started) return;
    this.#started = false;
    this.#window?.removeEventListener('hashchange', this.#onHash);
  }

  dispose(): void {
    if (this.#disposed) return;
    this.stop();
    this.#disposed = true;
    this.#listeners.clear();
  }

  update(patch: Partial<AgentAccessState>): void {
    if (this.#disposed) return;
    this.#state = { ...this.#state, ...patch };
    this.#snapshot = this.#buildSnapshot();
    this.#emit();
  }

  #route(): Pick<AgentAccessState,'runId'|'tab'> {
    const query = new URLSearchParams(this.#window?.location.hash.split('?')[1] ?? '');
    const candidate = query.get('runId')?.trim() ?? '';
    const runId = candidate.length <= 200 && query.getAll('runId').length === 1 ? candidate : '';
    const tab = query.get('tab');
    return {runId, tab: !runId && (tab === 'catalog' || tab === 'startup') ? tab : 'input'};
  }

  #onHash = (): void => {
    if (this.#started) this.update(this.#route());
  };

  #buildSnapshot(): AgentAccessSnapshot {
    const scope = scopeOf(this.#state);
    return { ...this.#state, scope, scopeKey: JSON.stringify(scope) };
  }

  #emit(): void {
    for (const listener of this.#listeners) listener();
  }
}

export function createAgentAccessController(options: AgentAccessControllerOptions = {}): AgentAccessController {
  return new AgentAccessController(options);
}
