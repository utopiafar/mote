import {sourceContextDeclarationSchema,type SourceContextDeclaration} from '@mote/shared';
import {SourceContextStore} from './source-context.js';
import {StoreError} from './evidence-store.js';

/** Metadata reads have their own lineage; they are never synthetic captures. */
export function combineSourceContextDependencies(values:readonly (readonly SourceContextDeclaration[]|undefined)[]):SourceContextDeclaration[]{
  const result=new Map<string,SourceContextDeclaration>();
  for(const pins of values)for(const value of pins??[]){
    const pin=sourceContextDeclarationSchema.parse(value);
    result.set(JSON.stringify([pin.kind??'description',pin.sourceId,pin.version,pin.fingerprint]),pin);
  }
  return [...result.values()];
}
export function sourceContextDependenciesCurrent(contexts:SourceContextStore,pins:readonly SourceContextDeclaration[]|undefined):boolean{
  try{assertSourceContextDependencies(contexts,pins);return true;}catch{return false;}
}
export function assertSourceContextDependencies(contexts:SourceContextStore,pins:readonly SourceContextDeclaration[]|undefined){
  for(const value of pins??[]){
    const pin=sourceContextDeclarationSchema.parse(value);let current:SourceContextDeclaration|undefined;
    try{current=pin.kind==='metadata'?contexts.metadataIdentity(pin.sourceId):contexts.identity(pin.sourceId);}catch{throw Object.assign(new StoreError('Source context changed; retry with current context',409),{code:'source_context_changed'});}
    if(!current||current.version!==pin.version||current.fingerprint!==pin.fingerprint)throw Object.assign(new StoreError('Source context changed; retry with current context',409),{code:'source_context_changed'});
  }
}
/** Verify that pinned declarations belong to existing sources and match their
 * immutable stored version without requiring the source head to stay at that version. */
export function assertSourceContextDeclarationsIntact(contexts:SourceContextStore,pins:readonly SourceContextDeclaration[]|undefined){
  for(const value of pins??[]){
    const pin=sourceContextDeclarationSchema.parse(value);
    try{
      contexts.metadataIdentity(pin.sourceId);
      if(pin.kind!=='metadata'){
        const current=contexts.identity(pin.sourceId);
        // `context_annotations` stores the single latest revision; historical
        // materials pinned to an earlier revision stay readable while newer or
        // mismatched current pins fail closed.
        if(current&&pin.version>current.version)throw Error();
        if(current&&pin.version===current.version&&pin.fingerprint!==current.fingerprint)throw Error();
      }
    }catch{throw Object.assign(new StoreError('Source context is no longer available',409),{code:'source_context_changed'});}
  }
}
export function sourceContextDeclarationsIntact(contexts:SourceContextStore,pins:readonly SourceContextDeclaration[]|undefined):boolean{
  try{assertSourceContextDeclarationsIntact(contexts,pins);return true;}catch{return false;}
}
/** Historical Materials freeze the source declaration version that existed at
 * publication time. Keep pins that are live at operation start for in-flight
 * fencing while still verifying that historical declarations remain intact. */
export function liveSourceContextPins(contexts:SourceContextStore,pins:readonly SourceContextDeclaration[]|undefined):SourceContextDeclaration[]{
  assertSourceContextDeclarationsIntact(contexts,pins);
  return (pins??[]).filter(pin=>sourceContextDependenciesCurrent(contexts,[pin]));
}
