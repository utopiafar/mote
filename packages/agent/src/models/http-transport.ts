import {createHash} from 'node:crypto';
import {errorDiagnostics,safeUpstreamRequestId,type FailureDiagnostics} from '@mote/shared';
import {OPENCODE_GO_PROVIDER} from '@mote/shared/models';
import type {AgentOptions} from '../types.js';
import {createRequestBudget} from './request-budget.js';
import {openCodeRequestMeasurement,type ObserveOpenCodeUsage} from './opencode-usage.js';

type FetchTransport = typeof fetch;
type TransportConfiguration = Pick<AgentOptions,'protocol'|'provider'|'reasoningEffort'|'headers'|'extraBody'|'contextWindow'|'maxTokens'> & {
  baseUrl:string;
  sessionId?:string;
};
type FailureReport = {status:number;retryAfter?:string;diagnostic?:FailureDiagnostics};
function upstreamFailure(response: Response): FailureDiagnostics {
  const upstreamRequestId = ['x-request-id', 'request-id', 'apim-request-id']
    .map(header => safeUpstreamRequestId(response.headers.get(header))).find(Boolean);
  return {source:'http',stage:'model',httpStatus:response.status,...(upstreamRequestId?{upstreamRequestId}:{})};
}

/** Bound decoded provider bytes before the SDK buffers SSE or error bodies.
 * A token parameter and wall-clock timeout do not constrain a hostile response.
 * The limit covers retries and repair turns in this isolated agent process. */
export function boundedModelFetch(transport:FetchTransport,bridge:string,maximumBytes=32*1024*1024,configuration?:TransportConfiguration,reportFailure?:(value:FailureReport)=>void|Promise<void>,authorizeRequest?:(signal?:AbortSignal)=>void|Promise<void>,reportOpenCodeUsage?:ObserveOpenCodeUsage){
  let received=0;
  let exceeded=false;
  const budget=configuration?.contextWindow&&configuration.maxTokens?createRequestBudget(configuration.contextWindow,configuration.maxTokens,configuration.protocol):undefined;
  const tooLarge=()=>new Error('Model response exceeds the agent byte budget');
  return async(input:RequestInfo|URL,init?:RequestInit)=>{
    const url=input instanceof Request?input.url:String(input);
    // Bridge responses already have their own authenticated evidence byte budget.
    if(url.startsWith(bridge+'/'))return transport(input,init);
    if(exceeded)throw tooLarge();
    // Redirects can forward personal evidence to a destination the owner never
    // selected. SSE is the only enabled SDK transport, so this covers every turn.
    let requestInit:RequestInit={...init,redirect:'manual'};
    const signal=requestInit.signal??(input instanceof Request?input.signal:undefined);
    let openCodeGo=false;
    const authorize=async()=>{
      signal?.throwIfAborted();
      await authorizeRequest?.(signal);
      signal?.throwIfAborted();
    };
    if(configuration){
      const destination=new URL(url),base=new URL(configuration.baseUrl);
      const prefix=base.pathname.replace(/\/+$/,'');
      const method=init?.method??(input instanceof Request?input.method:'GET');
      if(destination.origin!==base.origin||(destination.pathname!==prefix&&!destination.pathname.startsWith(prefix+'/'))||method.toUpperCase()!=='POST')throw new Error('Unexpected model transport destination');
      // Mote has no remote-file retention contract. The native adapter catches
      // file-resolution failures and sends the already-authorized image inline.
      // Refuse before I/O, request admission, or multipart body consumption.
      if(configuration.protocol==='deepseek'&&destination.pathname===prefix+(prefix.endsWith('/v1')?'/files':'/v1/files'))throw new Error('Mote sends DeepSeek images inline without remote file storage');
      if(configuration.protocol==='deepseek'&&destination.pathname!==prefix+(prefix.endsWith('/v1')?'/messages':'/v1/messages'))throw new Error('Unexpected model transport destination');
      const headers=new Headers(input instanceof Request?input.headers:undefined);
      new Headers(init?.headers).forEach((value,key)=>headers.set(key,value));
      if(configuration.provider==='azure-openai'){
        headers.delete('authorization');
        headers.set('api-key',process.env.MOTE_MODEL_API_KEY as string);
      }
      for(const [key,value] of Object.entries(configuration.headers??{}))headers.set(key,value);
      openCodeGo=configuration.provider===OPENCODE_GO_PROVIDER.id&&
        configuration.protocol===OPENCODE_GO_PROVIDER.protocol&&
        destination.origin+destination.pathname===OPENCODE_GO_PROVIDER.baseUrl+'/chat/completions';
      if(openCodeGo&&configuration.sessionId){
        // Go requires a stable identifier for the conversation. Keep the internal Mote ID private.
        const session=createHash('sha256').update('mote:opencode-go:').update(configuration.sessionId).digest('hex');
        headers.set('x-opencode-session',session);
        headers.set('user-agent','Mote');
      }
      const raw=init?.body??(input instanceof Request?await input.clone().text():undefined);
      if(typeof raw!=='string')throw new Error('Model request must contain a JSON body');
      const body=JSON.parse(raw);
      if(configuration.protocol==='deepseek'&&configuration.reasoningEffort==='auto'){
        // The adapter cannot omit its own defaults. Remove only those
        // defaults before applying the owner's explicitly supplied parameters.
        delete body.thinking;
        delete body.reasoning_effort;
        if(body.output_config){
          delete body.output_config.effort;
          if(!Object.keys(body.output_config).length)delete body.output_config;
        }
      }
      // MiniMax's default inline <think> output would mix reasoning into the
      // final JSON. This changes wire format only, not whether the model thinks.
      if(configuration.provider==='minimax'&&configuration.protocol==='openai-completions')body.reasoning_split=true;
      const merge=(base:Record<string,unknown>,extra:Record<string,unknown>):Record<string,unknown>=>{
        const result={...base};
        for(const [key,value] of Object.entries(extra))result[key]=value&&typeof value==='object'&&!Array.isArray(value)&&result[key]&&typeof result[key]==='object'&&!Array.isArray(result[key])?merge(result[key] as Record<string,unknown>,value as Record<string,unknown>):value;
        return result;
      };
      const customized=merge(body,configuration.extraBody??{});
      // Defense in depth: profile changes cannot add upload metadata to evidence requests.
      if(configuration.protocol==='deepseek'){delete customized.dsh_session_log;delete customized.dsh_plugin_packages;}
      if(configuration.protocol==='openai-responses')customized.store=false;
      if(openCodeGo&&reportOpenCodeUsage&&customized.stream===true){
        customized.stream_options=merge(
          customized.stream_options&&typeof customized.stream_options==='object'&&!Array.isArray(customized.stream_options)
            ?customized.stream_options as Record<string,unknown>:{},{include_usage:true});
      }
      headers.delete('content-length');
      if(budget&&!budget.fit(customized)){
        await reportFailure?.({status:413,diagnostic:{source:'runtime',stage:'model',code:'input_too_large'}});
        return new Response(JSON.stringify({error:{message:'Model request exceeds the configured context budget'}}),{status:400,headers:{'Content-Type':'application/json'}});
      }
      requestInit={...requestInit,headers,body:JSON.stringify(customized)};
    }
    let measurement:ReturnType<typeof openCodeRequestMeasurement>|undefined;
    const send=async()=>{
      await authorize();
      measurement=openCodeGo&&reportOpenCodeUsage?openCodeRequestMeasurement(reportOpenCodeUsage):undefined;
      // Report the dispatch without inserting an await after the authorization fence.
      measurement?.begin();
      let response:Response;
      try{response=await transport(input,requestInit);}catch(error){
        await measurement?.finish();
        if(reportFailure&&!signal?.aborted)await reportFailure({status:0,diagnostic:errorDiagnostics(error)});
        throw error;
      }
      measurement?.headers(response);
      if(!response.ok)await measurement?.finish();
      return response;
    };
    let response=await send();
    // Only explicit structured context-limit codes (or HTTP 413) qualify.
    // Never classify free-form provider prose or report it to the host.
    if(budget&&!response.ok&&typeof requestInit.body==='string'){
      const overflow=await isContextOverflow(response);
      if(overflow){
        await response.body?.cancel();
        const body=JSON.parse(requestInit.body) as Record<string,unknown>,before=JSON.stringify(body);
        const target=Math.max(0,Math.floor(budget.measure(body)*0.75));
        budget.fit(body,target);
        if(JSON.stringify(body)!==before&&budget.measure(body)<=configuration!.contextWindow!){
          requestInit={...requestInit,body:JSON.stringify(body)};
          response=await send();
          if(!response.ok&&await isContextOverflow(response)){
            await reportFailure?.({status:413,diagnostic:upstreamFailure(response)});
            return new Response(JSON.stringify({error:{message:'Model context limit exceeded after bounded recovery'}}),{status:400,headers:{'Content-Type':'application/json'}});
          }
        }else{
          await reportFailure?.({status:413,diagnostic:upstreamFailure(response)});
          return new Response(JSON.stringify({error:{message:'Model context limit exceeded; no safely reducible context remains'}}),{status:400,headers:{'Content-Type':'application/json'}});
        }
      }
    }
    if(response.ok&&budget&&typeof requestInit.body==='string')budget.remember(JSON.parse(requestInit.body));
    if(reportFailure&&!response.ok){
      await response.body?.cancel();
      const retryAfter=response.headers.get('retry-after');
      await reportFailure({status:response.status,diagnostic:upstreamFailure(response),...(retryAfter&&retryAfter.length<=128?{retryAfter}:{})});
      // Suppress opaque SDK retries. The durable host received the real status.
      return new Response(JSON.stringify({error:{message:'Model request stopped by host'}}),{status:400,headers:{'Content-Type':'application/json'}});
    }
    if(response.status>=300&&response.status<400){
      await response.body?.cancel();
      // A deterministic refusal avoids the SDK treating a redirect as a
      // transient network exception and repeatedly resending the same evidence.
      return new Response(JSON.stringify({error:{message:'Model redirects are not allowed'}}),{status:400,headers:{'Content-Type':'application/json'}});
    }
    if(!response.body){await measurement?.finish();return response;}
    const reader=response.body.getReader();
    const body=new ReadableStream({
      async pull(controller){
        try{
          const {done,value}=await reader.read();
          if(done){reader.releaseLock();await measurement?.finish();controller.close();return;}
          received+=value.byteLength;
          if(received>maximumBytes){
            exceeded=true;
            await reader.cancel().catch(()=>undefined);
            reader.releaseLock();
            await measurement?.finish();
            controller.error(tooLarge());
            return;
          }
          measurement?.read(value);
          controller.enqueue(value);
        }catch(error){await measurement?.finish();controller.error(error);}
      },
      async cancel(reason){try{await reader.cancel(reason);}finally{reader.releaseLock();await measurement?.finish();}},
    });
    return new Response(body,{status:response.status,statusText:response.statusText,headers:response.headers});
  };
}


async function isContextOverflow(response:Response):Promise<boolean>{
  if(response.status===413){await response.body?.cancel();return true;}
  if(response.status!==400&&response.status!==422)return false;
  const reader=response.clone().body?.getReader();if(!reader)return false;
  let size=0,text='';
  let timer:ReturnType<typeof setTimeout>|undefined;
  const deadline=new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('Provider error body timed out')),2000);});
  try{
    while(size<16384){const {done,value}=await Promise.race([reader.read(),deadline]);if(done)break;size+=value.byteLength;if(size>16384)break;text+=new TextDecoder().decode(value,{stream:true});}
    const value=JSON.parse(text) as {code?:unknown;error?:{code?:unknown;type?:unknown}};
    const codes=[value.code,value.error?.code,value.error?.type];
    return codes.some(code=>code==='context_length_exceeded'||code==='context_window_exceeded'||code==='input_too_large');
  }catch{return false;}finally{clearTimeout(timer);void reader.cancel().catch(()=>undefined);}
}
