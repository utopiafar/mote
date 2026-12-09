import test from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {JSDOM} from 'jsdom';
import {containDialogFocus} from '../src/dialog-focus.js';
import {LoginDialog} from '../src/shell-components.js';
function fixture(){
 const dom=new JSDOM('<!doctype html><main><button id="opener">Open generated modal</button></main><aside inert>Already unavailable</aside><div id="mount"><div id="backdrop"><section role="dialog" aria-modal="true"><button id="first">Close</button><input id="token" type="password"><button id="last">Continue</button></section></div></div>',{url:'http://localhost/',pretendToBeVisual:true});
 for(const el of dom.window.document.querySelectorAll<HTMLElement>('button,input'))el.getClientRects=()=>[{}] as unknown as DOMRectList;
 return dom;
}
test('modal makes only background branches inert and restores their prior state before returning focus',()=>{
 const dom=fixture(),d=dom.window.document,opener=d.querySelector<HTMLElement>('#opener')!,panel=d.querySelector<HTMLElement>('[role=dialog]')!;
 try{
  opener.focus();const close=containDialogFocus(panel,opener);
  assert.equal(d.querySelector('main')!.hasAttribute('inert'),true);assert.equal(d.querySelector('aside')!.hasAttribute('inert'),true);assert.equal(panel.closest('[inert]'),null);assert.equal(d.activeElement?.id,'first');
  close();assert.equal(d.querySelector('main')!.hasAttribute('inert'),false);assert.equal(d.querySelector('aside')!.hasAttribute('inert'),true);assert.equal(d.activeElement,opener);
 }finally{dom.window.close();}
});
test('modal preserves an already focused input and contains both keyboard directions',()=>{
 const dom=fixture(),d=dom.window.document,panel=d.querySelector<HTMLElement>('[role=dialog]')!,input=d.querySelector<HTMLElement>('#token')!;
 try{
  input.focus();const close=containDialogFocus(panel,d.querySelector<HTMLElement>('#opener'));
  assert.equal(d.activeElement,input,'an autofocus credential field stays selected');
  d.querySelector<HTMLElement>('#first')!.focus();d.dispatchEvent(new dom.window.KeyboardEvent('keydown',{key:'Tab',shiftKey:true,cancelable:true}));assert.equal(d.activeElement?.id,'last');
  d.dispatchEvent(new dom.window.KeyboardEvent('keydown',{key:'Tab',cancelable:true}));assert.equal(d.activeElement?.id,'first');close();
 }finally{dom.window.close();}
});
test('real login contains focus and restores its opener without sending credentials',async t=>{
 const dom=new JSDOM('<!doctype html><main><button id="opener">Open login</button></main><div id="mount"></div>',{url:'http://localhost/',pretendToBeVisual:true}),globals=new Map<string,PropertyDescriptor|undefined>();
 for(const [key,value]of Object.entries({window:dom.window,document:dom.window.document,HTMLElement:dom.window.HTMLElement,sessionStorage:dom.window.sessionStorage,localStorage:dom.window.localStorage,IS_REACT_ACT_ENVIRONMENT:true})){globals.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});}
 dom.window.HTMLElement.prototype.getClientRects=()=>[{}] as unknown as DOMRectList;
 const {createRoot}=await import('react-dom/client');
 const d=dom.window.document,opener=d.querySelector<HTMLElement>('#opener')!,root=createRoot(d.querySelector('#mount')!);opener.focus();
 t.after(async()=>{await act(async()=>root.unmount());dom.window.close();for(const [key,previous]of globals){if(previous)Object.defineProperty(globalThis,key,previous);else Reflect.deleteProperty(globalThis,key);}});
 await act(async()=>root.render(React.createElement(LoginDialog,{onConnected:()=>assert.fail('no login request expected'),onClose:()=>{}})));
 assert.equal(d.querySelector('main')!.hasAttribute('inert'),true);assert.equal(d.querySelector('[role=dialog]')!.contains(d.activeElement),true);
 await act(async()=>root.render(null));assert.equal(d.querySelector('main')!.hasAttribute('inert'),false);assert.equal(d.activeElement,opener);
});
test('allowOutside keeps workspace sidebar and topbar interactive while covered content stays inert',()=>{
 const dom=new JSDOM('<!doctype html><div id="root"><div class="app-shell"><aside id="primary-navigation" class="sidebar workspace-sidebar"><button id="nav-chat">Chat</button><button id="nav-feed">Feed</button></aside><main class="main"><header class="topbar"><input id="global-search" type="search"><button id="quick-note">Note</button></header><div class="presentation-content-outlet"><div class="content"><button id="opener">Open evidence</button></div></div></main></div><div class="modal-backdrop evidence-reader-backdrop"><section id="reader" role="dialog"><button id="reader-close">Close</button></section></div></div>',{url:'http://localhost/',pretendToBeVisual:true});
 const d=dom.window.document;
 for(const el of d.querySelectorAll<HTMLElement>('button,input'))el.getClientRects=()=>[{}] as unknown as DOMRectList;
 try{
  const opener=d.querySelector<HTMLElement>('#opener')!;
  const sidebar=d.querySelector<HTMLElement>('#primary-navigation')!;
  const topbar=d.querySelector<HTMLElement>('.topbar')!;
  const outlet=d.querySelector<HTMLElement>('.presentation-content-outlet')!;
  const panel=d.querySelector<HTMLElement>('#reader')!;
  const navChat=d.querySelector<HTMLElement>('#nav-chat')!;
  opener.focus();
  const closeReader=containDialogFocus(panel,opener,null,{allowOutside:[sidebar,topbar]});
  assert.equal(d.querySelector('.app-shell')!.hasAttribute('inert'),false,'app-shell stays interactive');
  assert.equal(sidebar.closest('[inert]'),null,'sidebar remains clickable');
  assert.equal(topbar.closest('[inert]'),null,'topbar remains clickable');
  assert.equal(outlet.hasAttribute('inert'),true,'covered page content is inert');
  assert.equal(opener.closest('[inert]'),outlet,'background opener is inert');
  assert.equal(d.activeElement?.id,'reader-close');
  // Tab does not trap focus when uncovered workspace chrome is allowed.
  navChat.focus();
  const tabEvent=new dom.window.KeyboardEvent('keydown',{key:'Tab',cancelable:true});
  d.dispatchEvent(tabEvent);
  assert.equal(tabEvent.defaultPrevented,false);
  assert.equal(d.activeElement,navChat);
  // A full-screen modal portaled to body marks #root inert and restores reader + chrome on close.
  const nestedBackdrop=d.createElement('div');
  const nestedPanel=d.createElement('section');
  const nestedClose=d.createElement('button');
  nestedClose.id='nested-close';
  nestedClose.getClientRects=()=>[{}] as unknown as DOMRectList;
  nestedPanel.append(nestedClose);
  nestedBackdrop.append(nestedPanel);
  d.body.append(nestedBackdrop);
  const closeNested=containDialogFocus(nestedPanel,d.querySelector<HTMLElement>('#quick-note'));
  assert.equal(d.querySelector('#root')!.hasAttribute('inert'),true);
  assert.ok(sidebar.closest('[inert]'),'full-screen modal covers sidebar too');
  closeNested();
  nestedBackdrop.remove();
  assert.equal(d.querySelector('#root')!.hasAttribute('inert'),false);
  assert.equal(sidebar.closest('[inert]'),null,'sidebar restored after nested modal closes');
  assert.equal(topbar.closest('[inert]'),null,'topbar restored after nested modal closes');
  assert.equal(outlet.hasAttribute('inert'),true,'covered page content remains inert while reader is open');
  // Clicking a sidebar tab before closing does not yank focus back to the old opener.
  navChat.focus();
  closeReader();
  assert.equal(outlet.hasAttribute('inert'),false,'covered page content restored on reader close');
  assert.equal(d.activeElement,navChat,'focus remains on clicked chrome control');
 }finally{dom.window.close();}
});
test('RecordingTools portals to document.body, marks #root inert, and respects Escape',async t=>{
 const dom=new JSDOM('<!doctype html><div id="root"><div class="evidence-reader-backdrop"><button id="open-tools">Tools</button></div></div>',{url:'http://localhost/',pretendToBeVisual:true}),globals=new Map<string,PropertyDescriptor|undefined>();
 for(const [key,value]of Object.entries({window:dom.window,document:dom.window.document,HTMLElement:dom.window.HTMLElement,IS_REACT_ACT_ENVIRONMENT:true})){globals.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});}
 dom.window.HTMLElement.prototype.getClientRects=()=>[{}] as unknown as DOMRectList;
 const {createRoot}=await import('react-dom/client');
 const {RecordingTools}=await import('../src/plugins/sources/RecordingTools.js');
 const d=dom.window.document,mount=d.querySelector('.evidence-reader-backdrop')!,opener=d.querySelector<HTMLElement>('#open-tools')!;
 const host=d.createElement('div');mount.append(host);
 const root=createRoot(host);
 let closed=0;
 t.after(async()=>{await act(async()=>root.unmount());dom.window.close();for(const [key,previous]of globals){if(previous)Object.defineProperty(globalThis,key,previous);else Reflect.deleteProperty(globalThis,key);}});
 opener.focus();
 await act(async()=>root.render(React.createElement(RecordingTools,{title:'处理详情',onClose:()=>{closed++;},children:React.createElement('p',null,'Body')})));
 const backdrop=d.querySelector<HTMLElement>('.recording-tools-backdrop')!;
 assert.equal(backdrop.parentElement,d.body,'RecordingTools portals above evidence-reader stacking context');
 assert.equal(d.querySelector('#root')!.hasAttribute('inert'),true,'#root is inert while RecordingTools is open');
 assert.ok(backdrop.contains(d.activeElement));
 await act(async()=>{d.dispatchEvent(new dom.window.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));});
 assert.equal(closed,1);
 await act(async()=>root.render(null));
 assert.equal(d.querySelector('#root')!.hasAttribute('inert'),false);
 assert.equal(d.activeElement,opener);
});
