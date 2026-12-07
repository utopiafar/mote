import test from 'node:test';import assert from 'node:assert/strict';import React,{act,useState} from 'react';import {createRoot} from 'react-dom/client';import {JSDOM} from 'jsdom';import {SourceMaterialView,SourceMaterialToolsContext} from '../src/features/source-material';import {configureLocale} from '@mote/shared/i18n';import type {Api} from '../src/api';
configureLocale(()=> 'zh-CN');
test('pinned source reading stays literal while its original-structure control remains reachable only through the reader expansion',async t=>{
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/#/library'}),previous=new Map<string,PropertyDescriptor|undefined>();for(const[key,value]of Object.entries({window:dom.window,document:dom.window.document,HTMLElement:dom.window.HTMLElement,IS_REACT_ACT_ENVIRONMENT:true})){previous.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});}const root=createRoot(dom.window.document.querySelector('#root')!);t.after(async()=>{await act(async()=>root.unmount());dom.window.close();for(const[key,value]of previous)if(value)Object.defineProperty(globalThis,key,value);else Reflect.deleteProperty(globalThis,key);});
 const revision='b'.repeat(64),ref='material:mat_'+'a'.repeat(64)+'@'+revision,body='{"speaker":"literal user JSON"}\n<script>Literal original</script>',raw='Exact canonical structure, retained as bytes',reads:string[]=[],api={request:async(path:string)=>{reads.push(path);assert.ok(path.includes('/source-view?'));assert.equal(new URLSearchParams(path.split('?')[1]).get('revision'),revision);return {material:{coverage:{state:'partial'}},items:[{blockId:'body',type:'text',text:body,offset:0,total:body.length,continued:false}],next:null};}} as Api;
 function Reader(){const[target,setTarget]=useState<HTMLDivElement|null>(null),[open,setOpen]=useState(false);return React.createElement(SourceMaterialToolsContext.Provider,{value:{target}},React.createElement(SourceMaterialView,{api,value:{ref,revision,kind:'mote.file',schemaVersion:2,representation:'owner-material',title:'Generated partial',text:''},onOpen:()=>{throw Error('No navigation selected');},fallback:React.createElement('pre',{'data-generated-canonical':true},raw)}),React.createElement('section',{className:'reader-source-details'},React.createElement('button',{onClick:()=>setOpen(v=>!v)},'来源与处理'),open&&React.createElement('div',{ref:setTarget,className:'source-material-tools-target'})));}
 await act(async()=>root.render(React.createElement(Reader)));const d=dom.window.document,button=(label:string)=>[...d.querySelectorAll('button')].find(e=>e.textContent===label)!;assert.equal(d.querySelector('.source-item .file-text')!.textContent,body);assert.equal(d.querySelector('script'),null);assert.equal(button('查看原始结构'),undefined);assert.equal(d.querySelector('[data-generated-canonical]'),null);await act(async()=>button('来源与处理').click());assert.ok(button('查看原始结构').closest('.reader-source-details'));await act(async()=>button('查看原始结构').click());assert.equal(d.querySelector('[data-generated-canonical]')!.textContent,raw);assert.ok(button('返回阅读视图').closest('.reader-source-details'));await act(async()=>button('返回阅读视图').click());assert.equal(d.querySelector('.source-item .file-text')!.textContent,body);await act(async()=>button('来源与处理').click());assert.equal(button('查看原始结构'),undefined);assert.ok(reads.length>=1);assert.equal(reads.some(path=>!path.includes('/source-view?')),false);
});

test('source speech view formats 3-state speakers and clock ranges without mislabeling provider names as anonymous',async t=>{
 const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/#/library'}),previous=new Map<string,PropertyDescriptor|undefined>();for(const[key,value]of Object.entries({window:dom.window,document:dom.window.document,HTMLElement:dom.window.HTMLElement,IS_REACT_ACT_ENVIRONMENT:true})){previous.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});}const root=createRoot(dom.window.document.querySelector('#root')!);t.after(async()=>{await act(async()=>root.unmount());dom.window.close();for(const[key,value]of previous)if(value)Object.defineProperty(globalThis,key,value);else Reflect.deleteProperty(globalThis,key);});
 const revision='c'.repeat(64),ref='material:mat_'+'d'.repeat(64)+'@'+revision;
 const api={request:async()=>({material:{coverage:{state:'complete'}},items:[
  {blockId:'b0',type:'text',text:'Provider turn',offset:0,total:13,continued:false,speaker:'广陌',speakerSource:'provider',startMs:0,endMs:45000},
  {blockId:'b1',type:'text',text:'Other turn',offset:0,total:10,continued:false,speaker:'搭档',speakerSource:'provider',startMs:0,endMs:0},
  {blockId:'b2',type:'text',text:'Diarized turn',offset:0,total:13,continued:false,speaker:'SPEAKER_0',speakerSource:'diarized',startMs:65000},
  {blockId:'b3',type:'text',text:'Unknown diarized',offset:0,total:16,continued:false,speaker:'SPEAKER_UNKNOWN',speakerSource:'diarized',startMs:70000,endMs:90000},
  {blockId:'b4',type:'text',text:'Confirmed turn',offset:0,total:14,continued:false,speaker:'广陌',confirmedName:'已确认成员',speakerSource:'confirmed',startMs:3000,endMs:9000},
 ],next:null})} as Api;
 await act(async()=>root.render(React.createElement(SourceMaterialView,{api,value:{ref,revision,kind:'mote.file',schemaVersion:1,representation:'owner-material',title:'Generated speech',text:''},onOpen:()=>{},fallback:React.createElement('pre',null,'raw')})));
 const labels=[...dom.window.document.querySelectorAll('.source-material-speaker')].map(el=>el.textContent);
 assert.deepEqual(labels,[
  '广陌（来源标注） · 00:00–00:45',
  '搭档（来源标注）',
  '说话人 1 · 01:05',
  '未标记说话人 · 01:10–01:30',
  '已确认说话人：已确认成员 · 00:03–00:09',
 ]);
 assert.equal(labels.some(text=>text?.includes('匿名说话人')||text?.includes('0 秒')),false);
});
