import assert from 'node:assert/strict';
import test from 'node:test';
import {parseConnectionInvitation} from '@mote/shared';
import {controlZip,fixtureOrigin,unpack} from './bundle-fixture.mjs';
import {chromium,eventually,manualGate,syntheticExtension} from './chromium-fixture.mjs';
import {endpoint} from './central-fixture.mjs';

test('control: a fresh MV3 popup requests exactly one optional origin on the Allow gesture',async t=>{
  const extension=await unpack(t,controlZip());
  const browser=await chromium(t,extension);
  try{
    await browser.page(fixtureOrigin+'/request','<article>Generated page</article>');
    const popup=await browser.popup();
    assert.deepEqual(await browser.grants(),[]);
    await popup.request(/^Allow$/,fixtureOrigin+'/*');
    t.diagnostic('Request only. Confirmation and grant are checked separately.');
  }finally{await browser.close();}
});

test('synthetic: dialog double requires an armed click, supports denial, grants one origin and removes it',async t=>{
  const origin=fixtureOrigin+'/*';
  const extension=await syntheticExtension(t,controlZip(),{control:true});
  const browser=await chromium(t,extension);
  try{
    await browser.page(fixtureOrigin+'/generated','<article>Generated page</article>');
    assert.deepEqual(await browser.nativeGrants(),[origin]);
    // Even a click with activation has no implicit synthetic consent.
    const unarmed=await browser.popup();
    await unarmed.click(/^Allow$/);
    await eventually(()=>unarmed.js('document.querySelector("output").textContent==="denied"'),'unarmed request rejected');
    await unarmed.dismiss();
    assert.deepEqual(await browser.grants(),[]);
    const popup=await browser.popup();
    await popup.request(/^Allow$/,origin,false);
    await eventually(()=>popup.js('document.querySelector("output").textContent==="denied"'),'synthetic denial');
    assert.deepEqual(await browser.grants(),[]);
    await popup.request(/^Allow$/,origin,true);
    await eventually(()=>popup.js('document.querySelector("output").textContent==="granted"'),'synthetic grant');
    assert.deepEqual(await browser.grants(),[origin]);
    const remove='import(chrome.runtime.getURL("fixture-permissions.js")).then(({permissions})=>permissions.remove('
      +JSON.stringify({origins:[origin]})+'))';
    assert.equal(await popup.js(remove),true);
    assert.deepEqual(await browser.grants(),[]);
    assert.deepEqual(await browser.nativeGrants(),[origin],'the double never changes Chrome permissions');
  }finally{await browser.close();}
});

test('manual native: real Chromium runs a local MV3 popup, grants only the clicked origin and revokes access',manualGate,async t=>{
  const extension=await unpack(t,controlZip());
  const browser=await chromium(t,extension);
  try{
    const origin=fixtureOrigin+'/*';
    const tab=await browser.page(fixtureOrigin+'/generated','<article>visible<span hidden>hidden</span></article>');
    assert.deepEqual(await browser.grants(),[]);
    const popup=await browser.popup();
    await popup.request(/^Allow$/,origin);
    await eventually(()=>popup.js('document.querySelector("output").textContent==="granted"'),'Chrome optional host grant',60_000);
    assert.deepEqual(await browser.grants(),[origin]);
    await popup.dismiss();
    await tab.focus();
    const js=browser.background.evaluate;
    const read='(async()=>{const [tab]=await chrome.tabs.query({active:true,lastFocusedWindow:true});'
      +'try{const [result]=await chrome.scripting.executeScript({target:{tabId:tab.id},func:()=>document.body.innerText});'
      +'return result.result;}catch{return null;}})()';
    assert.equal(await js(read),'visible');
    assert.equal(await js('chrome.permissions.remove({origins:['+JSON.stringify(origin)+']})'),true);
    assert.deepEqual(await browser.grants(),[]);
    await browser.page(fixtureOrigin+'/again','<article>another visible page</article>');
    assert.equal(await js(read),null);
  }finally{await browser.close();}
});

test('control: real Central receives a generated revision once through the faulty link and verifies its replay',async t=>{
  const link=await endpoint(t);
  const {deviceId,sourceId,serverUrl}=link;
  const {code}=parseConnectionInvitation((await link.pairing()).uri);
  const post=async(path,data,token,method='POST')=>{
    const response=await fetch(serverUrl+path,{method,redirect:'error',body:JSON.stringify(data),
      headers:{'content-type':'application/json','x-mote-ingress-version':'2',...(token?{authorization:'Bearer '+token}:{})}});
    assert.equal(response.status,200);
    return response.json();
  };
  const grant=await post('/api/connections/redeem',{code,deviceId,platform:'other',deviceName:'Generated control'});
  assert.equal(grant.scope,'collector');
  await post('/api/sources',{id:sourceId,deviceId,kind:'custom',name:'Control',platform:'import',initialSync:'new_only'},grant.token);
  const article={kind:'event',externalId:'article',revision:'1',observedAt:new Date().toISOString(),layer:'snapshot',
    title:'Generated article',uri:fixtureOrigin+'/control',text:'Generated excerpt'};
  const send=()=>post('/api/sources/'+sourceId+'/items',article,grant.token,'PUT');
  link.setMode('offline');
  await assert.rejects(send(),/fetch failed/);
  assert.equal((await link.rows()).length,0);
  link.setMode('mismatch');
  const first=await send();
  assert.notEqual(first.receipt.revision,article.revision);
  assert.equal((await link.rows())[0].revision,article.revision);
  link.setMode('hold');
  const late=send();
  try{await eventually(link.held,'held response');}finally{link.setMode('online');}
  const replay=await late;
  assert.deepEqual(replay.receipt,{...link.receipts[0],duplicate:true});
  assert.equal((await link.history(article)).length,1);
  assert.equal((await link.organize()).length,1);
});
