import {z} from 'zod';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import type {Context,Plugin} from '@deepseek-ai/cordis';
import type {BundledCordisConfig,MotePluginRegistration} from '../plugin-center.js';
import type {BuildSelection} from './plugin-control-store.js';
import {audioConfigDomain} from '../config.js';
import type {ConfigService} from '../config-service.js';
import {StoreError} from '../evidence-store.js';

export const AUXILIARY_ASR_INSTANCE='audio-auxiliary-asr';
export const auxiliaryAsrSelection={
  packageId:'mote.audio-auxiliary-asr',version:'1.0.0',configurationRevision:0,
} as const satisfies BuildSelection;

export interface AuxiliaryAsrConfig {
  readonly enabled:boolean;
  readonly endpoint:string;
  readonly engine:string;
  readonly apiKeyConfigured:boolean;
}

export interface AuxiliaryAsrTranscript {
  readonly engine:string;
  readonly text:string;
  readonly segments?:readonly {startMs:number;endMs:number;text:string}[];
}

export interface AuxiliaryAsrTranscribeInput {
  readonly readOriginal:()=>AsyncIterable<Buffer>;
  readonly sizeBytes:number;
  readonly mimeType:string;
  readonly signal:AbortSignal;
}

export interface AuxiliaryAsrPort {
  state():Promise<AuxiliaryAsrConfig>;
  configure(patch:{enabled?:boolean;endpoint?:string;engine?:string;apiKey?:string|null}):Promise<AuxiliaryAsrConfig>;
  transcribe(input:AuxiliaryAsrTranscribeInput):Promise<AuxiliaryAsrTranscript|null>;
}

const auxResponseSchema=z.object({
  text:z.string().max(4*1024*1024).optional(),
  engine:z.string().max(200).optional(),
  segments:z.array(z.object({
    startMs:z.number().finite().nonnegative(),
    endMs:z.number().finite().nonnegative(),
    text:z.string().max(8000),
  }).strict()).max(50000).optional(),
}).passthrough();

const DEFAULT_AUX_ENGINE='GLM-ASR-Nano-2512-8bit';
const DEFAULT_AUX_ENDPOINT='http://127.0.0.1:9012/transcribe';

/** Optional speech recognition uses the same private profile configuration as Central. */
export function createAuxiliaryAsrPlugin(configService:ConfigService,options?:{fetchImpl?:typeof fetch}){
  let active=true;
  const currentRaw=()=>{
    const dom=configService.current(audioConfigDomain).auxiliaryAsr;
    return {...dom,endpoint:dom.endpoint||DEFAULT_AUX_ENDPOINT,engine:dom.engine||DEFAULT_AUX_ENGINE};
  };

  const state=async():Promise<AuxiliaryAsrConfig>=>{
    const cur=currentRaw();
    return {
      enabled:active&&cur.enabled,
      endpoint:cur.endpoint,
      engine:cur.engine,
      apiKeyConfigured:Boolean(cur.apiKey),
    };
  };

  const configure=async(patch:{enabled?:boolean;endpoint?:string;engine?:string;apiKey?:string|null}):Promise<AuxiliaryAsrConfig>=>{
    const prev=currentRaw();
    let endpoint=prev.endpoint;
    if(patch.endpoint!==undefined){
      const trimmed=patch.endpoint.trim();
      if(trimmed){
        let parsed:URL;
        try{parsed=new URL(trimmed);}catch{throw new StoreError('Auxiliary ASR endpoint must be a valid HTTP(S) URL',400);}
        if(!['http:','https:'].includes(parsed.protocol)||parsed.username||parsed.password){
          throw new StoreError('Auxiliary ASR plugin requires a valid credential-free HTTP(S) endpoint',400);
        }
      }
      endpoint=trimmed||DEFAULT_AUX_ENDPOINT;
    }
    const engine=patch.engine!==undefined?(patch.engine.trim().slice(0,120)||DEFAULT_AUX_ENGINE):prev.engine;
    const apiKey=(patch.apiKey===null||patch.apiKey==='')?'':typeof patch.apiKey==='string'?patch.apiKey:prev.apiKey;
    const enabled=patch.enabled!==undefined?Boolean(patch.enabled):prev.enabled;
    await configService.update(audioConfigDomain.id,{auxiliaryAsr:{enabled,endpoint,engine,apiKey}},configService.revision);
    return state();
  };

  const transcribe=async(input:AuxiliaryAsrTranscribeInput):Promise<AuxiliaryAsrTranscript|null>=>{
    const current=currentRaw();
    const allowed=()=>{
      const live=currentRaw();
      return active&&live.enabled&&live.endpoint===current.endpoint&&live.engine===current.engine&&live.apiKey===current.apiKey;
    };
    if(!active)return null;
    if(!current.enabled||!current.endpoint)return null;
    if(input.sizeBytes<=0||input.sizeBytes>512*1024*1024)return null;
    const apiKey=current.apiKey;
    const headers:Record<string,string>={
      'Content-Type':'application/octet-stream',
      'Content-Length':String(input.sizeBytes),
      'X-Mote-Media-Type':input.mimeType,
      ...(apiKey?{Authorization:`Bearer ${apiKey}`}:{}),
    };
    try{
      const fetcher=options?.fetchImpl??fetch;
      const chunks:Buffer[]=[];
      for await(const chunk of input.readOriginal()){
        input.signal.throwIfAborted();
        chunks.push(chunk);
      }
      if(!allowed())return null;
      input.signal.throwIfAborted();
      const response=await fetcher(current.endpoint,{
        method:'POST',headers,
        body:Buffer.concat(chunks),
        signal:AbortSignal.any([input.signal,AbortSignal.timeout(120_000)]),
      });
      if(!response.ok)return null;
      const maxBytes=8*1024*1024;
      let rawText:string;
      if(response.body){
        const reader=response.body.getReader(),parts:Uint8Array[]=[];let total=0;
        try{
          for(;;){
            const {done,value}=await reader.read();
            if(done)break;
            total+=value.byteLength;
            if(total>maxBytes)return null;
            parts.push(value);
          }
        }finally{reader.releaseLock();}
        rawText=Buffer.concat(parts.map(p=>Buffer.from(p.buffer,p.byteOffset,p.byteLength))).toString('utf8');
      }else{
        rawText=await response.text();
        if(Buffer.byteLength(rawText,'utf8')>maxBytes)return null;
      }
      const parsed=auxResponseSchema.parse(JSON.parse(rawText));
      const text=(parsed.text??parsed.segments?.map(s=>s.text).join('\n')??'').trim();
      if(!text||!allowed())return null;
      return {
        engine:parsed.engine||current.engine,
        text,
        ...(parsed.segments?{segments:parsed.segments}:{}),
      };
    }catch(error){
      if(input.signal.aborted)throw error;
      // Auxiliary ASR failure must never fail primary ASR; gracefully fall back to single-hyp refinement.
      return null;
    }
  };

  const port:AuxiliaryAsrPort=Object.freeze({state,configure,transcribe});
  const cordisPlugin:Plugin<BundledCordisConfig>={
    name:auxiliaryAsrSelection.packageId,
    apply(ctx:Context){
      active=true;
      ctx.effect(()=>()=>{active=false;},`${AUXILIARY_ASR_INSTANCE}:lifecycle`);
    },
  } as Plugin<BundledCordisConfig>;

  const registration:MotePluginRegistration=Object.freeze<MotePluginRegistration>({
    id:AUXILIARY_ASR_INSTANCE,
    packageId:auxiliaryAsrSelection.packageId,
    name:'Auxiliary ASR',
    version:auxiliaryAsrSelection.version,
    defaultEnabled:false,
    seedBuild:false,
    capabilities:[{id:'processing.auxiliary-asr',state:'verified'}],
    cordisPlugin,
    isActive:()=>active,
  });

  return Object.freeze({registration,cordisPlugin,port,selection:auxiliaryAsrSelection});
}

export function registerAuxiliaryAsrRoutes(app:FastifyInstance,port:AuxiliaryAsrPort,authorizeOwner:(req:FastifyRequest)=>void){
  app.get('/api/audio-auxiliary-asr',async req=>{
    authorizeOwner(req);
    return port.state();
  });
  app.post('/api/audio-auxiliary-asr',{bodyLimit:4096},async req=>{
    authorizeOwner(req);
    const body=z.object({
      enabled:z.boolean().optional(),
      endpoint:z.string().max(2000).optional(),
      engine:z.string().max(120).optional(),
      apiKey:z.string().max(4096).nullable().optional(),
    }).strict().parse(req.body);
    return port.configure(body);
  });
}
