import test from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {JSDOM} from 'jsdom';
import {configureLocale} from '@mote/shared/i18n';
import {pluginNavIcon,type PinnedNavPage} from '@mote/shared';

configureLocale(()=>'zh-CN');
const dom=new JSDOM('<html lang="zh-CN"><body></body></html>',{url:'http://localhost/'});
Object.assign(globalThis,{window:dom.window,document:dom.window.document,HTMLElement:dom.window.HTMLElement,IS_REACT_ACT_ENVIRONMENT:true});
const {createRoot}=await import('react-dom/client');
const {pinnedNavPages}=await import('../src/plugins/plugin-center/pinned-pages.js');
const {navItemIdentity,withPinnedPages}=await import('../src/WorkspaceSidebar.js');

const generatedPage={id:'generated-mood-page',route:'generated-mood',label:'生成的心情气候图',navLabel:'心情',icon:'cloud-sun' as const,featureId:'mote.generated-mood'};
const plainPage={id:'generated-plain-page',route:'generated-plain',label:'生成的长名称插件页面',featureId:'mote.generated-plain'};

test('NAV-01 a pinned page carries its declared short name and icon into the rail',()=>{
  const pinned=pinnedNavPages([generatedPage.id,plainPage.id],[generatedPage,plainPage],new Set([generatedPage.featureId,plainPage.featureId]));
  assert.deepEqual(pinned[0],{pageId:generatedPage.id,label:generatedPage.label,packageId:generatedPage.featureId,navLabel:'心情',icon:'cloud-sun'});
  assert.deepEqual(pinned[1],{pageId:plainPage.id,label:plainPage.label,packageId:plainPage.featureId});
  const [mood,plain]=withPinnedPages([],pinned).map(item=>navItemIdentity(item));
  assert.equal(mood!.label,generatedPage.label,'accessible name stays the full title');
  assert.equal(mood!.short,'心情');
  assert.equal(plain!.short,plainPage.label,'without a short name the rail falls back to the full title');
});

test('NAV-02 unknown plugin icons fall back to the generic plugin icon',()=>{
  assert.equal(pluginNavIcon('cloud-sun'),'cloud-sun');
  assert.equal(pluginNavIcon('<img src=x>'),'puzzle');
  assert.equal(pluginNavIcon(undefined),'puzzle');
  const injected={pageId:'generated-bad-icon',label:'生成页面',packageId:'mote.generated-bad',icon:'not-an-icon'} as unknown as PinnedNavPage;
  const fallback=navItemIdentity({...injected,page:'generated-bad-icon'} as never);
  const generic=navItemIdentity({pageId:'generated-plain',label:'生成页面',packageId:'mote.generated-plain',page:'generated-plain'} as never);
  assert.equal(fallback.Icon,generic.Icon);
});

test('NAV-03 the rail renders the short name while keeping the full name accessible',async t=>{
  const {NavLinks}=await import('../src/WorkspaceSidebar.js');
  const container=document.createElement('div');document.body.append(container);
  const root=createRoot(container);
  t.after(()=>{act(()=>root.unmount());container.remove();});
  const pinned:PinnedNavPage[]=[{pageId:generatedPage.id,label:generatedPage.label,packageId:generatedPage.featureId,navLabel:'心情',icon:'cloud-sun'}];
  await act(async()=>{root.render(React.createElement(NavLinks,{items:withPinnedPages([],pinned),page:'ask',onPage:()=>undefined}));});
  const button=container.querySelector<HTMLButtonElement>(`[data-nav-item="${generatedPage.id}"]`)!;
  assert.equal(button.getAttribute('aria-label'),generatedPage.label);
  assert.equal(button.getAttribute('title'),generatedPage.label);
  assert.equal(button.querySelector('.workspace-nav-label-short')!.textContent,'心情');
  assert.equal(button.querySelector('.workspace-nav-label-full')!.textContent,generatedPage.label);
  assert.ok(button.querySelector('svg'),'renders the declared icon');
});
