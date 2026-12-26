import {failSourceWrite,watchSourceEnables} from '../../server/test/fixtures/plugin-storage.js';
import {InstanceState} from '../../server/src/plugin-instance-state-storage.js';
import {openTestStore} from '../../server/test/helpers/pg-test-harness.js';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import React,{act,useEffect,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {configureLocale,getLocale} from '@mote/shared/i18n';
import {buildApp} from '../../server/src/app.js';
import type {ConfigurationPlatformOptions} from '../../server/src/config.js';
import {createApi,type Api} from '../src/api.js';
import {SourceCatalog} from '../src/plugins/sources/SourceCatalog.js';
import {Sources} from '../src/plugins/sources/Sources.js';
import {pages as sourcePages,connectionsPages} from '../src/plugins/sources/plugin.js';
import {webFeatures} from '../src/features/registry.js';
import {resources} from '../src/resource-cache.js';
import {LARK_VERSION,type LarkRunner} from '../../server/src/connectors/lark-cli.js';
import {LARK_SCOPES} from '../../server/src/connectors/lark.js';
import type {OfficialProvider} from '../src/plugins/sources/OfficialConnectorSettings.js';

const definitions={notion:{repository:'mote/official-notion-connector',kind:'mote.official.notion',name:'Notion',candidate:'Generated selected page',externalId:'page-generated'},slack:{repository:'mote/official-slack-connector',kind:'mote.official.slack',name:'Slack',candidate:'Generated selected channel',externalId:`${Math.floor(Date.now()/1000)-90*86400}.000100`},'feishu-session':{repository:'mote/official-feishu-session-connector',kind:'mote.official.feishu-session',name:'飞书会话',candidate:'Generated selected group',externalId:'om_generated_ui'}} as const;

function notionPage(id:string,title:string){
 return {object:'page',id,url:'https://www.notion.so/'+id,created_time:'2026-01-01T00:00:00Z',last_edited_time:'2026-11-01T00:00:00Z',properties:{Name:{type:'title',title:[{plain_text:title}]}}};
}
function fakeNotion(){
 const calls:{path:string;method:string}[]=[];
 const state={workspace:'generated-workspace-A',failRead:false};
 const pages=[notionPage('page-generated','Generated selected page')];
 const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
 const transport:typeof fetch=async(input,init={})=>{
  const url=new URL(String(input)),method=init.method??'GET';calls.push({path:url.pathname,method});
  if(url.hostname!=='api.notion.com')throw Error('No unbounded provider network in the generated official connector fixture');
  if(url.pathname==='/v1/oauth/token')return json({access_token:'generated-private-notion-token',workspace_id:state.workspace,workspace_name:state.workspace,bot_id:'generated-bot'});
  if(state.failRead)return json({code:'unauthorized'},401);
  if(url.pathname==='/v1/search')return json({results:pages,has_more:false});
  const page=pages.find(value=>url.pathname==='/v1/pages/'+value.id);
  if(page)return json(page);
  const parent=pages.find(value=>url.pathname==='/v1/blocks/'+value.id+'/children');
  if(parent)return json({results:[{id:parent.id+'-block',object:'block',type:'paragraph',paragraph:{rich_text:[{plain_text:'Generated actual Notion body through owner HTTP and rendered source settings'}]}}],has_more:false,next_cursor:null});
  throw Error('Unexpected generated Notion request '+url.pathname);
 };
 return {transport,calls,state,pages};
}
function fakeOfficial(provider:OfficialProvider){
 const notion=fakeNotion(),calls:{path:string;method:string}[]=[],commands:string[]=[],logins:string[][]=[];
 const state={account:'ou_generated_owner',team:'T_GENERATED',connected:true,scopes:[...LARK_SCOPES],pending:[] as string[]};
 let releaseAuthorization:(()=>void)|undefined;
 const json=(body:unknown)=>new Response(JSON.stringify(body),{headers:{'content-type':'application/json'}});
 const transport:typeof fetch=async(input,init={})=>{
  const url=new URL(String(input));if(url.hostname==='api.notion.com')return notion.transport(input,init);calls.push({path:url.pathname,method:init.method??'GET'});
  if(url.hostname!=='slack.com')throw Error('No unexpected provider network in generated source flow');
  if(url.pathname==='/api/oauth.v2.access')return json({ok:true,authed_user:{id:'U_GENERATED',access_token:'generated-private-slack-token',scope:'channels:read,groups:read,im:read,mpim:read,channels:history,groups:history,im:history,mpim:history,users:read'},team:{id:state.team,name:'Generated Slack workspace'}});
  if(url.pathname==='/api/auth.test')return json({ok:true,user_id:'U_GENERATED',user:'Generated owner',team_id:state.team,team:'Generated Slack workspace',url:'https://generated.slack.com/'});
  if(url.pathname==='/api/conversations.list')return json({ok:true,channels:[{id:'C_GENERATED',name:'Generated selected channel',is_channel:true}],response_metadata:{next_cursor:''}});
  if(url.pathname==='/api/conversations.history')return json({ok:true,messages:[{ts:definitions.slack.externalId,user:'U_AUTHOR',text:'Generated actual Slack body through owner HTTP'}],has_more:false,response_metadata:{next_cursor:''}});
  if(url.pathname==='/api/users.info')return json({ok:true,user:{profile:{display_name:'Generated author'}}});
  throw Error('A source reading form must not call '+url.pathname);
 };
 const runner:LarkRunner=async(command,options={})=>{
  commands.push(command.kind);
  if(command.kind==='version')return 'lark-cli version '+LARK_VERSION;
  if(command.kind==='status')return JSON.stringify({appId:'generated-cli',identities:{user:{available:state.connected,openId:state.account,userName:'Generated Feishu owner',scope:state.scopes.join(' ')}}});
  if(command.kind==='login'){state.pending=[...command.scopes];logins.push(state.pending);return JSON.stringify({verification_url:'https://accounts.feishu.cn/authorize?generated=official-ui',device_code:'generated-private-device-code',expires_in:600});}
  if(command.kind==='complete'){await new Promise<void>(resolve=>{releaseAuthorization=resolve;options.signal?.addEventListener('abort',()=>resolve(),{once:true});if(options.signal?.aborted)resolve();});if(options.signal?.aborted)throw Object.assign(Error('generated cancelled authorization'),{code:'lark_operation_cancelled',statusCode:409});state.connected=true;state.scopes=state.pending;releaseAuthorization=undefined;return JSON.stringify({ok:true});}
  if(command.kind==='im-chats')return JSON.stringify({ok:true,data:{items:[{chat_id:'oc_generated_ui',name:'Generated selected group',chat_mode:'group'}],has_more:false}});
  if(command.kind==='im-messages')return JSON.stringify({ok:true,data:{items:[{message_id:definitions['feishu-session'].externalId,msg_type:'text',create_time:String(Date.now()-90*86400000),chat_id:'oc_generated_ui',sender:{id:'ou_generated_author',id_type:'open_id',sender_type:'user'},body:{content:JSON.stringify({text:'Generated actual Feishu body through owner HTTP'})}}],has_more:false}});
  throw Error('No CLI effect belongs in the source flow: '+command.kind);
 };
 return {provider,transport,runner,calls,commands,logins,state,notion,authorizationWaiting:()=>Boolean(releaseAuthorization),releaseAuthorization:()=>releaseAuthorization?.()};
}
function Flow({api}:{api:Api}){
 const [hash,setHash]=useState(window.location.hash);
 useEffect(()=>{const changed=()=>setHash(window.location.hash);window.addEventListener('hashchange',changed);return()=>window.removeEventListener('hashchange',changed);},[]);
 return hash.startsWith('#/connections/add')?React.createElement(SourceCatalog,{api,onPage:()=>{}}):React.createElement(Sources,{api,onOpen:()=>{},onImport:()=>{}});
}
async function fixture(t:TestContext,kind:OfficialProvider='notion'){
 const definition=definitions[kind],directory=await mkdtemp(join(tmpdir(),'mote-official-flow-')),owner='generated-owner-'+randomUUID(),secret='GENERATED_OFFICIAL_'+randomUUID().replaceAll('-','_'),provider=fakeOfficial(kind);process.env[secret]='generated-private-client-secret';
 const profileConfig=(profileDir:string,token:string):ConfigurationPlatformOptions=>({
  path:join(profileDir,'mote.yaml'),privateCredential:{token,tokenPath:join(profileDir,'owner')},
  initialDocument:{
   version:1,revision:0,storage:{dataDir:profileDir,maxExportBytes:1024*1024},
   server:{host:'127.0.0.1',port:0,profile:'test',allowedOrigins:[]},execution:{insightIntervalHours:0},
   models:{deployment:{model:'',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},
   diagnostics:{level:'silent'},connectors:{directory:join(profileDir,'connectors'),mcpEnabled:false,mcpReadToken:'',mcpWriteEnabled:false,mcpWriteToken:'',mcpWriteSourceIds:[]},
  },
 });
 const node=await buildApp(profileConfig(directory,owner),{store:await openTestStore(directory),backgroundWorker:false,connectorTesting:{fetch:provider.transport,lark:provider.runner},agent:{configured:false,async query(){throw Error('No model in the official connector flow');},async close(){}}});
 const origin=await node.app.listen({host:'127.0.0.1',port:0}),nativeFetch=globalThis.fetch,prior=new Map<string,PropertyDescriptor|undefined>(),locale=getLocale();configureLocale(()=> 'zh-CN');
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:origin+'/#/connections/add',pretendToBeVisual:true});
 const requests:{path:string;method:string}[]=[],origins=new Map([['Bearer '+owner,origin]]),otherNodes:typeof node[]=[];
 const delayed:{path:string;entered:boolean;released:boolean;release:()=>void;wait:Promise<void>}[]=[];
 // Delay delivery only after the real owner HTTP request has completed. This
 // deliberately ignores cancellation so a late successful transport must be
 // fenced by the mounted account/instance/node generation as well.
 const ownerFetch:typeof fetch=async(input,init={})=>{assert.equal(typeof input,'string');assert.ok(String(input).startsWith('/api/'));requests.push({path:String(input),method:init.method??'GET'});const target=origins.get(new Headers(init.headers).get('authorization')!);assert.ok(target,'Unknown generated owner');const hold=delayed.find(value=>value.path===input&&!value.entered);const response=await nativeFetch(new URL(String(input),target),init);if(!hold)return response;const bytes=await response.arrayBuffer();hold.entered=true;await hold.wait;return new Response(bytes,{status:response.status,headers:response.headers});};
 for(const [key,value] of Object.entries({window:dom.window,location:dom.window.location,document:dom.window.document,HTMLElement:dom.window.HTMLElement,localStorage:dom.window.localStorage,IS_REACT_ACT_ENVIRONMENT:true,fetch:ownerFetch})){prior.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});}
 const api=createApi({token:owner}),root=createRoot(dom.window.document.getElementById('root')!);
 const local=await webFeatures.install({id:'generated.official-flow',version:'1',components:[]},[...sourcePages,...connectionsPages].map(entry=>({surface:'page' as const,entry})));
 t.after(async()=>{for(const hold of delayed)hold.release();provider.releaseAuthorization();await act(async()=>root.unmount());await local.dispose();for(const[key,value]of prior){if(value)Object.defineProperty(globalThis,key,value);else Reflect.deleteProperty(globalThis,key);}configureLocale(()=>locale);dom.window.close();
  for(const {app,store} of [...otherNodes,node]){
   const closing=app.close();
   app.server.closeAllConnections();
   await closing;
   await store.close();
  }
  delete process.env[secret];await rm(directory,{recursive:true,force:true});
 });
 const until=async(check:()=>boolean|Promise<boolean>)=>{for(let attempt=0;attempt<800;attempt++){if(await check())return;await act(async()=>new Promise(resolve=>setTimeout(resolve,10)));}throw Error('The generated official source flow did not settle');};
 const request=<T=any>(path:string,body?:unknown)=>api.request<T>(path,body===undefined?undefined:{method:'POST',body:JSON.stringify(body)});
 const preview=await request('/api/plugins/resolve',{repository:definition.repository,tag:'v0.1.0'});await request('/api/plugins/install',{previewId:preview.id,expectedRevision:(await node.pluginCenter.view()).revision,operationId:randomUUID()});await until(async()=>(await node.pluginCenter.view()).packages[0]?.state==='installed');
 const installed=await request('/api/plugins'),packageId=installed.packages.find((item:any)=>item.source.repository===definition.repository).id;
 const instance=await request('/api/plugin-instances',{packageId,name:'Generated official source flow',scope:'default',configuration:kind==='feishu-session'?{}:{clientId:'generated-client',clientSecret:'${'+secret+'}',redirectUri:'https://central.example/oauth/'+kind+'/callback'},expectedRevision:(await node.pluginCenter.view()).revision,operationId:randomUUID()});
 await request('/api/plugin-instances/'+instance.id+'/check',{expectedRevision:instance.revision,operationId:randomUUID()});await until(async()=>(await node.pluginCenter.instanceView(instance.id)).observed==='ready');await request('/api/plugin-instances/'+instance.id+'/enable',{expectedRevision:(await node.pluginCenter.instanceView(instance.id)).revision,operationId:randomUUID()});await until(async()=>(await node.pluginCenter.instanceView(instance.id)).desired&&(await node.pluginCenter.instanceView(instance.id)).observed==='ready');
 const button=(title:string)=>{const value=[...dom.window.document.querySelectorAll('button')].find(value=>value.textContent===title);assert.ok(value,'Missing button '+title);return value;};
 const click=async(title:string)=>act(async()=>{button(title).click();});
 const render=(selectedApi:Api=api)=>act(async()=>root.render(React.createElement(Flow,{api:selectedApi})));
 return {node,dom,api,provider,requests,request,until,button,click,render,instance,definition,
  holdNext(path:string){let release!:()=>void;const wait=new Promise<void>(resolve=>{release=resolve;}),hold={path,entered:false,released:false,release:()=>{hold.released=true;release();},wait};delayed.push(hold);return hold;},
  async otherCentral(){
   const token='generated-other-'+randomUUID(),otherDirectory=join(directory,'other-central');
   const other=await buildApp(profileConfig(otherDirectory,token),{store:await openTestStore(otherDirectory),backgroundWorker:false,agent:{configured:false,async query(){throw Error('No model in the replacement Central');},async close(){}}});
   otherNodes.push(other);
   origins.set('Bearer '+token,await other.app.listen({host:'127.0.0.1',port:0}));
   return {api:createApi({token}),node:other};
  },
  async replaceAccount(){if(kind==='feishu-session'){provider.state.account='ou_generated_other';await request('/api/connectors/feishu-session/check',{});}else{if(kind==='notion')provider.notion.state.workspace='generated-workspace-B';else provider.state.team='T_GENERATED_OTHER';const started=await request('/api/connectors/'+kind+'/start',{}),target=new URL(started.authorizationUrl);const response=await nativeFetch(origin+'/oauth/'+kind+'/callback?state='+encodeURIComponent(target.searchParams.get('state')!)+'&code=generated-other-code');assert.equal(response.status,200);}await this.refresh();},
  async refresh(){await act(async()=>resources(api).invalidate(key=>key.startsWith('/api/connectors/')||key==='/api/sources'));},
  async authorize(){await until(()=>Boolean([...dom.window.document.querySelectorAll('button')].find(value=>value.textContent==='连接账号')));await click('连接账号');await until(()=>Boolean(dom.window.document.querySelector('.connector-authorization')));const target=new URL(dom.window.document.querySelector<HTMLAnchorElement>('.connector-authorization')!.href);assert.equal(target.hostname,kind==='notion'?'api.notion.com':kind==='slack'?'slack.com':'accounts.feishu.cn');assert.equal(target.searchParams.has('access_token'),false);if(kind==='feishu-session'){await until(provider.authorizationWaiting);provider.releaseAuthorization();await until(()=>provider.state.scopes.includes('im:message.group_msg:get_as_user'));}else{const callback=await nativeFetch(origin+'/oauth/'+kind+'/callback?state='+encodeURIComponent(target.searchParams.get('state')!)+'&code=generated-code');assert.equal(callback.status,200);}await this.refresh();await until(()=>Boolean([...dom.window.document.querySelectorAll('button')].find(value=>value.textContent==='加载可选内容'&&!value.disabled)));},
  assertPrivate(){const html=dom.window.document.documentElement.outerHTML;for(const secret of [owner,'generated-private-notion-token','generated-private-slack-token','generated-private-client-secret','generated-private-device-code'])assert.equal(html.includes(secret),false);assert.ok(requests.every(value=>!value.path.includes(owner)));assert.ok(provider.commands.every(value=>value!=='im-send'));assert.ok(provider.logins.every(scopes=>!scopes.includes('im:message.send_as_user')));},
 };
}

test('Notion directory opens the formal installed connector, authorizes, saves a scope, syncs and revisits source settings over owner HTTP',async t=>{
 const f=await fixture(t);await f.render();await f.until(()=>Boolean([...f.dom.window.document.querySelectorAll('h3')].find(value=>value.textContent?.startsWith('Notion'))));
 const card=[...f.dom.window.document.querySelectorAll('h3')].find(value=>value.textContent?.startsWith('Notion'))!.closest<HTMLAnchorElement>('a')!;assert.equal(new URL(card.href).hash,'#/connections?setup=official-notion');await act(async()=>card.click());await f.until(()=>Boolean([...f.dom.window.document.querySelectorAll('button')].find(value=>value.textContent==='连接账号')));
 await f.authorize();await f.click('加载可选内容');await f.until(()=>Boolean([...f.dom.window.document.querySelectorAll('label')].find(value=>value.textContent?.includes('Generated selected page'))));
 const checkbox=f.dom.window.document.querySelector<HTMLInputElement>('.official-source-connector input[type=checkbox]')!;await act(async()=>checkbox.click());await f.click('保存并同步');await f.until(async()=>(await f.node.sources.listSources()).some(source=>source.kind==='mote.official.notion'&&source.status?.coverage?.state==='complete'));await f.refresh();await f.until(()=>f.dom.window.document.body.textContent!.includes('所选范围已完成'));
 const source=(await f.node.sources.listSources()).find(value=>value.kind==='mote.official.notion')!;assert.equal(source.initialSync,'all');assert.match((await f.node.sources.getItem(source.id,'page-generated'))!.text,/actual Notion body/);assert.equal(source.status?.coverage?.processed,1);
 const detail=f.dom.window.document.querySelector<HTMLAnchorElement>('a[href="#/connections?sourceId='+source.id+'"]')!;await act(async()=>detail.click());await f.until(()=>Boolean(f.dom.window.document.querySelector('.source-final-tabs')));await f.until(()=>/Generated actual/.test(f.dom.window.document.querySelector('.source-final-content:not([hidden])')?.textContent??''));await act(async()=>f.dom.window.document.querySelector<HTMLButtonElement>('.source-final-tabs button:last-child')!.click());await f.until(()=>Boolean(f.dom.window.document.querySelector('[data-official-provider=notion]')));assert.match(f.dom.window.document.body.textContent!,/generated-workspace-A/);assert.equal((await f.node.sources.ownerHistory(source.id,'page-generated')).length,1);f.assertPrivate();
});

for(const provider of ['slack','feishu-session'] as const)test(`${provider} directory authorizes only reading, saves selected content and revisits the real source coverage`,async t=>{
 const f=await fixture(t,provider);await f.render();await f.until(()=>Boolean([...f.dom.window.document.querySelectorAll('h3')].find(value=>value.textContent===f.definition.name)));
 const card=[...f.dom.window.document.querySelectorAll('h3')].find(value=>value.textContent===f.definition.name)!.closest<HTMLAnchorElement>('a')!;await act(async()=>card.click());await f.authorize();await f.click('加载可选内容');await f.until(()=>Boolean([...f.dom.window.document.querySelectorAll('label')].find(value=>value.textContent?.includes(f.definition.candidate))));
 assert.equal(f.dom.window.document.querySelector('.official-source-connector form [role=status]')?.textContent,'已选 0 项，最多可选 100 项。');
 await act(async()=>f.dom.window.document.querySelector<HTMLInputElement>('.official-source-connector input[type=checkbox]')!.click());await f.click('保存并同步');await f.until(async()=>(await f.node.sources.listSources()).some(source=>source.kind===f.definition.kind&&source.status?.coverage?.state==='complete'));await f.refresh();await f.until(()=>f.dom.window.document.body.textContent!.includes('所选范围已完成'));
 const source=(await f.node.sources.listSources()).find(value=>value.kind===f.definition.kind)!;assert.equal(source.initialSync,'all');assert.match((await f.node.sources.getItem(source.id,f.definition.externalId))!.text,/Generated actual/);assert.equal(source.status?.coverage?.processed,1);
 const detail=f.dom.window.document.querySelector<HTMLAnchorElement>('a[href="#/connections?sourceId='+source.id+'"]')!;await act(async()=>detail.click());await f.until(()=>Boolean(f.dom.window.document.querySelector('.source-final-tabs')));await f.until(()=>/Generated actual/.test(f.dom.window.document.querySelector('.source-final-content:not([hidden])')?.textContent??''));await act(async()=>f.dom.window.document.querySelector<HTMLButtonElement>('.source-final-tabs button:last-child')!.click());await f.until(()=>Boolean(f.dom.window.document.querySelector('[data-official-provider="'+provider+'"]')));assert.equal((await f.node.sources.ownerHistory(source.id,f.definition.externalId)).length,1);f.assertPrivate();
});

async function open(f:Awaited<ReturnType<typeof fixture>>){
 await f.render();await f.until(()=>Boolean([...f.dom.window.document.querySelectorAll('h3')].find(value=>value.textContent?.startsWith(f.definition.name))));const card=[...f.dom.window.document.querySelectorAll('h3')].find(value=>value.textContent?.startsWith(f.definition.name))!.closest<HTMLAnchorElement>('a')!;await act(async()=>card.click());await f.authorize();
}
test('Notion saves 50 selections, blocks the 51st and allows a replacement at capacity',async t=>{
 const f=await fixture(t);
 const {pages,calls}=f.provider.notion;
 for(let number=2;number<=51;number++)pages.push(notionPage('page-generated-'+number,'Generated selectable page '+number));
 const choices=pages.map((page,index)=>({id:page.id,type:'page',initialSync:index>0&&index<49?'new_only':'all'}));
 const selectPath='/api/connectors/notion/select';
 const saved=async()=>(await f.request<{selected:{id:string;sourceId:string;initialSync:string}[]}>('/api/connectors/notion')).selected;
 const checkboxes=()=>[...f.dom.window.document.querySelectorAll<HTMLInputElement>('.official-source-connector form input[type=checkbox]')];
 const count=()=>checkboxes().filter(input=>input.checked).length;
 const hint=()=>f.dom.window.document.querySelector('.official-source-connector form [role=status]')?.textContent;
 await open(f);
 await act(async()=>{await f.request(selectPath,{selected:choices.slice(0,49)});});
 await f.refresh();
 await f.until(()=>count()===49);
 await f.click('加载可选内容');
 await f.until(()=>checkboxes().length===51&&!checkboxes()[0]!.closest('fieldset')!.disabled);
 const fiftieth=checkboxes()[49]!,extra=checkboxes()[50]!;
 await act(async()=>fiftieth.click());
 assert.equal(count(),50);
 assert.equal(extra.disabled,true);
 assert.equal(hint(),'已选 50 项，最多可选 50 项。 取消勾选一项后即可改选。');
 await act(async()=>extra.click());
 assert.equal(extra.checked,false);
 assert.equal(count(),50);
 assert.equal(f.button('保存并同步').disabled,false);
 await f.click('保存并同步');
 await f.until(()=>!f.button('立即同步').disabled);
 const before=await saved();
 assert.deepEqual(before.map(({id,initialSync})=>({id,initialSync})),choices.slice(0,50).map(({id,initialSync})=>({id,initialSync})));

 const providerReads=calls.length;
 await act(async()=>{await assert.rejects(f.request(selectPath,{selected:choices}),{status:400,code:'notion_input_invalid'});});
 assert.equal(calls.length,providerReads,'an oversized direct request is rejected before provider discovery');
 assert.deepEqual(await saved(),before);

 await act(async()=>{f.dom.window.location.hash='#/connections/add';});
 await f.until(()=>!f.dom.window.document.querySelector('.official-source-connector'));
 await act(async()=>{f.dom.window.location.hash='#/connections?setup=official-notion';});
 await f.until(()=>count()===50);
 await f.click('加载可选内容');
 await f.until(()=>checkboxes().length===51&&!checkboxes()[0]!.closest('fieldset')!.disabled);
 const removed=checkboxes()[0]!,replacement=checkboxes()[50]!;
 assert.equal(removed.checked,true);
 assert.equal(removed.disabled,false);
 assert.equal(replacement.disabled,true);
 await act(async()=>removed.click());
 assert.equal(count(),49);
 assert.equal(hint(),'已选 49 项，最多可选 50 项。');
 assert.equal(replacement.disabled,false);
 await act(async()=>replacement.click());
 assert.equal(count(),50);
 assert.equal(removed.disabled,true);
 await f.click('保存并同步');
 await f.until(()=>!f.button('立即同步').disabled);
 const after=await saved();
 const bindings=(items:typeof before)=>items.map(({id,sourceId,initialSync})=>({id,sourceId,initialSync}));
 assert.deepEqual(bindings(after.slice(0,-1)),bindings(before.slice(1)));
 const added=after.at(-1)!;
 assert.equal(added.id,choices[50]!.id);
 assert.equal(added.initialSync,'all');
 const original=before[0]!;
 assert.equal((await f.node.sources.getSource(original.sourceId)).enabled,false);
 assert.equal((await f.node.sources.ownerHistory(original.sourceId,original.id)).length,1);
 assert.equal((await f.node.sources.getSource(added.sourceId)).enabled,true);
 assert.ok((await f.node.sources.getItem(added.sourceId,added.id)),'the replacement is archived through the normal sync');
 f.assertPrivate();
});

async function choose(f:Awaited<ReturnType<typeof fixture>>,mode:'all'|'new_only'='all'){
 await f.click('加载可选内容');await f.until(()=>Boolean(f.dom.window.document.querySelector('.official-source-connector input[type=checkbox]')));await act(async()=>f.dom.window.document.querySelector<HTMLInputElement>('.official-source-connector input[type=checkbox]')!.click());
 if(mode==='new_only')await act(async()=>{const select=f.dom.window.document.querySelector<HTMLSelectElement>('.official-source-connector select')!;select.value=mode;select.dispatchEvent(new f.dom.window.Event('change',{bubbles:true}));});
}
for(const provider of ['notion','slack','feishu-session'] as const)test(`${provider} saves new-only in the real source before enabling it and legacy selection preserves that policy`,async t=>{
 const f=await fixture(t,provider);await open(f);await choose(f,'new_only');
 const enabledModes=await watchSourceEnables(f.node.store,f.definition.kind);
 await f.click('保存并同步');await f.until(async()=>(await f.node.sources.listSources()).some(value=>value.kind===f.definition.kind&&value.status?.coverage?.state==='complete'));
 const source=(await f.node.sources.listSources()).find(value=>value.kind===f.definition.kind)!;assert.equal(source.initialSync,'new_only');assert.equal(source.status?.coverage?.processed,0);assert.equal((await f.node.sources.getItem(source.id,f.definition.externalId)),undefined,'baseline history cannot be read during a transient default-all window');assert.deepEqual(await enabledModes(),['new_only']);
 const current=await f.request('/api/connectors/'+provider),selected=current.selected[0];assert.equal(selected.sourceId,source.id);assert.equal(selected.initialSync,'new_only');await f.request('/api/connectors/'+provider+'/select',{selected:[{id:selected.id,type:selected.type}]});assert.equal((await f.node.sources.getSource(source.id)).initialSync,'new_only','an existing consumer omitting policy preserves the host-owned policy');f.assertPrivate();
});

for(const provider of ['notion','slack','feishu-session'] as const)for(const failure of ['mode','selection','enable'] as const)test(`${provider} ${failure} write failure never starts a new selection with an unconfirmed history policy`,async t=>{
 const f=await fixture(t,provider);await open(f);await choose(f,'new_only');
 const recover=await failSourceWrite(f.node.store,f.definition.kind,provider,failure);
 await f.click('保存并同步');await f.until(()=>Boolean(f.dom.window.document.querySelector('.official-source-connector [role=alert]')));
 const sources=(await f.node.sources.listSources()).filter(value=>value.kind===f.definition.kind);assert.equal(sources.length,1);assert.equal(sources[0]!.enabled,false);assert.equal(sources[0]!.initialSync,'new_only');assert.equal((await f.node.sources.getItem(sources[0]!.id,f.definition.externalId)),undefined);assert.equal(f.dom.window.document.body.textContent!.includes('同步范围已保存。'),false);assert.notEqual(sources[0]!.status?.coverage?.state,'complete');
 const status=await f.request('/api/connectors/'+provider);assert.equal(status.selected.length,failure==='enable'?1:0,'failed durable selection cannot remain as a new in-memory scan range');
 await recover();await f.click('保存并同步');await f.until(async()=>(await f.node.sources.getSource(sources[0]!.id)).status?.coverage?.state==='complete');assert.equal((await f.node.sources.getSource(sources[0]!.id)).initialSync,'new_only');assert.equal((await f.node.sources.getItem(sources[0]!.id,f.definition.externalId)),undefined);f.assertPrivate();
});

for(const provider of ['notion','slack','feishu-session'] as const)test(`${provider} disconnect withdraws an already completed candidate response even when its delivery ignores abort`,async t=>{
 const f=await fixture(t,provider);await open(f);const hold=f.holdNext('/api/connectors/'+provider+'/candidates');await f.click('加载可选内容');await f.until(()=>hold.entered);
 await f.click('断开连接');await f.click('取消');assert.equal((await f.request('/api/connectors/'+provider)).connected,true,'opening and cancelling review has no external effect');
 await f.click('断开连接');await f.click('确认断开');await f.until(async()=>{const status=await f.request('/api/connectors/'+provider);return provider==='feishu-session'?!status.archiveAuthorized:!status.connected;});await f.until(()=>!f.dom.window.document.querySelector('.official-source-connector form'));
 await act(async()=>hold.release());await f.until(()=>!f.dom.window.document.querySelector('.official-source-connector input[type=checkbox]'));assert.equal((await f.node.sources.listSources()).filter(value=>value.kind===f.definition.kind).length,0);assert.equal(f.dom.window.document.querySelector('.official-source-connector [role=alert]'),null);if(provider==='feishu-session')assert.equal((await f.request('/api/connectors/'+provider)).connected,true,'withdrawing message archiving preserves the shared Lark account binding');f.assertPrivate();
});

for(const provider of ['notion','slack','feishu-session'] as const)test(`${provider} an observed upstream account change retires the former account's late candidate list`,async t=>{
 const f=await fixture(t,provider);await open(f);const before=await f.request('/api/connectors/'+provider),hold=f.holdNext('/api/connectors/'+provider+'/candidates');assert.equal(typeof before.accountId,'string');await f.click('加载可选内容');await f.until(()=>hold.entered);
 await f.replaceAccount();await f.until(()=>{const value=resources(f.api).get<any>('/api/connectors/'+provider).getSnapshot().data;return value?.accountId&&value.accountId!==before.accountId;});
 await act(async()=>hold.release());await act(async()=>new Promise(resolve=>setTimeout(resolve,20)));assert.equal(f.dom.window.document.querySelector('.official-source-connector input[type=checkbox]'),null);assert.equal(f.dom.window.document.querySelector('.official-source-connector [role=alert]'),null);assert.equal((await f.node.sources.listSources()).filter(value=>value.kind===f.definition.kind).length,0);f.assertPrivate();
});

test('a real old-account read error delivered after account replacement cannot overwrite the current form',async t=>{
 const f=await fixture(t);await open(f);f.provider.notion.state.failRead=true;const hold=f.holdNext('/api/connectors/notion/candidates');await f.click('加载可选内容');await f.until(()=>hold.entered);f.provider.notion.state.failRead=false;const before=(await f.request('/api/connectors/notion')).accountId;
 await f.replaceAccount();await f.until(()=>{const status=resources(f.api).get<any>('/api/connectors/notion').getSnapshot().data;return status?.accountId&&status.accountId!==before;});await act(async()=>hold.release());await act(async()=>new Promise(resolve=>setTimeout(resolve,20)));assert.equal(f.dom.window.document.querySelector('.official-source-connector [role=alert]'),null);assert.match(f.dom.window.document.querySelector('.official-source-connector')!.textContent!,/generated-workspace-B/);assert.equal(f.dom.window.document.querySelector('.official-source-connector input[type=checkbox]'),null);f.assertPrivate();
});

test('restarting and uninstalling the installed package withdraws its former form and delayed successful candidate list',async t=>{
 const f=await fixture(t);await open(f);const hold=f.holdNext('/api/connectors/notion/candidates');await f.click('加载可选内容');await f.until(()=>hold.entered);
 await f.request('/api/plugin-instances/'+f.instance.id+'/disable',{expectedRevision:(await f.node.pluginCenter.instanceView(f.instance.id)).revision,operationId:randomUUID()});await f.until(async()=>(await f.node.pluginCenter.instanceView(f.instance.id)).observed==='disabled');
 await f.request('/api/plugin-instances/'+f.instance.id+'/enable',{expectedRevision:(await f.node.pluginCenter.instanceView(f.instance.id)).revision,operationId:randomUUID()});await f.until(async()=>(await f.node.pluginCenter.instanceView(f.instance.id)).observed==='ready');await act(async()=>resources(f.api).invalidate(key=>key==='/api/plugins'));await f.until(async()=>resources(f.api).get<any>('/api/plugins').getSnapshot().data?.instances[0]?.revision===(await f.node.pluginCenter.instanceView(f.instance.id)).revision);
 await act(async()=>hold.release());await act(async()=>new Promise(resolve=>setTimeout(resolve,20)));assert.equal(f.dom.window.document.querySelector('.official-source-connector input[type=checkbox]'),null,'a restarted instance cannot publish its former candidate response even if the browser never saw the brief disabled state');
 await f.request('/api/plugin-instances/'+f.instance.id+'/disable',{expectedRevision:(await f.node.pluginCenter.instanceView(f.instance.id)).revision,operationId:randomUUID()});await f.until(async()=>(await f.node.pluginCenter.instanceView(f.instance.id)).observed==='disabled');
 await f.request('/api/plugins/'+encodeURIComponent(f.instance.packageId)+'/uninstall',{expectedRevision:(await f.node.pluginCenter.view()).revision,operationId:randomUUID()});await act(async()=>resources(f.api).invalidate(key=>key==='/api/plugins'));await f.until(()=>!f.dom.window.document.querySelector('.official-source-connector'));
 assert.equal(f.dom.window.document.querySelector('.official-source-connector'),null);assert.match(f.dom.window.document.body.textContent!,/尚未安装/);assert.equal((await f.node.sources.listSources()).length,0);f.assertPrivate();
});

test('changing the authenticated Central discards the previous node form and its delayed candidate response',async t=>{
 // Exercise both vaults even if a target is set after the test runner preload.
 // The NUL database name is rejected before connecting, and the host cannot be a socket directory.
 const previous=process.env.MOTE_DATABASE_URL;
 process.env.MOTE_DATABASE_URL='postgresql:///%00?host=%2Fdev%2Fnull';
 t.after(()=>{if(previous===undefined)delete process.env.MOTE_DATABASE_URL;else process.env.MOTE_DATABASE_URL=previous;});
 const f=await fixture(t);await open(f);const hold=f.holdNext('/api/connectors/notion/candidates');await f.click('加载可选内容');await f.until(()=>hold.entered);const next=await f.otherCentral();await f.render(next.api);await f.until(()=>f.dom.window.document.body.textContent!.includes('尚未安装'));
 assert.equal((await next.node.pluginCenter.view()).packages.length,0,'the replacement vault has no installed connector');
 assert.equal((await f.node.pluginCenter.view()).packages.length,1,'the first vault retains its connector');
 await act(async()=>hold.release());await act(async()=>new Promise(resolve=>setTimeout(resolve,20)));assert.equal(f.dom.window.document.querySelector('.official-source-connector'),null);assert.equal((await next.node.sources.listSources()).length,0);assert.equal((await f.node.sources.listSources()).length,0);f.assertPrivate();
});

test('confirmed Feishu message-read revocation withdraws its saved form and persistent complete coverage without granting sending',async t=>{
 const f=await fixture(t,'feishu-session');await open(f);await choose(f);await f.click('保存并同步');await f.until(async()=>(await f.node.sources.listSources()).some(value=>value.kind===f.definition.kind&&value.status?.coverage?.state==='complete'));const source=(await f.node.sources.listSources()).find(value=>value.kind===f.definition.kind)!;
 f.provider.state.scopes=f.provider.state.scopes.filter(scope=>scope!=='im:message:readonly');await f.request('/api/connectors/feishu-session/check',{});await f.refresh();await f.until(()=>!f.dom.window.document.querySelector('.official-source-connector form'));
 const withdrawn=(await f.node.sources.getSource(source.id));assert.equal(withdrawn.enabled,false);assert.equal(withdrawn.syncScopeVersion,(source.syncScopeVersion??0)+1);assert.equal(withdrawn.syncPolicyVersion,source.syncPolicyVersion);assert.notEqual(withdrawn.status?.coverage?.state,'complete');assert.equal(await f.node.sources.getItem(source.id,f.definition.externalId),undefined);
 assert.match((await f.node.sources.ownerHistory(source.id,f.definition.externalId)).find(item=>item.current)!.text,/Generated actual Feishu body/);f.assertPrivate();
});

test('Feishu archive access stays closed until the owner grant is durable, including a failed save',async t=>{
 const save=InstanceState.prototype.compareAndSet,release=Promise.withResolvers<void>();
 let pending=false;
 t.mock.method(InstanceState.prototype,'compareAndSet',async function(this:InstanceState,...args:Parameters<typeof save>){
  const [key,,value]=args;
  if(key==='feishu-session'&&value&&typeof value==='object'&&'archiveAuthorized' in value&&value.archiveAuthorized===true){
   pending=true;await release.promise;
   throw new Error('generated grant write failure');
  }
  return save.apply(this,args);
 });
 const f=await fixture(t,'feishu-session'),path='/api/connectors/feishu-session';
 await f.request(path+'/check',{});await f.request(path+'/archive/start',{});
 await f.until(f.provider.authorizationWaiting);f.provider.releaseAuthorization();
 try{
  await f.until(()=>pending);
  const during=await f.request(path);
  assert.equal(during.job.state,'waiting');
  assert.equal(during.archiveAuthorized,false,'a concurrent refresh must not publish an uncommitted grant');
 }finally{release.resolve();}
 await f.until(async()=>(await f.request(path)).job.state==='failed');
 assert.equal((await f.request(path)).archiveAuthorized,false);
 await assert.rejects(f.request(path+'/candidates',{}));
 assert.equal(f.provider.commands.includes('im-chats'),false);
 f.assertPrivate();
});

test('a pending Feishu read authorization is recoverable from real status after leaving the page and can be cancelled before retry',async t=>{
 const f=await fixture(t,'feishu-session');await f.render();await f.until(()=>Boolean([...f.dom.window.document.querySelectorAll('h3')].find(value=>value.textContent===f.definition.name)));await act(async()=>[...f.dom.window.document.querySelectorAll('h3')].find(value=>value.textContent===f.definition.name)!.closest<HTMLAnchorElement>('a')!.click());await f.until(()=>Boolean([...f.dom.window.document.querySelectorAll('button')].find(value=>value.textContent==='连接账号')));await f.click('连接账号');await f.until(f.provider.authorizationWaiting);await f.until(()=>Boolean(f.dom.window.document.querySelector('.connector-authorization')));
 await act(async()=>{f.dom.window.location.hash='#/connections/add';});await f.until(()=>!f.dom.window.document.querySelector('.official-source-connector'));await act(async()=>{f.dom.window.location.hash='#/connections?setup=official-feishu-session';});await f.until(()=>Boolean(f.dom.window.document.querySelector('.connector-authorization')));assert.equal(f.button('连接账号').disabled,true);f.assertPrivate();await f.click('取消');await f.until(()=>!f.dom.window.document.querySelector('.connector-authorization'));assert.equal((await f.request('/api/connectors/feishu-session')).archiveAuthorized,false);assert.equal((await f.node.sources.listSources()).length,0);await f.authorize();f.assertPrivate();
});

for(const provider of ['notion','slack','feishu-session'] as const)test(`${provider} failed selection persistence pauses an existing source whose requested history policy changed`,async t=>{
 const f=await fixture(t,provider);await open(f);await choose(f);await f.click('保存并同步');await f.until(async()=>(await f.node.sources.listSources()).some(value=>value.kind===f.definition.kind&&value.status?.coverage?.state==='complete'));await f.refresh();await f.until(()=>!f.button('保存并同步').closest('fieldset')!.disabled);
 const source=(await f.node.sources.listSources()).find(value=>value.kind===f.definition.kind)!;
 await act(async()=>{const select=f.dom.window.document.querySelector<HTMLSelectElement>('.official-source-connector select')!;select.value='new_only';select.dispatchEvent(new f.dom.window.Event('change',{bubbles:true}));});
 const recover=await failSourceWrite(f.node.store,f.definition.kind,provider,'selection');
 await f.click('保存并同步');await f.until(()=>Boolean(f.dom.window.document.querySelector('.official-source-connector [role=alert]')));assert.equal((await f.node.sources.getSource(source.id)).enabled,false,'a failed selection cannot leave its staged new history policy scanning on the old enabled range');assert.equal((await f.node.sources.ownerHistory(source.id,f.definition.externalId)).length,1,'the retained original is not removed or rewritten');
 await recover();await f.click('保存并同步');await f.until(async()=>(await f.node.sources.getSource(source.id)).enabled&&(await f.node.sources.getSource(source.id)).status?.coverage?.state==='complete');assert.equal((await f.node.sources.getSource(source.id)).initialSync,'new_only');f.assertPrivate();
});

for(const provider of ['notion','slack','feishu-session'] as const)test(`${provider} a failed prerequisite pause keeps deselection retryable and cannot confirm the new scope`,async t=>{
 const f=await fixture(t,provider);await open(f);await choose(f);await f.click('保存并同步');await f.until(async()=>(await f.node.sources.listSources()).some(value=>value.kind===f.definition.kind&&value.status?.coverage?.state==='complete'));await f.until(()=>!f.button('立即同步').disabled);
 const source=(await f.node.sources.listSources()).find(value=>value.kind===f.definition.kind)!,before=await f.request('/api/connectors/'+provider);
 const recover=await failSourceWrite(f.node.store,f.definition.kind,provider,'pause',source.id);
 await act(async()=>f.dom.window.document.querySelector<HTMLInputElement>('.official-source-connector input[type=checkbox]')!.click());await f.click('保存并同步');await f.until(()=>Boolean(f.dom.window.document.querySelector('.official-source-connector [role=alert]'))||f.dom.window.document.body.textContent!.includes('同步范围已保存。'));
 assert.ok(f.dom.window.document.querySelector('.official-source-connector [role=alert]'),'a failed pause must be reported instead of claiming deselection');assert.equal(f.dom.window.document.body.textContent!.includes('同步范围已保存。'),false);
 const failed=await f.request('/api/connectors/'+provider);assert.deepEqual(failed.selected.map((item:any)=>[item.id,item.type,item.sourceId,item.initialSync]),before.selected.map((item:any)=>[item.id,item.type,item.sourceId,item.initialSync]));assert.equal((await f.node.sources.getSource(source.id)).enabled,true);assert.equal((await f.node.sources.getSource(source.id)).initialSync,source.initialSync);assert.equal((await f.node.sources.ownerHistory(source.id,f.definition.externalId)).length,1);assert.equal(f.dom.window.document.querySelector<HTMLInputElement>('.official-source-connector input[type=checkbox]')!.checked,false,'the unsaved deselection remains available for retry');
 await recover();await f.click('保存并同步');await f.until(async()=>(await f.request('/api/connectors/'+provider)).selected.length===0);await f.until(()=>f.dom.window.document.body.textContent!.includes('同步范围已保存。'));assert.equal((await f.node.sources.getSource(source.id)).enabled,false);assert.equal((await f.node.sources.getSource(source.id)).initialSync,source.initialSync);assert.equal((await f.node.sources.ownerHistory(source.id,f.definition.externalId)).length,1);f.assertPrivate();
});
