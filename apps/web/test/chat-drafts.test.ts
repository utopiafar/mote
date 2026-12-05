import test from 'node:test';
import assert from 'node:assert/strict';
import type {Api} from '../src/api';
import {associateChatScope,chatTabs,clearChatReloadDraft,hydrateChatScope,persistChatTab,preserveChatForLanguageReload,unsentDrafts} from '../src/plugins/ask/chat-drafts';
import {queryRecovery} from '../src/plugins/ask/query-recovery';
test('explicit language reload preserves one draft only for its authenticated view scope and logout clears the bridge',()=>{
 const prior=Object.getOwnPropertyDescriptor(globalThis,'sessionStorage'),data=new Map<string,string>(),storage={getItem:(key:string)=>data.get(key)??null,setItem:(key:string,value:string)=>data.set(key,value),removeItem:(key:string)=>data.delete(key)};Object.defineProperty(globalThis,'sessionStorage',{value:storage,configurable:true});
 try{const first={} as Api,after={} as Api,other={} as Api;associateChatScope(first,'generated-owner-a');const saved={question:'Generated private unsent question',attachments:[{id:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',name:'generated.png',mimeType:'image/png'}]};unsentDrafts.set(first,saved);assert.equal(preserveChatForLanguageReload(first),true);assert.equal(data.size,1);associateChatScope(after,'generated-owner-a');assert.deepEqual(unsentDrafts.get(after),saved);assert.equal(data.size,0);associateChatScope(other,'generated-owner-a');assert.equal(unsentDrafts.has(other),false,'the bridge is consumed exactly once');assert.equal(preserveChatForLanguageReload(first),true);associateChatScope(other,'generated-owner-b');assert.equal(unsentDrafts.has(other),false,'another view never inherits private text or IDs');assert.equal(data.size,0);preserveChatForLanguageReload(first);clearChatReloadDraft();associateChatScope({} as Api,'generated-owner-a');assert.equal(data.size,0);
 const noScope={} as Api;unsentDrafts.set(noScope,saved);assert.equal(preserveChatForLanguageReload(noScope),false,'reload must stop if the draft cannot be bound to a session');assert.deepEqual(unsentDrafts.get(noScope),saved);
 }finally{if(prior)Object.defineProperty(globalThis,'sessionStorage',prior);else Reflect.deleteProperty(globalThis,'sessionStorage');}
});

test('deferred chat tab hydration validates supplement and pending recovery on load and discards invalid payloads',()=>{
 const prior=Object.getOwnPropertyDescriptor(globalThis,'sessionStorage'),data=new Map<string,string>(),storage={getItem:(key:string)=>data.get(key)??null,setItem:(key:string,value:string)=>data.set(key,value),removeItem:(key:string)=>data.delete(key)};Object.defineProperty(globalThis,'sessionStorage',{value:storage,configurable:true});
 try{
  const source={} as Api,restored={} as Api,cleared={} as Api,corrupt={} as Api;
  const conversationId='11111111-1111-4111-8111-111111111111';
  const requestId='22222222-2222-4222-8222-222222222222';
  const taskId='33333333-3333-4333-8333-333333333333';
  const question='Generated recovery question';
  const body=JSON.stringify({clientRequestId:requestId,conversationId,question,scope:{kind:'all'}});
  associateChatScope(source,'generated-owner-hydrate');
  chatTabs.set(source,{
   position:{conversationId,atEnd:true,top:42},
   supplement:{id:taskId,goal:'Generated task goal',scope:{kind:'all'}} as NonNullable<ReturnType<typeof chatTabs.get>>['supplement'],
  });
  queryRecovery.set(source,{kind:'owned',id:requestId,conversationId,body,question,attachments:[],draftVersion:2,contextVersion:1,unknown:false});
  persistChatTab(source);

  associateChatScope(restored,'generated-owner-hydrate');
  assert.deepEqual(chatTabs.get(restored)?.position,{conversationId,atEnd:true,top:42});
  assert.equal(chatTabs.get(restored)?.supplement,undefined,'supplement stays deferred until Chat hydrates');
  assert.equal(queryRecovery.get(restored),undefined,'pending query stays deferred until Chat hydrates');

  hydrateChatScope(restored);
  assert.equal(chatTabs.get(restored)?.supplement?.id,taskId);
  assert.deepEqual(chatTabs.get(restored)?.supplement?.scope,{kind:'all'});
  assert.equal(queryRecovery.get(restored)?.id,requestId);
  assert.equal(queryRecovery.get(restored)?.unknown,true);

  // Clearing the scope before hydration drops queued restore payloads.
  associateChatScope(cleared,'generated-owner-hydrate');
  clearChatReloadDraft(cleared);
  hydrateChatScope(cleared);
  assert.equal(chatTabs.get(cleared)?.supplement,undefined);
  assert.equal(queryRecovery.get(cleared),undefined);

  // Malformed scope and mismatched pending body are silently rejected.
  data.set('mote.chat-tab.v1',JSON.stringify({
   scope:'generated-owner-corrupt',
   supplement:{id:taskId,goal:'Bad scope',scope:{kind:'invalid-kind'}},
   pending:{kind:'owned',id:requestId,conversationId,body:JSON.stringify({clientRequestId:requestId,conversationId,question:'Different question',scope:{kind:'all'}}),question,attachments:[],draftVersion:1,contextVersion:1},
   versions:{draftVersion:1,contextVersion:1},
  }));
  associateChatScope(corrupt,'generated-owner-corrupt');
  hydrateChatScope(corrupt);
  assert.equal(chatTabs.get(corrupt)?.supplement,undefined);
  assert.equal(queryRecovery.get(corrupt),undefined);
 }finally{if(prior)Object.defineProperty(globalThis,'sessionStorage',prior);else Reflect.deleteProperty(globalThis,'sessionStorage');}
});
