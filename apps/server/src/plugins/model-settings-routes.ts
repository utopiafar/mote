import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {codexModels} from '../model-catalog.js';
import {modelProfileIdSchema,type ModelSettingsStore} from '../model-settings.js';
import {sendConditionalJson} from '../http-etag.js';
import type {ChatgptAccount} from '../chatgpt-account.js';
import {StoreError} from '../evidence-store.js';
export function registerModelSettingsRoutes(app:FastifyInstance,modelSettings:ModelSettingsStore,codex:Parameters<typeof codexModels>[1],chatgpt?:ChatgptAccount){
  // The host's owner-only model-settings gate and no-store headers cover these routes too.
  if(chatgpt){
    app.get('/api/model-settings/chatgpt/account',async()=>chatgpt.status());
    const command=(path:string,run:()=>Promise<unknown>)=>{
      app.post('/api/model-settings/chatgpt/'+path,{bodyLimit:256},async req=>{
        z.object({}).strict().optional().parse(req.body);
        try{return await run();}
        catch(error){
          if(error instanceof StoreError)throw error;
          throw new StoreError('chatgpt_account_unavailable',502);
        }
      });
    };
    command('login',()=>chatgpt.start());
    command('login/cancel',async()=>{await chatgpt.cancel();return chatgpt.status();});
    command('logout',()=>chatgpt.logout());
  }
  const CODEX_CATALOG_FRESH_MS=60_000,CODEX_CATALOG_STALE_MS=300_000;
  let codexCatalogPending:ReturnType<typeof codexModels>|undefined;
  let codexCatalogCached:{value:Awaited<ReturnType<typeof codexModels>>;fetchedAt:number}|undefined;
  let closed=false;
  app.addHook('onClose',async()=>{closed=true;codexCatalogCached=undefined;});
  const fetchCodexCatalog=()=>{
    if(codexCatalogPending)return codexCatalogPending;
    const run=codexModels(undefined,codex).then(value=>{
      if(!closed)codexCatalogCached={value,fetchedAt:Date.now()};
      return value;
    }).finally(()=>{if(codexCatalogPending===run)codexCatalogPending=undefined;});
    codexCatalogPending=run;
    return run;
  };
  app.get('/api/model-settings/codex-models',async req=>{
    const force=(req.query as {refresh?:string}|undefined)?.refresh==='1';
    const now=Date.now();
    if(!force&&codexCatalogCached&&now-codexCatalogCached.fetchedAt<CODEX_CATALOG_FRESH_MS){
      return codexCatalogCached.value;
    }
    if(!force&&codexCatalogCached&&now-codexCatalogCached.fetchedAt<CODEX_CATALOG_STALE_MS){
      void fetchCodexCatalog().catch(()=>{});
      return codexCatalogCached.value;
    }
    return fetchCodexCatalog();
  });
  app.get('/api/model-settings/profiles/:id/models',async req=>modelSettings.profileModels(z.object({id:modelProfileIdSchema}).parse(req.params).id));
  app.post('/api/model-settings/models',{bodyLimit:65536},async req=>modelSettings.models(req.body));
  app.get('/api/model-settings',async(request,reply)=>sendConditionalJson(request,reply,modelSettings.view()));
  app.put('/api/model-settings',{bodyLimit:65536},async req=>modelSettings.update(req.body));
  app.delete('/api/model-settings',{bodyLimit:8192},async req=>modelSettings.reset(req.body));
  app.post('/api/model-settings/test',{bodyLimit:65536},async req=>modelSettings.test(req.body));
  const profileId=(params:unknown)=>z.object({id:modelProfileIdSchema}).parse(params).id;
  app.put('/api/model-settings/profiles/:id',{bodyLimit:65536},async req=>modelSettings.updateProfile(profileId(req.params),req.body));
  app.delete('/api/model-settings/profiles/:id',{bodyLimit:8192},async req=>modelSettings.deleteProfile(profileId(req.params),req.body));
  app.post('/api/model-settings/profiles/:id/test',{bodyLimit:65536},async req=>modelSettings.test(req.body,profileId(req.params)));
  app.post('/api/model-settings/profiles/:id/models',{bodyLimit:65536},async req=>modelSettings.models(req.body,profileId(req.params)));
  app.post('/api/model-settings/profiles/:id/copy',{bodyLimit:8192},async req=>modelSettings.copyProfile(profileId(req.params),req.body));
  app.put('/api/model-settings/defaults',{bodyLimit:8192},async req=>modelSettings.updateDefaults(req.body));
}
