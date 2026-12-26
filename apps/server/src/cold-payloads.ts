import type {PgExecutor} from './pg-database.js';
import {gunzipSync,gzipSync} from 'node:zlib';
import type {CaptureInput,RawUiTreeNode} from '@mote/shared';
export function compressRawUiTree(tree?:RawUiTreeNode){
  if(!tree)return;
  const raw=Buffer.from(JSON.stringify(tree));
  return {bytes:raw.length,payload:gzipSync(raw,{level:1})};
}
export type CompressedTree=ReturnType<typeof compressRawUiTree>;

export async function writeRawUiTree(db:PgExecutor,id:string,tree:CompressedTree,createdAt:string){
  if(tree)await db.run(`INSERT INTO item_cold_payloads(item_id,kind,encoding,raw_bytes,payload,created_at)
    VALUES($1,'raw_ui_tree','gzip-json',$2,$3,$4)`,[id,tree.bytes,tree.payload,createdAt]);
}

export async function loadRawUiTree(db:PgExecutor,id:string):Promise<RawUiTreeNode|undefined>{
  const row=await db.get(`SELECT p.encoding,p.raw_bytes,p.payload FROM items i
    LEFT JOIN item_cold_payloads p ON p.item_id=i.id AND p.kind='raw_ui_tree'
    WHERE i.id=$1 AND i.deleted_at IS NULL AND NOT i.privacy_excluded`,[id]);
  if(!row)return;
  // A marked, visible original must never silently lose its tree on export or replay.
  if(row.encoding!=='gzip-json'||!(row.payload instanceof Uint8Array))throw Error('Missing or unsupported raw UI tree');
  const raw=gunzipSync(row.payload,{maxOutputLength:Number(row.raw_bytes)});
  if(raw.length!==row.raw_bytes)throw Error('Invalid raw UI tree length');
  return JSON.parse(raw.toString('utf8'));
}

/** Only explicit original reads inflate the tree. Browsing never carries a live database getter. */
export async function hydrateRawUiTree(db:PgExecutor,input:CaptureInput):Promise<CaptureInput>{
  if(!input.metadata||!('rawUiTreeCold' in input.metadata))return input;
  const {rawUiTreeCold:_,...metadata}=input.metadata;
  return {...input,metadata:{...metadata,rawUiTree:await loadRawUiTree(db,input.id)}};
}
