import {act} from 'react';

// React's act cannot see in-flight Central I/O. Track only the actual request
// so a test can still delay delivery, revoke access and then release a reply.
export function centralRequests() {
  const pending = new Set<Promise<unknown>>();
  async function track<T>(path: string, request: PromiseLike<T>) {
    // The event stream stays open for the lifetime of the subscription.
    if (path === '/api/events') return await request;
    const work = Promise.resolve(request);
    pending.add(work);
    try {return await work;}
    finally {pending.delete(work);}
  }
  async function flush() {
    do {
      await act(async () => {await Promise.all([...pending]);});
    } while (pending.size);
  }
  return {track, flush};
}
