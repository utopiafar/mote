import type {Api} from '../../api';
import type {QueryRun} from './QueryProgress';

export type QueryRunStreamEvent =
  | {readonly type: 'snapshot'; readonly status: QueryRun['status']; readonly text: string; readonly events: QueryRun['events']}
  | {readonly type: 'progress'; readonly event: QueryRun['events'][number]}
  | {readonly type: 'delta'; readonly delta: string}
  | {readonly type: 'reset'}
  | {readonly type: 'done'; readonly run: QueryRun};

export interface QueryRunStreamHandlers {
  readonly onSnapshot?: (event: Extract<QueryRunStreamEvent, {type: 'snapshot'}>) => void;
  readonly onDelta?: (delta: string) => void;
  readonly onReset?: () => void;
  readonly onProgress?: (event: Extract<QueryRunStreamEvent, {type: 'progress'}>['event']) => void;
  readonly onDone?: (run: QueryRun) => void;
}

/** Parse SSE text frames incrementally into typed QueryRunStreamEvent records. */
export function createSseEventParser(onEvent: (event: QueryRunStreamEvent) => void) {
  let buffer = '';
  let dataLines: string[] = [];

  const flush = () => {
    if (!dataLines.length) return;
    const raw = dataLines.join('\n');
    dataLines = [];
    try {
      const parsed = JSON.parse(raw) as QueryRunStreamEvent;
      if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') {
        onEvent(parsed);
      }
    } catch {
      // Ignore malformed keepalive or diagnostic payloads.
    }
  };

  return {
    feed(chunk: string) {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        if (!line) {
          flush();
          continue;
        }
        if (line.startsWith(':')) continue;
        if (line.startsWith('data:')) {
          const payload = line.slice(5);
          dataLines.push(payload.startsWith(' ') ? payload.slice(1) : payload);
        }
      }
    },
    end() {
      if (buffer.trim()) {
        const line = buffer.replace(/\r$/, '');
        buffer = '';
        if (line.startsWith('data:')) {
          const payload = line.slice(5);
          dataLines.push(payload.startsWith(' ') ? payload.slice(1) : payload);
        }
      }
      flush();
    },
  };
}

/** Subscribe to a live running query's SSE token stream. Falls back silently
 * to existing polling when the server or test harness does not expose SSE. */
export async function openQueryRunStream(
  api: Api,
  runId: string,
  handlers: QueryRunStreamHandlers,
  signal: AbortSignal,
): Promise<void> {
  if (typeof api.raw !== 'function' || signal.aborted) return;
  let response: Response;
  try {
    response = await api.raw('/api/query-runs/' + encodeURIComponent(runId) + '/stream', {
      signal,
      headers: {Accept: 'text/event-stream'},
    });
  } catch {
    return;
  }
  const contentType = response.headers.get('content-type') ?? '';
  if (!response.body || !contentType.includes('text/event-stream')) {
    await response.body?.cancel().catch(() => {});
    return;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let finished = false;
  const parser = createSseEventParser(event => {
    if (signal.aborted) return;
    if (event.type === 'snapshot') handlers.onSnapshot?.(event);
    else if (event.type === 'delta') handlers.onDelta?.(event.delta);
    else if (event.type === 'reset') handlers.onReset?.();
    else if (event.type === 'progress') handlers.onProgress?.(event.event);
    else if (event.type === 'done') {
      finished = true;
      handlers.onDone?.(event.run);
    }
  });
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      parser.feed(decoder.decode(value, {stream: true}));
      if (finished || signal.aborted) break;
    }
    const tail = decoder.decode();
    if (tail && !finished && !signal.aborted) parser.feed(tail);
    if (!finished && !signal.aborted) parser.end();
  } catch {
    // Abort or stream drop falls back cleanly to receipt polling.
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
