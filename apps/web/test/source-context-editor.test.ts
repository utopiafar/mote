import test from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {JSDOM} from 'jsdom';
import {configureLocale} from '@mote/shared/i18n';
import {ApiError,type Api} from '../src/api.js';
import {SourceContextEditor,SourceContextFields,useSourceContextDraft,type SourceContextDraft} from '../src/plugins/sources/SourceContextEditor.js';
import {Sources} from '../src/plugins/sources/Sources.js';
configureLocale(()=> 'zh-CN');
async function fixture(t:any){
 const dom=new JSDOM('<div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true}),backups=new Map<string,PropertyDescriptor|undefined>();
 for(const [key,value] of Object.entries({window:dom.window,document:dom.window.document,HTMLElement:dom.window.HTMLElement,localStorage:dom.window.localStorage,IS_REACT_ACT_ENVIRONMENT:true})){backups.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});}
 const {createRoot}=await import('react-dom/client'),root=createRoot(dom.window.document.getElementById('root')!);
 t.after(async()=>{await act(async()=>root.unmount());for(const [key,value] of backups){if(value)Object.defineProperty(globalThis,key,value);else Reflect.deleteProperty(globalThis,key);}dom.window.close();});
 return {root,d:dom.window.document,w:dom.window};
}
const button=(d:Document,label:string)=>{const found=Array.from(d.querySelectorAll<HTMLButtonElement>('button')).find(item=>item.textContent===label);assert.ok(found,label);return found;};
const edit=async(d:Document,w:JSDOM['window'],value:string)=>act(async()=>{const input=d.querySelector('textarea')!;Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype,'value')!.set!.call(input,value);input.dispatchEvent(new w.Event('input',{bubbles:true}));});
function Harness({api,sourceId,expose}:{api:Api;sourceId?:string;expose:(draft:SourceContextDraft)=>void}){const draft=useSourceContextDraft(api,sourceId);expose(draft);return React.createElement(SourceContextFields,{draft});}
const annotation=(sourceId:string,revision=0,note='',ownerRelation:string|null=null)=>({targetType:'source' as const,targetId:sourceId,ownerRelation,note,revision});

test('source management saves optional exact prose with default forward-only scope, supports clearing and reprocessExisting',async t=>{
 const {root,d,w}=await fixture(t),sourceId='generated-source',calls:{path:string;init?:RequestInit}[]=[];
 let value=annotation(sourceId),getCount=0;
 const api={request:async(path:string,init?:RequestInit)=>{
  calls.push({path,init});
  if(path==='/api/sources')return {items:[{id:sourceId,name:'Generated source',kind:'custom',deviceId:sourceId,platform:'import',enabled:true,retention:'archive'}]};
  if(path==='/api/connectors/status')return {};
  if(path==='/api/annotations/source/'+sourceId){
   if(init?.method==='PUT'){
    const body=JSON.parse(String(init.body));
    value=annotation(sourceId,value.revision+1,body.note);
    return {annotation:body.note?structuredClone(value):null,reprocessedJobIds:body.reprocessExisting?['job-1']:[]};
   }
   getCount++;
   return structuredClone(value);
  }
  throw Error('Unexpected generated request: '+path);
 }} as unknown as Api;
 await act(async()=>root.render(React.createElement(Sources,{api,onOpen:()=>{},onImport:()=>{}})));
 assert.equal(d.querySelector('textarea'),null,'management opens an exact selected source before editing its context');
 await act(async()=>d.querySelector<HTMLButtonElement>('.source-select')!.click());
 assert.equal(d.querySelector('textarea')?.maxLength,12000);assert.ok(button(d,'保存说明').classList.contains('primary'));assert.equal(button(d,'保存说明').disabled,true);
 const radios=Array.from(d.querySelectorAll<HTMLInputElement>('input[type=radio]'));
 assert.equal(radios.length,2);assert.equal(radios[0]!.checked,true,'defaults to forward-only');
 const description='  Generated diary\n作者：Generated owner；引用和导航不属于我。\n  ';
 await edit(d,w,description);assert.equal(button(d,'保存说明').disabled,false);
 await act(async()=>button(d,'刷新').click());assert.equal(d.querySelector('textarea')?.value,description);assert.equal(getCount,1,'source-list refresh neither discards nor reloads prose draft');
 await act(async()=>button(d,'保存说明').click());
 assert.equal(value.note,description);assert.match(d.body.textContent!,/资料说明已获中央确认，版本 1/);
 assert.deepEqual(calls.filter(call=>call.init?.method).map(call=>({path:call.path,method:call.init!.method,body:JSON.parse(String(call.init!.body))})),[{path:'/api/annotations/source/generated-source',method:'PUT',body:{note:description,reprocessExisting:false}}]);
 // Opt into reprocessing existing items.
 await act(async()=>{radios[1]!.click();});
 await edit(d,w,'Updated note');
 await act(async()=>button(d,'保存说明').click());
 const secondWrite=JSON.parse(String(calls.filter(c=>c.init?.method==='PUT')[1]!.init!.body));
 assert.deepEqual(secondWrite,{note:'Updated note',reprocessExisting:true});
 assert.match(d.body.textContent!,/已入队 1 项已有资料重算/);
 assert.equal(radios[0]!.checked,true,'resets scope back to forward-only after save');
 // Clear note.
 await edit(d,w,'');await act(async()=>button(d,'保存说明').click());
 assert.equal(d.querySelector('textarea')?.value,'');assert.equal(button(d,'保存说明').disabled,true);
});

test('source reading has no source-wide configuration editor and retains an exact management destination',async t=>{
 const {root,d}=await fixture(t),reads:string[]=[];
 const api={request:async(path:string)=>{reads.push(path);if(path==='/api/sources')return {items:[{id:'generated-read',name:'Generated read source',kind:'custom',enabled:true}]};if(path.startsWith('/api/source-items?'))return {items:[],nextCursor:null};if(path==='/api/connectors/status')return {};throw Error('Unexpected reader request: '+path);}} as unknown as Api;
 await act(async()=>root.render(React.createElement(Sources,{api,onOpen:()=>{},onImport:()=>{},mode:'library'})));
 await act(async()=>d.querySelector<HTMLButtonElement>('.source-select')!.click());
 assert.equal(d.querySelector('textarea'),null);assert.ok(!Array.from(d.querySelectorAll('button')).some(item=>item.textContent==='保存说明'));assert.equal(d.querySelector<HTMLAnchorElement>('.source-grid aside a')?.getAttribute('href'),'#/connections?sourceId=generated-read');
 assert.ok(!reads.some(path=>path.includes('/annotations/source/')),'reading does not fetch source annotation');
});

test('refresh preserves edited prose and explicit reload discards local draft',async t=>{
 const {root,d,w}=await fixture(t),sourceId='generated-refresh';let value=annotation(sourceId,1,'Generated original'),draft!:SourceContextDraft;
 const api={request:async(_path:string,init?:RequestInit)=>{
  if(init?.method==='PUT'){const body=JSON.parse(String(init.body));value=annotation(sourceId,value.revision+1,body.note);return {annotation:structuredClone(value),reprocessedJobIds:[]};}
  return structuredClone(value);
 }} as unknown as Api;
 await act(async()=>root.render(React.createElement(Harness,{api,sourceId,expose:next=>{draft=next;}})));
 await edit(d,w,'Generated local draft');value=annotation(sourceId,2,'Generated other page');
 await act(async()=>{await draft.refresh();});assert.equal(d.querySelector('textarea')?.value,'Generated local draft');assert.equal(draft.version,1);
 await act(async()=>button(d,'放弃修改并重新加载').click());assert.equal(d.querySelector('textarea')?.value,'Generated other page');assert.equal(draft.version,2);assert.equal(draft.dirty,false);
});

test('failed initial read remains unavailable and explicit reload recovers without writing',async t=>{
 const {root,d}=await fixture(t),sourceId='generated-read-failure',calls:string[]=[];let fail=true;
 const api={request:async(_path:string,init?:RequestInit)=>{calls.push(init?.method??'GET');if(fail)throw new ApiError('Generated unavailable',503);return annotation(sourceId,4,'Generated recovered');}} as unknown as Api;
 await act(async()=>root.render(React.createElement(SourceContextEditor,{api,sourceId})));
 assert.equal(d.querySelector('textarea')?.disabled,true);assert.equal(button(d,'保存说明').disabled,true);assert.match(d.querySelector('[role=alert]')!.textContent!,/Generated unavailable/);
 fail=false;await act(async()=>button(d,'重新加载').click());assert.equal(d.querySelector('textarea')?.value,'Generated recovered');assert.equal(d.querySelector('textarea')?.disabled,false);assert.deepEqual(calls,['GET','GET']);
});

test('lost save response keeps exact draft for a safe retry',async t=>{
 const {root,d,w}=await fixture(t),sourceId='generated-lost-ack',writes:any[]=[];let value=annotation(sourceId),fail=true;
 const api={request:async(_path:string,init?:RequestInit)=>{
  if(init?.method==='PUT'){const body=JSON.parse(String(init.body));writes.push(body);if(fail){fail=false;throw Error('Generated response lost');}value=annotation(sourceId,1,body.note);return {annotation:structuredClone(value),reprocessedJobIds:[]};}
  return structuredClone(value);
 }} as unknown as Api;
 await act(async()=>root.render(React.createElement(SourceContextEditor,{api,sourceId})));await edit(d,w,'  Generated exact retry\n');await act(async()=>button(d,'保存说明').click());
 assert.match(d.querySelector('[role=alert]')!.textContent!,/Generated response lost/);assert.equal(d.querySelector('textarea')?.value,'  Generated exact retry\n');assert.equal(button(d,'保存说明').disabled,false);
 await act(async()=>button(d,'保存说明').click());assert.deepEqual(writes,[{note:'  Generated exact retry\n',reprocessExisting:false},{note:'  Generated exact retry\n',reprocessExisting:false}]);assert.match(d.body.textContent!,/资料说明已获中央确认，版本 1/);
});

for(const swap of ['source','node'] as const)test('late source-context read cannot populate another '+swap,async t=>{
 const {root,d}=await fixture(t);let release!:(value:unknown)=>void,signal!:AbortSignal;
 const api={request:async(path:string,init?:RequestInit)=>{if(path.includes('generated-new'))return annotation('generated-new',3,'Generated current source');signal=init!.signal as AbortSignal;return new Promise(resolve=>{release=resolve;});}} as unknown as Api;
 const nextApi={request:async()=>annotation(swap==='source'?'generated-new':'generated-old',3,'Generated current source')} as unknown as Api;
 await act(async()=>root.render(React.createElement(SourceContextEditor,{api,sourceId:'generated-old'})));
 await act(async()=>root.render(React.createElement(SourceContextEditor,{api:swap==='source'?api:nextApi,sourceId:swap==='source'?'generated-new':'generated-old'})));
 assert.equal(signal.aborted,true);await act(async()=>release(annotation('generated-old',8,'Generated stale private prose')));
 assert.equal(d.querySelector('textarea')?.value,'Generated current source');assert.doesNotMatch(d.body.textContent!,/Generated stale private prose/);
});

test('node changes abort in-flight save, reject its continuation, and ignore an old ACK',async t=>{
 const {root,d,w}=await fixture(t),sourceId='generated-binding';let draft!:SourceContextDraft,release!:(value:unknown)=>void,signal!:AbortSignal;
 const api={request:async(_path:string,init?:RequestInit)=>{if(init?.method==='PUT'){signal=init.signal as AbortSignal;return new Promise(resolve=>{release=resolve;});}return annotation(sourceId,1,'Generated old node');}} as unknown as Api;
 const nextApi={request:async()=>annotation(sourceId,6,'Generated new node')} as unknown as Api;
 await act(async()=>root.render(React.createElement(Harness,{api,sourceId,expose:next=>{draft=next;}})));await edit(d,w,'Generated pending old edit');
 let rejected!:Promise<void>;
 await act(async()=>{rejected=assert.rejects(draft.save(),{name:'AbortError'});});
 await act(async()=>root.render(React.createElement(Harness,{api:nextApi,sourceId,expose:next=>{draft=next;}})));assert.equal(signal.aborted,true);
 await act(async()=>{release({annotation:annotation(sourceId,2,'Generated pending old edit'),reprocessedJobIds:[]});await rejected;});
 assert.equal(draft.description,'Generated new node');assert.equal(draft.version,6);assert.equal(draft.saved,false);assert.equal(draft.busy,false);assert.equal(draft.error,'');
});

test('caller cancellation releases saving state and preserves the draft for retry',async t=>{
 const {root,d,w}=await fixture(t),sourceId='generated-cancel';let draft!:SourceContextDraft,release!:(value:unknown)=>void,requestSignal!:AbortSignal,writes=0;
 const api={request:async(_path:string,init?:RequestInit)=>{if(init?.method==='PUT'){writes++;requestSignal=init.signal as AbortSignal;return new Promise(resolve=>{release=resolve;});}return annotation(sourceId);}} as unknown as Api;
 await act(async()=>root.render(React.createElement(Harness,{api,sourceId,expose:next=>{draft=next;}})));await edit(d,w,'Generated retained draft');
 const scope=new AbortController();let rejected!:Promise<void>;
 await act(async()=>{rejected=assert.rejects(draft.save(scope.signal),{name:'AbortError'});});assert.equal(draft.busy,true);
 await act(async()=>{scope.abort();release({annotation:annotation(sourceId,1,'Generated retained draft'),reprocessedJobIds:[]});await rejected;});
 assert.equal(requestSignal.aborted,true);assert.equal(draft.busy,false);assert.equal(draft.saved,false);assert.equal(draft.dirty,true);assert.equal(draft.version,0);assert.equal(d.querySelector('textarea')?.value,'Generated retained draft');
 const early=new AbortController();await act(async()=>{const pending=draft.save(early.signal);early.abort();await assert.rejects(pending,{name:'AbortError'});});
 assert.equal(writes,1,'a request cancelled before dispatch never calls the old owner transport');assert.equal(draft.busy,false);assert.equal(draft.dirty,true);
});

test('programmatic over-limit edits are rejected without truncating exact prose or writing',async t=>{
 const {root}=await fixture(t),sourceId='generated-length';let draft!:SourceContextDraft,writes=0;
 const api={request:async(_path:string,init?:RequestInit)=>{if(init?.method==='PUT')writes++;return annotation(sourceId);}} as unknown as Api;
 await act(async()=>root.render(React.createElement(Harness,{api,sourceId,expose:next=>{draft=next;}})));
 await act(async()=>draft.setDescription('x'.repeat(12001)));await act(async()=>{await assert.rejects(draft.save(),/资料说明最多 12000 字符/);});assert.equal(writes,0);assert.equal(draft.description.length,12001);assert.equal(draft.dirty,true);
});
