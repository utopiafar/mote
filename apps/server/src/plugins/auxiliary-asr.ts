import {z} from 'zod';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import type {ManifestContribution} from '@mote/plugin-api';
import {serviceContract,type PluginLifecycle,type ServiceContract,type StopReason} from '@mote/plugin-api/contracts';
import type {HostPluginContext} from '@mote/plugin-host';
import type {TrustedPluginBuild} from '../plugin-center.js';
import type {BuildSelection} from './plugin-control-store.js';
import {StoreError,type EvidenceStore as Store} from '../evidence-store.js';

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
  state():AuxiliaryAsrConfig;
  configure(patch:{enabled?:boolean;endpoint?:string;engine?:string;apiKey?:string|null}):AuxiliaryAsrConfig;
  transcribe(input:AuxiliaryAsrTranscribeInput):Promise<AuxiliaryAsrTranscript|null>;
}

export const auxiliaryAsrContract:ServiceContract<AuxiliaryAsrPort>=serviceContract<AuxiliaryAsrPort>('mote.audio-auxiliary-asr','1');
export const auxiliaryAsrContribution={
  id:'audio-auxiliary-asr',version:auxiliaryAsrSelection.version,surface:'processing',runtime:'host',
  provides:[{kind:'service',id:auxiliaryAsrContract.id,apiVersion:auxiliaryAsrContract.apiVersion,cardinality:'single'}],
} as const satisfies ManifestContribution;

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

function installAuxAsrSchema(store:Store){
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS audio_auxiliary_asr_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
}

/** Optional pluggable Auxiliary Dual-ASR plugin slot (default OFF).
 * When enabled and pointed at a local, LAN, or private ASR worker (e.g., GLM-ASR-Nano-2512-8bit),
 * supplies an independent second acoustic hypothesis for Combo-3 Dual-ASR fusion. */
export function createAuxiliaryAsrPlugin(store:Store,options?:{fetchImpl?:typeof fetch}){
  installAuxAsrSchema(store);
  let active=true;
  const get=(key:string)=>((store.db.prepare('SELECT value FROM audio_auxiliary_asr_config WHERE key=?').get(key) as {value:string}|undefined)?.value);
  const set=(key:string,value:string)=>{store.db.prepare('INSERT INTO audio_auxiliary_asr_config(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,value);};
  const del=(key:string)=>{store.db.prepare('DELETE FROM audio_auxiliary_asr_config WHERE key=?').run(key);};

  const state=():AuxiliaryAsrConfig=>({
    enabled:active&&get('enabled')==='true',
    endpoint:get('endpoint')||DEFAULT_AUX_ENDPOINT,
    engine:get('engine')||DEFAULT_AUX_ENGINE,
    apiKeyConfigured:Boolean(get('apiKey')),
  });

  const configure=(patch:{enabled?:boolean;endpoint?:string;engine?:string;apiKey?:string|null}):AuxiliaryAsrConfig=>{
    if(patch.endpoint!==undefined){
      const trimmed=patch.endpoint.trim();
      if(trimmed){
        let parsed:URL;
        try{parsed=new URL(trimmed);}catch{throw new StoreError('Auxiliary ASR endpoint must be a valid HTTP(S) URL',400);}
        if(!['http:','https:'].includes(parsed.protocol)||parsed.username||parsed.password){
          throw new StoreError('Auxiliary ASR plugin requires a valid credential-free HTTP(S) endpoint',400);
        }
      }
      set('endpoint',trimmed||DEFAULT_AUX_ENDPOINT);
    }
    if(patch.engine!==undefined)set('engine',patch.engine.trim().slice(0,120)||DEFAULT_AUX_ENGINE);
    if(patch.apiKey===null||patch.apiKey==='')del('apiKey');
    else if(typeof patch.apiKey==='string')set('apiKey',patch.apiKey);
    if(patch.enabled!==undefined)set('enabled',patch.enabled?'true':'false');
    return state();
  };

  const transcribe=async(input:AuxiliaryAsrTranscribeInput):Promise<AuxiliaryAsrTranscript|null>=>{
    const current=state();
    if(!current.enabled||!current.endpoint)return null;
    if(input.sizeBytes<=0||input.sizeBytes>512*1024*1024)return null;
    const apiKey=get('apiKey');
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
      if(!text)return null;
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
  const factory=(context:HostPluginContext):PluginLifecycle=>{
    let disposed=false;
    const scope=context.scope;
    const stop=(_reason?:StopReason)=>{active=false;};
    const dispose=()=>{if(disposed)return;disposed=true;active=false;};
    scope.defer(dispose);
    return {
      prepare(){scope.assertCurrent();},
      start(){
        scope.assertCurrent();
        if(!disposed){
          context.provide(auxiliaryAsrContribution.id,auxiliaryAsrContract,port);
          active=true;
        }
      },
      quiesce(){active=false;},
      stop,
      dispose,
    };
  };

  const build:TrustedPluginBuild=Object.freeze({
    packageId:auxiliaryAsrSelection.packageId,
    version:auxiliaryAsrSelection.version,
    replacement:'hot',
    contribution:auxiliaryAsrContribution,
    factory,
  });

  return Object.freeze({build,port,factory,selection:auxiliaryAsrSelection,contract:auxiliaryAsrContract,contribution:auxiliaryAsrContribution});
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
