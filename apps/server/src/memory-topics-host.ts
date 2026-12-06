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
export interface MemoryTopicsHostOptions {readonly store:Store;readonly memories:MemoryStore;readonly executor:ExecutionEngine;readonly control:BackgroundModelAuthorization;readonly host:ModelAuthorizationHost;readonly topics:AutomaticTopics;readonly assertReadable:(memories:Memory[])=>void;readonly select:(profileId?:string,model?:string)=>MemoryTopicsSelection;readonly query:(input:QueryInput)=>Promise<QueryResult>}
const pin=(memory:Memory):Pin=>({id:memory.id,version:memory.version,fingerprint:memory.fingerprint,digest:memoryBodyDigest(memory)});
const classifierId='mote.memory-topics';

/** A durable dependent of the publishing Memory task. No timer, GET, retry or
 * recovery path creates admission or consumes fresh original triggers. */
export class MemoryTopicsHost {
 private context=new AsyncLocalStorage<{input:Input;assert:()=>void}>();
 private disposers:Array<()=>void|Promise<void>>=[];
 private closing?:Promise<void>;
 constructor(private options:MemoryTopicsHostOptions){
  const {topics,executor,control,host}=options;
  this.disposers.push(topics.register({id:classifierId,version:'1',classify:async({memories,signal})=>{
   const context=this.context.getStore();if(!context)throw new ExecutionFailure('blocked','topic_admission_missing');
   context.assert();host.assertEvidence(memories.flatMap(memory=>memory.evidenceIds));
   const input:QueryInput={question:TOPIC_CLASSIFICATION_INSTRUCTION+'\n'+JSON.stringify(memories.map(memory=>({id:memory.id,title:memory.title,statement:memory.statement,uncertainty:memory.uncertainty,attribution:memory.admission?.attribution}))),modelProfileId:context.input.selection.profileId,modelOverride:context.input.selection.model,signal,assertContextAuthority:context.assert,
    hostRetrieval:'none',hostToolSelection:[],
    responseMode:'other',structuredAnswer:{allowBare:true,instructions:'Return the topic object with its trees array. Use only supplied Memory IDs for membership.'},
    validateOutput:result=>{
     context.assert();
     try{parseTopicClassification(JSON.parse(result.answer.trim().replace(/^```(?:json)?\s*\n?/,'').replace(/\n?```$/,'')),memories.map(memory=>memory.id));}
     catch(error){
      const detail=error instanceof z.ZodError?' '+error.issues.slice(0,3).map(issue=>describeAssistantSchemaIssue(issue).feedback).join(' ')
       :error instanceof StoreError?' '+error.message:'';
      return {code:'topic_classification_invalid',feedback:`Return only the requested topic JSON. Use zero to twenty trees, each with one to one hundred nodes. Every leaf node must reference supplied Memory UUIDs (parent grouping nodes may have empty memoryIds when descendants reference supplied UUIDs), without duplicate or invented references. Tree IDs must be unique; node IDs must be unique within each tree and match [a-z][a-z0-9.-]{0,99}; labels must contain one to one hundred characters. Omit parentId or set null for root nodes; every parent must exist in the same tree, with no cycles. Return {"trees":[]} when no supported grouping is useful.${detail}`};
     }
    }};
   const result=await options.query(input);context.assert();return parseTopicClassification(JSON.parse(result.answer.trim().replace(/^```(?:json)?\s*\n?/,'').replace(/\n?```$/,'')),memories.map(memory=>memory.id));
  }}));
  this.disposers.push(executor.register({kind:'memory.topics',pool:'memory.topics',concurrency:()=>1,policy:EXECUTION_POLICIES.modelCall,
   validate:step=>this.current(step),
   execute:async(step,signal,grant)=>{
    const input=step.input as unknown as Input,admissionId=control.currentId;
    if(!admissionId)throw new ExecutionFailure('blocked','topic_admission_missing');
    const assert=()=>{grant.assert();if(!this.current(step))throw new ExecutionFailure('stale','topic_input_changed');control.assertCurrent({id:input.selection.connection.id,fingerprint:input.selection.connection.fingerprint});const memories=input.memories.map(saved=>options.memories.get(saved.id));options.assertReadable(memories);host.assertEvidence(memories.flatMap(memory=>memory.evidenceIds));};
    assert();return this.context.run({input,assert},()=>topics.classify({operationId:step.id,classifierId,memoryIds:input.memories.map(memory=>memory.id)},{admissionId,signal,assertCurrent:assert}));
   },commit:()=>{},classify:error=>error instanceof ExecutionFailure?error:error instanceof AgentTimeoutError?
    new ExecutionFailure('transient','provider_timeout'):new ExecutionFailure('blocked','topic_classification_failed'),
  }));
 }
 private current(step:ExecutionStep){
  try{const input=step.input as unknown as Input,selected=this.options.select(input.selection.profileId,input.selection.model);
   return selected.profileId===input.selection.profileId&&selected.model===input.selection.model&&selected.connection.id===input.selection.connection.id&&selected.connection.fingerprint===input.selection.connection.fingerprint&&input.memories.every(saved=>{const current=pin(this.options.memories.get(saved.id));return current.id===saved.id&&current.version===saved.version&&current.fingerprint===saved.fingerprint&&current.digest===saved.digest;});
  }catch{return false;}
 }
 enqueue(parent:ExecutionStep,memories:readonly Memory[],profileId?:string,model?:string){
  const {store,executor,control}=this.options;
  if(!store.db.isTransaction)throw Error('Topic dependent work requires the Memory publication transaction');
  // A local fixture/manual store write is not an admitted model task.
  if(!control.stepAuthority(parent.id))return;
  const selected=this.options.select(profileId,model),published=memories.filter(memory=>memory.status==='published'&&!memory.supersededBy).sort((a,b)=>a.id.localeCompare(b.id));
  for(let offset=0;offset<published.length;offset+=100){
   const input:Input={parentId:parent.id,selection:selected,memories:published.slice(offset,offset+100).map(pin)},id='memory-topics:'+sha256(JSON.stringify([parent.id,input]));
   executor.enqueue(parent.operationId,'memory.topics',input as unknown as Record<string,unknown>,{id,dependencies:[parent.id],optional:true});
   control.inheritStep(parent.id,id);
  }
 }
 /** An explicit topic retry requeues the optional classifier with the
  * original admission and immutable Memory pins. */
 retry(operationId:string){
  if(this.closing)return;
  const {store,executor,control}=this.options,db=store.db;
  let cursor:number|undefined,reopened=false;
  db.exec('SAVEPOINT memory_topics_retry');
  try{
   do{
    const page=executor.list({operationId,kind:'memory.topics',cursor,limit:100});
    for(const step of page.items){
     if(step.operationId!==operationId||!['blocked','failed'].includes(step.state)||
        !['topic_classification_failed','provider_timeout'].includes(step.error??'')||executor.isActiveStep(step.id))continue;
     const admission=control.stepAuthority(step.id);
     if(!admission||control.workState(admission)!=='current'||!this.current(step))continue;
     executor.retry(step.id,true);reopened=true;
    }
    cursor=page.nextCursor??undefined;
   }while(cursor!==undefined);
   db.exec('RELEASE memory_topics_retry');
  }catch(error){if(db.isTransaction)db.exec('ROLLBACK TO memory_topics_retry; RELEASE memory_topics_retry');throw error;}
  if(reopened)executor.localEffect(()=>{void executor.tick().catch(()=>{});});
 }
 close(){return this.closing??=(async()=>{for(const dispose of this.disposers.reverse())await dispose();})();}
}
