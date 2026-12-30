import type {QueryInput} from '@mote/agent';
import type {QueryResult} from '@mote/shared';

// Agent validators receive detached candidates. Fold validated review
// findings into the domain answer only after the same invocation succeeds.
// A retry, cancellation or concurrent request cannot reuse this state.
type Fold={runId:string;answer:string;merged:string};
const folds=new WeakMap<QueryInput,Fold>();
export function retainReview(input:QueryInput,final:Pick<Fold,'runId'|'answer'>,merged:string){
 folds.set(input,{runId:final.runId,answer:final.answer,merged});
}
export async function executeReview(request:QueryInput,query:(input:QueryInput)=>Promise<QueryResult>){
 const input={...request};
 try{
  const result=await query(input),fold=folds.get(input);
  if(!fold||fold.runId!==result.runId||fold.answer!==result.answer)return result;
  // Preserve the original run's read ledger, dependencies and source pins.
  return {...result,answer:fold.merged};
 }finally{folds.delete(input);}
}
