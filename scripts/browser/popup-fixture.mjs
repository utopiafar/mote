import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {parseConnectionInvitation} from '@mote/shared';
import {chromium,eventually} from './chromium-fixture.mjs';
import {endpoint} from './central-fixture.mjs';
import {secrets} from './site-fixtures.mjs';

const centralGrant='http://127.0.0.1/*';
const invitationField='textarea:not([readonly]), input[type=text], input[type=password]';
const connect=/^(?:connect|pair|连接|配对)/i;
const disconnect=/^(?:disconnect|断开)/i;
const siteToggle=/this site|this website|allow site|current site|本站|此网站|当前网站|此站点/i;
const connected=/^(?!.*(?:disconnected|not connected|not paired|unpaired|未连接|未配对)).*(?:connected|paired|已连接|已配对)/is;
const verified=/^(?!.*(?:unverified|not verified|未验证|未确认)).*(?:verified|confirmed|received by Central|已验证|已确认|中央已接收)/is;
export const failure=/offline|error|failed|retry|invalid|pending|离线|错误|失败|重试|待发送|无效/i;

export async function session(t,extension,options){
  const link=await endpoint(t);
  let browser=await chromium(t,extension,options);
  const restart=async()=>{
    const grants=await browser.grants();
    await browser.close();
    browser=await chromium(t,extension,{...options,profile:browser.profile});
    assert.deepEqual(await browser.grants(),grants,'host choices must survive a cold restart');
  };
  return {get browser(){return browser;},link,restart,close:()=>browser.close()};
}

export async function requestConnection(browser,link,{owner=false,decision}={}){
  const value=await link.pairing(owner?'owner':'collector');
  const popup=await browser.popup();
  await popup.fill(invitationField,JSON.stringify(value));
  await popup.request(connect,centralGrant,decision);
  return {popup,value};
}

export async function pair(browser,link,{owner=false}={}){
  const {popup,value}=await requestConnection(browser,link,{owner});
  if(owner){
    await popup.status(/invalid|refused|mismatch|denied|wrong|无效|拒绝|不匹配|无法|错误/i);
    assert.equal((await link.inventory()).length,0,'Never mint an owner credential for the extension');
    await popup.dismiss();
    return;
  }
  await popup.status(connected);
  await popup.dismiss();
  assert.deepEqual(await browser.grants(),[centralGrant],'Pairing alone enables no site');
  assert.deepEqual(link.redemptions.at(-1),{deviceId:link.deviceId,expectedCollectorSourceId:link.sourceId});
  const credentials=(await link.inventory()).filter(c=>!c.revokedAt);
  assert.equal(credentials.length,1);
  assert.equal(credentials[0].scope,'collector');
  assert.deepEqual(credentials[0].allowedSourceIds,[link.sourceId]);
  const registered=await eventually(async()=> (await link.read('/api/sources')).items.find(row=>row.id===link.sourceId),'registered Browser source');
  assert.equal(registered.deviceId,link.deviceId);
  assert.equal(registered.platform,'import');
  assert.equal(registered.kind,'custom');
  assert.equal(registered.initialSync,'new_only');
  assert.equal(registered.retention,'snapshot');
  const saved=await storage(browser);
  assert.ok(!saved.includes(link.central.token)&&!saved.includes(parseConnectionInvitation(value.uri).code),'Only keep the scoped credential');
  return credentials[0];
}

export async function storage(browser){
  return browser.background.evaluate('Promise.all([chrome.storage.local.get(null),chrome.storage.session.get(null),chrome.storage.sync.get(null)]).then(x=>JSON.stringify(x))');
}
async function sitePopup(browser,origin){
  const popup=await browser.popup();
  await popup.status(connected);
  // Opening the real action programmatically need not convey activeTab on
  // every Chromium build. The normal explicit origin field works there too.
  if(await popup.js('!![...document.querySelectorAll("input[type=url]")].find(e=>e.getClientRects().length)'))
    await popup.fill('input[type=url]',origin);
  return popup;
}
export async function denySite(browser,url){
  const origin=new URL(url).origin;
  const popup=await sitePopup(browser,origin);
  await popup.request(siteToggle,origin+'/*',false);
  await popup.status(/denied|拒绝/i);
  assert.equal(await popup.js('document.querySelector("[role=switch]")?.getAttribute("aria-checked")'),'false');
  await popup.dismiss();
  assert.deepEqual(await browser.grants(),[centralGrant]);
}
export async function allowSite(browser,url,on=true){
  const origin=new URL(url).origin;
  const popup=await sitePopup(browser,origin);
  if(on)await popup.request(siteToggle,origin+'/*');
  else await popup.click(siteToggle);
  await eventually(async()=> (await browser.grants()).includes(origin+'/*')===on,'site permission change',60_000);
  // A dialog result can precede the worker's enable/disable response.
  await eventually(()=>popup.js('document.querySelector("[role=switch]")?.getAttribute("aria-checked")==="'+on+'"'),
    'popup confirmation of site change');
  await popup.dismiss();
  assert.deepEqual(await browser.grants(),[centralGrant,...(on?[origin+'/*']:[])].sort());
}
export async function action(browser,button,state){
  const popup=await browser.popup();
  await popup.click(button);
  await popup.status(state);
  await popup.dismiss();
}
export async function detach(browser){
  const popup=await browser.popup();
  await popup.click(disconnect);
  if(await popup.js('!!document.querySelector("[role=alertdialog],dialog[open]")'))
    await popup.click(/confirm|确认/i);
  await popup.status(/disconnected|not connected|未连接|已断开/i);
  await popup.dismiss();
  await eventually(async()=>!(await browser.grants()).length,'release all host grants');
}
export async function acknowledged(browser){
  const popup=await browser.popup();
  await popup.status(verified);
  const time=await popup.js('document.querySelector("time[datetime]")?.dateTime');
  assert.ok(time&&Number.isFinite(Date.parse(time)),'Expose the latest verified receipt time');
  await popup.dismiss();
  return time;
}
export async function waitForRow(link,match,label){
  return eventually(async()=> (await link.rows()).find(match),label,35_000);
}
export function assertClean(link){
  assert.ok(link.attempts.length);
  for(const {item,version} of link.attempts){
    assert.equal(version,'2');
    assert.ok(!JSON.stringify(item).includes(secrets),'Draft, hidden, old, excluded, background or private content leaked');
    assert.equal(item.layer,'snapshot');
    assert.equal(item.providerMeta.browser.version,1);
    assert.equal(new URL(item.uri).search,'');
    assert.equal(new URL(item.uri).hash,'');
  }
}
export async function quiet(link,ms=1200){
  const offset=link.attempts.length;
  await sleep(ms);
  assert.equal(link.attempts.length,offset,'Expected no more collector writes');
}
