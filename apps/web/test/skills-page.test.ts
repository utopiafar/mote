import test from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {JSDOM} from 'jsdom';
import {configureLocale} from '@mote/shared/i18n';
import {navigationFor,type PluginBuildView,type PluginCenterView,type PluginInstanceView,type PluginPackageView,type PluginSourceContribution,type ServerConfiguration,type SourceConnection} from '@mote/shared';
import type {Api} from '../src/api.js';
import {resources} from '../src/resource-cache.js';

configureLocale(()=> 'zh-CN');
const dom=new JSDOM('<html><body></body></html>',{url:'http://localhost/'});
Object.assign(globalThis,{window:dom.window,document:dom.window.document,HTMLElement:dom.window.HTMLElement,IS_REACT_ACT_ENVIRONMENT:true});
const {createRoot}=await import('react-dom/client');
const {SkillsPage}=await import('../src/plugins/plugin-center/SkillsPage.js');
const {pinnedNavPages}=await import('../src/plugins/plugin-center/pinned-pages.js');
const {Sources}=await import('../src/plugins/sources/Sources.js');
const {withPinnedPages}=await import('../src/WorkspaceSidebar.js');

const tick=()=>new Promise(resolve=>setTimeout(resolve,20));
async function waitFor(check:()=>boolean,label:string){
 const until=Date.now()+2000;
 while(Date.now()<until){if(check())return;await act(async()=>{await tick();});}
 assert.fail(label);
}
const source={repository:'generated-fixture/mote-compatible',tag:'generated-test-release',commit:'a'.repeat(40),digest:'b'.repeat(64)};
const notionPackage:PluginPackageView={id:'mote.connector.notion',name:'Notion',version:'1.0.0',source,runtime:'service',state:'installed',desired:true,observed:'ready',issues:[],instanceIds:['generated-notion-instance'],allowedActions:['configure','uninstall']};
const notionInstance:PluginInstanceView={id:'generated-notion-instance',packageId:notionPackage.id,name:'Notion',revision:4,scope:'default',configurationSchema:[],configuration:{},secretStatus:{},capabilities:[{id:'source.connector',state:'verified'}],desired:true,observed:'ready',issues:[],allowedActions:['configure','check','disable']};
const readerPackage:PluginPackageView={id:'mote.page.generated-reader',name:'Generated reading list',version:'1.0.0',source,runtime:'service',state:'installed',desired:true,observed:'ready',issues:[],instanceIds:['generated-reader-instance'],allowedActions:['configure','uninstall']};
const readerInstance:PluginInstanceView={id:'generated-reader-instance',packageId:readerPackage.id,name:'Generated reading list',revision:2,scope:'default',configurationSchema:[],configuration:{},secretStatus:{},capabilities:[],desired:true,observed:'ready',issues:[],allowedActions:['configure','disable']};
const brokenPackage:PluginPackageView={id:'mote.generated-broken',name:'Generated broken adapter',version:'1.0.0',source,runtime:'service',state:'failed',desired:false,observed:'blocked',issues:['generated_failure'],instanceIds:[],allowedActions:['uninstall']};
const notionContribution:PluginSourceContribution={packageId:notionPackage.id,packageName:notionPackage.name,contributionId:'generated-notion',title:'Generated Notion',body:'Generated fixture',note:'',icon:'notion',kinds:['mote.official.notion'],target:{pageId:'sources',href:'#/connections'},state:'enabled',instanceId:notionInstance.id};
const gmailBuild:PluginBuildView={id:'bundled:gmail',packageId:'mote.connector.gmail',installationId:'bundled:gmail',revision:2,desired:{packageId:'mote.connector.gmail',version:'1',configurationRevision:0},retired:false,observed:'active',blockers:[],operationId:'generated-build-operation',restartRequired:false,name:'Gmail',version:'1',runtime:'host',source:null,configuration:{},configurationSchema:[],capabilities:[],issues:[],allowedActions:['enable','disable'],package:false};
const notionSource:SourceConnection={id:'generated-notion-source',name:'Notion',kind:'mote.official.notion',deviceId:'generated-notion-device',platform:'import',retention:'snapshot',enabled:true,createdAt:'2026-11-01T00:00:00Z',updatedAt:'2026-11-01T00:00:00Z'};
const fileSource:SourceConnection={id:'generated-file-source',name:'Generated files',kind:'local-files',deviceId:'generated-file-device',platform:'import',retention:'archive',enabled:true,createdAt:'2026-11-01T00:00:00Z',updatedAt:'2026-11-01T00:00:00Z'};
const readingPageId=readerInstance.id+'/generated-reading-list',settingsPageId=readerInstance.id+'/generated-reader-settings';
const pages=[{id:readingPageId,label:'Generated reading list',featureId:readerPackage.id},{id:settingsPageId,label:'Generated reader settings',featureId:readerPackage.id},{id:'generated-uninstalled-page',label:'Generated uninstalled page',featureId:'mote.generated-uninstalled'}];

function configuration(pinnedPages:string[]=[]):ServerConfiguration{
 return {version:1,revision:3,configFile:'generated',domains:[{id:'ui',saved:{pinnedPages},effective:{pinnedPages},fields:[{path:'pinnedPages',effect:'immediate'}],status:'applied'}],lastError:null,profile:'fixture',runtime:'native',hostConfigFile:null,ownerCredential:{configured:true,source:'programmatic'},baseDir:'/generated',readOnly:false,restartRequired:false,description:'Generated fixture configuration',storage:{dataDir:'/generated/data',sqlitePath:'/generated/data/mote.sqlite',assetDir:'/generated/assets',logDir:'/generated/logs',kind:'local-directory',source:null,mountPath:null,description:'Generated fixture storage'}};
}

function state(pinnedPages:string[]=[]){
 const plugins:PluginCenterView={revision:5,installation:{supported:true,runtime:'worker',restartRequired:false},packages:[structuredClone(notionPackage),structuredClone(readerPackage),structuredClone(brokenPackage)],instances:[structuredClone(notionInstance),structuredClone(readerInstance)],builds:[],catalog:[],sourceContributions:[structuredClone(notionContribution)]};
 return {plugins,builds:[structuredClone(gmailBuild)],config:configuration(pinnedPages),sources:{items:[structuredClone(notionSource),structuredClone(fileSource)]}};
}

function generatedApi(initial=state()){
 const reads=new Map<string,number>(),writes:{path:string;method:string;body:any}[]=[];
 const api={request:async(path:string,init?:RequestInit)=>{
  const method=init?.method??'GET';
  if(method==='GET'||!method){
   reads.set(path,(reads.get(path)??0)+1);
   if(path==='/api/ui/plugin-pages')return {pages:[]};
   if(path==='/api/plugins')return structuredClone(initial.plugins);
   if(path==='/api/plugin-builds')return structuredClone(initial.builds);
   if(path==='/api/configuration')return structuredClone(initial.config);
   if(path==='/api/sources')return structuredClone(initial.sources);
   if(path==='/api/library/browse?limit=1')return {sources:[],sourcesTruncated:true};
   if(path==='/api/connectors/status')return {};
   if(path==='/api/features')return {schemaVersion:1,revision:1,features:[],capabilities:[]};
   if(path.startsWith('/api/operations/changes'))return {ids:[],cursor:0,hasMore:false,reset:false};
   throw new Error('Unexpected fixture read '+path);
  }
  const body=init?.body?JSON.parse(String(init.body)):undefined;
  writes.push({path,method,body});
  if(path==='/api/configuration/ui'){
   assert.equal(body.revision,initial.config.revision);
   const next=body.value as {pinnedPages:string[]};
   initial.config={...initial.config,revision:initial.config.revision+1,domains:initial.config.domains.map(domain=>domain.id==='ui'?{...domain,saved:next,effective:next}:domain)};
   return structuredClone(initial.config);
  }
  if(path.startsWith('/api/plugin-instances/')&&(path.endsWith('/disable')||path.endsWith('/enable'))){
   const instance=initial.plugins.instances.find(value=>path.includes(encodeURIComponent(value.id)))!;
   assert.equal(body.expectedRevision,instance.revision);assert.equal(typeof body.operationId,'string');
   instance.revision++;instance.desired=path.endsWith('/enable');instance.observed=instance.desired?'ready':'disabled';instance.allowedActions=[instance.desired?'configure':'configure','check',instance.desired?'disable':'enable'];
   initial.plugins.revision++;
   return structuredClone(instance);
  }
  if(path.startsWith('/api/plugin-instances/')&&method==='PATCH'){
   const instance=initial.plugins.instances.find(value=>path.endsWith('/'+encodeURIComponent(value.id)))!;
   assert.equal(body.expectedRevision,instance.revision);assert.equal(typeof body.operationId,'string');
   instance.revision++;instance.name=body.name;instance.scope=body.scope;instance.configuration={...body.configuration};
   initial.plugins.revision++;
   return structuredClone(instance);
  }
  if(path.startsWith('/api/plugin-builds/')){
   const build=initial.builds.find(value=>path.endsWith(encodeURIComponent(value.id)))!;
   assert.equal(body.expectedRevision,build.revision);
   build.revision++;build.desired=body.selection;build.observed=body.selection?'active':'stopped';
   return structuredClone(build);
  }
  throw new Error('Unexpected fixture write '+path);
 }} as Api;
 return {api,initial,reads,writes,count:(path:string)=>reads.get(path)??0};
}

async function mount(t:import('node:test').TestContext,api:Api){
 const element=document.createElement('div');document.body.appendChild(element);const root=createRoot(element);
 t.after(async()=>{await act(async()=>root.unmount());element.remove();});
 await act(async()=>{root.render(React.createElement(SkillsPage,{api,pages}));await tick();});
 return {element,root};
}
function row(element:Element,id:string){const found=element.querySelector<HTMLElement>(`[data-skill-id="${id}"]`);assert.ok(found,'row '+id);return found;}
function control(element:Element,text:string){const found=[...element.querySelectorAll<HTMLButtonElement>('button')].find(button=>button.textContent?.includes(text));assert.ok(found,'control '+text);return found;}

test('SK1-01 disabling a connector hides only its own sources across the real Skills and Connections pages',async t=>{
 const fixture=generatedApi(),{element,root}=await mount(t,fixture.api);
 const notion=row(element,'package:'+notionPackage.id);
 assert.match(notion.textContent!,/连接器/);
 const toggle=notion.querySelector<HTMLButtonElement>('[role=switch]')!;assert.equal(toggle.getAttribute('aria-checked'),'true');
 await act(async()=>{toggle.click();await tick();await tick();});
 const write=fixture.writes.find(value=>value.path.includes(notionInstance.id));
 assert.ok(write);assert.equal(write.path,'/api/plugin-instances/'+encodeURIComponent(notionInstance.id)+'/disable');assert.equal(write.method,'POST');
 assert.equal(fixture.initial.plugins.instances.find(value=>value.id===notionInstance.id)!.desired,false);
 assert.equal(row(element,'package:'+notionPackage.id).querySelector('[role=switch]')!.getAttribute('aria-checked'),'false');
 assert.equal(fixture.writes.some(value=>value.path==='/api/configuration/ui'),false,'disabling a plugin never changes pins');
 assert.equal(row(element,'build:bundled:gmail').getAttribute('data-skill-state'),'enabled','the sibling build stays enabled');
 assert.equal(fixture.initial.plugins.sourceContributions?.length,1,'the package keeps its connector declaration; the instance carries the disabled state');
 assert.equal(fixture.initial.sources.items.filter(source=>source.kind===notionContribution.kinds[0]).length,1,'the source record itself remains for archived evidence');
 await act(async()=>{root.render(React.createElement(Sources,{api:fixture.api,onOpen:()=>{},onImport:()=>{}}));await tick();await tick();});
 const rows=()=>[...element.querySelectorAll<HTMLElement>('.source-final-row')];
 await waitFor(()=>rows().length===1,'Connections renders only the unrelated source');
 assert.equal(rows().filter(row=>/Notion/.test(row.textContent??'')).length,0,'a stopped connector no longer lists its connected source');
 assert.equal(rows().filter(row=>/Generated files/.test(row.textContent??'')).length,1,'other sources stay listed');
 const reads=fixture.count('/api/sources');
 await act(async()=>{[...element.querySelectorAll<HTMLButtonElement>('.source-heading-actions button')].find(button=>button.textContent?.includes('刷新'))!.click();await tick();await tick();});
 await waitFor(()=>fixture.count('/api/sources')>reads,'Refresh rereads the source directory');
 assert.equal(rows().filter(row=>/Notion/.test(row.textContent??'')).length,0,'Refresh does not resurrect the stopped connector');
 assert.equal(fixture.writes.some(value=>value.path==='/api/configuration/ui'),false,'the cross-page path never changes pins');
});

test('SK1-02 pinning appends one daily sidebar item and unpinning removes it without changing the plugin',async t=>{
 const fixture=generatedApi(),{element}=await mount(t,fixture.api);
 const page=element.querySelector<HTMLElement>(`[data-page-id="${readingPageId}"]`)!;
 assert.equal(page.getAttribute('data-pinned'),'false');
 assert.equal(page.querySelector('[role=switch]')!.getAttribute('aria-checked'),'false');
 assert.match(page.textContent!,/固定到侧栏/);
 await act(async()=>{page.querySelector<HTMLButtonElement>('[role=switch]')!.click();await tick();await tick();});
 const pin=fixture.writes.find(value=>value.path==='/api/configuration/ui')!;
 assert.deepEqual(pin.body,{revision:3,value:{pinnedPages:[readingPageId]}});
 assert.equal(element.querySelector(`[data-page-id="${readingPageId}"]`)!.getAttribute('data-pinned'),'true');
 assert.equal(element.querySelector(`[data-page-id="${readingPageId}"] [role=switch]`)!.getAttribute('aria-checked'),'true');
 const enabled=new Set([readerPackage.id]),pinned=pinnedNavPages([readingPageId],pages,enabled);
 const {daily}=navigationFor({enabledPackages:enabled,registered:new Set(),pinned});
 assert.equal((daily.at(-1) as {pageId:string}).pageId,readingPageId);
 const merged=withPinnedPages([{id:'chat',label:'Generated chat',group:'daily',order:10,icon:'message-circle',packageId:'mote.ask',page:'ask'}],pinned);
 assert.equal((merged.at(-1) as {page:string}).page,readingPageId);
 await act(async()=>{element.querySelector<HTMLElement>(`[data-page-id="${readingPageId}"]`)!.querySelector<HTMLButtonElement>('[role=switch]')!.click();await tick();await tick();});
 assert.deepEqual(fixture.writes.filter(value=>value.path==='/api/configuration/ui').at(-1)!.body,{revision:4,value:{pinnedPages:[]}});
 assert.equal(element.querySelector(`[data-page-id="${readingPageId}"]`)!.getAttribute('data-pinned'),'false');
 const after=navigationFor({enabledPackages:enabled,registered:new Set(),pinned:pinnedNavPages([],pages,enabled)});
 assert.equal(after.daily.some(item=>'pageId' in item),false);
 assert.equal(fixture.writes.some(value=>value.path.includes('/api/plugin-instances/')),false,'pinning never enables or disables a plugin');
});

test('SK1-04 a failed plugin row keeps the failure and retries the load',async t=>{
 const fixture=generatedApi(),{element}=await mount(t,fixture.api);
 const broken=row(element,'package:'+brokenPackage.id);
 assert.match(broken.textContent!,/加载失败/);
 const before=fixture.count('/api/plugins');
 fixture.initial.plugins.packages=fixture.initial.plugins.packages.filter(value=>value.id!==brokenPackage.id);
 await act(async()=>{control(broken,'重试').click();await tick();await tick();});
 assert.ok(fixture.count('/api/plugins')>before,'retry reads the plugin inventory again');
 assert.equal(element.querySelector(`[data-skill-id="package:${brokenPackage.id}"]`),null);
 assert.equal(element.querySelector('[data-routine-id]'),null,'routines live in Goals, not Plugins');
});

test('SK1-07 a pinned page from an uninstalled package renders nothing and reports no error',async t=>{
 const fixture=generatedApi(state(['generated-uninstalled-page'])),{element}=await mount(t,fixture.api);
 assert.equal(element.querySelector('[data-page-id="generated-uninstalled-page"]'),null);
 assert.equal(element.querySelector('[role=alert]'),null);
 assert.deepEqual(pinnedNavPages(['generated-uninstalled-page'],pages,new Set([readerPackage.id])),[]);
 const enabled=new Set([readerPackage.id]),{daily}=navigationFor({enabledPackages:enabled,registered:new Set(),pinned:pinnedNavPages(['generated-uninstalled-page'],pages,enabled)});
 assert.equal(daily.some(item=>'pageId' in item),false);
});

test('SK1-08 a configuration without the ui domain starts empty and the page remains usable',async t=>{
 const fixture=generatedApi();
 fixture.initial.config={...fixture.initial.config,domains:[],revision:1};
 const {element}=await mount(t,fixture.api);
 assert.equal(element.querySelector('[role=alert]'),null);
 assert.equal(element.querySelector(`[data-page-id="${readingPageId}"]`)!.getAttribute('data-pinned'),'false');
 assert.match(element.textContent!,/Generated reading list/);
});

test('the add control opens the official catalog deep link',async t=>{
 const fixture=generatedApi(),{element}=await mount(t,fixture.api);
 await act(async()=>{element.querySelector<HTMLButtonElement>('.page-heading button')!.click();await tick();});
 assert.equal(dom.window.location.hash,'#/system/plugins?tab=discover');
});

test('the search field filters installed skills deterministically without semantic dispatch',async t=>{
 const fixture=generatedApi(),{element}=await mount(t,fixture.api);
 const input=element.querySelector<HTMLInputElement>('.skills-search input')!;
 await act(async()=>{Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype,'value')!.set!.call(input,'notion');input.dispatchEvent(new dom.window.Event('input',{bubbles:true}));await tick();});
 assert.equal(element.querySelectorAll('.skills-list .skills-row').length,1,'only the literal name match survives the filter');
 assert.match(element.textContent!,/Notion/);
 assert.doesNotMatch(element.textContent!,/Generated reading list/);
});

test('skills page polls at 15s when settled and accelerates to 3s while a build is starting',async t=>{
 const flush=()=>new Promise<void>(resolve=>setImmediate(resolve));
 const prevHidden=Object.getOwnPropertyDescriptor(document,'hidden');
 Object.defineProperty(document,'hidden',{value:false,configurable:true});
 t.mock.timers.enable({apis:['setTimeout','setInterval']});
 const fixture=generatedApi();
 const element=document.createElement('div');document.body.appendChild(element);const root=createRoot(element);
 t.after(async()=>{t.mock.timers.reset();await act(async()=>root.unmount());element.remove();if(prevHidden)Object.defineProperty(document,'hidden',prevHidden);else Reflect.deleteProperty(document,'hidden');});
 await act(async()=>{root.render(React.createElement(SkillsPage,{api:fixture.api,pages}));await flush();await flush();});
 const initialPlugins=fixture.count('/api/plugins');
 assert.ok(initialPlugins>=1);

 // All builds/instances are settled (active/ready), so 6s does not poll.
 await act(async()=>{t.mock.timers.tick(6000);await flush();});
 assert.equal(fixture.count('/api/plugins'),initialPlugins,'settled skills page must not poll at 3s');

 // At 15s it refreshes, observes a starting build, and accelerates to 3s.
 fixture.initial.builds[0]!.observed='starting';
 await act(async()=>{t.mock.timers.tick(9000);await flush();await flush();});
 const afterSettledPoll=fixture.count('/api/plugins');
 assert.equal(afterSettledPoll,initialPlugins+1,'settled skills page polls at 15s');

 fixture.initial.builds[0]!.observed='active';
 await act(async()=>{t.mock.timers.tick(3000);await flush();await flush();});
 assert.equal(fixture.count('/api/plugins'),afterSettledPoll+1,'starting build accelerates polling to 3s');
});

test('superseded disabled digests of the same logical package collapse to the active plugin row with runtime label',async t=>{
 const olderPkg:PluginPackageView={id:'mote.official.qoder-cli@1111111111111111',name:'本机 Qoder CLI',version:'0.1.0',source:{repository:'mote/official-qoder-cli',tag:'v0.1.0',commit:'1111111111111111111111111111111111111111',digest:'1'.repeat(64)},runtime:'service',state:'installed',desired:false,observed:'installed',issues:[],instanceIds:['old-qoder-inst'],allowedActions:['configure','uninstall']};
 const olderInst:PluginInstanceView={id:'old-qoder-inst',packageId:olderPkg.id,name:'本机 Qoder CLI',revision:8,scope:'default',configurationSchema:[],configuration:{},secretStatus:{},capabilities:[{id:'agent.runtime',state:'verified'}],desired:false,observed:'stopped',issues:[],allowedActions:['configure','check','enable']};
 const activePkg:PluginPackageView={id:'mote.official.qoder-cli@2222222222222222',name:'本机 Qoder CLI',version:'0.1.0',source:{repository:'mote/official-qoder-cli',tag:'v0.1.0',commit:'2222222222222222222222222222222222222222',digest:'2'.repeat(64)},runtime:'service',state:'installed',desired:true,observed:'installed',issues:[],instanceIds:['new-qoder-inst'],allowedActions:['configure']};
 const activeInst:PluginInstanceView={id:'new-qoder-inst',packageId:activePkg.id,name:'本机 Qoder CLI',revision:5,scope:'default',configurationSchema:[],configuration:{},secretStatus:{},capabilities:[{id:'agent.runtime',state:'verified'}],desired:true,observed:'ready',issues:[],allowedActions:['configure','check','disable']};
 const fixture=generatedApi();
 fixture.initial.plugins.packages=[olderPkg,activePkg];
 fixture.initial.plugins.instances=[olderInst,activeInst];
 const {element}=await mount(t,fixture.api);
 assert.equal(element.querySelector('h1')!.textContent,'插件与扩展');
 assert.equal(element.querySelector('.skills-panel-head h2')!.textContent,'插件与能力');
 const qoderRows=[...element.querySelectorAll<HTMLElement>('.skills-row')].filter(item=>item.textContent?.includes('本机 Qoder CLI'));
 assert.equal(qoderRows.length,1,'disabled older digest is collapsed when an active digest of the same package exists');
 assert.equal(qoderRows[0]!.getAttribute('data-skill-id'),'package:'+activePkg.id);
 assert.equal(qoderRows[0]!.getAttribute('data-skill-state'),'enabled');
 assert.match(qoderRows[0]!.textContent!,/推理插件/);
});

test('two simultaneously enabled digests expand disambiguator prefix when 7-char prefixes collide',async t=>{
 const firstPkg:PluginPackageView={id:'mote.official.qoder-cli@1111111a',name:'本机 Qoder CLI',version:'0.1.0',source:{repository:'mote/official-qoder-cli',tag:'v0.1.0',commit:'aaaaaaa1'.padEnd(40,'0'),digest:'1111111a'.padEnd(64,'0')},runtime:'service',state:'installed',desired:true,observed:'installed',issues:[],instanceIds:['first-qoder-inst'],allowedActions:['configure']};
 const firstInst:PluginInstanceView={id:'first-qoder-inst',packageId:firstPkg.id,name:'本机 Qoder CLI',revision:2,scope:'default',configurationSchema:[],configuration:{},secretStatus:{},capabilities:[{id:'agent.runtime',state:'verified'}],desired:true,observed:'ready',issues:[],allowedActions:['configure','check','disable']};
 const secondPkg:PluginPackageView={id:'mote.official.qoder-cli@1111111b',name:'本机 Qoder CLI',version:'0.1.0',source:{repository:'mote/official-qoder-cli',tag:'v0.1.0',commit:'aaaaaaa2'.padEnd(40,'0'),digest:'1111111b'.padEnd(64,'0')},runtime:'service',state:'installed',desired:true,observed:'installed',issues:[],instanceIds:['second-qoder-inst'],allowedActions:['configure']};
 const secondInst:PluginInstanceView={id:'second-qoder-inst',packageId:secondPkg.id,name:'本机 Qoder CLI',revision:3,scope:'default',configurationSchema:[],configuration:{},secretStatus:{},capabilities:[{id:'agent.runtime',state:'verified'}],desired:true,observed:'ready',issues:[],allowedActions:['configure','check','disable']};
 const fixture=generatedApi();
 fixture.initial.plugins.packages=[firstPkg,secondPkg];
 fixture.initial.plugins.instances=[firstInst,secondInst];
 const {element}=await mount(t,fixture.api);
 const qoderRows=[...element.querySelectorAll<HTMLElement>('.skills-row')].filter(item=>item.textContent?.includes('本机 Qoder CLI'));
 assert.equal(qoderRows.length,2,'both active digests remain visible until one is disabled');
 assert.match(qoderRows[0]!.textContent!,/aaaaaaa1/);
 assert.match(qoderRows[1]!.textContent!,/aaaaaaa2/);
});

test('failed replacement keeps installed rollback build visible and draining predecessor stays visible alongside active replacement',async t=>{
 const installedOld:PluginPackageView={id:'mote.official.qoder-cli@11111111',name:'本机 Qoder CLI',version:'0.1.0',source:{repository:'mote/official-qoder-cli',tag:'v0.1.0',commit:'1'.repeat(40),digest:'1'.repeat(64)},runtime:'service',state:'installed',desired:false,observed:'installed',issues:[],instanceIds:['old-inst'],allowedActions:['configure','uninstall']};
 const installedOldInst:PluginInstanceView={id:'old-inst',packageId:installedOld.id,name:'本机 Qoder CLI',revision:2,scope:'default',configurationSchema:[],configuration:{},secretStatus:{},capabilities:[{id:'agent.runtime',state:'verified'}],desired:false,observed:'disabled',issues:[],allowedActions:['configure','check','enable']};
 const failedNew:PluginPackageView={id:'mote.official.qoder-cli@22222222',name:'本机 Qoder CLI',version:'0.1.0',source:{repository:'mote/official-qoder-cli',tag:'v0.1.0',commit:'2'.repeat(40),digest:'2'.repeat(64)},runtime:'service',state:'failed',desired:false,observed:'failed',issues:['plugin_install_failed'],instanceIds:[],allowedActions:['uninstall']};
 const f1=generatedApi();
 f1.initial.plugins.packages=[installedOld,failedNew];
 f1.initial.plugins.instances=[installedOldInst];
 const mounted1=await mount(t,f1.api);
 const rollbackRows=[...mounted1.element.querySelectorAll<HTMLElement>('.skills-row')].filter(item=>item.textContent?.includes('本机 Qoder CLI'));
 assert.equal(rollbackRows.length,2,'a failed replacement never hides the installed rollback predecessor');
 assert.equal(rollbackRows[0]!.getAttribute('data-skill-id'),'package:'+installedOld.id);
 assert.equal(rollbackRows[1]!.getAttribute('data-skill-id'),'package:'+failedNew.id);

 const drainingOldInst:PluginInstanceView={...installedOldInst,observed:'draining',issues:['Active sync retains this instance'],allowedActions:[]};
 const activeNew:PluginPackageView={...failedNew,state:'installed',desired:true,observed:'installed',issues:[],instanceIds:['new-inst'],allowedActions:['configure']};
 const activeNewInst:PluginInstanceView={id:'new-inst',packageId:activeNew.id,name:'本机 Qoder CLI',revision:3,scope:'default',configurationSchema:[],configuration:{},secretStatus:{},capabilities:[{id:'agent.runtime',state:'verified'}],desired:true,observed:'ready',issues:[],allowedActions:['configure','check','disable']};
 const f2=generatedApi();
 f2.initial.plugins.packages=[installedOld,activeNew];
 f2.initial.plugins.instances=[drainingOldInst,activeNewInst];
 const mounted2=await mount(t,f2.api);
 const drainingRows=[...mounted2.element.querySelectorAll<HTMLElement>('.skills-row')].filter(item=>item.textContent?.includes('本机 Qoder CLI'));
 assert.equal(drainingRows.length,2,'a draining predecessor stays visible alongside the active replacement');
});

test('SkillsPage exposes direct plugin settings entry to adjust enabled CLI maxConcurrency',async t=>{
 const qoderPkg:PluginPackageView={
  id:'mote.official.qoder-cli@deadbeef',name:'本机 Qoder CLI',version:'0.1.0',
  source:{repository:'mote/official-qoder-cli',tag:'v0.1.0',commit:'d'.repeat(40),digest:'e'.repeat(64)},
  runtime:'service',state:'installed',desired:true,observed:'installed',issues:[],instanceIds:['qoder-inst-1'],allowedActions:['configure'],
  configurationSchema:[
   {id:'executable',label:'qodercli 路径',type:'text',required:false},
   {id:'maxConcurrency',label:'最大并发数',type:'number',required:false,min:1,max:16,step:1,description:'同时运行的 qodercli 任务上限（1–16，默认 2）'},
  ],
 };
 const qoderInst:PluginInstanceView={
  id:'qoder-inst-1',packageId:qoderPkg.id,name:'本机 Qoder CLI',revision:5,scope:'default',
  configurationSchema:qoderPkg.configurationSchema!,configuration:{executable:'/usr/local/bin/qodercli',maxConcurrency:8},secretStatus:{},
  capabilities:[{id:'agent.runtime',state:'verified'}],desired:true,observed:'ready',issues:[],allowedActions:['configure','disable'],
 };
 const fixture=generatedApi();
 fixture.initial.plugins.packages=[qoderPkg];
 fixture.initial.plugins.instances=[qoderInst];
 const {element}=await mount(t,fixture.api);
 const qoderRow=row(element,'package:'+qoderPkg.id);
 assert.match(qoderRow.textContent!,/最大并发 8/);
 const settingsBtn=control(qoderRow,'设置');
 await act(async()=>{settingsBtn.click();await tick();});

 const dialog=element.querySelector<HTMLElement>('[role="dialog"]')!;
 assert.ok(dialog,'clicking settings opens configuration modal');
 assert.match(dialog.textContent!,/仅修改名称或最大并发数将立即生效/);
 const numberInput=dialog.querySelector<HTMLInputElement>('input[type="number"]')!;
 assert.equal(numberInput.value,'8');
 assert.equal(numberInput.min,'1');
 assert.equal(numberInput.max,'16');

 const setter=Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype,'value')!.set!;
 const saveBtn=control(dialog,'保存配置');
 // Out-of-range value disables save button.
 await act(async()=>{
  setter.call(numberInput,'20');
  numberInput.dispatchEvent(new dom.window.Event('input',{bubbles:true}));
  numberInput.dispatchEvent(new dom.window.Event('change',{bubbles:true}));
  await tick();
 });
 assert.equal(saveBtn.disabled,true,'concurrency above 16 must disable save');

 // Valid value 16 saves via PATCH and updates row display.
 await act(async()=>{
  setter.call(numberInput,'16');
  numberInput.dispatchEvent(new dom.window.Event('input',{bubbles:true}));
  numberInput.dispatchEvent(new dom.window.Event('change',{bubbles:true}));
  await tick();
 });
 assert.equal(saveBtn.disabled,false);
 await act(async()=>{saveBtn.click();await tick();await tick();});

 const patch=fixture.writes.find(w=>w.method==='PATCH'&&w.path==='/api/plugin-instances/qoder-inst-1');
 assert.ok(patch,'sends PATCH /api/plugin-instances/:id');
 assert.equal(patch.body.expectedRevision,5);
 assert.equal(patch.body.configuration.maxConcurrency,16);
 assert.equal(element.querySelector('[role="dialog"]'),null,'dialog closes after save');
 assert.match(row(element,'package:'+qoderPkg.id).textContent!,/最大并发 16/);
});

test('contextual pages stay openable but cannot be pinned even with stale pins or server-only restrictions',async t=>{
 const agent=(await import('../src/plugins/agent-access/plugin.js')).agentAccess.pages![0];
 const policy={pageId:readingPageId,packageId:readerPackage.id,enabled:true,pinnable:false};
 const initial=state([agent.id,readingPageId]);
 initial.builds.push({...gmailBuild,id:'bundled:agent-view',name:agent.label,packageId:agent.featureId,
  desired:{packageId:agent.featureId,version:'1.0.0',configurationRevision:0},version:'1.0.0'});
 const fixture=generatedApi(initial);
 let pageReads=0;
 const api={request:async(path:string,init?:RequestInit)=>{
  if(path==='/api/ui/plugin-pages'){pageReads++;return {pages:[policy]};}
  if(path.startsWith('/api/agent-view/'))return {generated:true};
  return fixture.api.request(path,init);
 }} as Api;
 const all=[agent,...pages],ids=[agent.id,readingPageId],enabled=new Set([agent.featureId,readerPackage.id]);
 assert.deepEqual(pinnedNavPages(ids,all,enabled,[policy]),[]);
 const element=document.createElement('div');document.body.appendChild(element);const root=createRoot(element);
 t.after(async()=>{await act(async()=>root.unmount());element.remove();});
 await act(async()=>{root.render(React.createElement(SkillsPage,{api,pages:all}));await tick();});
 for(const id of ids){
  const pin=element.querySelector('[data-page-id="'+id+'"]')!;
  assert.ok(pin.querySelector('a'));
  assert.equal(pin.getAttribute('data-pinned'),'false');
  assert.equal(pin.querySelector('[role=switch]'),null);
  assert.doesNotMatch(pin.textContent!,/固定/);
 }
 const features=resources(api).get('/api/features'),agentRuns=resources(api).get('/api/agent-view/runs');
 features.refresh();agentRuns.refresh();await tick();
 assert.ok(features.getSnapshot().data&&agentRuns.getSnapshot().data);
 const build=row(element,'build:bundled:agent-view');
 await act(async()=>{build.querySelector<HTMLButtonElement>('[role=switch]')!.click();await tick();});
 assert.equal(build.getAttribute('data-skill-state'),'disabled');
 assert.equal(build.querySelector('a'),null);
 assert.equal(features.getSnapshot().data,undefined);
 assert.equal(agentRuns.getSnapshot().data,undefined);
 assert.ok(pageReads>=2);
 assert.deepEqual(fixture.writes.map(w=>w.path),['/api/plugin-builds/bundled%3Aagent-view']);
});
