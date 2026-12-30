import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import React,{act} from 'react';
import {configureLocale} from '@mote/shared/i18n';
import {ApiError,type Api} from '../src/api.js';
import {EvidenceDialog} from '../src/shell-components.js';
import {GoalsPage} from '../src/plugins/assistant/GoalsPage.js';
import {advancedBrowser} from './advanced-web-contract.js';
import {calendarFixture,calendarSource,eventKey,eventName,instant,reminderPath,routinePath,scoped,selection} from '../../server/test/fixtures/proactive-calendar.js';

async function reader(t:TestContext,locale:'zh-CN'|'en',status:'confirmed'|'cancelled'){
 const central=await calendarFixture(t);
 const original=await central.sync('1','09:00:00',{status});
 const view=await advancedBrowser('http://127.0.0.1/#/library');
 const doc:Document=view.d;
 configureLocale(()=>locale);
 const writes:{path:string;payload:any}[]=[],errors:unknown[]=[];
 let pending=0;
 const api={
  request:async(path:string,init?:RequestInit)=>{
   pending++;
   try{
    const method=(init?.method??'GET') as Parameters<typeof central.request>[0];
    const payload=init?.body?JSON.parse(String(init.body)):undefined;
    if(method!=='GET')writes.push({path,payload});
    const response=await central.request(method,path,payload);
    if(response.statusCode>=400)throw new ApiError(response.body,response.statusCode);
    return response.json();
   }catch(error){errors.push(error);throw error;}
   finally{pending--;}
  },
  // This journey only reads the initial snapshot, with no live SSE connection.
  raw:async(path:string)=>{assert.equal(path,'/api/events');return new Response(null,{status:503});},
  setAgentTimeout:()=>{},
 } as unknown as Api;
 const settle=async()=>{
  // The event clock is frozen. Bound waiting for actual React/HTTP work by
  // monotonic time, including dependent reads such as feature inventory.
  const end=performance.now()+8_000;
  do{
   assert.ok(performance.now()<end,'the reader did not settle');
   await act(async()=>{await new Promise(resolve=>setTimeout(resolve,10));});
   if(errors.length)throw errors[0];
  }while(pending);
 };
 const open=async()=>{
  await view.render(React.createElement(EvidenceDialog,{api,id:'capture:'+original.id,onOpen(){},onClose(){},onDeleted(){}}));
  await settle();
  assert.equal(doc.querySelector('.evidence-heading h2')?.textContent,eventName,'real calendar original loaded');
  await act(async()=>doc.querySelector<HTMLButtonElement>('.reader-more-button')!.click());
  await settle();
 };
 const goals=async()=>{
  await view.render(React.createElement(GoalsPage,{api,onOpen(){}}));
  await settle();
 };
 const button=()=>Array.from(doc.querySelectorAll<HTMLButtonElement>('.reader-menu button')).find(element=>
  element.textContent?.trim()===(locale==='zh-CN'?'提前 15 分钟提醒我':'Remind me 15 minutes before'));
 const rules=async()=>(await central.api('GET',routinePath+'?'+scoped())).items;
 return {central,view,writes,open,goals,button,rules,settle};
}

for(const locale of ['zh-CN','en'] as const){
 test('Library → event → Goals → online alert | explicit intent, no companion text ('+locale+')',async t=>{
  const f=await reader(t,locale,'confirmed');
  try{
   await f.open();
   assert.equal(f.writes.length,0,'viewing, syncing or inspecting is not consent');
   assert.deepEqual(await f.rules(),[]);
   const start=f.button();
   assert.ok(start&&!start.disabled,'the owner needs a localized action on the actual event');
   await act(async()=>{start.click();start.click();});
   await f.settle();
   assert.equal(f.writes.length,1);
   const [{path,payload}]=f.writes;
   assert.equal(path,reminderPath);
   assert.deepEqual(payload.event,{sourceId:calendarSource,externalId:eventKey});
   assert.deepEqual(payload.trigger,{kind:'before-event',leadMinutes:15});
   assert.deepEqual(payload.scope,selection);
   const rules=await f.rules();
   assert.equal(rules.length,1);
   const [rule]=rules;
   assert.equal(rule.nextDue,instant('08:45:00'));
   assert.equal(rule.schedule.timeZone,'Asia/Shanghai');
   await f.goals();
   const row=f.view.d.querySelector('[data-routine-id="'+rule.id+'"]');
   assert.ok(row?.textContent?.includes(eventName));
   assert.equal(row.getAttribute('data-next-run'),rule.nextDue);
   assert.equal(row.querySelector('[role="switch"]')?.getAttribute('aria-checked'),'true');
   f.central.at('08:45:00');
   await f.central.poll();
   const [alert]=await f.central.notices();
   assert.ok(alert?.title.includes(eventName));
   assert.equal(alert.eligibleAt,rule.nextDue);
   await f.central.noPreparation();
  }finally{await f.view.close();}
 });
}

test('control | a cancelled event remains readable without an enabled reminder action',async t=>{
 const f=await reader(t,'zh-CN','cancelled');
 try{
  await f.open();
  assert.ok(!f.button()||f.button()!.disabled);
  assert.deepEqual(f.writes,[]);
  assert.deepEqual(await f.rules(),[]);
 }finally{await f.view.close();}
});
