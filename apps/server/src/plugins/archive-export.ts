import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import type {ArchivedFile,CaptureInput} from '@mote/shared';
import {StoreError,type EvidenceStore as Store} from '../evidence-store.js';
import type {ArchivedFileStore} from '../archived-files.js';
import type {FileStore} from '../files.js';
import {exportTar} from '../file-export.js';
import {guardedExport} from '../archive-transfer.js';
import {SOURCE_REGISTERED_SQL} from '../unified-storage.js';

/** Portable data export, deliberately excluding credentials, private settings and raw database pages. */
export function registerArchiveExport(app:FastifyInstance,store:Store,files:FileStore,archivedFiles:ArchivedFileStore,maxBytes:number){
  app.get('/api/export-bundle',async(req,reply)=>{
    const {mode}=z.object({mode:z.enum(['metadata','data']).default('metadata')}).strict().parse(req.query);
    const entries=await guardedExport(store,async()=>{
      const db=store.db,jsonTables=['devices','memories','insights','conversations','todos'] as const;
      const retained='fingerprint IS NOT NULL AND deleted_at IS NULL AND NOT privacy_excluded';
      const attachment="kind='archived_file' AND deleted_at IS NULL AND NOT privacy_excluded AND asset_hash IS NOT NULL";
      const sizes=[...jsonTables.map(table=>`SELECT octet_length(json::text) bytes FROM ${table}`),
        `SELECT octet_length(payload_json::text) FROM items WHERE ${retained}`,
        `SELECT octet_length(config_json::text) FROM sources WHERE ${SOURCE_REGISTERED_SQL}`,
        `SELECT octet_length(metadata_json::text) FROM items WHERE ${attachment}`];
      const estimate=await db.get(`SELECT coalesce(sum(bytes),0) n FROM (${sizes.join(' UNION ALL ')}) sizes`);
      if(Number(estimate?.n)>maxBytes)throw new StoreError('Metadata exceeds HTTP export limit; use offline backup',413);
      const entries:{name:string;bytes:Buffer}[]=[];
      let total=0;
      function check(bytes:number){if(total+bytes>maxBytes)throw new StoreError('Export exceeds HTTP limit; use the offline backup command',413);}
      function add(name:string,bytes:Buffer){check(bytes.length);total+=bytes.length;entries.push({name,bytes});}
      const captures=(await db.all<{payload_json:CaptureInput;asset_hash:string|null}>(`SELECT payload_json,asset_hash FROM items
        WHERE ${retained} ORDER BY occurred_at,id`)).map(row=>({...row.payload_json,blobHash:row.asset_hash}));
      const versions=await db.all<{capture_id:string;manifest:Record<string,unknown>}>(`SELECT item_id AS capture_id,metadata_json->'manifest' AS manifest
        FROM file_control_state WHERE kind='file_version' ORDER BY item_id`);
      const sources=(await db.all(`SELECT config_json FROM sources WHERE ${SOURCE_REGISTERED_SQL} ORDER BY id`)).map(r=>r.config_json);
      const imported=(await db.all<{metadata_json:ArchivedFile}>(`SELECT metadata_json FROM items WHERE ${attachment} ORDER BY id`)).map(r=>r.metadata_json);
      const attachments=await db.all(`SELECT item_id AS capture_id,content_text AS file_id FROM file_control_state
        WHERE kind='capture_file' AND item_id IN (SELECT id FROM items WHERE ${retained}) ORDER BY item_id,content_text`);
      const derived:Record<string,unknown[]>={};
      for(const table of jsonTables)derived[table]=(await db.all(`SELECT json FROM ${table} ORDER BY id`)).map(row=>row.json);
      add('metadata.json',Buffer.from(JSON.stringify({format:'mote-data-export',version:1,mode,exportedAt:new Date().toISOString(),
        captures,sources,...derived,importedFiles:imported,attachments,files:versions.map(r=>({captureId:r.capture_id,...r.manifest}))})));
      if(mode==='data'){
        const seen=new Set<string>();
        for(const c of captures)if(c.blobHash&&!seen.has(c.blobHash)){
          seen.add(c.blobHash);
          add(`images/${c.blobHash}.blob`,(await store.image(c.id)).bytes);
        }
        for(const v of versions){
          const detail=await files.detail(v.capture_id,false);
          if(!detail.hasOriginal)continue;
          check(detail.sizeBytes);
          const parts:Buffer[]=[];
          for await(const chunk of files.bytesAsync(v.capture_id))parts.push(chunk);
          add(`files/${v.capture_id}.blob`,Buffer.concat(parts));
        }
        for(const file of imported){
          check(file.sizeBytes);
          add(`imported/${file.id}.blob`,await archivedFiles.read(file.id));
        }
        const artifacts=await db.all(`SELECT id,item_id AS capture_id,revision AS kind,(metadata_json-'reuse')::text AS json
          FROM item_outputs WHERE kind='file_artifact' ORDER BY id`);
        add('processing.json',Buffer.from(JSON.stringify(artifacts)));
      }
      return entries;
    },true);
    return reply.header('Content-Disposition',`attachment; filename="mote-${mode}.tar.gz"`).type('application/gzip').send(exportTar(entries));
  });
}
