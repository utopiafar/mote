import test from 'node:test';
import assert from 'node:assert/strict';
import React, {act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {configureLocale, getLocale} from '@mote/shared/i18n';
import {deepLinkHash,pageHash} from '@mote/shared';
import {Insights} from '../src/plugins/discovery/Insights';
import { SourceBar } from '../src/plugins/library/SourceBar';
import {Conversations} from '../src/plugins/ask/Conversations';
import {Connections} from '../src/plugins/sources/Connections';
import {webFeatures} from '../src/features/registry';
import { featuresReady } from '../src/features/bootstrap.js';
import {readPage} from '../src/navigation';
import {readWorkspaceRoute} from '../src/workspace-route';
import {primaryDestination} from '../src/WorkspaceNavigation';
import {ApiError, type Api, type Answer} from '../src/api';
import type {PageProps} from '../src/features/types';
import {modelView} from './fixtures/model-settings';

const when = '2026-10-25T00:00:00Z';
const captureId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
async function fixture(t: import('node:test').TestContext, hash = pageHash('chat')) {
  await featuresReady;
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {url: 'http://localhost/' + hash, pretendToBeVisual: true});
  const before = new Map<string, PropertyDescriptor | undefined>(), previousLocale = getLocale();
  configureLocale(() => 'zh-CN');
  for (const [key, value] of Object.entries({window: dom.window, location: dom.window.location, document: dom.window.document, HTMLElement: dom.window.HTMLElement, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true})) {
    before.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {value, configurable: true, writable: true});
  }
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const root = createRoot(dom.window.document.getElementById('root')!);
  t.after(async () => {
    await act(async () => root.unmount());
    for (const [key, value] of before) { if (value) Object.defineProperty(globalThis, key, value); else Reflect.deleteProperty(globalThis, key); }
    configureLocale(() => previousLocale);
    dom.window.close();
  });
  const tick = async () => { await act(async () => new Promise(resolve => setTimeout(resolve, 0))); };
  return {root, d: dom.window.document, tick};
}
const button = (d: Document, label: string) => [...d.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.trim() === label)!;
const askSettings={revision:1,domains:[{id:'conversations',effective:{multipleConversations:true,context:{historyRatio:0.5,lowWatermarkRatio:0.5,contextWindow:null,contextWindowSource:'conservative'}},saved:{},fields:[],status:'applied'}]};

test('NV3-05 native entrypoints and assistant links resolve to mounted Web pages',async()=>{
  await featuresReady;
  for(const [hash,page] of [
    [pageHash('chat',{loginRequest:'generated-request'}),'ask'],
    [deepLinkHash({kind:'conversation',id:captureId}),'ask'],
    [deepLinkHash({kind:'reference',ref:'capture:'+captureId,conversation:captureId}),'ask'],
    [pageHash('library',{evidence:'capture:'+captureId,recordingTool:'speakers'}),'archive'],
    [pageHash('models',{category:'audio',prepare:'dialogue'}),'settings'],
  ]){
    assert.equal(readWorkspaceRoute(hash,readPage,[]).page,page);
    assert.ok(webFeatures.page(page),hash);
  }
});

function apiWith(read: (path: string, init?: RequestInit) => unknown, mainId = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA'): Api {
  return {request: async (path: string, init?: RequestInit) => {
    if (path.startsWith('/api/operations/changes')) return {ids: [], cursor: 0, hasMore: false, reset: false};
    if (path === '/api/model-settings') return modelView();
    if (path === '/api/conversations/main') return {id: mainId};
    if (path.startsWith('/api/conversations/')&&path!=='/api/conversations/messages'&&!path.includes('?')&&!path.includes('/messages/')&&!path.includes('/references/')){const value=read(path,init);if(value&&typeof value==='object'&&typeof (value as {then?:unknown}).then!=='function'&&!Array.isArray((value as {turns?:unknown}).turns))return{id:decodeURIComponent(path.slice('/api/conversations/'.length)),title:'',createdAt:when,updatedAt:when,turnCount:0,scope:{},status:'completed',revision:1,nextCursor:null,turns:[]};return value;}
    if (path === '/api/developer') return {credentials: [], endpoints: [], deliveries: []};
    if (path === '/api/plugins') return {sourceContributions: []};
    if (path === '/api/connections/mcp/oauth/requests') return {items: []};
    return read(path, init);
  }, setAgentTimeout: () => {}} as Api;
}

test('an exact finding opens its report and evidence without starting a new analysis', async t => {
  const {root, d, tick} = await fixture(t, '#/library/insights?insight=chosen-report'), opened: string[] = [], writes: string[] = [];
  let finishBackground!: (value: unknown) => void;
  const background = new Promise(resolve => { finishBackground = resolve; });
  const report: Answer = {runId: 'chosen-report', answer: 'Generated chosen finding', trace: [], citations: [{id: captureId, appName: 'Generated note', capturedAt: when, excerpt: 'Generated source evidence'}]};
  const other: Answer = {runId: 'newer-unrelated', answer: 'Generated unrelated report', trace: [], citations: []};
  const api = apiWith((path, init) => {
    if (init?.method && init.method !== 'GET') writes.push(path);
    if (path === '/api/insights?limit=30') return {items: [other, report],nextCursor:null};
    if(path==='/api/insights/chosen-report')return report;
    if(path==='/api/insights/newer-unrelated')return other;
    if(path==='/api/insights/unavailable')throw new ApiError('Generated report unavailable',404);
    if (path === '/api/insight-runs') return {items: [{id: 'background-run', status: 'running', scope: {}, createdAt: when, updatedAt: when, events: []}]};
    if (path === '/api/insight-runs/background-run') return background;
    if (path === '/api/connections') return {items: []};
    if (path.startsWith('/api/library/browse')) return {items: [],nextCursor:null};
    return {items: []};
  });
  assert.equal(readPage(location.hash),'insights');
  await act(async () => root.render(React.createElement(Insights, {api, range: {}, configured: true, onOpen: ref => opened.push(ref), onSettings: () => {}, onChanged: () => {}})));
  assert.match(d.querySelector('.insight-report')!.textContent!, /Generated chosen finding/);
  assert.doesNotMatch(d.querySelector('.insight-report')!.textContent!, /Generated unrelated report/);
  assert.equal(d.querySelector('.insight-compose'), null);
  await act(async () => d.querySelector<HTMLButtonElement>('.evidence-card')!.click());
  assert.deepEqual(opened, ['capture:' + captureId]);
  assert.deepEqual(writes, []);
  await act(async () => finishBackground({id: 'background-run', status: 'completed', scope: {}, createdAt: when, updatedAt: when, events: [], result: other}));
  assert.match(d.querySelector('.insight-report')!.textContent!, /Generated chosen finding/, 'a separate background analysis cannot replace the report the owner opened');

  await act(async () => { location.hash = '#/library/insights'; }); await tick();
  assert.equal(d.querySelector('.insight-report'),null,'The history opens as a list instead of silently choosing a result');assert.match(d.querySelector('.workspace-list')!.textContent!,/Generated unrelated report/);
  await act(async () => { location.hash = '#/library/insights?insight=unavailable'; }); await tick();
  assert.equal(d.querySelector('.insight-report'), null, 'an unavailable exact report cannot silently open a different result');
  assert.match(d.body.textContent!, /这份发现当前不可用/);
  await act(async () => button(d,'发现历史').click());await tick();await act(async()=>button(d,'生成回顾').click());await tick();
  assert.ok(d.querySelector('.insight-compose'), 'generation controls appear after an explicit New action');
  assert.deepEqual(writes, [], 'opening the composer does not start model work');
});

test('reusing the connection component for device and AI modes clears prior form defaults and revocation review', async t => {
  const {root, d} = await fixture(t, '#/connections/pair');
  const api = apiWith(path => path === '/api/configuration' ? {groups: []} : {items: [{id: 'generated-device', label: 'Generated device', scope: 'owner', createdAt: when, tokenHint: 'fixture'}], mcp: {enabled: true, writeEnabled: false, writeSourceIds: []}});
  const view = (mode: 'device' | 'chatbot') => React.createElement(Connections, {api, mode, serverUrl: 'http://localhost', devices: []});
  await act(async () => root.render(view('device')));
  assert.equal(d.querySelector<HTMLInputElement>('[aria-label="连接名称"]')!.value, '我的新设备');
  await act(async () => button(d, '撤销').click());
  assert.ok(button(d, '确认撤销'));
  await act(async () => root.render(view('chatbot')));
  await act(async () => button(d, '新建连接').click());
  assert.equal(d.querySelector<HTMLInputElement>('[aria-label="连接名称"]')!.value, '我的 AI 助手');
  await act(async () => root.render(view('device')));
  assert.equal(button(d, '确认撤销'), undefined);
  assert.ok(button(d, '撤销'));
});

test('Library device pairing and Connections AI access keep their permissions separate', async t => {
  const {root, d, tick} = await fixture(t, '#/connections/add');
  const credentials = [
    {id: 'owner-device', label: 'Generated owner Mac', scope: 'owner', deviceId: 'mac'},
    {id: 'collector-device', label: 'Generated collector', scope: 'collector', deviceId: 'collector'},
    {id: 'reader', label: 'Generated read Agent', scope: 'mcp-read'},
    {id: 'writer', label: 'Generated write Agent', scope: 'mcp-write'},
  ].map(item => ({...item, createdAt: when, serverUrl: 'http://localhost', tokenHint: 'generated-only'}));
  const writes: {path: string; body?: unknown}[] = [];
  const api = apiWith((path, init) => {
    if (path === '/api/features') return {schemaVersion: 1, revision: 1, features: [], capabilities: []};
    if (path === '/api/connectors/status') return {};
    if (path === '/api/connectors/lark') return {};
    if (path === '/api/sources') return {items: []};
    if (path === '/api/configuration') return {groups: []};
    if (path === '/api/connections/mcp/calendar' && !init?.method) return {items: []};
    if (path === '/api/connections') return {items: credentials, mcp: {enabled: true, writeEnabled: true, writeSourceIds: ['generated-source']}};
    if (!init?.method || init.method === 'GET') return {items: [], nextCursor: null};
    writes.push({path, ...(init.body ? {body: JSON.parse(String(init.body))} : {})});
    return {revoked: true};
  });
  const props = {api, devices: [], onPage: (page: string) => { location.hash = '#/' + webFeatures.page(page)!.route; }} as PageProps;
  const renderRoute = async (selector = '.connections') => {
    const entry = webFeatures.page(readPage(location.hash))!;
    assert.ok(entry, 'the user route is registered');
    await act(async () => root.render(React.createElement(React.Suspense, {fallback: 'Loading generated route'}, entry.render(props))));
    for (let i = 0; i < 40 && !d.querySelector(selector); i++) await tick();
  };
  await renderRoute('.discovery-source-catalog');
  assert.ok(d.querySelector('a[href="#/connections/pair"]'), 'unified Connections catalog exposes the device pairing card');
  const accessLink = [...d.querySelectorAll<HTMLAnchorElement>('a')].find(link => link.textContent?.trim() === 'AI 接入');
  assert.ok(accessLink);
  assert.equal(accessLink.hash, '#/connections/access');
  await act(async () => { location.hash = pageHash('library'); });
  await act(async () => root.render(React.createElement(SourceBar, {
    api, serverUrl: 'http://localhost', onFilterChange: () => {},
  })));
  await act(async () => button(d, '添加设备').click());
  const pairing = d.querySelector('[role="dialog"] .device-pair-workspace');
  assert.ok(pairing, 'device pairing opens in the Library sheet');
  assert.equal(primaryDestination(readPage(location.hash)), 'archive');
  const permission = pairing.querySelector<HTMLSelectElement>('[aria-label="设备权限"]');
  assert.ok(permission);
  assert.deepEqual([...permission.options].map(option => option.value), ['owner', 'collector']);
  assert.equal(pairing.querySelector('[aria-label="MCP 访问权限"]'), null);
  assert.doesNotMatch(pairing.textContent!, /Generated read Agent|Generated write Agent/);
  assert.deepEqual(writes, []);

  await act(async () => { location.hash = accessLink.hash; }); await renderRoute();
  assert.equal(primaryDestination('connections'), 'sources');
  assert.equal(d.querySelector('h1')!.textContent, 'AI 接入');
  assert.equal(d.querySelector('[aria-label="设备权限"]'), null);
  assert.equal(d.querySelector('[aria-label="MCP 访问权限"]'), null, 'authority controls appear only in the explicit creation flow');
  const list = d.querySelector('.connection-list')!;
  assert.match(list.textContent!, /Generated read Agent|Generated write Agent/);
  assert.doesNotMatch(list.textContent!, /Generated owner Mac|Generated collector/);
  await act(async () => button(d, '新建连接').click());
  assert.equal(d.querySelector<HTMLSelectElement>('[aria-label="MCP 访问权限"]')!.value, 'read');
  assert.match(d.querySelector('.connection-help')!.textContent!, /Bearer/);
  await act(async () => button(d, 'AI 接入').click());
  await act(async () => d.querySelector<HTMLButtonElement>('.connection-list button')!.click());
  assert.match(d.querySelector('h1')!.textContent!, /Generated read Agent/);
  await act(async () => button(d, '撤销连接').click());
  assert.deepEqual(writes, [], 'opening details and revocation review does not revoke any authority');
  assert.ok(d.querySelector('[role="dialog"]'));
  await act(async () => button(d, '取消').click());
  assert.deepEqual(writes, [], 'cancelling review preserves authority');
  await act(async () => button(d, '撤销连接').click());
  await act(async () => button(d, '确认撤销').click());
  assert.deepEqual(writes, [{path: '/api/connections/reader'}], 'the existing selected-credential revocation API is preserved');
});

for (const kind of ['anchor', 'strict', 'material'] as const) test(`a restored ${kind} conversation submits its current scope and clears only the next turn`, async t => {
  const conversationId = 'generated-' + kind;
  const {root, d, tick} = await fixture(t, pageHash('chat',{conversation: conversationId, questionDraft: 'Generated follow-up'}));
  const materialRef='material:mat_'+'a'.repeat(64)+'@'+'b'.repeat(64);
  const scope = kind === 'anchor' ? {anchorEvidenceIds: [captureId]} : kind === 'material'?{anchorMaterialRef:materialRef}:{evidenceIds: [captureId]};
  const summary = {id: conversationId, title: 'Generated restored conversation', createdAt: when, updatedAt: when, turnCount: 1, scope, status: 'completed'};
  const detail = {...summary, revision: 1, nextCursor: null, turns: [{id: 'generated-turn', question: 'Generated original question', status: 'completed', createdAt: when, result: {runId: 'generated-old', answer: 'Generated original answer', trace: [], citations: []}}]};
  const submissions: Record<string, unknown>[] = [], opened: string[] = [];
  let accept!: (value: unknown) => void;
  const admission = new Promise(resolve => { accept = resolve; });
  const api = apiWith((path, init) => {
    if (path === '/api/configuration') return askSettings;
    if (path === '/api/conversations/' + conversationId) return detail;
    if (path === '/api/conversations/' + conversationId + '/references/' + captureId) return {id:captureId,available:true};
    if (path === '/api/conversations/messages' && init?.method === 'POST') {
      const input=JSON.parse(String(init.body));
      submissions.push(input);
      return submissions.length===1?admission:{id:crypto.randomUUID(),...input,revision:1,status:'accepted',seq:1,createdAt:when};
    }
    return {items: []};
  }, conversationId);
  await act(async () => root.render(React.createElement(Conversations, {api, configured: true, devices: [], renderAnswer: answer => answer.answer, onOpen: ref => opened.push(ref)})));
  const scopeBar = () => d.querySelector(kind === 'anchor' ? '[aria-label="参考记录"]' : kind === 'material'?'[aria-label="参考资料"]':'[aria-label="查询范围"]')!;
  const clearLabel = kind !== 'strict' ? '清除参考记录' : '清除范围';
  assert.ok(scopeBar());
  await act(async () => scopeBar().querySelector<HTMLButtonElement>('button')!.click());
  assert.deepEqual(opened, [kind==='material'?materialRef:'capture:' + captureId]);
  const submit = async () => { await act(async () => d.querySelector<HTMLTextAreaElement>('[aria-label="向 Mote 提问"]')!.closest('form')!.dispatchEvent(new window.Event('submit', {bubbles: true, cancelable: true}))); };
  await submit();
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].conversationId,conversationId);
  if(kind==='anchor'){assert.deepEqual(submissions[0].anchorEvidenceIds,[captureId]);assert.equal((submissions[0].scope as {kind:string}).kind,'all');}
  if(kind==='material'){assert.equal(submissions[0].anchorMaterialRef,materialRef);assert.equal((submissions[0].scope as {kind:string}).kind,'all');}
  if(kind==='strict'){assert.deepEqual((submissions[0].scope as {evidenceIds:string[]}).evidenceIds,[captureId]);}
  assert.equal(button(d, clearLabel).disabled, true, 'admission in flight keeps the reference fixed');
  await act(async () => accept({id:crypto.randomUUID(),...submissions[0],revision:1,status:'accepted',seq:0,createdAt:when}));
  await tick();
  assert.equal(button(d, clearLabel).disabled, false);
  await act(async () => button(d, clearLabel).click());
  assert.equal(scopeBar(),null);
  await act(async()=>d.querySelector<HTMLElement>('.chat-add summary')!.click());
  assert.equal(d.querySelector<HTMLSelectElement>('.conversation-source-scope select')?.value,'all');
  assert.match(d.querySelector('.conversation-messages')!.textContent!, /Generated original answer/, 'clearing the next turn does not rewrite historical answers');
  await act(async () => {
    location.hash = pageHash('chat',{conversation: conversationId, questionDraft: 'Generated unscoped follow-up'});
    window.dispatchEvent(new window.HashChangeEvent('hashchange'));
  }); await tick();
  await submit();
  assert.equal(submissions.length, 2);
  assert.equal(submissions[1].conversationId, conversationId);
  assert.equal((submissions[1].scope as {kind:string}).kind,'all');
  assert.equal(Object.hasOwn(submissions[1],'anchorEvidenceIds'),false);
  assert.equal(Object.hasOwn(submissions[1],'anchorMaterialRef'),false);
});

test('an in-flight chat upload and drafts remain owned by their authenticated API across a node switch',async t=>{
 const {root,d,tick}=await fixture(t,pageHash('chat',{questionDraft:'Generated owner A draft'}));let finish!:(value:unknown)=>void,signal:AbortSignal|undefined,sourceId='';const pending=new Promise(resolve=>finish=resolve),oldReads:string[]=[];
 const id='generated-main',mainRead=(path:string)=>path==='/api/conversations/main'?{id}:path==='/api/conversations/'+id?{id,scope:{},turns:[]}:{items:[]};
 const oldApi=apiWith((path,init)=>{oldReads.push(path);if(path==='/api/sources'&&init?.method==='POST'){sourceId=JSON.parse(String(init.body)).id;signal=init.signal as AbortSignal;return pending;}return mainRead(path);});
 const currentApi=apiWith(mainRead);
 const view=(api:Api)=>React.createElement(Conversations,{api,configured:true,devices:[],renderAnswer:(answer:Answer)=>answer.answer});
 await act(async()=>root.render(view(oldApi)));assert.equal(d.querySelector<HTMLTextAreaElement>('textarea')!.value,'Generated owner A draft');
 const picker=d.querySelector<HTMLInputElement>('.chat-compose-form input[type=file]')!;Object.defineProperty(picker,'files',{configurable:true,value:[new File(['generated'],'generated.png',{type:'image/png'})]});await act(async()=>picker.dispatchEvent(new window.Event('change',{bubbles:true})));assert.ok(signal);
 await act(async()=>{location.hash=pageHash('chat',{questionDraft:'Generated owner B draft'});root.render(view(currentApi));});assert.equal(signal!.aborted,true);assert.equal(d.querySelector<HTMLTextAreaElement>('textarea')!.value,'Generated owner B draft');
 await act(async()=>finish({id:sourceId}));await tick();assert.equal(d.querySelectorAll('.chat-attachment').length,0);assert.equal(oldReads.some(path=>path.startsWith('/api/file-sync/')),false,'an aborted old owner upload cannot continue admission');assert.equal(d.querySelector<HTMLTextAreaElement>('textarea')!.value,'Generated owner B draft');
 await act(async()=>root.render(view(oldApi)));assert.equal(d.querySelector<HTMLTextAreaElement>('textarea')!.value,'Generated owner A draft');
 assert.equal(d.querySelectorAll('.chat-attachment:not(.chat-image-upload)').length,0,'the aborted upload is never admitted as an attachment');
 const failed=d.querySelectorAll('.chat-image-upload[data-status=failed]');assert.equal(failed.length,1,'returning to its owner preserves the file for an explicit retry or removal');assert.match(failed[0].textContent!,/generated\.png/);assert.match(failed[0].textContent!,/重试/);assert.ok(failed[0].querySelector('[aria-label="移除图片 generated.png"]'));assert.equal(oldReads.some(path=>path.startsWith('/api/file-sync/')),false,'returning to the old owner does not restart its upload');
});
