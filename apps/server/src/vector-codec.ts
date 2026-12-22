import {createHash} from 'node:crypto';

const FLOAT32_BYTES=4;

/** Compact little-endian Float32 BLOB encoding for indexed vectors. */
export function encodeVector(vector:readonly number[]):Buffer{
  const floats=Float32Array.from(vector);
  return Buffer.from(floats.buffer,floats.byteOffset,floats.byteLength);
}

/** Decode a stored vector column. New rows hold a Float32 BLOB; legacy rows keep
 * their JSON string form and stay readable without a migration. */
export function decodeVector(value:unknown):Float32Array|number[]|undefined{
  if(value instanceof Uint8Array){
    if(value.byteLength===0||value.byteLength%FLOAT32_BYTES!==0)return undefined;
    if(value.byteOffset%FLOAT32_BYTES===0)return new Float32Array(value.buffer,value.byteOffset,value.byteLength/FLOAT32_BYTES);
    const copy=new Uint8Array(value.byteLength);
    copy.set(value);
    return new Float32Array(copy.buffer);
  }
  if(value instanceof ArrayBuffer){
    if(value.byteLength===0||value.byteLength%FLOAT32_BYTES!==0)return undefined;
    return new Float32Array(value.slice(0));
  }
  if(typeof value!=='string')return undefined;
  let parsed:unknown;
  try{parsed=JSON.parse(value);}catch{return undefined;}
  return Array.isArray(parsed)?parsed as number[]:undefined;
}

/** Stable identity of a stored vector row. Byte hashing keeps BLOB rows free of
 * `String()` coercion so the scan and its post-scan recheck agree exactly. */
export function vectorDigest(value:unknown):string{
  if(value instanceof Uint8Array)return createHash('sha256').update(value).digest('hex');
  if(value instanceof ArrayBuffer)return createHash('sha256').update(new Uint8Array(value)).digest('hex');
  return createHash('sha256').update(String(value)).digest('hex');
}

/** Matryoshka truncation: keep the leading `dimensions` components, never pad. */
export function truncateMrlVector(vector:readonly number[],dimensions:number):number[]{
  if(!Number.isInteger(dimensions)||dimensions<=0)throw new RangeError('MRL dimensions must be a positive integer');
  return dimensions>=vector.length?[...vector]:vector.slice(0,dimensions);
}

/** L2 normalization, so cosine similarity against a normalized query is a dot product. */
export function normalizeVector(vector:readonly number[]):number[]{
  let squared=0;
  for(const value of vector)squared+=value*value;
  const norm=Math.sqrt(squared);
  if(!Number.isFinite(norm)||norm===0)throw new RangeError('Vector norm must be finite and non-zero');
  return vector.map(value=>value/norm);
}

/** Truncate to the requested MRL width (when configured) and renormalize. */
export function shapeVector(vector:readonly number[],targetDimensions?:number):number[]{
  const shaped=targetDimensions===undefined?[...vector]:truncateMrlVector(vector,targetDimensions);
  return normalizeVector(shaped);
}
