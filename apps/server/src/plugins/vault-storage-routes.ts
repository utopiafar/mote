import type {FastifyInstance} from 'fastify';
import {storageStatistics} from '@mote/shared/storage-statistics';
import {StoreError} from '../evidence-store.js';
import type {PluginResourceScope} from '../runtime-scope.js';
import type {ArchivedFileStore} from '../archived-files.js';
import type {ServerDiagnostics} from '../diagnostics.js';
import type {FileStore} from '../files.js';
import type {RetrievalIndex} from './central-contracts.js';
import type {MaterialStore} from '../materials.js';
import {registerArchiveExport} from './archive-export.js';
import type {ServerRouteContribution} from '../foundation.js';
import {UploadHttpProtection} from '../local-rate-limits.js';

export interface VaultStorageRouteDependencies {
  readonly archivedFiles:ArchivedFileStore;
  readonly config:Readonly<{dataDir:string;maxExportBytes:number}>;
  readonly diagnostics:ServerDiagnostics;
  readonly files:FileStore;
  readonly indexer?:RetrievalIndex;
  readonly store:MaterialStore['store'];
}

export function vaultStorageRoutes(dependencies:VaultStorageRouteDependencies):ServerRouteContribution{
  const {archivedFiles,config,diagnostics,files,indexer,store}=dependencies;
  return Object.freeze({mount(app:FastifyInstance,scope?:PluginResourceScope){
    const archiveUploads=new UploadHttpProtection(Date.now,{perIdentity:1,total:2});archiveUploads.install(app);
    const maintain=()=>files.sweep();
    if(scope)void scope.run(maintain);else void maintain();scope?.every(3600000,maintain);
    app.post('/api/index/retry',async()=>{if(!indexer)throw new StoreError('Material index is unavailable',404);if(!indexer.configured)throw new StoreError('Embedding model is not configured',409);const result=indexer.retry();diagnostics.record('queue.snapshot',{pending:result.queued});void indexer.tick();return result;});
    registerArchiveExport(app,store,files,archivedFiles,config.maxExportBytes);
    app.get('/api/export',async(_req,reply)=>{
      const archive=store.exportArchive(config.maxExportBytes);
      return reply.header('Content-Disposition',`attachment; filename="mote-${new Date().toISOString().slice(0,10)}.json"`).send(archive);
    });
    app.post('/api/import',{bodyLimit:config.maxExportBytes,onRequest:archiveUploads.receiveLargeJson},async req=>archiveUploads.produce(req,async()=>{
      // Portable imports have no upload session/request-ID contract. Each large
      // import is new work even when its durable evidence later deduplicates.
      if(archiveUploads.largeJsonBody(req))archiveUploads.admit(req);
      return diagnostics.measure('ingest','import',()=>store.importArchive(req.body),r=>({count:r.imported}));
    }));
    const STORAGE_STATS_FRESH_MS=15_000,STORAGE_STATS_STALE_MS=60_000;
    let cachedReport:{value:Awaited<ReturnType<typeof storageStatistics>>;fetchedAt:number}|undefined;
    let pendingReport:Promise<Awaited<ReturnType<typeof storageStatistics>>>|undefined;
    let closed=false;
    app.addHook('onClose',async()=>{closed=true;cachedReport=undefined;});
    const measureStorage=()=>{
      if(pendingReport)return pendingReport;
      const run=(async()=>{
        const types=new Map((store.db.prepare("SELECT content_text AS object_hash,MIN(json_extract(metadata_json,'$.manifest.item.mimeType')) AS mime FROM file_control_state WHERE kind='file_version' AND content_text!='' GROUP BY content_text").all() as {object_hash:string;mime:string}[]).map(r=>[r.object_hash,r.mime]));
        const report=await storageStatistics([config.dataDir],path=>path.startsWith(files.objects+'/')?types.get(path.slice(files.objects.length+1).split('/')[0])??'original':undefined);
        if(!closed)cachedReport={value:report,fetchedAt:Date.now()};
        return report;
      })().finally(()=>{if(pendingReport===run)pendingReport=undefined;});
      pendingReport=run;
      return run;
    };
    app.get('/api/storage-statistics',async req=>{
      const force=(req.query as {refresh?:string}|undefined)?.refresh==='1';
      const now=Date.now();
      let report:Awaited<ReturnType<typeof storageStatistics>>;
      if(!force&&cachedReport&&now-cachedReport.fetchedAt<STORAGE_STATS_FRESH_MS){
        report=cachedReport.value;
      }else if(!force&&cachedReport&&now-cachedReport.fetchedAt<STORAGE_STATS_STALE_MS){
        report=cachedReport.value;
        void measureStorage().catch(()=>{});
      }else{
        report=await measureStorage();
      }
      return {...report,logical:store.storageBreakdown()};
    });
  }});
}
