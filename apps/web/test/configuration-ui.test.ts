import {ActionCapabilitySettings} from '../src/plugins/work/ActionCapabilitySettings.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import React, {act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {ConfigurationBuilder} from '../src/ConfigurationBuilder.js';
import {RuntimeSettings} from '../src/RuntimeSettings.js';
import {MemorySettings} from '../src/plugins/plugin-center/MemorySettings.js';
import {ContentStorage} from '../src/plugins/maintenance/ContentStorage.js';
import {PerceptionSettings} from '../src/plugins/models-processing/PerceptionSettings.js';
import {Actions} from '../src/plugins/work/Actions.js';
import {AdvancedConfiguration} from '../src/ServerSettings.js';
import {ApiError, type Api} from '../src/api.js';
import {resources} from '../src/resource-cache.js';
import {configureLocale} from '@mote/shared/i18n';
import type {ServerConfiguration} from '@mote/shared';
configureLocale(()=> 'zh-CN');

async function fixture(t:any){
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/'}),before=new Map<string,PropertyDescriptor|undefined>();
  for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,HTMLElement:dom.window.HTMLElement,IS_REACT_ACT_ENVIRONMENT:true})){
    before.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
  }
  const root=createRoot(dom.window.document.getElementById('root')!);
  t.after(async()=>{await act(async()=>root.unmount());for(const [key,value] of before){if(value)Object.defineProperty(globalThis,key,value);else Reflect.deleteProperty(globalThis,key);}dom.window.close();});
  return {root,d:dom.window.document};
}
function configuration(revision:number,savedSeconds=900):ServerConfiguration {
  return {version:1,revision,configFile:'/generated/mote.yaml',hostConfigFile:null,ownerCredential:{configured:true,source:'programmatic'},lastError:null,profile:'test',runtime:'native',baseDir:'/generated',readOnly:false,restartRequired:savedSeconds!==300,description:'shared-configuration',storage:{dataDir:'/generated',sqlitePath:'/generated/mote.sqlite',assetDir:'/generated/files',logDir:'/generated/logs',kind:'local-directory',source:'/generated',mountPath:null,description:'host-storage'},domains:[{id:'connectors',saved:{syncIntervalMs:savedSeconds*1000},effective:{syncIntervalMs:300000},fields:[{path:'syncIntervalMs',effect:'restart'}],status:savedSeconds!==300?'restart-required':'applied'}]};
}
const button=(d:Document,label:string)=>Array.from(d.querySelectorAll<HTMLButtonElement>('button')).find(item=>item.textContent===label)!;

test('effective configuration displays canonical field paths and effects without obsolete environment labels',async t=>{
  const {root,d}=await fixture(t);
  const view:ServerConfiguration={...configuration(1),domains:[{id:'generated',saved:{immediate:1,request:2,restart:3},effective:{immediate:1,request:2,restart:3},status:'applied',fields:[{path:'immediate',effect:'immediate'},{path:'request',effect:'next-request'},{path:'restart',effect:'restart'}]}]};
  const api={request:async()=>view} as Api;
  await act(async()=>root.render(React.createElement(AdvancedConfiguration,{api,includeRuntime:false})));
  for(const text of ['generated.immediate','立即生效','generated.request','后续请求生效','generated.restart','重启后生效'])assert.ok(d.body.textContent!.includes(text),text);
  assert.doesNotMatch(d.body.textContent!,/启动环境|MOTE_|envFile|envVar/);
});

test('CP3-02 configuration description codes render as short client labels',async t=>{
  const {root,d}=await fixture(t);
  const render=async(description:'container-storage'|'host-storage')=>{
    const base=configuration(1),view:ServerConfiguration={...base,description:'shared-configuration',storage:{...base.storage,kind:description==='container-storage'?'docker-volume':'local-directory',description}};
    await act(async()=>root.render(React.createElement(AdvancedConfiguration,{api:{request:async()=>view} as Api,includeRuntime:false})));
    return d.body.textContent!;
  };
  const container=await render('container-storage');
  assert.match(container,/页面与文件同配置/);assert.match(container,/容器内路径/);
  assert.doesNotMatch(container,/页面与手改文件使用同一份配置|路径属于中央容器/);
  const host=await render('host-storage');
  assert.match(host,/本机路径/);assert.doesNotMatch(host,/SQLite、图片与日志路径/);
});

test('configuration page saves an edited field into the shared file with its original revision',async t=>{
  const {root,d}=await fixture(t),writes:any[]=[];
  const api={request:async(path:string,init?:RequestInit)=>{writes.push({path,body:JSON.parse(String(init?.body))});return configuration(8,1800);}} as Api;
  await act(async()=>root.render(React.createElement(ConfigurationBuilder,{api,config:configuration(7),category:'connectors'})));
  const retention=d.querySelector<HTMLSelectElement>('select[aria-label="检查来源的间隔"]')!;
  assert.equal(retention.value,'900','pending-restart saved value is the editing baseline');
  await act(async()=>{retention.value='1800';retention.dispatchEvent(new window.Event('change',{bubbles:true}));});
  await act(async()=>button(d,'保存并应用').click());
  assert.deepEqual(writes,[{path:'/api/configuration/connectors',body:{revision:7,value:{syncIntervalMs:1800000}}}]);
  assert.match(d.body.textContent!,/已保存到配置文件/);assert.doesNotMatch(d.body.textContent!,/下载配置变更|预览环境变量/);
});

test('an external file revision does not silently rebase the owner draft or overwrite it',async t=>{
  const {root,d}=await fixture(t),writes:any[]=[];
  const api={request:async(_path:string,init?:RequestInit)=>{writes.push(JSON.parse(String(init?.body)));throw new ApiError('generated conflict',409,undefined,'config_conflict');}} as Api;
  const render=(config:ServerConfiguration)=>React.createElement(ConfigurationBuilder,{api,config,category:'connectors'});
  await act(async()=>root.render(render(configuration(7))));
  const retention=d.querySelector<HTMLSelectElement>('select[aria-label="检查来源的间隔"]')!;
  await act(async()=>{retention.value='1800';retention.dispatchEvent(new window.Event('change',{bubbles:true}));});
  await act(async()=>root.render(render(configuration(8,3600))));
  assert.equal(retention.value,'1800');await act(async()=>button(d,'保存并应用').click());
  assert.equal(writes[0].revision,7);assert.match(d.body.textContent!,/配置或操作状态已变/);assert.equal(retention.value,'1800');
  await act(async()=>button(d,'重新读取并还原草稿').click());assert.equal(retention.value,'3600');
});

test('a delayed configuration save from the previous node cannot replace the new node editor',async t=>{
  const {root,d}=await fixture(t);let resolve!:(value:ServerConfiguration)=>void,applied=0;
  const pending=new Promise<ServerConfiguration>(done=>{resolve=done;}),oldApi={request:async()=>pending} as Api,newApi={request:async()=>configuration(1,3600)} as Api;
  await act(async()=>root.render(React.createElement(ConfigurationBuilder,{api:oldApi,config:configuration(7),category:'connectors',onApplied:()=>{applied++;}})));
  const retention=d.querySelector<HTMLSelectElement>('select[aria-label="检查来源的间隔"]')!;
  await act(async()=>{retention.value='1800';retention.dispatchEvent(new window.Event('change',{bubbles:true}));});
  await act(async()=>button(d,'保存并应用').click());
  await act(async()=>root.render(React.createElement(ConfigurationBuilder,{api:newApi,config:configuration(1,3600),category:'connectors',onApplied:()=>{applied++;}})));
  await act(async()=>resolve(configuration(8,1800)));
  assert.equal(retention.value,'3600');assert.equal(applied,0);assert.doesNotMatch(d.body.textContent!,/已保存到配置文件/);
});

test('diagnostics settings retain the original revision on refresh and allow reloading after conflict',async t=>{
  const {root,d}=await fixture(t),writes:any[]=[];let revision=3;
  const api={request:async(_path:string,init?:RequestInit)=>{if(init?.method==='PUT'){writes.push(JSON.parse(String(init.body)));throw new ApiError('generated conflict',409,undefined,'config_conflict');}return {revision,enabled:true,debug:false,traceEnabled:false,level:'info'};}} as Api;
  await act(async()=>root.render(React.createElement(RuntimeSettings,{api,kind:'diagnostics'})));
  await act(async()=>d.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
  revision=4;await act(async()=>resources(api).invalidate(path=>path==='/api/diagnostics-settings'));
  await act(async()=>button(d,'保存并应用').click());
  assert.deepEqual(writes[0],{revision:3,enabled:false,debug:false,traceEnabled:false,level:'info'});
  assert.match(d.body.textContent!,/配置或操作状态已变/);
  await act(async()=>button(d,'重新读取并还原草稿').click());assert.equal(d.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked,true);
});

test('memory timing settings save their draft with the configuration revision and preserve it on conflict',async t=>{
  const {root,d}=await fixture(t),writes:any[]=[];let revision=3;
  const policy={enabled:true,intervalHours:6,maxWaitHours:6,minChanges:1,maxItems:10},settings={drainWindows:5,extraction:policy,consolidation:policy,insights:policy,working:policy,batchCharacters:500,recentTurns:2,contextCharacters:4000,summaryCharacters:1000};
  const api={request:async(path:string,init?:RequestInit)=>{
    if(path!=='/api/memory-settings')return {items:[]};
    if(init?.method==='PUT'){writes.push(JSON.parse(String(init.body)));throw new ApiError('generated conflict',409,undefined,'config_conflict');}
    return {revision,settings,extensions:[]};
  }} as Api;
  await act(async()=>root.render(React.createElement(MemorySettings,{api})));
  await act(async()=>d.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
  revision=4;await act(async()=>resources(api).invalidate(path=>path==='/api/memory-settings'));
  await act(async()=>button(d,'保存记忆设置').click());
  assert.equal(writes[0].revision,3);assert.equal(writes[0].settings.consolidation.enabled,false);assert.equal(writes[0].settings.extraction.enabled,true);
  assert.match(d.body.textContent!,/配置或操作状态已变/);assert.equal(d.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked,false);
  await act(async()=>button(d,'重新读取并还原草稿').click());assert.equal(d.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked,true);
});

test('content encryption toggle saves with the file revision while decryption remains an explicit command',async t=>{
  const {root,d}=await fixture(t),writes:any[]=[];
  const api={request:async(path:string,init?:RequestInit)=>{if(init?.method){writes.push({path,body:JSON.parse(String(init.body))});}return {revision:6,enabled:false,job:{state:'idle',total:0,processed:0,converted:0,skipped:0,failed:0}};}} as Api;
  await act(async()=>root.render(React.createElement(ContentStorage,{api})));
  await act(async()=>d.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
  assert.deepEqual(writes,[{path:'/api/content-storage',body:{revision:6,enabled:true}}]);
  await act(async()=>button(d,'一次性批量解密').click());
  assert.deepEqual(writes[1],{path:'/api/content-storage/decrypt',body:{}});
});

test('saving one clean configuration editor reloads the shared revision in another editor',async t=>{
  const {root,d}=await fixture(t),writes:any[]=[];let revision=2,enabled=true,encrypted=false;
  const api={request:async(path:string,init?:RequestInit)=>{
    if(init?.method==='PUT'){const body=JSON.parse(String(init.body));writes.push({path,body});assert.equal(body.revision,revision);revision++;if(path==='/api/diagnostics-settings')enabled=body.enabled;else encrypted=body.enabled;}
    return path==='/api/diagnostics-settings'?{revision,enabled,debug:false,traceEnabled:false,level:'info'}:{revision,enabled:encrypted,job:{state:'idle',total:0,processed:0,converted:0,skipped:0,failed:0}};
  }} as Api;
  await act(async()=>root.render(React.createElement(React.Fragment,null,React.createElement(RuntimeSettings,{api,kind:'diagnostics'}),React.createElement(ContentStorage,{api}))));
  await act(async()=>d.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());await act(async()=>button(d,'保存并应用').click());
  await act(async()=>d.querySelector<HTMLInputElement>('.check-field input')!.click());
  assert.equal(writes[0].body.revision,2);assert.equal(writes[1].body.revision,3);assert.equal(writes[1].path,'/api/content-storage');
});

test('image settings submit the shared revision and retain their original draft revision after an external update',async t=>{
  const {root,d}=await fixture(t),writes:any[]=[];let revision=7;
  const settings={providerRevision:'1',enabled:true,ocrProcessorId:'image.http',ocrEndpoint:'',allowExternalProcessing:false,allowQueryImages:false,understandingEnabled:true};
  const api={request:async(path:string,init?:RequestInit)=>{
    if(path==='/api/file-processing')return {policy:{profiles:[]},processors:[]};if(path==='/api/media-models')return {ocr:{state:'missing'}};if(path==='/api/sources')return {items:[]};
    if(init?.method==='PUT'){writes.push(JSON.parse(String(init.body)));throw new ApiError('generated conflict',409,undefined,'config_conflict');}
    return {revision,settings,model:null,recent:[],jobs:[],backfills:[]};
  }} as Api;
  await act(async()=>root.render(React.createElement(PerceptionSettings,{api})));
  await act(async()=>d.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
  revision=8;await act(async()=>resources(api).invalidate(path=>path==='/api/perception'));
  await act(async()=>button(d,'保存图片设置').click());
  assert.equal(writes[0].revision,7);assert.equal(writes[0].settings.enabled,false);assert.match(d.body.textContent!,/配置或操作状态已变/);
});

const actionView=(revision:number,authorizationRevision:number,enabled=false,reviewDeviceIds:string[]=['generated-phone'])=>({revision,authorizationRevision,items:[],total:0,nextCursor:null,targets:[],settings:{enabled,timeZone:'UTC',reviewDeviceIds},progress:{configured:true,running:false,jobs:[],error:null}});
const emptyCapabilities=()=>({providers:[],declarations:[],sources:[],drafts:[],grants:[],deviceCapabilities:[],centralConnectors:[]});
function actionApi(read:(path:string,init?:RequestInit)=>unknown):Api {
  return {request:async(path:string,init?:RequestInit)=>{
    if(path.startsWith('/api/operations/changes'))return new Promise(()=>{});
    if(path==='/api/action-capabilities')return emptyCapabilities();
    if(path==='/api/devices')return {items:[{deviceId:'generated-phone',deviceName:'Generated phone'}]};
    if(path.startsWith('/api/todos?'))return {items:[],nextCursor:null};
    return read(path,init);
  }} as Api;
}
test('Actions settings read and submit both configuration and device-authorization revisions',async t=>{
  const {root,d}=await fixture(t),writes:any[]=[];let revision=3,authorizationRevision=2,enabled=false;
  const api=actionApi((_path,init)=>{if(init?.method==='PUT'){const body=JSON.parse(String(init.body));writes.push(body);enabled=body.settings.enabled;revision++;}return actionView(revision,authorizationRevision,enabled);});
  await act(async()=>root.render(React.createElement(Actions,{api,onOpen:()=>{}})));
  revision=4;authorizationRevision=3;await act(async()=>resources(api).invalidate(path=>path.startsWith('/api/actions?')));
  await act(async()=>button(d,'日程设置').click());await act(async()=>d.querySelector<HTMLInputElement>('.action-discovery-settings input[type="checkbox"]')!.click());assert.equal(writes.length,0,'editing is a local draft until explicit save');await act(async()=>button(d,'保存设置').click());
  assert.deepEqual(writes,[{revision:4,authorizationRevision:3,settings:{enabled:true,timeZone:'UTC',reviewDeviceIds:['generated-phone']}}]);
});
test('Actions displays actual permission withdrawal after a failed runtime save and reloads both revisions',async t=>{
  const {root,d}=await fixture(t),writes:any[]=[];let authorizationRevision=2,reviewDeviceIds=['generated-phone'];
  const api=actionApi((_path,init)=>{if(init?.method==='PUT'){writes.push(JSON.parse(String(init.body)));reviewDeviceIds=[];authorizationRevision++;throw new ApiError('Generated runtime save failed',503,undefined,'config_unavailable');}return actionView(3,authorizationRevision,false,reviewDeviceIds);});
  await act(async()=>root.render(React.createElement(Actions,{api,onOpen:()=>{}})));
  await act(async()=>button(d,'日程设置').click());
  const phone=()=>d.querySelectorAll<HTMLInputElement>('.action-discovery-settings input[type="checkbox"]')[1];
  assert.equal(phone().checked,true);await act(async()=>phone().click());await act(async()=>button(d,'保存设置').click());
  assert.equal(writes[0].authorizationRevision,2);assert.deepEqual(writes[0].settings.reviewDeviceIds,[]);
  assert.equal(phone().checked,false);assert.match(d.body.textContent!,/设备授权已撤销/);assert.match(d.body.textContent!,/所需服务暂不可用/);
  await act(async()=>button(d,'重新读取并还原草稿').click());
  assert.equal(phone().checked,false);assert.doesNotMatch(d.body.textContent!,/设备授权已撤销/);
});

test('Actions timezone edits keep their original dual revisions across refresh and preserve the draft on conflict',async t=>{
  const {root,d}=await fixture(t),writes:any[]=[];let revision=3,authorizationRevision=2;
  const api=actionApi((_path,init)=>{if(init?.method==='PUT'){writes.push(JSON.parse(String(init.body)));throw new ApiError('Generated conflict',409,undefined,'config_conflict');}return actionView(revision,authorizationRevision);});
  await act(async()=>root.render(React.createElement(Actions,{api,onOpen:()=>{}})));
  await act(async()=>button(d,'日程设置').click());
  const input=d.querySelector<HTMLInputElement>('[aria-label="默认时区"]')!;
  Object.assign(input,{attachEvent:()=>{},detachEvent:()=>{}});
  await act(async()=>input.focus());
  await act(async()=>{Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value')!.set!.call(input,'Asia/Tokyo');input.dispatchEvent(new window.Event('input',{bubbles:true}));input.dispatchEvent(new window.KeyboardEvent('keyup',{bubbles:true,key:'o'}));});
  revision=4;authorizationRevision=3;await act(async()=>resources(api).invalidate(path=>path.startsWith('/api/actions?')));
  assert.equal(input.value,'Asia/Tokyo');await act(async()=>input.blur());assert.equal(writes.length,0,'blur does not submit the draft');await act(async()=>button(d,'保存设置').click());
  assert.equal(writes[0].revision,3);assert.equal(writes[0].authorizationRevision,2);assert.equal(writes[0].settings.timeZone,'Asia/Tokyo');
  assert.match(d.body.textContent!,/配置或操作状态已变/);assert.equal(input.value,'Asia/Tokyo');
  await act(async()=>button(d,'重新读取并还原草稿').click());assert.equal(input.value,'UTC');
});


test('a non-conflict 409 preserves its provider recovery reason and the edited configuration',async t=>{
 const {root,d}=await fixture(t);
 const api={request:async()=>{throw new ApiError('PRIVATE_PROVIDER_DETAIL',409,undefined,'provider_quota');}} as Api;
 await act(async()=>root.render(React.createElement(ConfigurationBuilder,{api,config:configuration(7),category:'connectors'})));
 const retention=d.querySelector<HTMLSelectElement>('select[aria-label="检查来源的间隔"]')!;
 await act(async()=>{retention.value='1800';retention.dispatchEvent(new window.Event('change',{bubbles:true}));});
 await act(async()=>button(d,'保存并应用').click());
 assert.match(d.body.textContent!,/额度不足/);assert.doesNotMatch(d.body.textContent!,/PRIVATE|其他会话更新|配置或操作状态已变/);assert.equal(retention.value,'1800');
});


test('malformed calendar inventory reports a recoverable error without rendering grant controls or a false empty state',async t=>{
 const {root,d}=await fixture(t);let payload:unknown={},writes=0;
 const api={request:async(_path:string,init?:RequestInit)=>{if(init?.method)writes++;return payload;}} as Api;
 await act(async()=>root.render(React.createElement(ActionCapabilitySettings,{api})));
 for(const invalid of [{items:[]},{...emptyCapabilities(),declarations:null},{...emptyCapabilities(),declarations:[{deviceId:'generated',connectionActive:true,permission:'granted',revision:1,calendars:null}]},{...emptyCapabilities(),drafts:[{id:'broken'}]}]){
  payload=invalid;await act(async()=>resources(api).get('/api/action-capabilities').refresh());
  assert.match(d.querySelector('[role=alert]')!.textContent!,/中央响应格式无效/);
  assert.equal(d.querySelector('fieldset'),null);assert.doesNotMatch(d.body.textContent!,/暂无已连接的可写日历|尚未授予日程执行权限/);
 }
 payload=emptyCapabilities();await act(async()=>button(d,'刷新').click());
 assert.equal(d.querySelector('[role=alert]'),null);assert.match(d.body.textContent!,/暂无已连接的可写日历/);assert.equal(writes,0);
});

test('old calendar capabilities and scope drafts are not offered as current authorization choices',async t=>{
 const {root,d}=await fixture(t),target={deviceId:'generated-device',calendarId:'generated-calendar',declarationRevision:1};let writes=0;
 const declaration={deviceId:target.deviceId,connectionActive:true,permission:'granted',revision:1,calendars:[{id:target.calendarId,title:'Generated calendar'}]};
 const draft={id:'generated-draft',revision:1,target,inputs:{sources:[],existingArchived:true,futureInputs:true},state:'draft',updatedAt:'2026-10-29T00:00:00Z'};
 let capability={id:'calendar.create',version:1};
 const api={request:async(_path:string,init?:RequestInit)=>{if(init?.method)writes++;return {...emptyCapabilities(),declarations:[{...declaration,capability}],drafts:[{...draft,capability}]};}} as Api;
 await act(async()=>root.render(React.createElement(ActionCapabilitySettings,{api})));
 assert.match(d.body.textContent!,/能力或范围已变/);
 assert.equal(d.querySelectorAll('select option').length,1);assert.doesNotMatch(d.body.textContent!,/继续草稿 ·/);
 assert.equal(button(d,'保存范围草稿').disabled,true);
 capability={id:'calendar.manage',version:1};await act(async()=>button(d,'刷新').click());
 assert.equal(d.querySelectorAll('select option').length,2);assert.match(d.body.textContent!,/继续草稿 ·/);assert.equal(writes,0);
});


test('central storage settings expose retention facts without quota or age-deletion controls',async t=>{
 const {root,d}=await fixture(t);let writes=0;const api={request:async()=>{writes++;throw Error('Storage facts do not submit configuration');}} as Api;
 await act(async()=>root.render(React.createElement(ConfigurationBuilder,{api,config:configuration(7),category:'storage'})));
 assert.match(d.body.textContent!,/长期保留资料.*无总量和天数限制/s);assert.match(d.body.textContent!,/新来源默认归档原件.*可调整各来源/s);assert.equal(d.querySelectorAll('select,input').length,0);assert.equal(button(d,'保存并应用'),undefined);assert.equal(writes,0);
});
