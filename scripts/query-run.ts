import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import type {FastifyInstance,InjectOptions} from 'fastify';
import type {QueryResult} from '@mote/shared';
import type {QueryRun} from '../apps/server/src/query-run-types.js';

type Request=(method:'GET'|'POST',path:string,payload?:Record<string,unknown>)=>Promise<unknown>;

/** Use standalone Ask and read the exact turn written by the admitted run. */
export async function runQuery(request:Request,input:Record<string,unknown>,{timeoutMs=300_000}={}){
  const id=randomUUID(),path='/api/query-runs/'+id,deadline=Date.now()+timeoutMs;
  let run=await request('POST','/api/query-runs',{id,input}) as QueryRun;
  while(run.id===id&&run.status==='running'){
    if(Date.now()>=deadline)throw Object.assign(new Error('Ask run did not settle within the wait budget'),{id,code:'query_wait_timeout'});
    await delay(100);
    run=await request('GET',path) as QueryRun;
  }
  if(run.id!==id||run.status!=='completed'||!run.conversationId||!run.turnId){
    throw Object.assign(new Error(run.error?.message??'Ask run did not complete'),{id,code:run.error?.code??'query_incomplete',run});
  }
  const conversation=await request('GET',`/api/conversations/${run.conversationId}?anchor=${run.turnId}`) as {turns:{id:string;result?:QueryResult}[]};
  const result=conversation.turns.find(turn=>turn.id===run.turnId)?.result;
  if(!result)throw Object.assign(new Error('Ask result is unavailable for the admitted turn'),{id,code:'query_result_unavailable'});
  return {...result,conversationId:run.conversationId,turnId:run.turnId,...(run.operationUsage?{operationUsage:run.operationUsage}:{})};
}

export function runInjectedQuery(app:Pick<FastifyInstance,'inject'>,headers:InjectOptions['headers'],input:Record<string,unknown>,options?:{timeoutMs:number}){
  return runQuery(async(method,url,payload)=>{
    const response=await app.inject({method,url,headers,...(payload?{payload}:{})});
    const body:unknown=response.json();
    const expectedStatus=method==='POST'?202:200;
    if(response.statusCode!==expectedStatus)throw Object.assign(new Error(`${method} ${url} returned HTTP ${response.statusCode}`),{httpStatus:response.statusCode,body});
    return body;
  },input,options);
}

/** Let comparison scripts record failed cases and continue with the remaining inputs. */
export async function captureQueryOutcome(query:ReturnType<typeof runQuery>){
  try{return {queryStatus:'completed',body:await query};}
  catch(error){
    if(!(error instanceof Error))throw error;
    const failure=error as Error&{code?:string;httpStatus?:number;body?:unknown;run?:QueryRun};
    return {queryStatus:failure.run?.status??'error',httpStatus:failure.httpStatus,
      body:failure.body??{error:failure.code??'query_transport_failed',reason:failure.run?.error?.reason}};
  }
}
