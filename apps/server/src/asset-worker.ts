import {createHash} from 'node:crypto';
import {existsSync,readFileSync,openSync,closeSync,fsyncSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {LEGACY_ENCRYPTION_ERROR,privateDirectory,privateFile,replaceContentFile} from './private-storage.js';
import type {AssetPreparation,PreparedAsset} from './asset-work.js';
import {readAssetParts,writeAssetPart,assetPartLine} from './asset-part-metadata.js';
const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
function prepare(task:AssetPreparation):PreparedAsset{
 const read=(path:string)=>{
  if(existsSync(path+'.aes'))throw Error(LEGACY_ENCRYPTION_ERROR);
  const plain=path+'.plain';
  if(!existsSync(plain))throw Error('invalid_part');
  privateFile(plain);if(statSync(plain).size>task.partBytes)throw Error('invalid_part');return readFileSync(plain);
 };
 const write=(path:string,bytes:Buffer)=>{replaceContentFile(path+'.plain',bytes);};
 privateDirectory(task.directory);privateDirectory(task.staging);const digest=createHash('sha256'),metadata=createHash('sha256');let total=0,count=0;
 const metadataPath=join(task.staging,'verified-parts'),output=openSync(metadataPath,'wx',0o600);
 try{for(const part of readAssetParts(join(task.staging,'input-parts'))){
  const index=count++;if(part.bytes!==Math.min(task.partBytes,task.bytes-index*task.partBytes))throw Error('invalid_part');
  const bytes=read(join(task.directory,String(index))),checksum=hash(bytes);if(bytes.length!==part.bytes||checksum!==part.hash)throw Error('invalid_part');
  total+=bytes.length;digest.update(bytes);writeAssetPart(output,part);metadata.update(assetPartLine(part));write(join(task.staging,String(index)),bytes);
 }fsyncSync(output);}finally{closeSync(output);}
 if(count!==Math.ceil(task.bytes/task.partBytes))throw Error('invalid_part');
 const actualHash=digest.digest('hex');if(total!==task.bytes||task.hash&&actualHash!==task.hash)throw Error('invalid_hash');
 const destinationPath=join(task.destinationRoot,actualHash);
 const fd=openSync(task.staging,'r');try{fsyncSync(fd);}finally{closeSync(fd);}
 let destination:PreparedAsset['destination'];
 if(existsSync(destinationPath)){
  privateDirectory(destinationPath);const before=statSync(destinationPath),existing=createHash('sha256');let size=0;
  for(const part of readAssetParts(metadataPath)){const bytes=read(join(destinationPath,String(part.part)));if(bytes.length!==part.bytes||hash(bytes)!==part.hash)throw Error('invalid_existing');size+=bytes.length;existing.update(bytes);}
  const after=statSync(destinationPath);if(before.dev!==after.dev||before.ino!==after.ino||before.mtimeMs!==after.mtimeMs)throw Error('asset_changed');
  if(size!==task.bytes||existing.digest('hex')!==actualHash)throw Error('invalid_existing');destination={dev:after.dev,ino:after.ino,mtimeMs:after.mtimeMs};
 }
 return {hash:actualHash,parts:count,metadataHash:metadata.digest('hex'),destination};
}
process.once('message',(task:AssetPreparation)=>{try{process.send?.({ok:true,result:prepare(task)},()=>process.exit(0));}catch(error){process.send?.({ok:false,code:(error as NodeJS.ErrnoException).code??(error instanceof Error?error.message:'asset_failed')},()=>process.exit(1));}});
process.on('disconnect',()=>process.exit(1));
