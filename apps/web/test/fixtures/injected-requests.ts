import {act} from 'react';
import type {Api} from '../../src/api.js';

const requests=new WeakMap<Api,Set<Promise<unknown>>>();

/** Wait for the HTTP responses the mounted component actually requested.
 * The long-lived operations feed is independent of those responses. */
export function trackRequests(api:Api){
  const pending=new Set<Promise<unknown>>();
  const request=api.request.bind(api);
  requests.set(api,pending);
  api.request=<T>(path:string,init?:RequestInit)=>{
    const result=request<T>(path,init);
    if(!path.startsWith('/api/operations/changes')){
      pending.add(result);
      const finished=()=>pending.delete(result);
      void result.then(finished,finished);
    }
    return result;
  };
  return api;
}

export async function settleRequests(api:Api){
  const pending=requests.get(api);
  while(pending?.size)await act(async()=>{await Promise.allSettled([...pending]);});
}
