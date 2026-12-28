import {withQueryAuthority} from './query-authority.js';
import {AsyncLocalStorage} from 'node:async_hooks';
import {z} from 'zod';
import {AgentTimeoutError,type QueryInput} from '@mote/agent';
import type {QueryResult} from '@mote/shared';
import {describeAssistantSchemaIssue} from './assistant-card-output.js';
import {TOPIC_CLASSIFICATION_INSTRUCTION,parseTopicClassification,type AutomaticTopics} from './automatic-topics.js';
import {type BackgroundModelAuthorization,type ModelConnection} from './background-model-authorization.js';
import type {ModelAuthorizationHost} from './model-authorization-host.js';
import {ExecutionEngine,ExecutionFailure,type ExecutionStep} from './execution-engine.js';
import {EXECUTION_POLICIES} from './execution-policy.js';
import {memoryBodyDigest,type Memory} from './memory-schema.js';
import {StoreError,sha256,type EvidenceStore as Store} from './evidence-store.js';
import type {MemoryStore} from './memory.js';

export type MemoryTopicsSelection={profileId:string;model:string;connection:ModelConnection};
type Pin={id:string;version:number;fingerprint:string;digest:string};
type Input={parentId:string;selection:MemoryTopicsSelection;memories:Pin[]};
export interface MemoryTopicsHostOptions {readonly store:Store;readonly memories:MemoryStore;readonly executor:ExecutionEngine;readonly control:BackgroundModelAuthorization;readonly host:ModelAuthorizationHost;readonly topics:AutomaticTopics;readonly assertReadable:(memories:Memory[])=>Promise<void>;readonly select:(profileId?:string,model?:string)=>MemoryTopicsSelection;readonly query:(input:QueryInput)=>Promise<QueryResult>}
const pin=(memory:Memory):Pin=>({id:memory.id,version:memory.version,fingerprint:memory.fingerprint,digest:memoryBodyDigest(memory)});
const classifierId='mote.memory-topics';

/** A durable dependent of the publishing Memory task. No timer, GET, retry or
 * recovery path creates admission or consumes fresh original triggers. */
export class MemoryTopicsHost {
 private context=new AsyncLocalStorage<{input:Input;assert:()=>Promise<void>}>();
 private disposers:Array<()=>void|Promise<void>>=[];
 private closing?:Promise<void>;
 constructor(private options:MemoryTopicsHostOptions){
  const {topics,executor,control,host}=options;
  this.disposers.push(topics.register({id:classifierId,version:'1',classify:async({memories,signal})=>{
   const context=this.context.getStore();if(!context)throw new ExecutionFailure('blocked','topic_admission_missing');
   await context.assert();await host.assertEvidence(memories.flatMap(memory=>memory.evidenceIds));
   const input:QueryInput={question:TOPIC_CLASSIFICATION_INSTRUCTION+'\n'+JSON.stringify(memories.map(memory=>({id:memory.id,title:memory.title,statement:memory.statement,uncertainty:memory.uncertainty,attribution:memory.admission?.attribution}))),modelProfileId:context.input.selection.profileId,modelOverride:context.input.selection.model,signal,assertContextAuthority:()=>signal.throwIfAborted(),
    hostRetrieval:'none',hostToolSelection:[],
    responseMode:'other',structuredAnswer:{allowBare:true,instructions:'Return the topic object with its trees array. Use only supplied Memory IDs for membership.'},
    validateOutput:async result=>{
     await context.assert();
     try{parseTopicClassification(JSON.parse(result.answer.trim().replace(/^```(?:json)?\s*\n?/,'').replace(/\n?```$/,'')),memories.map(memory=>memory.id));}
     catch(error){
      const detail=error instanceof z.ZodError?' '+error.issues.slice(0,3).map(issue=>describeAssistantSchemaIssue(issue).feedback).join(' ')
       :error instanceof StoreError?' '+error.message:'';
      return {code:'topic_classification_invalid',feedback:`Return only the requested topic JSON. Use zero to twenty trees, each with one to one hundred nodes. Every leaf node must reference supplied Memory UUIDs (parent grouping nodes may have empty memoryIds when descendants reference supplied UUIDs), without duplicate or invented references. Tree IDs must be unique; node IDs must be unique within each tree and match [a-z][a-z0-9.-]{0,99}; labels must contain one to one hundred characters. Omit parentId or set null for root nodes; every parent must exist in the same tree, with no cycles. Return {"trees":[]} when no supported grouping is useful.${detail}`};
     }
    }};
   const result=await withQueryAuthority(context.assert,async ()=>await options.query(input));await context.assert();return parseTopicClassification(JSON.parse(result.answer.trim().replace(/^```(?:json)?\s*\n?/,'').replace(/\n?```$/,'')),memories.map(memory=>memory.id));
  }}));
  this.disposers.push(executor.register({kind:'memory.topics',pool:'memory.topics',concurrency:()=>1,policy:EXECUTION_POLICIES.modelCall,
   validate:async step=>await this.current(step),
   execute:async(step,signal,grant)=>{
    const input=step.input as unknown as Input,admissionId=control.currentId;
    if(!admissionId)throw new ExecutionFailure('blocked','topic_admission_missing');
    const assert=async ()=>{
     await grant.assert();
     if(!await this.current(step))throw new ExecutionFailure('stale','topic_input_changed');
     await control.assertCurrent({id:input.selection.connection.id,fingerprint:input.selection.connection.fingerprint});
     const memories=await this.pinned(input);
     await options.assertReadable(memories);
     await host.assertEvidence(memories.flatMap(memory=>memory.evidenceIds));
    };
    await assert();return await this.context.run({input,assert},async ()=>await topics.classify({operationId:step.id,classifierId,memoryIds:input.memories.map(memory=>memory.id)},{admissionId,signal,assertCurrent:assert,commit:async write=>await grant.commit(write)}));
   },commit:()=>{},classify:error=>error instanceof ExecutionFailure?error:error instanceof AgentTimeoutError?
    new ExecutionFailure('transient','provider_timeout'):new ExecutionFailure('blocked','topic_classification_failed'),
  }));
 }
 private async pinned(input:Input){
  const cards=await this.options.memories.getMany(input.memories.map(saved=>saved.id),{includeHistory:true,status:'published'});
  return input.memories.map(saved=>{
   const card=cards.get(saved.id);
   if(!card||card.id!==saved.id||card.status!=='published'||card.supersededBy||card.version!==saved.version||
      card.fingerprint!==saved.fingerprint||memoryBodyDigest(card)!==saved.digest)throw new ExecutionFailure('stale','topic_input_changed');
   return card;
  });
 }
 private async current(step:ExecutionStep){
  try{const input=step.input as unknown as Input,selected=this.options.select(input.selection.profileId,input.selection.model);
   if(selected.profileId!==input.selection.profileId||selected.model!==input.selection.model||selected.connection.id!==input.selection.connection.id||selected.connection.fingerprint!==input.selection.connection.fingerprint)return false;
   await this.pinned(input);
   return true;
  }catch{return false;}
 }
 async enqueue(parent:ExecutionStep,memories:readonly Memory[],profileId?:string,model?:string){
  const {store,executor,control}=this.options;
  if(!store.db.inTransaction)throw Error('Topic dependent work requires the Memory publication transaction');
  // A local fixture/manual store write is not an admitted model task.
  if(!await control.stepAuthority(parent.id))return;
  const selected=this.options.select(profileId,model),published=memories.filter(memory=>memory.status==='published'&&!memory.supersededBy).sort((a,b)=>a.id.localeCompare(b.id));
  for(let offset=0;offset<published.length;offset+=100){
   const input:Input={parentId:parent.id,selection:selected,memories:published.slice(offset,offset+100).map(pin)},id='memory-topics:'+sha256(JSON.stringify([parent.id,input]));
   await executor.enqueue(parent.operationId,'memory.topics',{...input},{id,dependencies:[parent.id],optional:true});
   await control.inheritStep(parent.id,id);
  }
 }
 /** An explicit topic retry requeues the optional classifier with the
  * original admission and immutable Memory pins. */
 async retry(operationId:string){
  if(this.closing)return;
  const {store,executor,control}=this.options,db=store.db;
  let cursor:number|undefined,reopened=false;
  await db.transaction(async()=>{
   do{
    const page=await executor.list({operationId,kind:'memory.topics',cursor,limit:100});
    for(const step of page.items){
     if(step.operationId!==operationId||!['blocked','failed'].includes(step.state)||
        !['topic_classification_failed','provider_timeout'].includes(step.error??'')||executor.isActiveStep(step.id))continue;
     const admission=await control.stepAuthority(step.id);
     if(!admission||await control.workState(admission)!=='current'||!await this.current(step))continue;
     await executor.retry(step.id,true);reopened=true;
    }
    cursor=page.nextCursor??undefined;
   }while(cursor!==undefined);
  });
  if(reopened)executor.localEffect(()=>{void executor.tick().catch(()=>{});});
 }
 close(){return this.closing??= (async()=>{for(const dispose of this.disposers.reverse())await dispose();})();}
}
