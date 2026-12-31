import assert from 'node:assert/strict';
import test from 'node:test';
import {buildZip,fixtureOrigin,unpack} from './bundle-fixture.mjs';
import {manualGate,syntheticExtension} from './chromium-fixture.mjs';
import {action,allowSite,assertClean,pair,quiet,session,waitForRow} from './popup-fixture.mjs';
import {append,article,chats,message,switchConversation,thread} from './site-fixtures.mjs';
import {send} from './chat-render-fixture.mjs';

test('synthetic: foreground tails survive rapid same-document probes after an excluded thread',
  t=>journey(t,syntheticExtension));
test('manual native: foreground tails survive rapid same-document probes after an excluded thread',
  manualGate,t=>journey(t,unpack));

async function journey(t,load){
  const extension=await load(t,await buildZip(t));
  for(const site of chats)await t.test(site.name,{timeout:180_000},async inner=>{
    const {browser,link}=await session(inner,extension);
    try{
      const excluded=site.base+site.thread,active=site.base+'bef0';
      const tab=await browser.page(excluded,thread(site));
      await pair(browser,link);
      await allowSite(browser,excluded);
      await quiet(link);
      await action(browser,/exclude.*conversation|排除.*对话/i,/excluded|已排除/i);
      await switchConversation(tab,site,site.base+'ef01');
      await switchConversation(tab,site,excluded);
      await switchConversation(tab,site,active);
      await quiet(link);
      const cover=await browser.page(fixtureOrigin+'/inactive',article());
      assert.equal(await tab.evaluate('document.hidden'),true);
      await append(tab,message(site,'201','user','501','NEVER_ARCHIVE background prompt'));
      await append(tab,message(site,'202','assistant','501','NEVER_ARCHIVE background reply'));
      await quiet(link);
      await cover.close();
      await tab.focus();
      await send(tab,site,message(site,'203','user','502','First focused prompt'));
      const prompt=await waitForRow(link,row=>row.text==='First focused prompt','foreground user turn');
      assert.equal(prompt.uri,active);
      await append(tab,message(site,'204','assistant','502','Final foreground answer'));
      const answer=await waitForRow(link,row=>row.text==='Final foreground answer','foreground assistant turn');
      assert.equal(answer.uri,active);
      assert.equal(answer.providerMeta.browser.turnId,prompt.providerMeta.browser.turnId);
      assert.ok(answer.providerMeta.browser.order>prompt.providerMeta.browser.order);
      await switchConversation(tab,site,excluded);
      await quiet(link);
      await send(tab,site,message(site,'203','user','502','NEVER_ARCHIVE excluded after return'));
      await quiet(link);
      assert.equal((await link.rows()).length,2);
      assertClean(link);
    }finally{await browser.close();}
  });
}
