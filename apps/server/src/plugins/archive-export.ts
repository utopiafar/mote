import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {StoreError,type EvidenceStore as Store} from '../evidence-store.js';
import type {ArchivedFileStore} from '../archived-files.js';
import type {FileStore} from '../files.js';
import {exportTar} from '../file-export.js';
import {archiveBundle,guardedExport} from '../archive-transfer.js';

/** Portable data export, deliberately excluding credentials, private settings and raw database pages. */
export function registerArchiveExport(app:FastifyInstance,store:Store,files:FileStore,archivedFiles:ArchivedFileStore,maxBytes:number){
  app.get('/api/export-bundle',async(req,reply)=>{
    const {mode}=z.object({mode:z.enum(['metadata','data']).default('metadata')}).strict().parse(req.query);
    const entries=await guardedExport(store,async()=>{
      const {captures,sources,derived,imported,attachments,versions,artifacts}=await archiveBundle(store,maxBytes,mode==='data');
      const entries:{name:string;bytes:Buffer}[]=[];
      let total=0;
      function check(bytes:number){if(total+bytes>maxBytes)throw new StoreError('Export exceeds HTTP limit; use the offline backup command',413);}
      function add(name:string,bytes:Buffer){check(bytes.length);total+=bytes.length;entries.push({name,bytes});}
      add('metadata.json',Buffer.from(JSON.stringify({format:'mote-data-export',version:1,mode,exportedAt:new Date().toISOString(),
        captures,sources,...derived,importedFiles:imported,attachments,files:versions.map(r=>({captureId:r.captureId,...r.manifest}))})));
      if(mode==='data'){
        const seen=new Set<string>();
        for(const c of captures)if(c.blobHash&&!seen.has(c.blobHash)){
          seen.add(c.blobHash);
          add(`images/${c.blobHash}.blob`,(await store.image(c.id)).bytes);
        }
        for(const v of versions){
          const detail=await files.detail(v.captureId,false);
          if(!detail.hasOriginal)continue;
          check(detail.sizeBytes);
          const parts:Buffer[]=[];
          for await(const chunk of files.bytesAsync(v.captureId))parts.push(chunk);
          add(`files/${v.captureId}.blob`,Buffer.concat(parts));
        }
        for(const file of imported){
          check(file.sizeBytes);
          add(`imported/${file.id}.blob`,await archivedFiles.read(file.id));
        }
        add('processing.json',Buffer.from(JSON.stringify(artifacts)));
      }
      return entries;
    },true);
    return reply.header('Content-Disposition',`attachment; filename="mote-${mode}.tar.gz"`).type('application/gzip').send(exportTar(entries));
  });
}
