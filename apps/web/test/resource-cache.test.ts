import test from 'node:test';
import assert from 'node:assert/strict';
import type {Api} from '../src/api.js';
import {resources} from '../src/resource-cache.js';
import {OperationFeed} from '../src/plugins/work/operation-feed.js';
const turn=()=>new Promise<void>(resolve=>setImmediate(resolve));
function fake(){const calls:{path:string;signal:AbortSignal;resolve:(v:unknown)=>void;reject:(e:unknown)=>void}[]=[];const api={request:(path:string,init:any)=>new Promise((resolve,reject)=>calls.push({path,signal:init.signal,resolve,reject}))} as Api;return {api,calls};}
test('shared read cache deduplicates subscribers, fences stale refreshes and isolates sessions',async()=>{
 const {api,calls}=fake(),resource=resources(api).get<{n:number}>('/api/operations');const off=resource.subscribe(()=>{}),second=resource.subscribe(()=>{});assert.equal(calls.length,1);
 resource.refresh();assert.equal(calls[0].signal.aborted,true);calls[1].resolve({n:2});await turn();calls[0].resolve({n:1});await turn();assert.equal(resource.getSnapshot().data!.n,2);
 second();assert.equal(resource.observed,true);resource.refresh();off();assert.equal(calls[2].signal.aborted,true);calls[2].resolve({n:3});await turn();assert.equal(resource.getSnapshot().data!.n,2);
 const again=resource.subscribe(()=>{});assert.equal(calls.length,4);calls[3].resolve({n:4});await turn();again();assert.equal(resource.getSnapshot().data!.n,4);
 const other=fake();assert.equal(resources(other.api).get('/api/operations').getSnapshot().data,undefined);
});
test('failed cache reads retain prior data and remain retryable without a request loop',async()=>{
 const {api,calls}=fake(),resource=resources(api).get('/api/operations'),off=resource.subscribe(()=>{});calls[0].resolve({value:1});await turn();resource.refresh();calls[1].reject(Error('offline'));await turn();assert.deepEqual(resource.getSnapshot().data,{value:1});assert.equal(resource.getSnapshot().loading,false);assert.equal(calls.length,2);resource.refresh();calls[2].resolve({value:2});await turn();assert.equal(resource.getSnapshot().error,undefined);off();
});
test('change subscription refreshes affected active resources and stops after last observer',async()=>{
 const {api,calls}=fake(),cache=resources(api),list=cache.get('/api/operations'),detail=cache.get('/api/operations/file%3Aa'),other=cache.get('/api/operations/file%3Ab');
 const offs=[list,detail,other].map(resource=>resource.subscribe(()=>{}));for(const call of calls)call.resolve({});await turn();
 const feed=new OperationFeed(api,5),off=feed.subscribe(()=>{}),second=feed.subscribe(()=>{});assert.equal(calls.length,4);calls[3].resolve({ids:['file:a'],cursor:12,hasMore:false,reset:false});await turn();assert.deepEqual(calls.slice(4).map(c=>c.path).sort(),['/api/operations','/api/operations/file%3Aa']);for(const call of calls.slice(4))call.resolve({});await turn();
 second();off();offs.forEach(off=>off());const count=calls.length;await new Promise(r=>setTimeout(r,20));assert.equal(calls.length,count);
});

test('revocation and deletion remove cached evidence while transport failures retain prior data',async()=>{
 const {ApiError}=await import('../src/api.js');
 for(const status of [401,403,404,410]){const {api,calls}=fake(),resource=resources(api).get('/api/captures/generated'),off=resource.subscribe(()=>{});calls[0].resolve({text:'generated original'});await turn();resource.refresh();calls[1].reject(new ApiError('unavailable',status));await turn();assert.equal(resource.getSnapshot().data,undefined);assert.equal(resource.getSnapshot().error instanceof ApiError,true);off();}
});
test('operation changes invalidate the shared domain resources without touching unrelated settings',async()=>{
 const {affectedResource}=await import('../src/plugins/work/operation-feed.js');
 const kinds={memory:['/api/memories?limit=30','/api/memory-jobs/x','/api/context-trees','/api/context-trees/auto.x/nodes/n1'],file:['/api/files/id','/api/source-items?sourceId=x'],capture:['/api/capture-browser/id','/api/captures?limit=30','/api/insights?limit=30','/api/insights/saved-result'],import:['/api/imports/id','/api/memories?limit=30'],query:['/api/query-runs/id','/api/conversations/id'],insight:['/api/insight-runs/id','/api/insights']};
 for(const [kind,paths] of Object.entries(kinds)){for(const path of paths)assert.equal(affectedResource(path,new Set([kind+':x']),false),true,path);assert.equal(affectedResource('/api/model-settings',new Set([kind+':x']),false),false);}
 assert.equal(affectedResource('/api/context-trees',new Set(['workflow:x']),false),true);assert.equal(affectedResource('/api/context-trees',new Set(['context-trees:x']),false),true);assert.equal(affectedResource('/api/context-trees',new Set(['capture:x']),false),false);assert.equal(affectedResource('/api/context-trees',new Set(['insight:x']),false),false);assert.equal(affectedResource('/api/context-trees',new Set(['plugin-check:x']),false),false);
 assert.equal(affectedResource('/api/memories',new Set(['query:x']),false),false);assert.equal(affectedResource('/api/memory-jobs/x',new Set(),true),true);
});
test('reopening an unobserved detail revalidates its immutable ref after external deletion',async()=>{
 const {ApiError}=await import('../src/api.js'),{api,calls}=fake(),resource=resources(api).get('/api/capture-browser/generated');let off=resource.subscribe(()=>{});calls[0].resolve({text:'old original'});await turn();off();off=resource.subscribe(()=>{});assert.equal(calls.length,2);calls[1].reject(new ApiError('deleted',404));await turn();assert.equal(resource.getSnapshot().data,undefined);off();
});

test('only the fixed insight receipt collection skips capture and file hints; reports and reset retain revalidation',async()=>{
 const {affectedResource}=await import('../src/plugins/work/operation-feed.js');
 for(const path of ['/api/insight-runs','/api/insight-runs?limit=20']){
  for(const kind of ['capture','file'])assert.equal(affectedResource(path,new Set([kind+':generated']),false),false,path+' '+kind);
  for(const kind of ['insight','workflow','import'])assert.equal(affectedResource(path,new Set([kind+':generated']),false),true,path+' '+kind);
  assert.equal(affectedResource(path,new Set(),true),true,'a lost cursor still refreshes receipts');
  assert.equal(affectedResource(path,new Set(['capture:generated','insight:generated']),false),true,'mixed batches retain insight updates');
 }
 for(const path of ['/api/insight-runs/generated','/api/insight-runs/generated?detail=1','/api/insights','/api/insights/generated'])for(const kind of ['capture','file'])assert.equal(affectedResource(path,new Set([kind+':generated']),false),true,path+' '+kind);
});

test('imperative page reads share a generation and cancel independently of another observer',async()=>{
 const {readResource}=await import('../src/resource-cache.js');const {api,calls}=fake(),one=new AbortController(),two=new AbortController();
 const a=readResource<{n:number}>(api,'/api/generated',one.signal),b=readResource<{n:number}>(api,'/api/generated',two.signal);assert.equal(calls.length,1);const rejected=assert.rejects(a,{name:'AbortError'});one.abort();await rejected;assert.equal(calls[0].signal.aborted,false);calls[0].resolve({n:2});assert.deepEqual(await b,{n:2});
 const c=new AbortController(),pending=readResource(api,'/api/generated',c.signal),cancelled=assert.rejects(pending,{name:'AbortError'});c.abort();await cancelled;assert.equal(calls[1].signal.aborted,true);calls[1].resolve({n:3});await turn();assert.deepEqual(resources(api).get('/api/generated').getSnapshot().data,{n:2});
});
test('shared polling performs one refresh for multiple readers, pauses while hidden and stops when detached',async t=>{
 const {api,calls}=fake(),resource=resources(api).get('/api/connector');const off1=resource.subscribe(()=>{}),off2=resource.subscribe(()=>{}),poll1=resource.poll(250),poll2=resource.poll(250);calls[0].resolve({});await turn();await new Promise(r=>setTimeout(r,270));assert.equal(calls.length,2);calls[1].resolve({});await turn();const before=Object.getOwnPropertyDescriptor(globalThis,'document');Object.defineProperty(globalThis,'document',{value:{hidden:true},configurable:true});t.after(()=>{if(before)Object.defineProperty(globalThis,'document',before);else Reflect.deleteProperty(globalThis,'document');});await new Promise(r=>setTimeout(r,270));assert.equal(calls.length,2,'Hidden views do not poll');off1();poll1();off2();poll2();await new Promise(r=>setTimeout(r,270));assert.equal(calls.length,2);
});

test('one-second invalidations cannot starve two-second reads and coalesce to one follow-up',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const calls:{signal:AbortSignal}[]=[],observed:number[]=[];
 const api={request:(_path:string,init:{signal:AbortSignal})=>new Promise(resolve=>{const version=calls.push({signal:init.signal});setTimeout(()=>resolve({version}),2000);})} as Api;
 const resource=resources(api).get<{version:number}>('/api/operations');
 const off=resource.subscribe(()=>{const value=resource.getSnapshot().data?.version;if(value&&observed.at(-1)!==value)observed.push(value);});
 t.mock.timers.tick(1000);resource.invalidate();resource.invalidate();assert.equal(calls.length,1);assert.equal(calls[0].signal.aborted,false);
 const second=resource.subscribe(()=>{});assert.equal(calls.length,1,'A new observer also shares the dirty in-flight read');
 t.mock.timers.tick(1000);await turn();assert.deepEqual(observed,[1]);assert.equal(calls.length,2);
 resource.invalidate();t.mock.timers.tick(1000);resource.invalidate();assert.equal(calls[1].signal.aborted,false);
 t.mock.timers.tick(1000);await turn();assert.deepEqual(observed,[1,2]);assert.equal(calls.length,3);
 off();second();assert.equal(calls[2].signal.aborted,true);t.mock.timers.tick(2000);await turn();assert.deepEqual(observed,[1,2]);assert.equal(calls.length,3);
});

test('dirty in-flight reads keep scope and authenticated-session cancellation fences',async()=>{
 const old=fake(),fresh=fake(),a=resources(old.api).get('/api/captures?scope=a'),b=resources(fresh.api).get('/api/captures?scope=b');
 const off=a.subscribe(()=>{});a.invalidate();off();assert.equal(old.calls[0].signal.aborted,true);
 const stop=b.subscribe(()=>{});old.calls[0].resolve({secret:'old session'});fresh.calls[0].resolve({value:'current session'});await turn();
 assert.equal(a.getSnapshot().data,undefined);assert.deepEqual(b.getSnapshot().data,{value:'current session'});assert.equal(old.calls.length,1);stop();
});

test('nav-managed collections survive tab-switch unmount without refetching until their revision changes, while untracked browse/detail endpoints always revalidate',async()=>{
 const {invalidateNavigationResources}=await import('../src/resource-cache.js');
 const {api,calls}=fake(),cache=resources(api);
 cache.setNavManaged(true);
 const timeline=cache.get<{page:number}>('/api/capture-browser/timeline?limit=24');
 const browse=cache.get<{page:number}>('/api/library/browse?limit=24');
 const memories=cache.get<{items:unknown[]}>('/api/memories?includeStale=false');
 const detail=cache.get<{id:string}>('/api/capture-browser/11111111-1111-4111-8111-111111111111');
 const offTimeline=timeline.subscribe(()=>{});
 const offBrowse=browse.subscribe(()=>{});
 const offMemories=memories.subscribe(()=>{});
 const offDetail=detail.subscribe(()=>{});
 assert.equal(calls.length,4);
 calls[0].resolve({page:1});
 calls[1].resolve({page:10});
 calls[2].resolve({items:[{id:'m1'}]});
 calls[3].resolve({id:'d1'});
 await turn();
 offTimeline();
 offBrowse();
 offMemories();
 offDetail();

 // Re-subscribing to a NavState-tracked collection reuses cached data with zero extra reads.
 const offTimelineAgain=timeline.subscribe(()=>{});
 assert.equal(calls.length,4,'nav-managed collection must not refetch when revision is unchanged');
 assert.deepEqual(timeline.getSnapshot().data,{page:1});
 offTimelineAgain();

 // Re-subscribing to /api/library/browse, /api/memories (status-only staleness),
 // or a single-item detail endpoint always revalidates.
 const offBrowseAgain=browse.subscribe(()=>{});
 assert.equal(calls.length,5,'browse collection must revalidate while material publications bypass changes.seq');
 calls[4].resolve({page:11});
 await turn();
 offBrowseAgain();

 const offMemoriesAgain=memories.subscribe(()=>{});
 assert.equal(calls.length,6,'memories list must revalidate because evidence invalidation can flip status without incrementing version');
 calls[5].resolve({items:[]});
 await turn();
 offMemoriesAgain();

 const offDetailAgain=detail.subscribe(()=>{});
 assert.equal(calls.length,7,'detail endpoints must still revalidate on reopen');
 calls[6].resolve({id:'d1-fresh'});
 await turn();
 offDetailAgain();

 // When NavState reports a library revision change while unmounted, next subscribe refetches.
 const base={revisions:{library:'l1',cards:'c1',commitments:'k1',matters:'m1',memory:'mem1',sources:'s1',plugins:'p1'},badges:{ideas:0,connections:false}};
 const next={...base,revisions:{...base.revisions,library:'l2'}};
 invalidateNavigationResources(api,base,next);
 const offAfterRevision=timeline.subscribe(()=>{});
 assert.equal(calls.length,8,'changed library revision must invalidate unobserved collection');
 calls[7].resolve({page:2});
 await turn();
 assert.deepEqual(timeline.getSnapshot().data,{page:2});
 offAfterRevision();

 // Disabling navManaged restores eager revalidation on unmount/remount.
 cache.setNavManaged(false);
 const offUnmanaged=timeline.subscribe(()=>{});
 assert.equal(calls.length,8);
 offUnmanaged();
 const offUnmanagedAgain=timeline.subscribe(()=>{});
 assert.equal(calls.length,9,'unmanaged cache must revalidate after unmount');
 calls[8].resolve({page:3});
 await turn();
 offUnmanagedAgain();
});

test('Resource reuses cached data on 304 via requestConditional, drops ETag on retire/revocation, and plugins revision invalidates features',async t=>{
 const {ApiError,createApi}=await import('../src/api.js');
 const {invalidateNavigationResources}=await import('../src/resource-cache.js');
 const sentEtags:(string|undefined)[]=[];
 let mode:'v1'|'304'|'v2'|'403'='v1';
 const api={
  request:async()=>{throw Error('requestConditional should be used when available');},
  requestConditional:async(_path:string,init?:RequestInit&{etag?:string})=>{
   sentEtags.push(init?.etag);
   if(mode==='403')throw new ApiError('forbidden',403);
   if(mode==='304')return {status:304 as const,etag:'W/"e1"'};
   if(mode==='v2')return {status:200 as const,data:{revision:2},etag:'W/"e2"'};
   return {status:200 as const,data:{revision:1},etag:'W/"e1"'};
  },
 } as unknown as Api;

 const cache=resources(api),features=cache.get<{revision:number}>('/api/features'),descriptor=cache.get<{revision:number}>('/api/library/descriptor');
 const offFeatures=features.subscribe(()=>{}),offDesc=descriptor.subscribe(()=>{});
 await turn();
 const firstRef=features.getSnapshot().data;
 assert.deepEqual(firstRef,{revision:1});
 assert.equal(features.getSnapshot().settled,1);
 assert.deepEqual(sentEtags,[undefined,undefined]);

 // 304 keeps exact object reference, advances settled, and sends stored ETag.
 mode='304';
 features.refresh();
 await turn();
 assert.equal(features.getSnapshot().data,firstRef,'304 must preserve cached object reference');
 assert.equal(features.getSnapshot().settled,2,'304 must advance settled so post-invalidation guards unblock');
 assert.equal(sentEtags.at(-1),'W/"e1"');

 // Plugins revision change invalidates /api/features and /api/library/descriptor.
 mode='v2';
 const base={revisions:{library:'l1',cards:'c1',commitments:'k1',matters:'m1',memory:'mem1',sources:'s1',plugins:'p1'},badges:{ideas:0,connections:false}};
 invalidateNavigationResources(api,base,{...base,revisions:{...base.revisions,plugins:'p2'}});
 await turn();
 assert.deepEqual(features.getSnapshot().data,{revision:2});
 assert.deepEqual(descriptor.getSnapshot().data,{revision:2});

 // Retire drops stored ETag so the next refresh is unconditional.
 features.invalidate(true);
 await turn();
 assert.equal(sentEtags.at(-1),undefined,'retire must drop stored ETag');

 // Revocation (403) clears both cached data and stored ETag.
 mode='403';
 features.refresh();
 await turn();
 assert.equal(features.getSnapshot().data,undefined);
 mode='v1';
 features.refresh();
 await turn();
 assert.equal(sentEtags.at(-1),undefined,'403 revocation must clear stored ETag');
 offFeatures();offDesc();

 // Wire-level createApi.requestConditional forwards If-None-Match and decodes 200 vs 304.
 const seenHeaders:Record<string,string>[]=[];
 let wireCall=0;
 t.mock.method(globalThis,'fetch',async(_url:unknown,init?:RequestInit)=>{
  seenHeaders.push((init?.headers??{}) as Record<string,string>);
  if(++wireCall===1)return new Response(JSON.stringify({ok:true}),{status:200,headers:{'content-type':'application/json',ETag:'W/"wire-1"'}});
  return new Response(null,{status:304,headers:{ETag:'W/"wire-1"'}});
 });
 const realApi=createApi({token:'generated-owner-token'});
 const r1=await realApi.requestConditional<{ok:boolean}>('/api/features');
 assert.deepEqual(r1,{status:200,data:{ok:true},etag:'W/"wire-1"'});
 assert.equal(seenHeaders[0]!['If-None-Match'],undefined);
 const r2=await realApi.requestConditional<{ok:boolean}>('/api/features',{etag:r1.etag});
 assert.deepEqual(r2,{status:304,etag:'W/"wire-1"'});
 assert.equal(seenHeaders[1]!['If-None-Match'],'W/"wire-1"');
});

test('OperationFeed.refresh clears backoff error immediately and /api/conversations/main only invalidates on reset',async t=>{
 const {affectedResource}=await import('../src/plugins/work/operation-feed.js');
 for(const kind of ['query','capture','file','import'])assert.equal(affectedResource('/api/conversations/main',new Set([kind+':generated']),false),false,'main identity does not change on '+kind);
 assert.equal(affectedResource('/api/conversations/main',new Set(),true),true,'main identity still refreshes on reset');

 t.mock.timers.enable({apis:['setTimeout']});
 const {api,calls}=fake();
 const feed=new OperationFeed(api,1500);
 const snapshots:unknown[]=[];
 const off=feed.subscribe(()=>{snapshots.push(feed.getSnapshot());});
 assert.equal(calls.length,1);
 calls[0].reject(new Error('temporary feed error'));
 await turn();
 assert.ok(feed.getSnapshot() instanceof Error);

 // Calling refresh before the 3s backoff expires clears error and starts an immediate poll.
 feed.refresh();
 assert.equal(feed.getSnapshot(),undefined);
 assert.equal(calls.length,2);
 calls[1].resolve({ids:[],cursor:5,hasMore:false,reset:false});
 await turn();
 assert.equal(feed.getSnapshot(),undefined);
 off();
});
