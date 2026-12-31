import assert from 'node:assert/strict';
import test from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';
import {buildZip,fixtureOrigin,unpack} from './bundle-fixture.mjs';
import {eventually,manualGate,syntheticExtension} from './chromium-fixture.mjs';
import {endpoint} from './central-fixture.mjs';
import {send} from './chat-render-fixture.mjs';
import {foreground,readingWindow} from './observation-fixture.mjs';
import {acknowledged,action,allowSite,assertClean,denySite,detach,failure,pair,quiet,requestConnection,session,storage,waitForRow} from './popup-fixture.mjs';
import {answers,append,article,articleUrl,chats,form,message,question,replace,secrets,switchConversation,thread} from './site-fixtures.mjs';

const withQuery=articleUrl+'?q=NEVER_ARCHIVE#NEVER_ARCHIVE';
const pause=/^pause|^暂停/i,resume=/^resume|^恢复|^继续/i;
const paused=/paused|已暂停/i,active=/active|running|connected|resumed|已恢复|已连接|采集中/i;
const unsupported=/unsupported|unrecognized|不支持|无法识别/i;
const receiptOf=(link,row)=>link.receipts.find(receipt=>receipt.id===row.captureId);

async function quietReading(tab,browser,link){
  const before=link.attempts.length;
  await tab.focus();
  await foreground(tab,readingWindow);
  assert.equal(link.attempts.length,before,'no write after a full foreground dwell');
  assert.ok(!(await storage(browser)).includes(secrets),'no protected text queued for replay');
}

// Share only the immutable ZIP bytes. Each path gets its own unpack and profiles.
let zip;
const shippingZip=t=>zip??=buildZip(t);

test('request only: unmodified shipping ZIP asks for loopback on Connect from a fresh profile',async t=>{
  const extension=await unpack(t,await shippingZip(t));
  const state=await session(t,extension);
  try{
    assert.deepEqual(await state.browser.nativeGrants(),[]);
    assert.equal(state.link.redemptions.length,0);
    await requestConnection(state.browser,state.link);
    t.diagnostic('Observed the real Connect request only. Native acceptance and pairing require the manual gate.');
  }finally{await state.close();}
});

test('synthetic: offline permission dialog → real MV3 popup and worker → scoped Central → owner readback',async t=>{
  const extension=await syntheticExtension(t,await shippingZip(t));
  await journeys(t,extension);
});

test('manual native: shipping ZIP → real MV3 popup → scoped Central → owner readback',manualGate,async t=>{
  const extension=await unpack(t,await shippingZip(t));
  await journeys(t,extension);
});

async function journeys(t,extension){
  const mode=extension.synthetic?'synthetic: ':'manual native: ';
  async function journey(name,run,options){
    await t.test(mode+name,{timeout:180_000},async inner=>{
      const state=await session(inner,extension,options);
      try{await run(state,inner);}finally{await state.close();}
    });
  }

  if(extension.synthetic)await journey('denying Connect leaves no app grant, redemption or collector',async({browser,link})=>{
    const {popup}=await requestConnection(browser,link,{decision:false});
    await popup.status(/denied|拒绝/i);
    assert.deepEqual(await browser.grants(),[]);
    assert.equal(link.redemptions.length,0);
    assert.equal((await link.inventory()).length,0);
    assert.equal(link.attempts.length,0);
    await popup.dismiss();
  });

  await journey('unpaired popup is localized, keyboard accessible and rejects an owner invitation',async({browser,link})=>{
    assert.deepEqual(await browser.grants(),[]);
    const popup=await browser.popup();
    await popup.status(/未连接|未配对/);
    assert.match(await popup.js('document.documentElement.lang'),/^zh/i);
    assert.ok(await popup.js('document.documentElement.scrollWidth<=innerWidth'));
    assert.ok(await popup.js('[...document.querySelectorAll("button")].every(b=>b.innerText.trim()||b.getAttribute("aria-label")||b.getAttribute("aria-labelledby"))'));
    assert.ok(await popup.js('[...document.querySelectorAll("input,textarea,button")].some(e=>e.getClientRects().length&&!e.disabled&&e.tabIndex>=0)'));
    await popup.dismiss();
    await pair(browser,link,{owner:true});
    await pair(browser,link);
    assert.equal(link.attempts.length,0);
  },{language:'zh-CN'});

  await journey('one selected site archives only visible article text, then pause, resume, site withdrawal and disconnect are distinct',async({browser,link})=>{
    const tab=await browser.page(withQuery,article());
    assert.deepEqual(await browser.grants(),[]);
    const credential=await pair(browser,link);
    assert.equal(link.attempts.length,0);
    if(extension.synthetic){
      await denySite(browser,withQuery);
      assert.deepEqual(await browser.background.evaluate('chrome.scripting.getRegisteredContentScripts()'),[]);
      assert.equal(link.attempts.length,0,'site denial must leave collection off');
    }
    await allowSite(browser,withQuery);
    const row=await waitForRow(link,row=>row.uri===articleUrl,'sanitized article');
    assert.equal(row.kind,'event');
    assert.equal(row.title,'Oriole mirror');
    assert.match(row.text,/Oriole telescope/);
    assert.equal(row.providerMeta.browser.kind,'article');
    assert.ok(row.providerMeta.browser.foregroundMs>0);
    const receipt=await eventually(()=>receiptOf(link,row),'source item receipt');
    assert.equal(receipt.externalId,row.externalId);
    assert.equal(receipt.revision,row.revision);
    await acknowledged(browser);
    const raw=await link.read('/api/capture-browser/'+row.captureId);
    assert.deepEqual(raw.provenance.providerMeta,row.providerMeta);
    const [{material}]=await link.organize();
    assert.equal(material.origin.sourceId,link.sourceId);
    const view=await link.read('/api/materials/'+material.id+'/source-view?revision='+material.revision);
    assert.ok(view.items.some(part=>part.text.includes('Oriole telescope')));
    await action(browser,pause,paused);
    await tab.navigate(fixtureOrigin+'/paused',article(secrets));
    await quietReading(tab,browser,link);
    await tab.navigate(fixtureOrigin+'/form',form);
    await action(browser,resume,active);
    await quietReading(tab,browser,link);
    await tab.navigate(fixtureOrigin+'/second',article('Kestrel'));
    await waitForRow(link,row=>row.text.includes('Kestrel'),'positive read after resume');
    await allowSite(browser,articleUrl,false);
    await tab.navigate(fixtureOrigin+'/withdrawn',article(secrets));
    await quietReading(tab,browser,link);
    await detach(browser);
    await eventually(async()=> (await link.inventory()).some(c=>c.id===credential.id&&c.revokedAt),'online disconnection revokes its own collector');
    assert.equal((await link.rows()).length,2,'Disconnection preserves archived history');
    assertClean(link);
  });

  await journey('only the visible Zhihu answer accumulates foreground time and each answer keeps its identity',async({browser,link})=>{
    const tab=await browser.page(question,answers);
    await pair(browser,link);
    await allowSite(browser,question);
    const first=await waitForRow(link,r=>r.text.includes('Foreground answer 51'),'first visible answer');
    assert.equal(first.providerMeta.browser.kind,'answer');
    assert.equal(first.providerMeta.browser.answerId,'51');
    assert.equal(first.uri,question+'/answer/51');
    assert.doesNotMatch(first.text,/answer 52/);
    const blocker=await browser.page(fixtureOrigin+'/idle',article(secrets));
    assert.equal(await tab.evaluate('document.hidden'),true);
    await tab.evaluate('document.querySelectorAll(".AnswerItem")[1].scrollIntoView()');
    await sleep(3200);
    assert.equal((await link.rows()).length,1);
    const start=Date.now();
    await blocker.close();
    await tab.focus();
    const second=await waitForRow(link,r=>r.text.includes('Foreground answer 52'),'second foreground answer');
    assert.equal(second.providerMeta.browser.answerId,'52');
    assert.equal(second.uri,question+'/answer/52');
    assert.notEqual(second.externalId,first.externalId);
    assert.ok(second.providerMeta.browser.foregroundMs>0&&second.providerMeta.browser.foregroundMs<=Date.now()-start+500);
    assert.equal((await link.rows()).length,2);
    assertClean(link);
  });

  for(const site of chats)await journey(site.name+' captures only confirmed new messages, edits and regenerations with stable session and turn order',async({browser,link})=>{
    const url=site.base+site.thread,tab=await browser.page(url,thread(site));
    await pair(browser,link);
    await allowSite(browser,url);
    await quiet(link);
    const same='Identical on both sides\n\n  第二行完整保留。';
    const add=(id,role,...rest)=>role==='user'?send(tab,site,message(site,id,role,...rest)):
      append(tab,message(site,id,role,...rest));
    await add('102','user','91',same);
    await add('103','assistant','91','NEVER_ARCHIVE partial',false);
    const user=await waitForRow(link,r=>r.providerMeta.browser.role==='user','completed user message before assistant');
    assert.equal(user.text,same);
    assert.equal(user.document.contentRole,'transcript');
    assert.equal((await link.rows()).length,1);
    await replace(tab,'103',message(site,'103','assistant','91',same));
    const reply=await waitForRow(link,r=>r.providerMeta.browser.role==='assistant','final assistant message');
    assert.equal(reply.text,same);
    assert.notEqual(reply.externalId,user.externalId);
    const u=user.providerMeta.browser,a=reply.providerMeta.browser;
    assert.equal(u.final,true);
    assert.equal(a.final,true);
    assert.equal(u.turnId,a.turnId);
    assert.equal(u.sessionId,a.sessionId);
    assert.ok(u.order<a.order);
    assert.equal((await link.rows()).length,2);
    const edit='Corrected visible user message';
    await replace(tab,'102',message(site,'102','user','91',edit));
    const changed=await waitForRow(link,r=>r.text===edit,'confirmed edit');
    assert.equal(changed.externalId,user.externalId);
    assert.notEqual(changed.revision,user.revision);
    assert.deepEqual((await link.history(user)).map(r=>r.text),[edit,same]);
    await replace(tab,'103',message(site,'104','assistant','91','Generated alternate answer'));
    const alternative=await waitForRow(link,r=>r.text==='Generated alternate answer','regeneration');
    assert.equal(alternative.providerMeta.browser.turnId,a.turnId);
    assert.notEqual(alternative.captureId,reply.captureId);
    await add('105','user','92',same);
    const repeated=await waitForRow(link,r=>r.text===same&&r.providerMeta.browser.role==='user','new identity with identical text');
    assert.notEqual(repeated.externalId,user.externalId);
    assert.notEqual(repeated.providerMeta.browser.turnId,u.turnId);
    assert.ok(repeated.providerMeta.browser.order>a.order);
    const before=link.attempts.length;
    const loaded=await tab.evaluate('document.body.innerHTML');
    await tab.navigate(url,loaded,true);
    await quiet(link);
    assert.equal(link.attempts.length,before,'Reload is not a new conversation');
    await action(browser,/exclude.*conversation|排除.*对话/i,/excluded|已排除/i);
    await add('106','user','93','NEVER_ARCHIVE excluded');
    await quiet(link);
    await switchConversation(tab,site,site.base+'99aa');
    await quiet(link);
    const other=await browser.page(fixtureOrigin+'/inactive',article(secrets));
    assert.equal(await tab.evaluate('document.hidden'),true);
    await add('107','assistant','94','NEVER_ARCHIVE background');
    await quiet(link);
    await other.close();
    await tab.focus();
    await add('108','user','95','New session after SPA navigation');
    const next=await waitForRow(link,r=>r.text.includes('New session after SPA'),'first new SPA message');
    assert.notEqual(next.providerMeta.browser.sessionId,u.sessionId);
    await switchConversation(tab,site,site.base+'ffff','<main>'+article(secrets)+'</main>');
    await quiet(link);
    const popup=await browser.popup();
    await popup.status(unsupported);
    await popup.dismiss();
    assertClean(link);
  });

  await journey('offline retry survives a cold worker restart and an incorrect receipt never declares success',async state=>{
    const {link}=state;
    await state.browser.page(articleUrl,article());
    await pair(state.browser,link);
    link.setMode('offline');
    await allowSite(state.browser,articleUrl);
    await eventually(()=>link.attempts.length,'first offline submission',35_000);
    const first=link.attempts[0].item;
    assert.equal((await link.rows()).length,0);
    const offline=await state.browser.popup();
    await offline.status(failure);
    assert.equal(await offline.js('!!document.querySelector("time[datetime]")'),false);
    await offline.dismiss();
    link.setMode('mismatch');
    await state.restart();
    await eventually(()=>link.receipts.length,'restart replay committed in Central',65_000);
    const popup=await state.browser.popup();
    await popup.status(failure);
    assert.equal(await popup.js('!!document.querySelector("time[datetime]")'),false,'HTTP 200 with mismatched revision is unverified');
    link.setMode('online');
    await popup.click(/retry|重试/i);
    await popup.dismiss();
    await eventually(()=>link.receipts.some(receipt=>receipt.duplicate),'verified duplicate reply');
    await acknowledged(state.browser);
    for(const call of link.attempts)assert.deepEqual(call.item,first);
    assert.equal((await link.rows()).length,1);
    assert.equal((await link.history(first)).length,1);
    assertClean(link);
  });

  const loss=extension.synthetic?'Simulated permission loss':'Chrome permission loss';
  await journey(loss+' and owner revocation stop collection without deleting the last verified original',async state=>{
    const {browser,link}=state;
    const tab=await browser.page(articleUrl,article('Retained'));
    const credential=await pair(browser,link);
    await allowSite(browser,articleUrl);
    const first=await waitForRow(link,r=>r.text.includes('Retained'),'initial permission');
    await acknowledged(browser);
    // Simulate the user withdrawing a host grant outside the Mote popup.
    assert.equal(await browser.withdraw(fixtureOrigin+'/*'),true);
    assert.ok(!(await browser.grants()).includes(fixtureOrigin+'/*'));
    await tab.navigate(fixtureOrigin+'/denied',article(secrets));
    await quietReading(tab,browser,link);
    await tab.navigate(fixtureOrigin+'/renewed',article('Renewed'));
    await allowSite(browser,articleUrl);
    await waitForRow(link,r=>r.text.includes('Renewed'),'explicit permission after withdrawal');
    await acknowledged(browser);
    await link.central.owner('DELETE','/api/connections/'+credential.id);
    await tab.navigate(fixtureOrigin+'/revoked',article('Revocation probe'));
    await eventually(link.unauthorized,'server revocation response',35_000);
    const popup=await browser.popup();
    await popup.status(/revoked|pair again|reconnect|已撤销|重新配对|重新连接/i);
    await popup.dismiss();
    const before=link.attempts.length;
    await state.restart();
    const blocked=await state.browser.page(fixtureOrigin+'/blocked',article(secrets));
    await quietReading(blocked,state.browser,link);
    assert.equal(link.attempts.length,before);
    assert.equal((await link.rows()).length,2);
    assert.equal((await link.read('/api/capture-browser/'+first.captureId)).ocrText,first.text);
    assertClean(link);
  });

  await journey('withdrawn queued data and late replies cannot cross a disconnect and new pairing',async(state,inner)=>{
    const {link,browser}=state;
    const tab=await browser.page(articleUrl,article('FirstVault'));
    await pair(browser,link);
    link.setMode('hold');
    await allowSite(browser,articleUrl);
    await eventually(link.held,'accepted but delayed revision',35_000);
    try{
      await allowSite(browser,articleUrl,false);
      await detach(browser);
    }finally{link.setMode('online');}
    const other=await endpoint(inner,'two');
    await tab.navigate(fixtureOrigin+'/next',article('SecondVault'));
    await pair(browser,other);
    const clean=await browser.popup();
    assert.equal(await clean.js('!!document.querySelector("time[datetime]")'),false);
    await clean.dismiss();
    assert.ok(!(await storage(browser)).includes('FirstVault'));
    other.setMode('offline');
    await allowSite(browser,articleUrl);
    await eventually(()=>other.attempts.length,'queued second vault item',35_000);
    await allowSite(browser,articleUrl,false);
    other.setMode('online');
    await state.restart();
    await state.browser.page(fixtureOrigin+'/third',article('FreshAllowed'));
    await allowSite(state.browser,articleUrl);
    await waitForRow(other,row=>row.text.includes('FreshAllowed'),'new opt-in still works');
    assert.equal((await other.rows()).length,1);
    assert.ok(other.attempts.filter(call=>call.mode==='online').every(call=>call.item.text.includes('FreshAllowed')));
    assert.ok(other.attempts.every(call=>!call.item.text.includes('FirstVault')));
    assert.equal((await link.rows()).length,1);
    assertClean(link);
    assertClean(other);
  });
}
