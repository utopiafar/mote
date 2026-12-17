import {randomUUID} from 'node:crypto';
import {closeSync,chmodSync,existsSync,fsyncSync,mkdirSync,openSync,readFileSync,renameSync,statSync,unlinkSync,writeFileSync} from 'node:fs';
import {access,chmod,open,readFile,rename,stat,unlink} from 'node:fs/promises';
import {dirname} from 'node:path';
import {LEGACY_ENCRYPTION_ERROR} from './legacy-encryption-check.mjs';

export {LEGACY_ENCRYPTION_ERROR};

/** Parse stored plaintext JSON, rejecting legacy `aes:` envelopes and stripping optional `json:` prefix. */
export function parseStoredJson<T>(value:string):T {
  if(value.startsWith('aes:'))throw new Error(LEGACY_ENCRYPTION_ERROR);
  return JSON.parse(value.startsWith('json:')?value.slice(5):value) as T;
}

/** Create private owner directory with 0o700 mode; allows symlinks (e.g. external SSDs). */
export function privateDirectory(directory:string) {
  mkdirSync(directory,{recursive:true,mode:0o700});
  const info=statSync(directory);
  if(!info.isDirectory())throw new Error('Private storage requires a directory');
  if((info.mode&0o777)!==0o700)try{chmodSync(directory,0o700);}catch{/* read-only or special mount */}
}

/** Ensure a private owner file exists with 0o600 mode when created; allows symlinks. */
export function privateFile(path:string,create=false) {
  if(!existsSync(path)){
    if(!create)return;
    const fd=openSync(path,'a',0o600);closeSync(fd);
  }
  const info=statSync(path);
  if(!info.isFile())throw new Error('Private storage requires a file');
  if((info.mode&0o777)!==0o600)try{chmodSync(path,0o600);}catch{/* ignore chmod error on special FS */}
}

/** Ensure SQLite file exists with 0o600 mode without opening/closing an active database handle. */
export function privateSqliteFile(path:string,create=false) {
  if(!existsSync(path)){
    if(!create)return;
    try{const fd=openSync(path,'ax',0o600);closeSync(fd);}
    catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
  }
  const info=statSync(path);
  if(!info.isFile())throw new Error('Private storage requires a file');
  if((info.mode&0o777)!==0o600)try{chmodSync(path,0o600);}catch{/* ignore chmod error */}
}

export function replaceContentFile(path:string,bytes:Buffer) {
  const temporary=path+'.'+randomUUID()+'.tmp';
  try {
    writeFileSync(temporary,bytes,{mode:0o600,flag:'wx'});
    const fd=openSync(temporary,'r');try{fsyncSync(fd);}finally{closeSync(fd);}
    renameSync(temporary,path);
    const parent=openSync(dirname(path),'r');try{fsyncSync(parent);}finally{closeSync(parent);}
  }finally{if(existsSync(temporary))unlinkSync(temporary);}
}

export async function replaceContentFileAsync(path:string,bytes:Buffer) {
  const temporary=path+'.'+randomUUID()+'.tmp';
  let renamed=false;
  try {
    const handle=await open(temporary,'wx',0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    }finally{await handle.close();}
    await rename(temporary,path);
    renamed=true;
    try {
      const parent=await open(dirname(path),'r');
      try{await parent.sync();}finally{await parent.close();}
    }catch(error){
      const code=(error as NodeJS.ErrnoException).code;
      if(code!=='EISDIR'&&code!=='EINVAL'&&code!=='EPERM')throw error;
    }
  }finally{
    if(!renamed){try{await unlink(temporary);}catch{/* already absent */}}
  }
}

export function contentFileExists(path:string):boolean {
  if(existsSync(path+'.aes'))throw new Error(LEGACY_ENCRYPTION_ERROR);
  return existsSync(path+'.plain');
}

export function readContentFile(path:string):Buffer {
  if(existsSync(path+'.aes'))throw new Error(LEGACY_ENCRYPTION_ERROR);
  const plain=path+'.plain';
  if(existsSync(plain))return readFileSync(plain);
  throw new Error('Content object must use .plain format');
}

export async function readContentFileAsync(path:string):Promise<Buffer> {
  let hasLegacyAes=false;
  try {await access(path+'.aes');hasLegacyAes=true;}
  catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  if(hasLegacyAes)throw new Error(LEGACY_ENCRYPTION_ERROR);
  try {return await readFile(path+'.plain');}
  catch(error){
    if((error as NodeJS.ErrnoException).code==='ENOENT')throw new Error('Content object must use .plain format');
    throw error;
  }
}

export async function statPrivateFileAsync(path:string) {
  let info;
  try {info=await stat(path);}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error;}
  if(!info.isFile())throw new Error('Private storage requires a file');
  if((info.mode&0o777)!==0o600)try{await chmod(path,0o600);}catch{/* ignore chmod error on special FS */}
  return info;
}

export function writeContentFile(path:string,bytes:Buffer) {
  replaceContentFile(path+'.plain',bytes);
}

export function writeContentFileAsync(path:string,bytes:Buffer) {
  return replaceContentFileAsync(path+'.plain',bytes);
}

export function removeContentFile(path:string) {
  const plain=path+'.plain';
  if(existsSync(plain))unlinkSync(plain);
}
