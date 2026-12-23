import {lstatSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import {CAPTURE_ITEM_SQL} from './unified-storage.js';

function entries(directory:string){
  try{return lstatSync(directory).isDirectory()?readdirSync(directory):[];}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return [];throw error;}
}

/** A read-only hint, never permission to delete. Only the existing asset owner
 * can check process-local stream pins and revalidate under the writer lock.
 * Avoid transporting a vault-sized live hash set or holding a snapshot during
 * directory traversal. */
export function needsAssetSweep(db:DatabaseSync,directory:string,now:number){
  if(db.prepare("SELECT 1 FROM file_control_state WHERE kind='asset_pin' AND CAST(revision AS INTEGER)<=? LIMIT 1").get(now))return true;
  const orphan=db.prepare(`SELECT hash FROM assets EXCEPT
    SELECT asset_hash FROM items WHERE asset_hash IS NOT NULL EXCEPT
    SELECT json_extract(metadata_json,'$.objectHash') FROM file_control_state WHERE kind='file_asset' EXCEPT
    SELECT content_text FROM file_control_state WHERE kind IN ('file_version','file_snapshot_input') EXCEPT
    SELECT content_text FROM item_outputs WHERE kind='file_snapshot_text' EXCEPT
    SELECT json_extract(metadata_json,'$.asset_hash') FROM material_state WHERE kind IN ('material_block','material_block_version') EXCEPT
    SELECT item_id FROM file_control_state WHERE kind='asset_pin' AND CAST(revision AS INTEGER)>? LIMIT 1`).get(now);
  if(orphan)return true;
  const asset=db.prepare('SELECT 1 FROM assets WHERE hash=?');
  const capture=db.prepare(`SELECT 1 FROM items WHERE asset_hash=? AND ${CAPTURE_ITEM_SQL} LIMIT 1`);
  for(const file of entries(join(directory,'files','objects'))){
    if(/^[a-f0-9]{64}(?:\.[a-f0-9-]+\.tmp)?$/.test(file)&&!asset.get(file))return true;
  }
  for(const file of entries(join(directory,'cache','thumbnails'))){
    const match=/^([ab])-([a-f0-9]{64})-/.exec(file);
    if(match&&!(match[1]==='a'?asset:capture).get(match[2]!))return true;
    if(file.endsWith('.tmp')||/^[a-f0-9]{64}\.(plain|aes)$/.test(file))return true;
  }
  return false;
}
