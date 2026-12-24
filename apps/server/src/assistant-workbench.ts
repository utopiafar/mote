import {isAbsentSource} from './sources.js';
import {asyncFilter,asyncSome,asyncFlatMap,asyncMap} from './async-collections.js';
import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import {formatEvidenceRef,sourceContentTime,workspaceRequestSchema,workspaceCommandSchema,
  type QueryScope,type WorkspaceBlock,type WorkspaceRequest,type WorkspaceView,type WorkspaceCommandReference} from '@mote/shared';
import {AssistantMatters,type Matter,type MatterAuthority} from './assistant-matters.js';
import type {AssistantCommitments} from './assistant-commitments.js';
import {readCurrentMemoryDetails} from './current-memory.js';
import {EvidenceExposurePolicy} from './evidence-exposure.js';
import type {EvidenceReader} from './evidence-reader.js';
import type {Memory} from './memory-schema.js';
import type {MemoryOwnerPublication} from './features/memory/publication.js';
import {StoreError,sha256,type EvidenceStore as Store} from './evidence-store.js';
import {ASSISTANT_REVISION,projectionFence} from './projection-revisions.js';
import {canonicalRecipeJson} from './recipe-contract.js';

const LIMIT=20;
const emptyScope=(scope:QueryScope)=>scope.evidenceIds?.length===0||scope.kind==='selection'&&scope.sourceIds?.length===0;
const fields=(...keys:string[])=>keys.map(key=>({key,labelKey:key}));
const list=(itemKey:string,...keys:string[]):WorkspaceBlock=>({type:'list',itemKey,fields:fields(...keys)});

/** A saved scope can narrow a workbench, never expand the request. In
 * particular, a broad owner goal must not appear in a narrow source view. */
function containsScope(request:QueryScope,saved:QueryScope){
  if(request.deviceId!==undefined&&request.deviceId!==saved.deviceId)return false;
  if(request.after!==undefined&&(saved.after===undefined||Date.parse(saved.after)<Date.parse(request.after)))return false;
  if(request.before!==undefined&&(saved.before===undefined||Date.parse(saved.before)>Date.parse(request.before)))return false;
  if(request.evidenceIds!==undefined&&(saved.evidenceIds===undefined||saved.evidenceIds.some(id=>!request.evidenceIds!.includes(id))))return false;
  if(request.kind==='selection'&&request.sourceIds!==undefined&&
    (saved.kind!=='selection'||saved.sourceIds===undefined||saved.sourceIds.some(id=>!request.sourceIds!.includes(id))))return false;
  return true;
}

/** Fixed compositions over existing domain readers, cached by the same
 * projection authority as the owner feed. Writes advance that authority before
 * the command's resulting view is assembled. */
export class AssistantWorkbench {
  private readonly views=new Map<string,Promise<WorkspaceView>>();

  constructor(private readonly store:Store,private readonly reader:EvidenceReader,
    private readonly matters:AssistantMatters,private readonly commitments:AssistantCommitments,
    private readonly memoryOwner:Pick<MemoryOwnerPublication,'correct'|'withOwnerWork'>){}

  private rememberView(key:string,value:Promise<WorkspaceView>){
    this.views.delete(key);this.views.set(key,value);
    if(this.views.size>64){const oldest=this.views.keys().next().value;if(oldest!==undefined)this.views.delete(oldest);}
  }

  private policy(scope:QueryScope){
    return scope.kind==='selection'&&scope.sourceIds!==undefined?
      new EvidenceExposurePolicy([],context=>scope.sourceIds!.includes(context.sourceId??'')):new EvidenceExposurePolicy();
  }
  private async selected(id:string,scope:QueryScope){
    if(scope.evidenceIds===undefined||scope.evidenceIds.includes(id))return true;
    const roots=await asyncFilter((await this.reader.memories.dependencyIds(id)),async parent=>parent!==id&&
      Boolean(await this.store.db.get('SELECT 1 FROM items WHERE id=$1 AND fingerprint IS NOT NULL AND deleted_at IS NULL',[parent])));
    return roots.length>0&&roots.every(parent=>scope.evidenceIds!.includes(parent));
  }
  private async evidence(ids:readonly string[],scope:QueryScope){
    if(emptyScope(scope))return [];
    const policy=this.policy(scope);
    return await asyncFilter((await this.reader.evidence(ids.map(id=>formatEvidenceRef('capture',id)),scope)),async record=>
      !record.privacy.excluded&&await this.selected(record.id,scope)&&await this.reader.memories.isCurrentEvidence(record.id)&&
      await this.reader.contextDependenciesAllowed([record.id],policy));
  }
  private async visible(matter:Matter,scope:QueryScope){
    if(emptyScope(scope)||!containsScope(scope,matter.scope))return false;
    if(matter.scope.kind==='selection'&&await asyncSome(matter.scope.sourceIds??[],async id=>{
      try{await this.reader.sources.getSource(id);return false;}catch(error){if(!isAbsentSource(error))throw error;return true;}
    }))return false;
    return (await this.evidence(matter.evidenceIds,scope)).length===matter.evidenceIds.length;
  }
  private async matter(id:string,scope:QueryScope){
    try{const value=await this.matters.get(id);return await this.visible(value,scope)?value:undefined;}
    catch(error){if(error instanceof StoreError&&error.statusCode===404)return;throw error;}
  }
  private async memoryCurrent(memory:Memory,scope:QueryScope){
    const {kind,...bounds}=scope;
    const current=(await this.reader.memoryPage({...bounds,id:formatEvidenceRef('memory',memory.id),status:'published',
      layer:'memory',includeHistory:false,includeStale:false,limit:1},false)).items[0];
    return current?.id===memory.id&&(await this.reader.memories.get(memory.id)).version===memory.version;
  }
  private async memorySources(memory:Memory){
    return [...new Set(await asyncFlatMap(memory.evidence,async proof=>{
      if(!proof.sourceId)return [];
      try{return [(await this.reader.sources.getSource(proof.sourceId)).name];}catch(error){if(!isAbsentSource(error))throw error;return [];}
    }))].join(', ');
  }

  async read(raw:unknown):Promise<WorkspaceView>{
    const request=workspaceRequestSchema.parse(raw);
    const key=async()=>sha256(canonicalRecipeJson({request,revision:await projectionFence(this.store.db),
      deletion:await this.store.deletionRevision(),authority:this.reader.authorityEpoch()}));
    if(this.store.db.inTransaction)return await this.build(request);
    for(let attempt=0;attempt<3;attempt++){
      const before=await key(),pending=this.views.get(before)??this.build(request);
      this.rememberView(before,pending);
      try{
        const value=await pending;
        if(before===await key())return value;
      }catch(error){if(this.views.get(before)===pending)this.views.delete(before);throw error;}
      if(this.views.get(before)===pending)this.views.delete(before);
    }
    throw new StoreError('Workspace changed during read',409);
  }

  private async build(request:WorkspaceRequest):Promise<WorkspaceView>{
    const scope=request.scope;
    const data:Record<string,unknown>={matters:[],memories:[],commitments:[],progress:[],files:[],evidence:[]};
    const commands:WorkspaceCommandReference[]=[{id:'refresh',apiVersion:'1'}];
    const problems:WorkspaceBlock[]=[];
    const failed=()=>problems.push({type:'status',state:'error',textKey:'failed'});
    const unavailable=()=>problems.push({type:'status',state:'unavailable',textKey:'unavailable'});
    const limited=()=>problems.push({type:'status',state:'unavailable',textKey:'limited'});
    let target:Matter|undefined,person:Memory|undefined,memories:Memory[]=[],readScope=scope;

    if(!emptyScope(scope)){
      try{
        target=request.matterId?await this.matter(request.matterId,scope):undefined;
        if(target)readScope=target.scope;
        if(request.matterId&&!target)unavailable();
      }catch{failed();}

      if(!request.matterId||target){
        try{
          const page=await readCurrentMemoryDetails(this.reader,readScope,{id:request.personMemoryId,level:'detail',limit:LIMIT});
          // The provider read is asynchronous. Check all cards once more after
          // it settles, so a withdrawal/correction cannot retain an early body.
          memories=await asyncFilter(page.items,async memory=>await this.memoryCurrent(memory,readScope));
          person=request.personMemoryId?memories.find(memory=>memory.id===request.personMemoryId):undefined;
          if(request.personMemoryId&&!person)unavailable();
          if(page.nextCursor)limited();
        }catch{failed();}
      }
      const targetAvailable=(!request.matterId||target)&&(!request.personMemoryId||person);
      if(targetAvailable){
        // Recheck target authority after the asynchronous read.
        if(target&&(await this.matter(target.id,scope))?.revision!==target.revision){target=undefined;memories=[];unavailable();}
        else{
          data.memories=await asyncMap(memories,async memory=>({id:memory.id,title:memory.title,statement:memory.statement,
            uncertainty:memory.uncertainty,state:memory.status,source:await this.memorySources(memory)}));
          if(target){
            Object.assign(data,{goal:target.goal,state:target.state});
            if(target.state!=='archived')commands.push(
              {id:'matter.edit',apiVersion:'1',matterId:target.id,expectedRevision:target.revision},
              {id:target.state==='active'?'matter.pause':'matter.resume',apiVersion:'1',matterId:target.id,expectedRevision:target.revision},
              {id:'matter.archive',apiVersion:'1',matterId:target.id,expectedRevision:target.revision});
          }
          if(person){
            Object.assign(data,{title:person.title,statement:person.statement,state:person.status});
            commands.push({id:'memory.correct',apiVersion:'1',memoryId:person.id,version:person.version});
          }
          try{
            const page=await this.commitments.page({scope:readScope,matterId:target?.id,personMemoryId:person?.id,limit:LIMIT});
            data.commitments=page.items.map(item=>({id:item.id,title:item.title,state:item.status,
              deadline:item.deadline?.text??null,dueState:item.dueState}));
            data.progress=page.items.flatMap(item=>item.timeline.map(event=>({summary:event.summary,
              occurredAt:event.occurredAt,recordedAt:event.createdAt,kind:event.origin==='proposal'?event.kind:'owner'}))).slice(0,LIMIT);
            if(page.nextCursor||page.items.reduce((count,item)=>count+item.timeline.length,0)>LIMIT)limited();
          }catch{failed();}
          const related=target?.evidenceIds.length?new Set(target.evidenceIds):person?
            new Set(await asyncFlatMap(person.evidenceIds,async id=>await this.reader.memories.dependencyIds(id))):undefined;
          try{
            const files=this.reader.files;
            if(!files)unavailable();
            else{
              const sourceId=readScope.kind==='selection'&&readScope.sourceIds?.length===1?readScope.sourceIds[0]:undefined;
              const page=await files.list({after:readScope.after,before:readScope.before,deviceId:readScope.deviceId,sourceId,limit:100});
              const candidates=page.items.filter(item=>!related||related.has(item.captureId));
              const readable=new Set((await this.evidence(candidates.map(item=>item.captureId),readScope)).map(record=>record.id));
              const visible=candidates.filter(item=>readable.has(item.captureId));
              data.files=await asyncMap(visible.slice(0,LIMIT),async item=>{
                const view=await files.fileView(item.captureId);
                // Keep FileView coverage, independent original availability
                // and locators; never embed item.text or an executable URI.
                return {id:view.captureId,title:view.item.title,source:view.sourceId,retention:view.retention,
                  extraction:view.coverage.extraction.status,semantic:view.coverage.semantic.status,embedding:view.coverage.embedding.status,
                  reason:view.coverage.extraction.reason??null,
                  original:view.canOpenOriginal,originMissing:view.originMissing,coverage:view.coverage};
              });
              if((data.files as {extraction:string;semantic:string}[]).some(item=>item.extraction==='failed'||item.semantic==='failed'))failed();
              if(visible.length>LIMIT)limited();
            }
          }catch{data.files=[];failed();}
          try{
            const ids=related?[...related]:memories.flatMap(memory=>memory.evidenceIds);
            data.evidence=(await this.evidence([...new Set(ids)],readScope)).slice(0,LIMIT).map(record=>({
              ref:formatEvidenceRef('capture',record.id),title:record.windowTitle||record.appName,observedAt:record.capturedAt,
              recordedAt:record.provenance?.document?.recordedAt??null,occurredAt:record.provenance?.document?.occurredAt??null,
            }));
          }catch{failed();}
        }
      }
    }else problems.push({type:'status',state:'empty',textKey:'empty'});

    // Enumerate choices after all asynchronous provider reads. A choice label
    // has the same current disclosure rules as the detail it opens.
    if(!emptyScope(scope)&&request.template!=='person'&&(!request.matterId||target))try{
      const page=await this.matters.page({limit:100}),visible=await asyncFilter(page.items,async item=>await this.visible(item,scope));
      data.matters=visible.slice(0,LIMIT).map(item=>({id:item.id,title:item.goal,state:item.state}));
      if(visible.length>LIMIT)limited();
    }catch{failed();}
    const sections:Record<WorkspaceRequest['template'],WorkspaceBlock[]>={
      project:[list('matters','title','state'),list('commitments','title','state','deadline'),list('progress','summary','occurredAt','recordedAt'),list('files','title','extraction'),list('memories','title','statement')],
      person:[list('memories','title','statement','source'),list('commitments','title','state','deadline'),list('progress','summary','occurredAt','recordedAt'),list('evidence','title','observedAt','occurredAt','recordedAt')],
      travel:[list('matters','title','state'),list('commitments','title','deadline','state'),list('files','title','original','extraction'),list('memories','title','statement')],
      reading:[list('matters','title','state'),list('files','title','extraction','reason','semantic','embedding','original'),list('memories','title','statement'),list('evidence','title','observedAt','occurredAt','recordedAt')],
    };
    const components:WorkspaceBlock[]=[{type:'detail',fields:request.template==='person'?fields('title','statement','state'):fields('goal','state')},
      ...sections[request.template],...problems];
    if(commands.some(command=>command.id==='matter.edit'))components.push({type:'form',fields:[{key:'goal',labelKey:'goal',input:'text',required:true}],submitCommand:'matter.edit'});
    if(commands.some(command=>command.id==='memory.correct'))components.push({type:'form',fields:[
      {key:'title',labelKey:'title',input:'text',required:true},{key:'statement',labelKey:'statement',input:'text',required:true},
    ],submitCommand:'memory.correct'});
    for(const command of commands)if(!['matter.edit','memory.correct'].includes(command.id))components.push({
      type:'action',command:command.id,labelKey:command.id.replace('matter.',''),
    });
    return {request,descriptor:{id:`assistant.workbench.${request.template}`,kind:'declarative-view',apiVersion:'1',platforms:['web','mac','android'],
      presentation:{labelKey:request.template,i18nNamespace:'mote'},commands:commands.map(({id,apiVersion})=>({id,apiVersion}))},
      spec:{components},data,commands};
  }

  async command(raw:unknown):Promise<WorkspaceView>{
    const {request,command,input}=workspaceCommandSchema.parse(raw);
    const view=await this.read(request);
    if(!view.commands.some(current=>isDeepStrictEqual(current,command)))throw new StoreError('Workspace command changed; reload before continuing',409);
    if(command.id==='memory.correct'){
      const values=z.object({title:z.string().trim().min(1).max(500),statement:z.string().trim().min(1).max(8000)}).strict().parse(input);
      const corrected=await this.memoryOwner.withOwnerWork(async()=>{
        const current=(await readCurrentMemoryDetails(this.reader,request.scope,{id:command.memoryId,level:'detail',limit:1})).items[0];
        if(!current||current.version!==command.version||!await this.memoryCurrent(current,request.scope))throw new StoreError('Workspace command changed; reload before continuing',409);
        return await this.memoryOwner.correct(command.memoryId,{...values,version:command.version});
      });
      return await this.read({...request,personMemoryId:corrected.id});
    }
    if(command.id.startsWith('matter.')&&'matterId' in command){
      if((await this.matter(command.matterId,request.scope))?.revision!==command.expectedRevision)throw new StoreError('Workspace command changed; reload before continuing',409);
      const values=command.id==='matter.edit'?z.object({goal:z.string().trim().min(1).max(8000)}).strict().parse(input):z.object({}).strict().parse(input??{});
      const authority:MatterAuthority={currentEvidence:async ids=>(await this.evidence(ids,request.scope)).map(record=>({id:record.id,
        title:record.windowTitle,sourceId:record.provenance?.sourceId,deviceId:record.deviceId,at:sourceContentTime(record)})),currentTask:()=>undefined};
      await this.matters.command({type:command.id.slice('matter.'.length),matterId:command.matterId,expectedRevision:command.expectedRevision,...values},authority);
      await this.store.invalidation.bumpProjection(ASSISTANT_REVISION);
    }else z.object({}).strict().parse(input??{});
    return await this.read(request);
  }
}
