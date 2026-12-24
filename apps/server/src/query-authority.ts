import {AsyncLocalStorage} from 'node:async_hooks';

// The Agent's synchronous context callback can check cancellation immediately.
// Keep the database checks on the server's awaited model and CLI boundaries.
type Guard=()=>Promise<void>;
const guards=new AsyncLocalStorage<readonly Guard[]>();
export function withQueryAuthority<T>(guard:Guard,run:()=>Promise<T>){
  return guards.run([...(guards.getStore()??[]),guard],run);
}

export async function assertQueryAuthority(){
  // A guard may validate additional evidence via the same authority. Those
  // nested checks must not recursively re-enter the guard currently running.
  for(const guard of guards.getStore()??[])await guards.run([],guard);
}
