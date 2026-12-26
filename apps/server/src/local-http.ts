import {Agent as HttpAgent,request as httpRequest,type IncomingHttpHeaders,type IncomingMessage} from 'node:http';
import {Agent as HttpsAgent,request as httpsRequest} from 'node:https';
import {once} from 'node:events';
import {ProviderFailure,providerHttpFailure} from '@mote/shared';
import {StoreError} from './evidence-store.js';

export function isLoopback(endpoint:string){try{return ['127.0.0.1','localhost','[::1]'].includes(new URL(endpoint).hostname);}catch{return false;}}

const httpAgent=new HttpAgent({keepAlive:false});
const httpsAgent=new HttpsAgent({keepAlive:false});
export async function requestLocalJson(endpoint:string|URL,input:{method?:'GET'|'POST'|'DELETE';headers?:Record<string,string>;body?:AsyncIterable<Buffer>;signal:AbortSignal;limit?:number;requireOfflineExecution?:boolean;onRequest?:()=>void|Promise<void>;onResponseHeaders?:(headers:IncomingHttpHeaders)=>void|Promise<void>}):Promise<unknown>{
  const url=new URL(endpoint),headers=input.headers??{},limit=input.limit??32*1024*1024;
  if(!['http:','https:'].includes(url.protocol))throw new StoreError('Local processing requires an HTTP(S) endpoint',409);
  const request=url.protocol==='https:'?httpsRequest:httpRequest,agent=url.protocol==='https:'?httpsAgent:httpAgent;
  input.signal.throwIfAborted();
  await input.onRequest?.();
  input.signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const rejected=new AbortController(),bodySignal=AbortSignal.any([input.signal,rejected.signal]);
    let responseOwned=false,settled=false,transportError:unknown,responseStream:IncomingMessage|undefined;
    const settleReject=(error:unknown)=>{if(settled)return;settled=true;rejected.abort(error);reject(error);};
    const recordTransportError=(error:unknown)=>{transportError??=error;};
    const outgoing=request(url,{method:input.method??'GET',headers,signal:input.signal,agent},async incoming=>{
      responseOwned=true;responseStream=incoming;
      const onIncomingError=(error:unknown)=>{recordTransportError(error);};
      incoming.on('error',onIncomingError);
      try{
        if((incoming.statusCode??0)<200||(incoming.statusCode??0)>=300){
          const failure=new ProviderFailure({...providerHttpFailure(incoming.statusCode??502,String(incoming.headers['retry-after']??'')),...(incoming.headers['x-mote-execution-started']==='false'?{executionStarted:false as const}:{})},undefined,{source:'http',httpStatus:incoming.statusCode??502});
          // A local worker can reject before consuming the upload. Stop reading
          // the original and preserve that typed response instead of replacing
          // it with a later request-body EPIPE/ECONNRESET failure while async
          // header hooks settle.
          rejected.abort(failure);incoming.destroy();outgoing.destroy();
          await input.onResponseHeaders?.(incoming.headers);
          throw failure;
        }
        await input.onResponseHeaders?.(incoming.headers);
        incoming.off('error',onIncomingError);
        if(transportError)throw transportError;
        input.signal.throwIfAborted();
        const chunks:Buffer[]=[];let length=0;
        try{
          for await(const chunk of incoming){length+=chunk.length;if(length>limit)throw new StoreError('Processing response exceeds limit',502);chunks.push(chunk);}
        }catch(error){
          if(transportError)throw transportError;
          if(input.signal.aborted)input.signal.throwIfAborted();
          throw error;
        }
        if(transportError)throw transportError;
        input.signal.throwIfAborted();
        const parsed=JSON.parse(Buffer.concat(chunks,length).toString('utf8'));
        settled=true;
        resolve(parsed);
      }catch(error){
        rejected.abort(error);
        if(!incoming.listenerCount('error'))incoming.on('error',()=>{});
        incoming.destroy();outgoing.destroy();
        settleReject(error);
      }
    });
    outgoing.on('error',error=>{
      if(rejected.signal.aborted)return;
      if(responseOwned){recordTransportError(error);return;}
      settleReject(error);
    });
    void (async()=>{
      let sent=0;
      if(input.body)for await(const chunk of input.body){if(rejected.signal.aborted)return;bodySignal.throwIfAborted();sent+=chunk.length;if(!outgoing.write(chunk))await once(outgoing,'drain',{signal:bodySignal});}
      if(rejected.signal.aborted)return;
      if(headers['Content-Length']!==undefined&&sent!==Number(headers['Content-Length']))throw new StoreError('Local upload size changed',409);
      outgoing.end();
    })().catch(error=>{
      if(rejected.signal.aborted)return;
      if(responseOwned){recordTransportError(error);outgoing.destroy();responseStream?.destroy();return;}
      settleReject(error);
      outgoing.destroy();
    });
  });
}
