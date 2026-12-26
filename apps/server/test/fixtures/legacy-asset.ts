import {join} from 'node:path';
import {writeFileSync,rmSync,mkdirSync} from 'node:fs';
import type {EvidenceStore as Store} from '../../src/evidence-store.js';
import {writeContentFile} from '../../src/private-storage.js';
/** Generate authentic previous-format storage without reading any personal content. */
export async function legacyAsset(store:Store,hash:string,format:'image-legacy'|'archive-legacy',unsuffixed=false){
 const bytes=await store.assets.read(hash);
 if(format==='image-legacy'){
  const raw=Buffer.concat([Buffer.from('MOTE1'),bytes]);
  mkdirSync(join(store.directory,'blobs'),{recursive:true});writeFileSync(join(store.directory,'blobs',hash),raw,{mode:0o600});
 }else{
  const path=join(store.directory,'files',hash);
  if(unsuffixed)writeFileSync(path,bytes,{mode:0o600});else writeContentFile(path,bytes);
 }
 await store.db.run('UPDATE assets SET format=$1,parts=0 WHERE hash=$2', [format,hash]);
 rmSync(join(store.assets.directory,hash),{force:true,recursive:true});
}
