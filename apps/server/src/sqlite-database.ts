import {DatabaseSync,type StatementSync} from 'node:sqlite';
import {StoreError} from './evidence-store.js';

const MAX_CACHED_STATEMENTS=512;
const MAX_CACHED_SQL_LENGTH=8192;
const SCHEMA_DDL_PATTERN=/\b(?:CREATE|DROP|ALTER|ATTACH|DETACH|VACUUM)\b/i;

const writeError=(error:unknown)=>{
 const code=error&&typeof error==='object'?(error as {errcode?:unknown}).errcode:undefined;
 return typeof code==='number'&&(code&255)===13?new StoreError('SQLite storage is full',507,{cause:error}):error;
};

const safeInteger=(value:number|bigint):number|bigint=>typeof value==='bigint'&&value>=BigInt(Number.MIN_SAFE_INTEGER)&&value<=BigInt(Number.MAX_SAFE_INTEGER)?Number(value):value;

type CachedStatement={statement:StatementSync;activeIterators:number};
const statementCaches=new WeakMap<StoreDatabase,Map<string,CachedStatement>>();
const cacheFor=(db:StoreDatabase):Map<string,CachedStatement>=>{
 let cache=statementCaches.get(db);
 if(!cache){cache=new Map();statementCaches.set(db,cache);}
 return cache;
};

/** FTS5 contentless deletions can leave a 64-bit internal rowid on the
 * connection. Even UPDATE/DELETE run() reads that unrelated lastInsertRowid.
 * Decode write receipts losslessly without changing query result types.
 * Also retains an LRU cache of compiled statements so repeated SQL calls do
 * not re-parse and re-bind wrappers on every invocation. */
export class StoreDatabase extends DatabaseSync {
 override close():void{
  statementCaches.get(this)?.clear();
  super.close();
 }

 override exec(sql:string):void{
  if(SCHEMA_DDL_PATTERN.test(sql))statementCaches.get(this)?.clear();
  try{super.exec(sql);}catch(error){throw writeError(error);}
 }

 override prepare(sql:string):StatementSync {
  const cache=cacheFor(this);
  const compile=()=>super.prepare(sql);
  let entry:CachedStatement;
  let dedicated=false;
  if(sql.length<=MAX_CACHED_SQL_LENGTH){
   const cached=cache.get(sql);
   if(cached&&cached.activeIterators===0){
    cache.delete(sql);
    cache.set(sql,cached);
    entry=cached;
   }else if(!cached){
    entry={statement:compile(),activeIterators:0};
    if(cache.size>=MAX_CACHED_STATEMENTS){
     const oldest=cache.keys().next().value;
     if(oldest!==undefined)cache.delete(oldest);
    }
    cache.set(sql,entry);
   }else{
    entry={statement:compile(),activeIterators:0};
    dedicated=true;
   }
  }else{
   entry={statement:compile(),activeIterators:0};
   dedicated=true;
  }
  let target=entry;
  let readBigInts=false;
  const ensureDedicated=()=>{
   if(dedicated)return;
   target={statement:compile(),activeIterators:0};
   dedicated=true;
  };
  const closeDedicated=()=>{
   if(!dedicated)return;
   const closer=(target.statement as {close?:()=>void}).close;
   if(typeof closer==='function')closer.call(target.statement);
  };
  // Return a lightweight per-call facade over the cached StatementSync so
  // per-handle options (setReadBigInts, etc.), close(), or test spies patching
  // statement.all/get/run never leak across callers sharing the compiled SQL.
  const facade={
   get sourceSQL(){return target.statement.sourceSQL;},
   get expandedSQL(){return target.statement.expandedSQL;},
   columns:()=>target.statement.columns(),
   setReadBigInts:(enabled:boolean)=>{ensureDedicated();target.statement.setReadBigInts(enabled);readBigInts=enabled;},
   setAllowBareNamedParameters:(enabled:boolean)=>{ensureDedicated();target.statement.setAllowBareNamedParameters(enabled);},
   setAllowUnknownNamedParameters:(enabled:boolean)=>{ensureDedicated();(target.statement as {setAllowUnknownNamedParameters?:(v:boolean)=>void}).setAllowUnknownNamedParameters?.(enabled);},
   setReturnArrays:(enabled:boolean)=>{ensureDedicated();target.statement.setReturnArrays(enabled);},
   run:((...args:Parameters<StatementSync['run']>)=>{
    const st=target.statement;
    st.setReadBigInts(true);
    try{
     const result=st.run(...args);
     return readBigInts?result:{changes:safeInteger(result.changes),lastInsertRowid:safeInteger(result.lastInsertRowid)};
    }catch(error){throw writeError(error);}finally{st.setReadBigInts(readBigInts);}
   }) as StatementSync['run'],
   // Scheduling persists its sequence with INSERT ... RETURNING through get().
   get:((...args:Parameters<StatementSync['get']>)=>{try{return target.statement.get(...args);}catch(error){throw writeError(error);}}) as StatementSync['get'],
   all:((...args:Parameters<StatementSync['all']>)=>{try{return target.statement.all(...args);}catch(error){throw writeError(error);}}) as StatementSync['all'],
   iterate:((...args:Parameters<StatementSync['iterate']>)=>{
    if(target.activeIterators>0)return this.prepare(sql).iterate(...args);
    const active=target;
    const inner=active.statement.iterate(...args);
    active.activeIterators++;
    return (function*(){
     try{
      for(const row of inner)yield row;
     }catch(error){
      throw writeError(error);
     }finally{
      active.activeIterators--;
     }
    })() as ReturnType<StatementSync['iterate']>;
   }) as StatementSync['iterate'],
   close:closeDedicated,
   [Symbol.dispose]:closeDedicated,
  };
  return facade as unknown as StatementSync;
 }
}
