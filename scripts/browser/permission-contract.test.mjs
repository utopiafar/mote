import assert from 'node:assert/strict';
import test from 'node:test';
import {buildZip,unpack} from './bundle-fixture.mjs';
import {manualGate,syntheticExtension} from './chromium-fixture.mjs';
import {allowSite,pair,session} from './popup-fixture.mjs';
import {article,articleUrl} from './site-fixtures.mjs';

// Keep the pre-click assertions after filling the real shipping popup.
test('request only: shipping popup requests only the loopback Central host on a first connection gesture',async t=>{
  const extension=await unpack(t,await buildZip(t));
  const {browser,link}=await session(t,extension);
  try{
    await browser.page(articleUrl,article());
    const popup=await browser.popup();
    const invite=await link.pairing();
    await popup.fill('textarea',JSON.stringify(invite));
    assert.deepEqual(await browser.grants(),[]);
    assert.equal(link.redemptions.length,0);
    await popup.request(/^(connect|pair|配对|连接)/i,'http://127.0.0.1/*');
    t.diagnostic('First Central request observed. Native grant is a separate check.');
  }finally{await browser.close();}
});

test('synthetic: pairing enables only Central before the popup requests one exact site',
  t=>firstSiteRequest(t,syntheticExtension));

test('manual native: with Central alone approved the shipping popup requests a single fresh site and has no prior access to its document',
  manualGate,t=>firstSiteRequest(t,unpack));

async function firstSiteRequest(t,load){
  const extension=await load(t,await buildZip(t));
  const {browser,link}=await session(t,extension);
  try{
    await browser.page(articleUrl,article());
    await pair(browser,link);
    assert.deepEqual(await browser.grants(),['http://127.0.0.1/*']);
    assert.deepEqual(await browser.background.evaluate('chrome.scripting.getRegisteredContentScripts()'),[]);
    assert.equal(link.attempts.length,0);
    // Checks the single-origin request on the toggle gesture and the resulting grant.
    await allowSite(browser,articleUrl);
  }finally{await browser.close();}
}
