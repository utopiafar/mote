import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {StoreError} from '../evidence-store.js';
import type {EvidenceStore as Store} from '../evidence-store.js';
import type {ArchivedFileStore} from '../archived-files.js';
import type {FileStore} from '../files.js';
import {exportTar} from '../file-export.js';

/** Portable data export, deliberately excluding credentials, private settings and raw database pages. */
export function registerArchiveExport(app:FastifyInstance,store:Store,files:FileStore,archivedFiles:ArchivedFileStore,maxBytes:number){
  app.get('/api/export-bundle',async(req,reply)=>{
    const {mode}=z.object({mode:z.enum(['metadata','data']).default('metadata')}).strict().parse(req.query);
    const jsonTables=['devices','memories','insights','conversations','todos'] as const;
    const estimate=jsonTables.reduce((total,table)=>total+Number(store.db.prepare(`SELECT COALESCE(SUM(length(CAST(json AS BLOB))),0) AS n FROM ${table}`).get()!.n),0)+Number(store.db.prepare('SELECT COALESCE(SUM(length(CAST(payload_json AS BLOB))),0) AS n FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL').get()!.n)+Number(store.db.prepare("SELECT COALESCE(SUM(length(CAST(config_json AS BLOB))),0) AS n FROM sources WHERE json_extract(config_json,'$.id') IS NOT NULL").get()!.n)+Number(store.db.prepare("SELECT COALESCE(SUM(length(CAST(metadata_json AS BLOB))),0) AS n FROM items WHERE kind='archived_file'").get()!.n);
    if(estimate>maxBytes)throw new StoreError('Metadata exceeds HTTP export limit; use offline backup',413);
    const entries:{name:string;bytes:Buffer}[]=[];let total=0;
    function add(name:string,bytes:Buffer){total+=bytes.length;if(total>maxBytes)throw new StoreError('Export exceeds HTTP limit; use the offline backup command',413);entries.push({name,bytes});}
    const captures=(store.db.prepare('SELECT payload_json AS json,asset_hash AS blob_hash FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL ORDER BY occurred_at,id').all() as {json:string;blob_hash:string|null}[]).map(r=>({...JSON.parse(r.json),blobHash:r.blob_hash}));
    const versions=store.db.prepare("SELECT item_id AS capture_id,json_extract(metadata_json,'$.manifest') AS manifest FROM file_control_state WHERE kind='file_version' ORDER BY item_id").all() as {capture_id:string;manifest:string}[];
    const sources=(store.db.prepare("SELECT config_json AS json FROM sources WHERE json_extract(config_json,'$.id') IS NOT NULL ORDER BY id").all() as {json:string}[]).map(r=>JSON.parse(r.json));
    const imported=(store.db.prepare("SELECT metadata_json AS json FROM items WHERE kind='archived_file' ORDER BY id").all() as {json:string}[]).map(r=>JSON.parse(r.json));
    const attachments=store.db.prepare("SELECT item_id AS capture_id,content_text AS file_id FROM file_control_state WHERE kind='capture_file' ORDER BY item_id,content_text").all();
    const derived=Object.fromEntries(['devices','memories','insights','conversations','todos'].map(table=>[table,(store.db.prepare(`SELECT json FROM ${table} ORDER BY id`).all() as {json:string}[]).map(r=>JSON.parse(r.json))]));
    add('metadata.json',Buffer.from(JSON.stringify({format:'mote-data-export',version:1,mode,exportedAt:new Date().toISOString(),captures,sources,...derived,importedFiles:imported,attachments,files:versions.map(r=>({captureId:r.capture_id,...JSON.parse(r.manifest)}))})));
    if(mode==='data'){
      const seen=new Set<string>();
      for(const c of captures)if(c.blobHash&&!seen.has(c.blobHash)){seen.add(c.blobHash);add(`images/${c.blobHash}.blob`,store.image(c.id).bytes);}
      for(const v of versions){const detail=files.detail(v.capture_id);if(detail.hasOriginal){if(total+detail.sizeBytes>maxBytes)throw new StoreError('Export exceeds HTTP limit; use offline backup',413);add(`files/${v.capture_id}.blob`,Buffer.concat([...files.bytes(v.capture_id)]));}}
      for(const file of imported){if(total+file.sizeBytes>maxBytes)throw new StoreError('Export exceeds HTTP limit; use offline backup',413);add(`imported/${file.id}.blob`,archivedFiles.read(file.id));}
      const artifacts=store.db.prepare("SELECT id,item_id AS capture_id,revision AS kind,metadata_json AS json FROM item_outputs WHERE kind='file_artifact' ORDER BY id").all();
      add('processing.json',Buffer.from(JSON.stringify(artifacts)));
    }
    return reply.header('Content-Disposition',`attachment; filename="mote-${mode}.tar.gz"`).type('application/gzip').send(exportTar(entries));
  });
}
