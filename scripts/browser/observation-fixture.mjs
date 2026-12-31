import assert from 'node:assert/strict';
import test from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';
import {buildZip} from './bundle-fixture.mjs';
import {syntheticExtension} from './chromium-fixture.mjs';
import {allowSite,assertClean,pair,session,storage} from './popup-fixture.mjs';
import {secrets} from './site-fixtures.mjs';

// Reuse only the ZIP bytes. Each journey starts with no site selections,
// a new disposable profile, and its own loopback Central.
let zip;
export function journey(name,run){
  test('synthetic permission approval: '+name,{timeout:180_000},async t=>{
    const extension=await syntheticExtension(t,await (zip??=buildZip(t)));
    assert.equal(extension.synthetic,true);
    const state=await session(t,extension);
    try{await run(state);}finally{await state.close();}
  });
}

export async function start({browser,link},url,html){
  const tab=await browser.page(url,html);
  await pair(browser,link);
  await allowSite(browser,url);
  await tab.focus();
  return tab;
}

// Reading needs two seconds of *foreground* time plus adapter startup and
// sampling. Chat needs both initial baseline and a stable render interval.
export const readingWindow=3600;
export async function foreground(tab,ms=1600){
  const front=()=>tab.evaluate('document.hasFocus() && document.visibilityState==="visible"');
  assert.equal(await front(),true,'fixture must start in foreground');
  await sleep(ms);
  assert.equal(await front(),true,'fixture must remain in foreground');
}

export async function clean({link,browser}){
  assertClean(link);
  assert.ok(!(await storage(browser)).includes(secrets),'forbidden content in durable or session storage');
  for(const row of await link.rows()){
    assert.ok(!JSON.stringify(row).includes(secrets),'forbidden content on current source head');
    assert.ok(!JSON.stringify(await link.history(row)).includes(secrets),'forbidden earlier revision');
  }
}
