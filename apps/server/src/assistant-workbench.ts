import {isAbsentSource} from './sources.js';
import {asyncFilter,asyncSome,asyncFlatMap,asyncMap} from './async-collections.js';
import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import {formatEvidenceRef,sourceContentTime,workspaceRequestSchema,workspaceCommandSchema,
  type QueryScope,type WorkspaceBlock,type WorkspaceRequest,type WorkspaceView,type WorkspaceCommandReference} from '@mote/shared';
import {AssistantMatters,type Matter,type MatterAuthority} from './assistant-matters.js';
import type {AssistantCommitments} from './assistant-commitments.js';
import {readCurrentMemoryDetails,readCurrentMemoryPage} from './current-memory.js';
import {EvidenceExposurePolicy} from './evidence-exposure.js';
import type {EvidenceReader} from './evidence-reader.js';
import type {Memory} from './memory-schema.js';
import type {MemoryOwnerPublication} from './features/memory/publication.js';
import {StoreError,sha256,type EvidenceStore as Store} from './evidence-store.js';
import {canonicalRecipeJson} from './recipe-contract.js';

const LIMIT=20;
type ReadPurpose='display'|'command';
type WorkspaceSnapshot={view:WorkspaceView;startedAt:number;expiresAt:number;reusable:boolean};
const commandChanged=()=>new StoreError('Workspace command changed; reload before continuing',409);
const emptyScope=(scope:QueryScope)=>scope.evidenceIds?.length===0||scope.kind==='selection'&&scope.sourceIds?.length===0;
const fields=(...keys:string[])=>keys.map(key=>({key,labelKey:key}));
const list=(itemKey:string,...keys:string[]):WorkspaceBlock=>({type:'list',itemKey,fields:fields(...keys)});
const commitmentList=(...keys:string[]):WorkspaceBlock=>({type:'list',itemKey:'commitments',
  fields:[...fields(...keys),{key:'dueState',format:'badge'}]});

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
  private readonly views=new Map<string,Promise<WorkspaceSnapshot>>();

  constructor(private readonly store:Store,private readonly reader:EvidenceReader,
    private readonly matters:AssistantMatters,private readonly commitments:AssistantCommitments,
    private readonly memoryOwner:Pick<MemoryOwnerPublication,'correct'|'withOwnerWork'>){}

  private rememberView(key:string,value:Promise<WorkspaceSnapshot>){
    this.views.delete(key);this.views.set(key,value);
    if(this.views.size>64){const oldest=this.views.keys().next().value;if(oldest!==undefined)this.views.delete(oldest);}
  }

  private policy(scope:QueryScope){
    return scope.kind==='selection'&&scope.sourceIds!==undefined?
      new EvidenceExposurePolicy([],context=>scope.sourceIds!.includes(context.sourceId??'')):new EvidenceExposurePolicy();
  }
  private async selected(ids:string[],scope:QueryScope){
    if(scope.evidenceIds===undefined)return ids;
    const explicit=new Set(scope.evidenceIds),indirect=ids.filter(id=>!explicit.has(id));
    if(!indirect.length)return ids;
    const dependencies=await this.reader.memories.dependenciesByEvidence(indirect);
    const parents=new Set(indirect.flatMap(id=>dependencies.get(id)!.filter(parent=>parent!==id)));
    const existing=new Set(parents.size?await this.store.existingCaptureIds([...parents]):[]);
    return ids.filter(id=>{
      if(explicit.has(id))return true;
      const roots=dependencies.get(id)!.filter(parent=>parent!==id&&existing.has(parent));
      return roots.length>0&&roots.every(parent=>explicit.has(parent));
    });
  }
  private async evidence(ids:readonly string[],scope:QueryScope,purpose:ReadPurpose='display'){
    if(emptyScope(scope))return [];
    const policy=this.policy(scope);
    // Keep the reader's first representation for each ID. Its grant must
    // never carry over to a second record sharing the same ID.
    const seen=new Set<string>();
    const records=(await this.reader.evidence(ids.map(id=>formatEvidenceRef('capture',id)),scope)).filter(record=>{
      if(seen.has(record.id))return false;
      seen.add(record.id);
      return !record.privacy.excluded;
    });
    // Earlier policy calls can change later links. Resolve each command grant
    // in reader order, including the saved selection and all Material members.
    if(purpose==='command'){
      const granted=await asyncFilter(records,async ({id})=>
        (await this.selected([id],scope)).length===1&&await this.reader.currentContextDependencyAllowed(id,policy));
      const current=await this.reader.currentScopedEvidenceIds(granted.map(record=>record.id),scope);
      return granted.filter(record=>current.has(record.id));
    }
    const selected=await this.selected(records.map(record=>record.id),scope);
    const allowed=await this.reader.allowedContextDependencyIds(selected,policy,scope);
    return records.filter(record=>allowed.has(record.id));
  }
  private async visible(matter:Pick<Matter,'scope'|'evidenceIds'>,scope:QueryScope,purpose:ReadPurpose='display'){
    if(emptyScope(scope)||!containsScope(scope,matter.scope))return false;
    if(matter.scope.kind==='selection'&&await asyncSome(matter.scope.sourceIds??[],async id=>{
      try{await this.reader.sources.getSource(id);return false;}catch(error){if(!isAbsentSource(error))throw error;return true;}
    }))return false;
    const readable=new Set((await this.evidence(matter.evidenceIds,scope,purpose)).map(record=>record.id));
    return matter.evidenceIds.every(id=>readable.has(id));
  }
  private async matter(id:string,scope:QueryScope,purpose:ReadPurpose='display'){
    try{const value=await this.matters.get(id);return await this.visible(value,scope,purpose)?value:undefined;}
    catch(error){if(error instanceof StoreError&&error.statusCode===404)return;throw error;}
  }
  private async memoryRows(memories:readonly Memory[]){
    const sourceIds=(memory:Memory)=>memory.evidence.flatMap(proof=>proof.sourceId?[proof.sourceId]:[]);
    const names=await this.reader.sources.sourceNames(memories.flatMap(sourceIds));
    return memories.map(memory=>({id:memory.id,title:memory.title,statement:memory.statement,
      uncertainty:memory.uncertainty,state:memory.status,
      source:[...new Set(sourceIds(memory).flatMap(id=>names.get(id)??[]))].join(', ')}));
  }

  async read(raw:unknown):Promise<WorkspaceView>{
    const request=workspaceRequestSchema.parse(raw);
    const key=async()=>{
      const revision=await this.store.publishedWorkspaceRevision();
      if(revision)return sha256(canonicalRecipeJson({request,revision,authority:this.reader.authorityEpoch()}));
    };
    for(let attempt=0;attempt<3;attempt++){
      const before=await key();
      if(!before)return (await this.build(request,false)).view;
      const pending=this.views.get(before)??this.build(request,true);
      this.rememberView(before,pending);
      let keep=false;
      try{
        const {view,startedAt,expiresAt,reusable}=await pending;
        if(before===await key()){
          // Both assembly and the final revision read can cross a time boundary.
          const now=Date.now();
          if(now>=startedAt&&now<expiresAt){
            keep=reusable;
            return view;
          }
        }
      }finally{
        if(!keep&&this.views.get(before)===pending)this.views.delete(before);
      }
    }
    throw new StoreError('Workspace changed during read',409);
  }

  private async build(request:WorkspaceRequest,shared:boolean):Promise<WorkspaceSnapshot>{
    const scope=request.scope,startedAt=Date.now();
    let expiresAt=Infinity;
    const expireAt=(at:number)=>{expiresAt=Math.min(expiresAt,at);};
    let reusable=true;
    const data:Record<string,unknown>={matters:[],memories:[],commitments:[],progress:[],files:[],evidence:[]};
    const commands:WorkspaceCommandReference[]=[{id:'refresh',apiVersion:'1'}];
    const problems:WorkspaceBlock[]=[];
    const failure:WorkspaceBlock={type:'status',state:'error',textKey:'failed'};
    const failed=()=>{reusable=false;problems.push(failure);};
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
        // A saved matter can narrow the selection. Keep the original start
        // time so a boundary crossed while resolving it still invalidates.
        if(shared&&!emptyScope(readScope)){
          const {kind,...bounds}=readScope;
          expireAt(await this.reader.memories.nextTimedVisibilityBoundary(new Date(startedAt).toISOString(),
            {...bounds,layer:'memory',excludeWithdrawn:true,id:request.personMemoryId?.toLowerCase()}));
        }
        try{
          const page=await this.reader.workbenchMemoryDetails(readScope,{id:request.personMemoryId,limit:LIMIT});
          memories=page.items;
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
          data.memories=await this.memoryRows(memories);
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
            const page=await this.commitments.page({scope:readScope,matterId:target?.id,personMemoryId:person?.id,limit:LIMIT},expireAt);
            for(const item of page.items)if(item.dueState==='upcoming'&&item.deadline?.at)
              expireAt(Date.parse(item.deadline.at));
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
              const ids=await files.listCandidateIds({after:readScope.after,before:readScope.before,deviceId:readScope.deviceId,sourceId,limit:100});
              const candidates=related?ids.filter(id=>related.has(id)):ids;
              const visible:string[]=[];
              // Authorize in batches even when we only need one more file to determine the limited status.
              for(let offset=0;offset<candidates.length&&visible.length<=LIMIT;){
                const batch=candidates.slice(offset,offset+LIMIT+1);
                offset+=batch.length;
                const readable=new Set((await this.evidence(batch,readScope)).map(record=>record.id));
                visible.push(...batch.filter(id=>readable.has(id)).slice(0,LIMIT+1-visible.length));
              }
              data.files=await asyncMap(visible.slice(0,LIMIT),async id=>{
                const view=await files.fileView(id);
                // Keep FileView coverage, independent original availability
                // and locators; never embed item.text or an executable URI.
                return {id:view.captureId,title:view.item.title,source:view.sourceId,retention:view.retention,
                  extraction:view.coverage.extraction.status,semantic:view.coverage.semantic.status,embedding:view.coverage.embedding.status,
                  reason:view.coverage.extraction.reason??null,
                  original:view.canOpenOriginal,originMissing:view.originMissing,coverage:view.coverage};
              });
              // Stored file failures are versioned data, unlike a failed provider read.
              if((data.files as {extraction:string;semantic:string}[]).some(item=>item.extraction==='failed'||item.semantic==='failed'))problems.push(failure);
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
      project:[list('matters','title','state'),commitmentList('title','state','deadline'),list('progress','summary','occurredAt','recordedAt'),list('files','title','extraction'),list('memories','title','statement')],
      person:[list('memories','title','statement','source'),commitmentList('title','state','deadline'),list('progress','summary','occurredAt','recordedAt'),list('evidence','title','observedAt','occurredAt','recordedAt')],
      travel:[list('matters','title','state'),commitmentList('title','deadline','state'),list('files','title','original','extraction'),list('memories','title','statement')],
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
    const view:WorkspaceView={request,descriptor:{id:`assistant.workbench.${request.template}`,kind:'declarative-view',apiVersion:'1',platforms:['web','mac','android'],
      presentation:{labelKey:request.template,i18nNamespace:'mote'},commands:commands.map(({id,apiVersion})=>({id,apiVersion}))},
      spec:{components},data,commands};
    return {view,startedAt,expiresAt,reusable};
  }

  async command(raw:unknown):Promise<WorkspaceView>{
    const {request,command,input}=workspaceCommandSchema.parse(raw);
    const view=await this.read(request);
    if(!view.commands.some(current=>isDeepStrictEqual(current,command)))throw commandChanged();
    if(command.id==='memory.correct'){
      const values=z.object({title:z.string().trim().min(1).max(500),statement:z.string().trim().min(1).max(8000)}).strict().parse(input);
      const corrected=await this.memoryOwner.withOwnerWork(async()=>{
        const options={id:command.memoryId,limit:1};
        const [pin]=(await this.reader.withReadMetadata(()=>readCurrentMemoryDetails(this.reader,request.scope,options),true)).items;
        if(!pin||pin.version!==command.version)throw commandChanged();
        const assertCurrent=async()=>{
          const [current]=(await this.reader.withReadMetadata(()=>readCurrentMemoryPage(this.reader,request.scope,options),true)).items;
          if(current?.id!==pin.id)throw commandChanged();
          const latest=(await this.reader.memories.getMany([pin.id],{status:'published',excludeWithdrawn:true})).get(pin.id);
          if(!latest||latest.version!==pin.version||latest.fingerprint!==pin.fingerprint)throw commandChanged();
        };
        await assertCurrent();
        return this.memoryOwner.correct(pin.id,{...values,version:pin.version},assertCurrent);
      });
      return await this.read({...request,personMemoryId:corrected.id});
    }
    if(command.id.startsWith('matter.')&&'matterId' in command){
      if((await this.matter(command.matterId,request.scope,'command'))?.revision!==command.expectedRevision)throw commandChanged();
      const values=command.id==='matter.edit'?z.object({goal:z.string().trim().min(1).max(8000)}).strict().parse(input):z.object({}).strict().parse(input??{});
      const authority:MatterAuthority={
        currentEvidence:async ids=>(await this.evidence(ids,request.scope,'command')).map(record=>({id:record.id,
          title:record.windowTitle,sourceId:record.provenance?.sourceId,deviceId:record.deviceId,at:sourceContentTime(record)})),
        currentTask:()=>undefined,
        assertLinkedEvidenceCurrent:async matter=>{
          if(!await this.visible(matter,request.scope,'command'))throw commandChanged();
        },
      };
      await this.matters.command({type:command.id.slice('matter.'.length),matterId:command.matterId,expectedRevision:command.expectedRevision,...values},authority);
    }else z.object({}).strict().parse(input??{});
    return await this.read(request);
  }
}
