import React,{useState} from 'react';
import {moteText} from '@mote/shared/i18n';
import type {PluginBuildView,PluginConfigurationField,PluginInstanceView,PluginPackageView} from '@mote/shared';
import type {ModelSettingsView} from '@mote/shared/models';
import {errorMessage,type Api} from '../../api';
import {useUnsavedChanges} from '../../unsaved';
import {useResource} from '../../useResource';
import {configurationValid} from './plugin-center-presentation';

export function PluginConfiguration({api,item,instance,build,busy,onSave,guided=false}:{api:Api;item?:PluginPackageView;instance?:PluginInstanceView;build?:PluginBuildView;busy:boolean;guided?:boolean;onSave:(body:Record<string,unknown>)=>void}){
 const isHostBuild=Boolean(build&&!item);
 const fields=isHostBuild?(build?.configurationSchema??[]):(instance?.configurationSchema??item?.configurationSchema??[]);
 const initialConfig=isHostBuild?(build?.configuration??{}):(instance?.configuration??{});
 const initialName=isHostBuild?(build?.name??build?.id??''):(instance?.name??item?.name??'');
 const initialScope=instance?.scope??'default';
 const [name,setName]=useState(initialName),[scope,setScope]=useState(initialScope),[values,setValues]=useState<Record<string,string|number|boolean>>({...initialConfig});
 const baseline=JSON.stringify({name:initialName,scope:initialScope,values:initialConfig});
 const dirty=JSON.stringify({name,scope,values})!==baseline;
 useUnsavedChanges(dirty);
 const models=useResource<ModelSettingsView>(api,fields.some(field=>field.type==='model-profile')?'/api/model-settings':null);
 function fieldControl(field:PluginConfigurationField){
  const value=values[field.id];
  const update=(next:string|number|boolean|undefined)=>setValues(current=>{
   if(next===undefined){const copy={...current};delete copy[field.id];return copy;}
   return {...current,[field.id]:next};
  });
  if(field.type==='boolean')return <input type="checkbox" checked={value===true} onChange={event=>update(event.target.checked)} disabled={busy}/>;
  if(field.type==='select'||field.type==='model-profile'){
   const options=field.type==='model-profile'?(models.data?.profiles.map(profile=>({value:profile.id,label:profile.name}))??[]):field.options??[];
   const emptyLabel=field.type==='model-profile'&&!field.required?moteText('跟随系统默认'):moteText('选择');
   return <select value={typeof value==='string'?value:''} required={field.required} disabled={busy||Boolean(field.type==='model-profile'&&models.loading)} onChange={event=>update(event.target.value)}><option value="">{emptyLabel}</option>{options.map(option=><option key={option.value} value={option.value}>{option.label}</option>)}</select>;
  }
  return <input type={field.type==='number'?'number':'text'} min={field.type==='number'?field.min:undefined} max={field.type==='number'?field.max:undefined} step={field.type==='number'?field.step:undefined} value={typeof value==='boolean'?'':value??''} required={field.required} disabled={busy} autoComplete="off" onChange={event=>update(field.type==='number'?(event.target.value===''?undefined:Number(event.target.value)):event.target.value)}/>;
 }
 const liveCliInstance=Boolean(instance?.desired&&instance.capabilities.some(cap=>cap.id.startsWith('agent.runtime')));
 const canSubmit=isHostBuild?configurationValid(fields,values):Boolean(name.trim()&&scope.trim()&&configurationValid(fields,values));
 return <form onSubmit={event=>{event.preventDefault();if(!canSubmit)return;if(isHostBuild)onSave({configuration:values});else onSave({name:name.trim(),scope:scope.trim(),configuration:values});}}>
  <p>{isHostBuild?moteText('保存后立即生效，无需重启插件。'):item?.runtime==='worker'?moteText(guided?'保存仅写入配置。核验、启用和切换须另行操作。':'配置实例和资料范围后启用。当前记忆方案保留。'):liveCliInstance?moteText('仅修改名称或最大并发数将立即生效，不打断运行中的任务；若更改路径或配置目录，保存后需重新核验并启用。'):moteText('保存后核验并启用。来源范围到数据来源管理。')}</p>
  <div className="plugin-fields">{!guided&&!isHostBuild&&<><label className="preference-field">{moteText('实例名称')}<input value={name} required maxLength={100} disabled={busy} onChange={event=>setName(event.target.value)}/></label><label className="preference-field">{moteText('资料范围')}<input value={scope} required disabled={busy} onChange={event=>setScope(event.target.value)}/><small>{moteText('由中央核验授权范围；填写范围不会授予新的数据权限。')}</small></label></>}
   {fields.map(field=><label className="preference-field" key={field.id}>{field.label}{fieldControl(field)}{field.description&&<small>{field.description}</small>}{field.type==='secret-reference'&&<small>{moteText('仅填写服务器保存的凭据引用，不填写凭据本身。')}{instance?.secretStatus[field.id]?' '+moteText('服务器已配置凭据。'):''}</small>}</label>)}
  </div>
  {!isHostBuild&&!instance&&!item?.configurationSchema&&<p className="notice">{moteText('先创建实例，中央返回此插件的配置字段。')}</p>}
  {models.error!==undefined&&<p className="notice error" role="alert">{errorMessage(models.error)}</p>}
  <div className="plugin-footer"><button className="button primary" disabled={busy||!canSubmit}>{busy?moteText('正在保存…'):isHostBuild||instance||guided?moteText('保存配置'):moteText('创建实例')}</button></div>
 </form>;
}
