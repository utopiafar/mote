import type {DatabaseSync} from 'node:sqlite';
import {gunzipSync,gzipSync} from 'node:zlib';
import type {CaptureInput,RawUiTreeNode} from '@mote/shared';
import type {SchemaInstallation} from './schema-installation.js';

// Every hard delete goes through the parent, including bulk purges and forget.
// Soft deletes retain the original for restoration but revoke reads immediately.
export const coldPayloadsSchemaInstallation:SchemaInstallation={
  owner:'item-cold-payloads',requires:[],
  prerequisites:[{owner:'unified-storage',objects:[{type:'table',name:'items'}]}],
  install(db){
    db.exec(`CREATE TABLE IF NOT EXISTS item_cold_payloads(
      item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      encoding TEXT NOT NULL,
      raw_bytes INTEGER NOT NULL,
      payload BLOB NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY(item_id,kind)
    )`);
  },
};

export function compressRawUiTree(tree?:RawUiTreeNode){
  if(!tree)return;
  const raw=Buffer.from(JSON.stringify(tree));
  return {bytes:raw.length,payload:gzipSync(raw,{level:1})};
}
export type CompressedTree=ReturnType<typeof compressRawUiTree>;

export function writeRawUiTree(db:DatabaseSync,id:string,tree:CompressedTree,createdAt:string){
  if(!tree)return;
  db.prepare(`INSERT INTO item_cold_payloads(item_id,kind,encoding,raw_bytes,payload,created_at)
    VALUES(?,'raw_ui_tree','gzip-json',?,?,?)`)
    .run(id,tree.bytes,tree.payload,createdAt);
}

function loadRawUiTree(db:DatabaseSync,id:string):RawUiTreeNode|undefined{
  if(!db.isOpen)return;
  const row=db.prepare(`SELECT p.encoding,p.raw_bytes,p.payload FROM items i
    LEFT JOIN item_cold_payloads p ON p.item_id=i.id AND p.kind='raw_ui_tree'
    WHERE i.id=? AND i.deleted_at IS NULL AND i.privacy_excluded=0`).get(id);
  if(!row)return;
  // A marked, visible original must never silently lose its tree on export or replay.
  if(row.encoding!=='gzip-json'||!(row.payload instanceof Uint8Array))throw Error('Missing or unsupported raw UI tree');
  const raw=gunzipSync(row.payload,{maxOutputLength:Number(row.raw_bytes)});
  if(raw.length!==row.raw_bytes)throw Error('Invalid raw UI tree length');
  return JSON.parse(raw.toString('utf8'));
}

/** Inline originals pass through unchanged. Ordinary evidence reads keep direct
 * metadata.rawUiTree access without enumerating the tree or the storage marker.
 * Recheck visibility on every access, even for records held across a deletion. */
export function hydrateRawUiTree(db:DatabaseSync,input:CaptureInput,mode:'lazy'|'original'='original'):CaptureInput{
  if(!input.metadata||!('rawUiTreeCold' in input.metadata))return input;
  const {rawUiTreeCold:_,...metadata}=input.metadata;
  if(metadata.rawUiTree)return {...input,metadata};
  const id=input.id;
  if(mode==='lazy')Object.defineProperty(metadata,'rawUiTree',{get:()=>loadRawUiTree(db,id)});
  else metadata.rawUiTree=loadRawUiTree(db,id);
  return {...input,metadata};
}
