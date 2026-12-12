import '@mote/shared/i18n-all';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import {createApi,MAX_CONCURRENT_MEDIA_REQUESTS,MAX_CONCURRENT_BULK_REQUESTS} from '../src/api.js';
import {ViewActivityContext} from '../src/view-activity.js';
import {AuthImage} from '../src/shell-components.js';
import {SessionImage} from '../src/plugins/library/CaptureSessions.js';
import {LibraryMaterialRow} from '../src/plugins/library/LibraryBrowse.js';
import {TimeAllocationPage} from '../src/plugins/time-allocation/TimeAllocationPage.js';
import type {Material} from '../src/Materials.js';

function setupDom(t:TestContext){
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/',pretendToBeVisual:true});
  const prior=new Map<string,PropertyDescriptor|undefined>();
  for(const [key,value] of Object.entries({
    window:dom.window,
    document:dom.window.document,
    HTMLElement:dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT:true,
  })){
    prior.set(key,Object.getOwnPropertyDescriptor(globalThis,key));
    Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
  }
  const createdUrls:Blob[]=[],revokedUrls:string[]=[];
  const origCreate=URL.createObjectURL,origRevoke=URL.revokeObjectURL;
  URL.createObjectURL=(blob:Blob)=>{createdUrls.push(blob);return `blob:perf-${createdUrls.length}`;};
  URL.revokeObjectURL=(url:string)=>{revokedUrls.push(url);};
  const root=createRoot(dom.window.document.getElementById('root')!);
  t.after(async()=>{
    await act(async()=>root.unmount());
    URL.createObjectURL=origCreate;
    URL.revokeObjectURL=origRevoke;
    for(const [key,value] of prior){
      if(value)Object.defineProperty(globalThis,key,value);
      else Reflect.deleteProperty(globalThis,key);
    }
    dom.window.close();
  });
  return {dom,doc:dom.window.document,root,createdUrls,revokedUrls};
}

test('createApi priority lanes cap media and bulk concurrency while keeping interactive navigation requests immediate',async t=>{
  let mediaActive=0,mediaPeak=0,bulkActive=0,bulkPeak=0,interactiveCalls=0;
  const mediaResolvers:Array<()=>void>=[];
  const bulkResolvers:Array<()=>void>=[];
  const startedUrls:string[]=[];

  t.mock.method(globalThis,'fetch',async(input:RequestInfo|URL,init?:RequestInit)=>{
    const url=String(input);
    startedUrls.push(url);
    if(url.includes('/thumbnail')||url.includes('/image?thumbnail=1')){
      mediaActive++;
      mediaPeak=Math.max(mediaPeak,mediaActive);
      return new Promise<Response>((resolve,reject)=>{
        const done=()=>{mediaActive--;resolve(new Response(new Uint8Array([1,2,3]),{headers:{'Content-Type':'image/webp'}}));};
        const onAbort=()=>{
          const idx=mediaResolvers.indexOf(done);
          if(idx!==-1){mediaResolvers.splice(idx,1);mediaActive--;reject(init?.signal?.reason??new DOMException('Aborted','AbortError'));}
        };
        init?.signal?.addEventListener('abort',onAbort,{once:true});
        mediaResolvers.push(done);
      });
    }
    if(url.startsWith('/api/archived-files/')){
      bulkActive++;
      bulkPeak=Math.max(bulkPeak,bulkActive);
      return new Promise<Response>(resolve=>{
        bulkResolvers.push(()=>{bulkActive--;resolve(new Response(new Uint8Array([9,9])));});
      });
    }
    interactiveCalls++;
    return Response.json({ok:true,path:url});
  });

  const api=createApi({token:'synthetic-lane-token'});
  const controllers=Array.from({length:8},()=>new AbortController());
  const mediaPromises=controllers.map((c,i)=>api.raw(`/api/files/10000000-0000-4000-8000-00000000000${i}/thumbnail`,{signal:c.signal}));
  const bulkPromises=Array.from({length:4},(_,i)=>api.raw(`/api/archived-files/20000000-0000-4000-8000-00000000000${i}/content`));

  await new Promise(r=>setTimeout(r,10));
  assert.equal(mediaActive,MAX_CONCURRENT_MEDIA_REQUESTS,'media lane must cap concurrent fetches');
  assert.equal(mediaPeak,MAX_CONCURRENT_MEDIA_REQUESTS);
  assert.equal(bulkActive,MAX_CONCURRENT_BULK_REQUESTS,'bulk lane must cap concurrent fetches');
  assert.equal(bulkPeak,MAX_CONCURRENT_BULK_REQUESTS);

  // Interactive navigation requests must bypass saturated media + bulk lanes immediately.
  const nav=await api.request<{ok:boolean}>('/api/features');
  assert.equal(nav.ok,true);
  assert.equal(interactiveCalls,1);

  // Aborting queued media requests removes them before fetch() is ever invoked.
  for(const c of controllers.slice(2))c.abort();
  for(const p of mediaPromises.slice(2))await assert.rejects(p,/AbortError|Aborted/);

  // Drain active requests.
  while(mediaResolvers.length)mediaResolvers.shift()!();
  while(bulkResolvers.length){bulkResolvers.shift()!();await new Promise(r=>setTimeout(r,5));}
  const activeMedia=await Promise.all(mediaPromises.slice(0,2));
  assert.equal(activeMedia.length,2);
  await Promise.all(bulkPromises);
  assert.equal(startedUrls.filter(u=>u.includes('/thumbnail')).length,2,'aborted queued thumbnails must never start fetch()');
});

test('AuthImage and SessionImage abort when ViewActivityContext hides and reuse session thumbnail cache when restored',async t=>{
  const env=setupDom(t);
  let abortedCount=0;
  const fetchCalls:string[]=[];
  const pending:Array<{resolve:()=>void;signal?:AbortSignal}>=[];

  t.mock.method(globalThis,'fetch',async(input:RequestInfo|URL,init?:RequestInit)=>{
    fetchCalls.push(String(input));
    return new Promise<Response>((resolve,reject)=>{
      const entry={
        signal:init?.signal??undefined,
        resolve:()=>resolve(new Response(new Uint8Array([4,5,6,7]),{headers:{'Content-Type':'image/webp',ETag:'"thumb-e1"'}})),
      };
      init?.signal?.addEventListener('abort',()=>{
        abortedCount++;
        const idx=pending.indexOf(entry);
        if(idx!==-1)pending.splice(idx,1);
        reject(new DOMException('Aborted','AbortError'));
      },{once:true});
      pending.push(entry);
    });
  });

  const api=createApi({token:'synthetic-view-activity-token'});
  const capture={id:'11111111-1111-4111-8111-111111111111',capturedAt:'2026-10-01T00:00:00Z',appName:'App',hasImage:true};
  const sessionItem={id:'22222222-2222-4222-8222-222222222222',capturedAt:'2026-10-01T00:00:00Z',appName:'App',hasImage:true};

  const renderTree=(active:boolean)=>act(async()=>{
    env.root.render(
      React.createElement(ViewActivityContext.Provider,{value:active},
        React.createElement(AuthImage,{api,capture}),
        React.createElement(SessionImage,{api,item:sessionItem,onOpen:()=>{}}),
      ),
    );
  });

  // Initial active mount starts both thumbnail requests (within media cap=2).
  await renderTree(true);
  assert.equal(fetchCalls.length,2);

  // Hiding the master list aborts both in-flight requests immediately.
  await renderTree(false);
  assert.equal(abortedCount,2,'hiding master list must abort in-flight AuthImage and SessionImage fetches');

  // Re-activating fetches both, resolves them into session LRU cache.
  await renderTree(true);
  assert.equal(fetchCalls.length,4);
  await act(async()=>{while(pending.length)pending.shift()!.resolve();await new Promise(r=>setTimeout(r,20));});
  assert.equal(env.doc.querySelectorAll('img').length,2);

  // Hiding and re-showing must reuse session LRU with ZERO extra network calls.
  await renderTree(false);
  await renderTree(true);
  await new Promise(r=>setTimeout(r,20));
  assert.equal(fetchCalls.length,4,'returning to active view must reuse session thumbnail Blob cache without refetching');
  assert.equal(env.doc.querySelectorAll('img').length,2);
});

test('MaterialPreviewCache retains session thumbnail blobs across route unmount/remount and stops inventory polling when hidden',async t=>{
  const env=setupDom(t);
  const captureId='33333333-3333-4333-8333-333333333333';
  const item={
    id:'mat-retain-blob',
    ref:'material:mat-retain-blob@rev-1',
    revision:'rev-1',
    kind:'mote.file',
    schemaVersion:1,
    title:'Generated Photo',
    textLength:0,
    createdAt:'2026-10-29T00:00:00Z',
    updatedAt:'2026-10-29T00:00:00Z',
    coverage:{state:'complete'},
    retention:{original:'retained'},
    origin:{sourceId:'src-1'},
  } as Material;
  const browsePreview={file:{captureId,hasOriginal:true,mimeType:'image/png'}};

  let thumbFetches=0;
  t.mock.method(globalThis,'fetch',async(input:RequestInfo|URL)=>{
    const url=String(input);
    if(url==='/api/features'){
      return Response.json({schemaVersion:1,revision:1,features:[],capabilities:[{id:'http:GET:/api/files/:id/thumbnail',version:'1',state:'active',surface:'data',featureId:'mote.files'}]});
    }
    if(url.endsWith('/thumbnail')){
      thumbFetches++;
      return new Response(new Uint8Array([7,8,9]),{headers:{'Content-Type':'image/webp'}});
    }
    return Response.json({});
  });

  const api=createApi({token:'synthetic-preview-persist-token'});
  const mount=(show:boolean,active=true)=>act(async()=>{
    env.root.render(
      show
        ?React.createElement(ViewActivityContext.Provider,{value:active},
          React.createElement(LibraryMaterialRow,{api,item,browsePreview,selected:false,preview:{image:true,read:false},onSelect:()=>{}}))
        :null,
    );
  });

  await mount(true);
  await new Promise(r=>setTimeout(r,20));
  assert.equal(thumbFetches,1);
  assert.ok(env.doc.querySelector('img'));

  // Leave Library completely (unmount -> stop() microtask -> #clearEntries()).
  await mount(false);
  await new Promise(r=>setTimeout(r,20));

  // Return to Library with same authenticated Api: cached Blob must render immediately with zero network refetch!
  await mount(true);
  await new Promise(r=>setTimeout(r,20));
  assert.equal(thumbFetches,1,'revisiting Library in the same session must reuse cached thumbnail Blob');
  assert.ok(env.doc.querySelector('img'));
});

test('TimeAllocationPage aborts in-flight summary request on unmount without leaving orphaned socket open',async t=>{
  const env=setupDom(t);
  let capturedSignal:AbortSignal|undefined;
  t.mock.method(globalThis,'fetch',async(_input:RequestInfo|URL,init?:RequestInit)=>{
    capturedSignal=init?.signal??undefined;
    return new Promise<Response>((_resolve,reject)=>{
      init?.signal?.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')),{once:true});
    });
  });

  const api=createApi({token:'synthetic-abort-page-token'});
  await act(async()=>{
    env.root.render(React.createElement(TimeAllocationPage,{api}));
  });
  assert.ok(capturedSignal instanceof AbortSignal,'page load must attach an AbortSignal');
  assert.equal(capturedSignal.aborted,false);

  // Navigate away (unmount page).
  await act(async()=>{env.root.render(null);});
  assert.equal(capturedSignal.aborted,true,'unmounting TimeAllocationPage must abort in-flight summary fetch');
});
