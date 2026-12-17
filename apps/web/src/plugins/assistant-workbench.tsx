import React,{useEffect,useMemo,useState} from 'react';
import {matterTemplateSchema,workspaceRequestSchema,workspaceTemplateSchema,workspaceCommandReferenceSchema,workspaceLabels,
  type MatterDetail,type QueryScope,type WorkspaceBlock,type WorkspaceFieldRef,type WorkspaceFormField,type WorkspaceRequest,type WorkspaceSpec,type WorkspaceStatusState,type WorkspaceView} from '@mote/shared';
import {isToken,parseUiContribution,strictDataArray,strictDataObject,type UiContributionDescriptor} from '@mote/shared/plugin-descriptors';
import {ViewLifetime} from '@mote/shared/plugin-view-lifetime';
import {moteText} from '@mote/shared/i18n';
import type {Api} from '../api';
import type {PageProps} from '../features/types';
import {useResource} from '../useResource';
import {Loading} from '../Loading';
import {ErrorNotice} from '../shell-components';
import {all,scoped} from './assistant/common';

const MAX_BLOCKS=64,MAX_FIELDS=32,MAX_ITEMS=500;
const STATUS_STATES:readonly WorkspaceStatusState[]=['pending','error','empty','unavailable'];
const optToken=(o:Record<string,unknown>,name:string,path:string):string|undefined=>{
  if(o[name]===undefined)return undefined;
  if(typeof o[name]!=='string'||!isToken(o[name]))throw new Error(`${path}: ${name} must be a token string`);
  return o[name] as string;
};
const parseField=(input:unknown,path:string):WorkspaceFieldRef=>{
  const o=strictDataObject(input,['key','labelKey','format']);
  if(!isToken(o.key))throw new Error(`${path}: field key must be a token`);
  if(o.format!==undefined&&!['text','number','date','badge'].includes(o.format as string))throw new Error(`${path}: unknown format`);
  optToken(o,'labelKey',path);
  return o as unknown as WorkspaceFieldRef;
};
function parseWorkspaceSpec(input:unknown,descriptor:UiContributionDescriptor):WorkspaceSpec{
  const declared=new Set((descriptor.commands??[]).map(c=>c.id));
  const root=strictDataObject(input,['components']);
  const components=strictDataArray(root.components,MAX_BLOCKS).map((raw,i):WorkspaceBlock=>{
    const path=`components[${i}]`;
    const c=strictDataObject(raw,['type','state','textKey','itemKey','fields','submitCommand','command','labelKey']);
    switch(c.type){
      case 'status':
        if(!STATUS_STATES.includes(c.state as WorkspaceStatusState))throw new Error(`${path}: unknown state`);
        return {type:'status',state:c.state as WorkspaceStatusState,textKey:optToken(c,'textKey',path)};
      case 'list':
        if(!isToken(c.itemKey))throw new Error(`${path}: itemKey must be a token`);
        return {type:'list',itemKey:c.itemKey,fields:strictDataArray(c.fields,MAX_FIELDS).map((f,j)=>parseField(f,`${path}.fields[${j}]`))};
      case 'detail':
        return {type:'detail',fields:strictDataArray(c.fields,MAX_FIELDS).map((f,j)=>parseField(f,`${path}.fields[${j}]`))};
      case 'form':{
        const fields=strictDataArray(c.fields,MAX_FIELDS).map((f,j)=>{
          const o=strictDataObject(f,['key','labelKey','input','required']);
          if(!isToken(o.key)||!['text','number','boolean'].includes(o.input as string))throw new Error(`${path}.fields[${j}]: invalid form field`);
          if(o.required!==undefined&&typeof o.required!=='boolean')throw new Error(`${path}.fields[${j}]: required must be boolean`);
          optToken(o,'labelKey',`${path}.fields[${j}]`);
          return o as unknown as WorkspaceFormField;
        });
        if(c.submitCommand!==undefined&&!declared.has(c.submitCommand as string))throw new Error(`${path}: undeclared submitCommand`);
        return {type:'form',fields,submitCommand:c.submitCommand as string|undefined};
      }
      case 'action':
        if(!isToken(c.command)||!declared.has(c.command as string))throw new Error(`${path}: undeclared action command`);
        return {type:'action',command:c.command,labelKey:optToken(c,'labelKey',path)};
      default:throw new Error(`${path}: unknown component type`);
    }
  });
  return {components};
}

/** Consume the producer's descriptor and spec through strict plain-data
 * validation. Command references must match the descriptor's directory exactly. */
export function decodeWorkspaceView(raw:unknown):WorkspaceView{
  const value=strictDataObject(raw,['request','descriptor','spec','data','commands']);
  const request=workspaceRequestSchema.parse(value.request),descriptor=parseUiContribution(value.descriptor);
  const spec=parseWorkspaceSpec(value.spec,descriptor),commands=workspaceCommandReferenceSchema.array().max(64).parse(value.commands);
  if(descriptor.kind!=='declarative-view'||descriptor.apiVersion!=='1'||!descriptor.platforms.includes('web')||
    new Set(commands.map(command=>command.id)).size!==commands.length||
    JSON.stringify(descriptor.commands)!==JSON.stringify(commands.map(({id,apiVersion})=>({id,apiVersion}))))throw new Error('Invalid workspace command directory');
  if(!value.data||typeof value.data!=='object'||Array.isArray(value.data))throw new Error('Invalid workspace data');
  return {request,descriptor,spec,data:strictDataObject(value.data,Object.keys(value.data)),commands};
}

export const workspacePath=(request:WorkspaceRequest)=>'/api/assistant/workbench?'+new URLSearchParams({request:JSON.stringify(workspaceRequestSchema.parse(request))});
export const workspaceTranslate=(key:string)=>moteText(workspaceLabels[key]??key);

const targetIdPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type WorkbenchTarget={template?:WorkspaceRequest['template'];target:string};
/** A matter link can carry the saved template or leave it for the workbench
 * to read by ID. Memory links select the person layout with a Memory ID. */
export function workbenchTarget(hash:string):WorkbenchTarget|undefined{
  const params=new URLSearchParams(hash.split('?')[1]??''),person=params.get('person');
  if(person&&targetIdPattern.test(person))return {template:'person',target:person};
  const matter=params.get('matter');
  if(!matter||!targetIdPattern.test(matter))return;
  const template=matterTemplateSchema.safeParse(params.get('template')).data;
  return {template,target:matter};
}
/** The matter-only projection retained for existing routes and tests. */
export function workbenchMatterTarget(hash:string):string|undefined{
  const value=workbenchTarget(hash);
  return value&&value.template!=='person'?value.target:undefined;
}

const stateLabels:Readonly<Record<string,string>>={active:'进行中',paused:'已暂停',archived:'已归档',published:'有效',
  pending_confirmation:'待确认',confirmed:'已确认',completed:'已完成',cancelled:'已取消',
  pending:'待处理',partial:'部分可用',ready:'已就绪',failed:'失败',unsupported:'不支持'};
function displayData(data:Record<string,unknown>):Record<string,unknown>{
  const row=(value:Record<string,unknown>)=>Object.fromEntries(Object.entries(value).map(([key,item])=>[
    key,key==='original'&&typeof item==='boolean'?moteText(item?'打开':'不可用'):
      ['state','extraction','semantic','embedding'].includes(key)&&typeof item==='string'&&stateLabels[item]?moteText(stateLabels[item]):item,
  ]));
  return row(Object.fromEntries(Object.entries(data).map(([key,value])=>[key,Array.isArray(value)?value.map(item=>item&&typeof item==='object'&&!Array.isArray(item)?row(item):item):value])));
}

export class WorkspaceCommandSession{
  readonly lifetime:ViewLifetime;
  private readonly commands=new Map<string,WorkspaceView['commands'][number]>();
  constructor(readonly view:WorkspaceView,private readonly api:Pick<Api,'request'>,lifetime=new ViewLifetime()){
    this.lifetime=lifetime;
    for(const ref of view.commands)this.commands.set(ref.id,ref);
  }
  async command(id:string,input?:unknown):Promise<{ok:true;value:unknown}|{ok:false;reason:'undeclared'|'stale'|'failed'}>{
    const reference=this.commands.get(id);
    if(!reference)return {ok:false,reason:'undeclared'};
    const generation=this.lifetime.generation;
    if(this.lifetime.viewSignal.aborted)return {ok:false,reason:'stale'};
    try{
      const value=await this.api.request('/api/assistant/workbench/commands',{method:'POST',body:JSON.stringify({request:this.view.request,command:reference,input})});
      if(!this.lifetime.admits(generation))return {ok:false,reason:'stale'};
      return {ok:true,value};
    }catch{return this.lifetime.admits(generation)?{ok:false,reason:'failed'}:{ok:false,reason:'stale'};}
  }
}

/** One trusted endpoint, with the exact producer-issued target and revision.
 * The client never interprets an arbitrary URL or command implementation. */
export function workspaceSession(raw:unknown,api:Pick<Api,'request'>){
  const view=decodeWorkspaceView(raw);
  return {view,session:new WorkspaceCommandSession(view,api)};
}

function renderFieldValue(row:Record<string,unknown>,ref:WorkspaceFieldRef):React.ReactNode{
  const v=row[ref.key];
  if(v===null||v===undefined)return '—';
  if(ref.format==='badge')return <span className="badge">{String(v)}</span>;
  if(ref.format==='date')return new Date(String(v)).toLocaleDateString();
  return String(v);
}

function readFormInput(form:HTMLFormElement,fields:readonly WorkspaceFormField[]):Record<string,unknown>{
  const input:Record<string,unknown>={};
  for(const f of fields){
    const el=form.elements.namedItem(f.key) as HTMLInputElement|null;
    input[f.key]=f.input==='boolean'?el?.checked===true:f.input==='number'?(el==null||el.value===''?undefined:Number(el.value)):el?.value;
  }
  return input;
}

export function WorkspaceSurface({value,api,onResult}:{value:unknown;api:Pick<Api,'request'>;onResult?:(ok:boolean,request?:WorkspaceRequest)=>void}){
  const {view,session}=useMemo(()=>workspaceSession(value,api),[value,api]);
  useEffect(()=>{
    const visibility=()=>{if(document.hidden)session.lifetime.suspend();else session.lifetime.show();};
    visibility();document.addEventListener('visibilitychange',visibility);
    return()=>{document.removeEventListener('visibilitychange',visibility);session.lifetime.dispose();};
  },[session]);
  const data=useMemo(()=>displayData(view.data),[view.data]);
  const t=(key?:string)=>key?workspaceTranslate(key):'';
  const run=(id:string,input?:unknown)=>{
    const generation=session.lifetime.generation;
    void session.command(id,input).then(result=>{
      if((!result.ok&&result.reason==='stale')||!session.lifetime.admits(generation))return;
      if(!result.ok){onResult?.(false);return;}
      try{const next=decodeWorkspaceView(result.value);onResult?.(true,next.request);}catch{onResult?.(false);}
    });
  };
  return <>
    {view.spec.components.map((block,i)=>{
      switch(block.type){
        case 'status':return <p key={i} role="status" className={`declarative-status ${block.state}`}>{t(block.textKey)||block.state}</p>;
        case 'list':{
          const raw=data[block.itemKey];
          const heading=t(block.itemKey);
          const wrap=(content:React.ReactNode)=>heading&&heading!==block.itemKey?<section key={i} className="declarative-section"><h3>{heading}</h3>{content}</section>:content;
          if(raw===undefined)return wrap(<p key={i} role="status" className="declarative-status pending">{t('pending')||'pending'}</p>);
          const rows=(()=>{try{return strictDataArray(raw,MAX_ITEMS) as Record<string,unknown>[];}catch{return null;}})();
          if(rows===null)return wrap(<p key={i} role="status" className="declarative-status error">{t('error')||'error'}</p>);
          if(rows.length===0)return wrap(<p key={i} role="status" className="declarative-status empty">{t('empty')||'empty'}</p>);
          return wrap(<ul key={i} className="declarative-list">{rows.map((row,j)=><li key={j}>{block.fields.map((f,k)=><span key={k} className="declarative-field">{f.labelKey&&<span className="declarative-field-label">{t(f.labelKey)}</span>}<span className="declarative-field-value">{renderFieldValue(row,f)}</span></span>)}</li>)}</ul>);
        }
        case 'detail':return <dl key={i} className="declarative-detail">{block.fields.map((f,k)=><div key={k}><dt>{t(f.labelKey)||f.key}</dt><dd>{renderFieldValue(data,f)}</dd></div>)}</dl>;
        case 'form':return <form key={i} className="declarative-form" onSubmit={e=>{
          e.preventDefault();
          if(!block.submitCommand)return;
          run(block.submitCommand,readFormInput(e.currentTarget,block.fields));
        }}>
          {block.fields.map((f,k)=><label key={k}>{t(f.labelKey)||f.key}<input name={f.key} type={f.input==='boolean'?'checkbox':f.input==='number'?'number':'text'} required={f.required}/></label>)}
          {block.submitCommand&&<button type="submit" className="button primary">{t('submit')||'submit'}</button>}
        </form>;
        case 'action':return <button key={i} type="button" className="button declarative-action" onClick={()=>run(block.command)}>{t(block.labelKey)||block.command}</button>;
      }
    })}
  </>;
}

/** The Web wrapper supplies only navigation and the existing generic
 * container. All four layouts and their data come from Central. */
export function AssistantWorkbenchPage({api,range}:Pick<PageProps,'api'|'range'>){
  const [selection,setSelection]=useState<Partial<WorkbenchTarget>>(()=>workbenchTarget(window.location.hash)??{template:'project'});
  const [commandFailed,setCommandFailed]=useState(false);
  useEffect(()=>{
    const sync=()=>{const next=workbenchTarget(window.location.hash);if(!next)return;setSelection(next);setCommandFailed(false);};
    window.addEventListener('hashchange',sync);return()=>window.removeEventListener('hashchange',sync);
  },[]);
  const {target,template:requestedTemplate}=selection;
  // Match the Goals matter scope for this lookup. The workbench view below
  // applies its own range when it reads and renders evidence.
  const matterPath=target&&!requestedTemplate?scoped('/api/assistant/matters/'+encodeURIComponent(target),all):null;
  const savedMatter=useResource<MatterDetail>(api,matterPath,undefined,undefined,undefined,true);
  const matter=savedMatter.error===undefined?savedMatter.data?.matter:undefined;
  const template=requestedTemplate??(matter&&matter.id===target?matterTemplateSchema.safeParse(matter.template).data:undefined);
  const scope:QueryScope={kind:'all',...range};
  const request:WorkspaceRequest|undefined=template?{template,scope,...(target?template==='person'?{personMemoryId:target}:{matterId:target}:{})}:undefined;
  const read=useResource<unknown>(api,request?workspacePath(request):null,5000,undefined,undefined,true);
  if(!template)return <section className="assistant-workbench">
    <div className="page-heading"><h1>{moteText('工作台')}</h1></div>
    {savedMatter.loading?<Loading/>:<ErrorNotice text={workspaceTranslate('failed')} retry={savedMatter.refresh}/>}
  </section>;
  let view:WorkspaceView|undefined,invalid=false;
  if(read.data!==undefined&&read.error===undefined)try{view=decodeWorkspaceView(read.data);}catch{invalid=true;}
  const choices=(view?.data[template==='person'?'memories':'matters']??[]) as {id:string;title:string}[];
  return <section className="assistant-workbench">
    <div className="page-heading"><h1>{moteText('工作台')}</h1></div>
    <div className="assistant-workbench-toolbar">
      <nav className="segmented-nav" aria-label={moteText('工作台')}>{workspaceTemplateSchema.options.map(name=>
        <button key={name} type="button" aria-current={template===name?'page':undefined} onClick={()=>{setSelection({template:name});setCommandFailed(false);}}>{workspaceTranslate(name)}</button>)}</nav>
      <select aria-label={workspaceTranslate(template)} value={target??''} onChange={event=>{setSelection({template,target:event.target.value||undefined});setCommandFailed(false);}}>
        <option value="">{moteText('当前范围')}</option>
        {target&&!choices.some(item=>item.id===target)&&<option value={target}>{moteText('当前选择')}</option>}
        {choices.map(item=><option key={item.id} value={item.id}>{item.title}</option>)}
      </select>
    </div>
    <p className="assistant-workbench-note">{workspaceTranslate('limited')}</p>
    {commandFailed&&<p className="notice error" role="status">{workspaceTranslate('changed')}</p>}
    {read.loading&&read.data===undefined?<Loading/>:read.error!==undefined||invalid?<ErrorNotice text={workspaceTranslate('failed')} retry={read.refresh}/>:
      view&&<WorkspaceSurface value={view} api={api} onResult={(ok,next)=>{
        setCommandFailed(!ok);if(ok&&next)setSelection({template,target:next.personMemoryId??next.matterId});read.refresh();
      }}/>}
  </section>;
}
