import {constants,DatabaseSync,type StatementSync} from 'node:sqlite';
import {StoreError} from './evidence-store.js';

const MAX_CACHED_STATEMENTS=512;
const MAX_CACHED_SQL_LENGTH=8192;
const SCHEMA_DDL_PATTERN=/\b(?:CREATE|DROP|ALTER|ATTACH|DETACH|VACUUM)\b/i;
const TX_CONTROL_PATTERN=/\b(?:COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i;

/** Sync the WAL once per original receipt transaction. Keep NORMAL for
 * independent background writes. No asynchronous work may hold this lock. */
export function commitOriginals(db:DatabaseSync,write:()=>void):void{
 const prior=Number(db.prepare('PRAGMA synchronous').get()!.synchronous);
 if(prior<2)db.exec('PRAGMA synchronous=FULL');
 try{
  db.exec('BEGIN IMMEDIATE');
  try{
   write();
   db.exec('COMMIT');
  }catch(error){
   if(db.isTransaction)db.exec('ROLLBACK');
   throw error;
  }
 }finally{
  if(prior<2)db.exec('PRAGMA synchronous='+prior);
 }
}

export interface DatabaseTransactionObserver {
 onSavepoint?(name:string):void;
 onRollbackTo?(name:string):void;
 onRelease?(name:string):void;
 onCommit?():void;
 onRollback?():void;
}
const txObservers=new WeakMap<DatabaseSync,Set<DatabaseTransactionObserver>>();
const txSavepoints=new WeakMap<DatabaseSync,string[]>();
export function databaseSavepoints(db:DatabaseSync):readonly string[]{return txSavepoints.get(db)??[];}
export function observeDatabaseTransactions(db:DatabaseSync,observer:DatabaseTransactionObserver){
 let set=txObservers.get(db);
 if(!set){set=new Set();txObservers.set(db,set);}
 set.add(observer);
 return ()=>{set.delete(observer);};
}
function trackTxSavepoint(db:DatabaseSync,event:keyof DatabaseTransactionObserver,arg?:string){
 let stack=txSavepoints.get(db);
 if(event==='onSavepoint'&&arg){
  if(!stack){stack=[];txSavepoints.set(db,stack);}
  stack.push(arg);
 }else if(event==='onRollbackTo'&&arg&&stack){
  for(let i=stack.length-1;i>=0;i--){if(stack[i]===arg){stack.length=i+1;break;}}
 }else if(event==='onRelease'&&arg&&stack){
  for(let i=stack.length-1;i>=0;i--){if(stack[i]===arg){stack.length=i;break;}}
 }else if(event==='onCommit'||event==='onRollback'){
  if(stack)stack.length=0;
 }
}
function notifyTx(db:DatabaseSync,event:keyof DatabaseTransactionObserver,arg?:string){
 trackTxSavepoint(db,event,arg);
 const set=txObservers.get(db);if(!set||!set.size)return;
 for(const observer of set){
  const fn=observer[event] as ((name?:string)=>void)|undefined;
  fn?.(arg);
 }
}
/** Strip string literals/comments and split top-level SQL statements so compound
 * `exec()` strings like `ROLLBACK TO sp; RELEASE sp; COMMIT` notify in order
 * without mistaking `CREATE TRIGGER ... BEGIN ...; END;` bodies for `END TRANSACTION`. */
function splitSqlStatements(sql:string):string[]{
 const out:string[]=[];let current='',segment='',quote='',inTrigger=false,i=0;
 while(i<sql.length){
  const ch=sql[i]!,next=sql[i+1];
  if(quote){
   if(ch===quote){if(next===quote){if(quote!=="'"){current+=ch;segment+=ch;}i+=2;continue;}if(quote!=="'"){current+=ch;segment+=ch;}quote='';}
   else if(quote!=="'"){current+=ch;segment+=ch;}
   i++;continue;
  }
  if(ch==="'"){quote=ch;current+=' ';segment+=' ';i++;continue;}
  if(ch==='"'||ch==='`'){quote=ch;current+=ch;segment+=ch;i++;continue;}
  if(ch==='-'&&next==='-'){while(i<sql.length&&sql[i]!=='\n')i++;continue;}
  if(ch==='/'&&next==='*'){i+=2;while(i+1<sql.length&&!(sql[i]==='*'&&sql[i+1]==='/'))i++;i+=2;continue;}
  if(ch===';'){
   if(inTrigger){
    current+=';';
    if(/^END$/i.test(segment.trim())){out.push(current.trim());current='';inTrigger=false;}
    segment='';
   }else{
    const trimmed=current.trim();
    if(/^CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\b/i.test(trimmed)){
     inTrigger=true;current+=';';segment='';
    }else{
     if(trimmed)out.push(trimmed);
     current='';segment='';
    }
   }
   i++;continue;
  }
  current+=ch;segment+=ch;i++;
 }
 if(current.trim())out.push(current.trim());
 return out;
}
function unquoteSavepoint(raw:string){return raw.replace(/^["'`\[]|["'`\]]$/g,'').toLowerCase();}
function dispatchTxSql(db:DatabaseSync,sql:string,wasInTx:boolean){
 if(TX_CONTROL_PATTERN.test(sql)){
  for(const stmt of splitSqlStatements(sql)){
   let match=/^SAVEPOINT\s+(["'`\[]?[a-zA-Z0-9_]+["'`\]]?)\s*$/i.exec(stmt);
   if(match){notifyTx(db,'onSavepoint',unquoteSavepoint(match[1]!));continue;}
   match=/^ROLLBACK(?:\s+TRANSACTION)?\s+TO(?:\s+SAVEPOINT)?\s+(["'`\[]?[a-zA-Z0-9_]+["'`\]]?)\s*$/i.exec(stmt);
   if(match){notifyTx(db,'onRollbackTo',unquoteSavepoint(match[1]!));continue;}
   match=/^RELEASE(?:\s+SAVEPOINT)?\s+(["'`\[]?[a-zA-Z0-9_]+["'`\]]?)\s*$/i.exec(stmt);
   if(match){notifyTx(db,'onRelease',unquoteSavepoint(match[1]!));continue;}
   if(/^(?:COMMIT|END)(?:\s+TRANSACTION)?\s*$/i.test(stmt)){notifyTx(db,'onCommit');continue;}
   if(/^ROLLBACK(?:\s+TRANSACTION)?\s*$/i.test(stmt)){notifyTx(db,'onRollback');continue;}
  }
 }
 if(wasInTx&&!db.isTransaction)notifyTx(db,'onCommit');
}

const writeError=(error:unknown)=>{
 const code=error&&typeof error==='object'?(error as {errcode?:unknown}).errcode:undefined;
 return typeof code==='number'&&(code&255)===13?new StoreError('SQLite storage is full',507,{cause:error}):error;
};

const safeInteger=(value:number|bigint):number|bigint=>typeof value==='bigint'&&value>=BigInt(Number.MIN_SAFE_INTEGER)&&value<=BigInt(Number.MAX_SAFE_INTEGER)?Number(value):value;

// Additional invalidation fence for repairs, imports and direct SQL writes.
// SQLite reports target tables while compiling a statement (including any
// nested writes). Remember that fact with the prepared handle, never SQL text
// or bind values. It supplements, but does not publish, committed revisions.
const projectionInputs=new Set([
 'items','item_chunks','item_outputs','evidence_links','changes','insights','devices',
 'assistant_cards','assistant_card_versions','assistant_card_feedback',
 'assistant_card_feedback_evidence','assistant_card_feedback_context','assistant_commitments','assistant_matters',
 'owner_questions','task_records','pipeline_work_queue','material_state','sources','context_annotations',
 'file_control_state','connector_sync_state','memories','memory_deletions','memory_provider_evidence_revocations',
]);
type CachedStatement={statement:StatementSync;activeIterators:number;projectionWrite:boolean};
const statementCaches=new WeakMap<StoreDatabase,Map<string,CachedStatement>>();
const cacheFor=(db:StoreDatabase):Map<string,CachedStatement>=>{
 let cache=statementCaches.get(db);
 if(!cache){cache=new Map();statementCaches.set(db,cache);}
 return cache;
};

type ProjectionWrites={generation:number;compilingWrite:boolean};
const projectionWrites=new WeakMap<DatabaseSync,ProjectionWrites>();

export function watchProjectionWrites(db:DatabaseSync){
 // Early Node 24 releases lack setAuthorizer. Use a conservative connection
 // change count there. Never use a projection hint as a permission check.
 if(!(db instanceof StoreDatabase)||projectionWrites.has(db)||!db.setAuthorizer)return;
 const watcher={generation:0,compilingWrite:false};
 db.setAuthorizer((action,table)=>{
  if((action===constants.SQLITE_UPDATE||action===constants.SQLITE_INSERT||action===constants.SQLITE_DELETE)
     &&table&&projectionInputs.has(table))watcher.compilingWrite=true;
  return constants.SQLITE_OK;
 });
 statementCaches.get(db)?.clear();
 projectionWrites.set(db,watcher);
}
export function projectionWriteGeneration(db:DatabaseSync){return projectionWrites.get(db)?.generation;}

/** FTS5 contentless deletions can leave a 64-bit internal rowid on the
 * connection. Even UPDATE/DELETE run() reads that unrelated lastInsertRowid.
 * Decode write receipts losslessly without changing query result types.
 * Also retains an LRU cache of compiled statements so repeated SQL calls do
 * not re-parse and re-bind wrappers on every invocation. */
export class StoreDatabase extends DatabaseSync {
 override close():void{
  notifyTx(this,'onRollback');
  statementCaches.get(this)?.clear();
  super.close();
 }

 override exec(sql:string):void{
  if(SCHEMA_DDL_PATTERN.test(sql))statementCaches.get(this)?.clear();
  const wasInTx=this.isTransaction;
  const watcher=projectionWrites.get(this);
  if(watcher)watcher.compilingWrite=false;
  try{super.exec(sql);}catch(error){if(wasInTx&&!this.isTransaction)notifyTx(this,'onRollback');throw writeError(error);}
  finally{if(watcher?.compilingWrite)watcher.generation++;}
  dispatchTxSql(this,sql,wasInTx);
 }

 override prepare(sql:string):StatementSync {
  const cache=cacheFor(this);
  const watcher=projectionWrites.get(this);
  const compile=():CachedStatement=>{
   if(watcher)watcher.compilingWrite=false;
   const statement=super.prepare(sql);
   return {statement,activeIterators:0,projectionWrite:watcher?.compilingWrite??false};
  };
  let entry:CachedStatement;
  let dedicated=false;
  if(sql.length<=MAX_CACHED_SQL_LENGTH){
   const cached=cache.get(sql);
   if(cached&&cached.activeIterators===0){
    cache.delete(sql);
    cache.set(sql,cached);
    entry=cached;
   }else if(!cached){
    entry=compile();
    if(cache.size>=MAX_CACHED_STATEMENTS){
     const oldest=cache.keys().next().value;
     if(oldest!==undefined)cache.delete(oldest);
    }
    cache.set(sql,entry);
   }else{
    entry=compile();
    dedicated=true;
   }
  }else{
   entry=compile();
   dedicated=true;
  }
  let target=entry;
  let readBigInts=false;
  const ensureDedicated=()=>{
   if(dedicated)return;
   target=compile();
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
    const st=target.statement,wasInTx=this.isTransaction;
    st.setReadBigInts(true);
    try{
     const result=st.run(...args);
     if(target.projectionWrite&&result.changes)watcher!.generation++;
     return readBigInts?result:{changes:safeInteger(result.changes),lastInsertRowid:safeInteger(result.lastInsertRowid)};
    }catch(error){if(wasInTx&&!this.isTransaction)notifyTx(this,'onRollback');throw writeError(error);}finally{st.setReadBigInts(readBigInts);}
   }) as StatementSync['run'],
   get:((...args:Parameters<StatementSync['get']>)=>{const wasInTx=this.isTransaction;try{if(target.projectionWrite)watcher!.generation++;return target.statement.get(...args);}catch(error){if(wasInTx&&!this.isTransaction)notifyTx(this,'onRollback');throw writeError(error);}}) as StatementSync['get'],
   all:((...args:Parameters<StatementSync['all']>)=>{const wasInTx=this.isTransaction;try{if(target.projectionWrite)watcher!.generation++;return target.statement.all(...args);}catch(error){if(wasInTx&&!this.isTransaction)notifyTx(this,'onRollback');throw writeError(error);}}) as StatementSync['all'],
   iterate:((...args:Parameters<StatementSync['iterate']>)=>{
    if(target.activeIterators>0)return this.prepare(sql).iterate(...args);
    const active=target;
    if(active.projectionWrite)watcher!.generation++;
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
