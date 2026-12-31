import assert from 'node:assert/strict';
import test from 'node:test';
import {buildZip,unpack} from './bundle-fixture.mjs';
import {manualGate,syntheticExtension} from './chromium-fixture.mjs';
import {acknowledged,allowSite,assertClean,pair,quiet,session,waitForRow} from './popup-fixture.mjs';
import {append,chats,message,thread} from './site-fixtures.mjs';
import {send} from './chat-render-fixture.mjs';

test('synthetic: finalized messages retain their Browser origin through search and citation readback',
  t=>discovery(t,syntheticExtension));

test('manual native: permissioned finalized messages retain their Browser origin from the shipping ZIP through search and citation readback',
  manualGate,t=>discovery(t,unpack));

// Both modes exercise the same real Central search and evidence read routes.
async function discovery(t,load){
  const extension=await load(t,await buildZip(t));
  const mode=extension.synthetic?'synthetic: ':'manual native: ';
  for(const site of chats)await t.test(mode+site.name,{timeout:180_000},async inner=>{
    const {browser,link}=await session(inner,extension);
    try{
      const url=site.base+site.thread,tab=await browser.page(url,thread(site));
      await pair(browser,link);
      await allowSite(browser,url);
      await quiet(link);
      await send(tab,site,message(site,'210','user','140','How does a violet lens work?'));
      const prompt=await waitForRow(link,row=>row.providerMeta.browser.role==='user','prompt');
      await append(tab,message(site,'211','assistant','140','Opalglass transmits a synthetic spectrum.'));
      const answer=await waitForRow(link,row=>row.text.includes('Opalglass'),'assistant');
      await acknowledged(browser);
      const inventory=await link.organize();
      await link.central.service.materials.index.tick();
      const {items}=await link.read('/api/context/search?query=Opalglass');
      assert.deepEqual(items.map(item=>item.id),[answer.captureId]);
      const opened=await link.central.owner('POST','/api/context/read',{refs:[items[0].ref]});
      assert.equal(opened.items[0].text,answer.text);
      assert.equal((await link.read('/api/capture-browser/'+answer.captureId)).provenance.uri,url);
      assert.equal(prompt.providerMeta.browser.turnId,answer.providerMeta.browser.turnId);
      assertClean(link);
      for(const result of [items[0],opened.items[0]]){
        assert.equal(result.origin.sourceId,link.sourceId);
        assert.equal(result.origin.sessionId,answer.providerMeta.browser.sessionId);
        assert.equal(result.origin.uri,url);
        assert.equal(result.origin.browser.role,'assistant');
        assert.equal(result.origin.browser.roleBasis,'unverified_page_label');
      }
      assert.equal(inventory.length,1,'one conversation in the owner feed');
    }finally{await browser.close();}
  });
}
