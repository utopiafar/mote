import {cleanPage,conversation,key,pairing,pattern,siteOrigin} from './policy.js';
import {deliver,logout,redeem} from './transport.js';
import {discardRejected,empty,enqueue,permitted,restore,settle,storable,withdraw} from './ledger.js';
import {observation} from './observations.js';

const local=chrome.storage.local;
const alarm='deliver';
const popup=chrome.runtime.getURL('popup.html');
const layouts=new Map();
let current,flight,pairingNow=false,disconnecting=false,storageFailure=false;
const restricted=local.setAccessLevel({accessLevel:'TRUSTED_CONTEXTS'});
let tail=Promise.resolve();

async function load(){
  await restricted;
  if(current)return current;
  const {browser}=await local.get('browser');
  if(browser!==undefined&&(browser?.version!==1||!Array.isArray(browser.pending)||
    !Array.isArray(browser.seen)||!Array.isArray(browser.excluded)||!browser.sites||
    browser.rejected!==undefined&&!Array.isArray(browser.rejected)||
    browser.positions!==undefined&&(!browser.positions||typeof browser.positions!=='object'||Array.isArray(browser.positions)||
      Object.values(browser.positions).some(value=>!Number.isSafeInteger(value)||value<0))||
    [...browser.pending,...(browser.rejected??[])].some(entry=>!entry?.item?.revision||!entry.item.externalId||!permitted(browser,entry))))
    throw Error('unreadable');
  return current=browser?restore(browser):empty();
}
function serial(work){
  const run=tail.then(async()=>work(await load()));
  tail=run.catch(()=>{});
  return run;
}
async function save(state){
  try{
    await local.set({browser:state});
    current=state;
    storageFailure=false;
    const badge=state.error||state.pressure||state.removed||state.rejected.length||state.skipped?'!':
      state.paused?'Ⅱ':state.pending.length?String(state.pending.length):'';
    void chrome.action.setBadgeText({text:badge});
  }catch(error){current=undefined;storageFailure=true;throw error;}
}
const grants=async()=>new Set((await chrome.permissions.getAll()).origins);
const release=async origins=>{
  if(!origins.length)return;
  const active=await grants();
  const selected=[...new Set(origins)].filter(origin=>active.has(origin));
  if(selected.length)await chrome.permissions.remove({origins:selected});
};
async function stopPages(origins){
  if(!origins.length)return;
  // The tab URL may already be hidden after a Chrome permission removal.
  const targets=new Set([...layouts].filter(([,layout])=>origins.includes(layout.origin)).map(([id])=>id));
  const tabs=await chrome.tabs.query({url:origins.map(pattern)}).catch(()=>[]);
  for(const tab of tabs)if(!tab.incognito&&tab.id&&origins.includes(siteOrigin(tab.url)))targets.add(tab.id);
  for(const id of targets)layouts.delete(id);
  await Promise.allSettled([...targets]
    .map(id=>chrome.tabs.sendMessage(id,{type:'stop'},{frameId:0})));
}
async function install(state){
  const installed=await chrome.scripting.getRegisteredContentScripts();
  const urls=state.grant&&!state.paused?Object.keys(state.sites):[];
  const needed=await Promise.all(urls.map(async url=>({id:'site-'+await key(url,state.sites[url]),
    matches:[pattern(url)],js:['page.js'],runAt:'document_start',allFrames:false,persistAcrossSessions:true})));
  const obsolete=installed.filter(s=>!needed.some(n=>s.id===n.id)).map(s=>s.id);
  if(obsolete.length)await chrome.scripting.unregisterContentScripts({ids:obsolete});
  const missing=needed.filter(n=>!installed.some(s=>s.id===n.id));
  if(missing.length)await chrome.scripting.registerContentScripts(missing);
}
async function activate(tabId,origin){
  if(!tabId)return;
  const tab=await chrome.tabs.get(tabId);
  if(tab.incognito||!tab.active||!origin||siteOrigin(tab.url)!==origin)return;
  const running=await chrome.tabs.sendMessage(tabId,{type:'running'},{frameId:0}).catch(()=>false);
  if(!running)await chrome.scripting.executeScript({target:{tabId},files:['page.js']});
}
async function clear(state,reason){
  const sites=Object.keys(state.sites);
  flight?.abort();
  const blank=empty(reason);
  await save(blank);
  await stopPages(sites);
  layouts.clear();
  await install(blank);
  await release([...sites,...(state.grant?[state.grant.serverUrl]:[])].map(pattern));
}

async function checkGrants(state,removed=[]){
  if(!state.grant)return;
  const allowed=await grants();
  const missing=url=>removed.includes(pattern(url))||!allowed.has(pattern(url));
  if(missing(state.grant.serverUrl)){
    await clear(state,'permissionLost');
    return;
  }
  const lost=Object.keys(state.sites).filter(missing);
  if(!lost.length)return;
  for(const origin of lost)withdraw(state,origin);
  if(flight&&lost.includes(flight.origin))flight.abort();
  await save(state);
  await stopPages(lost);
  await install(state);
}

// Never hold the local state lock while awaiting a network response. A
// removed head, stale epoch, unpaired vault or changed receipt fences the ACK.
let draining=false,requested=false,forceRequested=false;
async function drain(force=false){
  if(draining){requested=true;forceRequested||=force;return;}
  draining=true;
  try{
    for(;;){
      const job=await serial(async state=>{
        await checkGrants(state);
        const entry=state.pending[0];
        if(current!==state||!entry||state.error&&!force)return;
        if(!permitted(state,entry))throw Error('unreadable');
        const controller=new AbortController();
        flight={origin:entry.origin,abort:()=>controller.abort()};
        return {grant:state.grant,entry,signal:controller.signal};
      });
      if(!job)break;
      let ack,reason=null;
      try{
        // Previously installed versions could have queued malformed text.
        if(storable(job.entry.item))ack=await deliver(job.grant,job.entry.item,job.signal);
        else reason='permanent';
      }
      catch(error){reason=error.message;}
      const stop=await serial(async state=>{
        flight=undefined;
        if(job.signal.aborted)return false;
        await checkGrants(state);
        if(current!==state||!settle(state,job.entry,ack,reason))return false;
        if(reason==='revoked'){await clear(state,'revoked');return true;}
        await save(state);
        return !!reason&&reason!=='removed'&&reason!=='permanent';
      });
      if(stop)break;
      force=false;
    }
  }finally{
    draining=false;
    if(requested){
      const retry=forceRequested;
      requested=forceRequested=false;
      queueMicrotask(()=>{void drain(retry).catch(report);});
    }
  }
}
const kick=()=>{void drain().catch(report);};
function report(){
  void chrome.action.setBadgeText({text:'!'});
}
async function pair(text){
  if(pairingNow||disconnecting)return {error:'busy'};
  pairingNow=true;
  let info,grant;
  try{
    info=pairing(text);
    if(await serial(state=>!!state.grant))return {error:'busy'};
    if(!(await grants()).has(pattern(info.serverUrl)))return {error:'denied'};
    grant=await redeem(info);
    await serial(async state=>{
      if(state.grant||!(await grants()).has(pattern(info.serverUrl)))throw Error('denied');
      await save({...empty(),grant});
    });
    return {};
  }catch(e){
    if(grant)await logout(grant);
    if(info)await release([pattern(info.serverUrl)]);
    return {error:e.message==='offline'?'offline':'invitation'};
  }finally{pairingNow=false;}
}

async function disconnect(credentialId){
  const grant=await serial(async state=>{
    const grant=state.grant;
    if(!grant)return;
    if(credentialId!==grant.credentialId)throw Error('stopped');
    flight?.abort();
    const sites=Object.keys(state.sites);
    await save(empty('localOnly'));
    await stopPages(sites);
    layouts.clear();
    await install(current);
    await release(sites.map(pattern));
    return grant;
  });
  if(!grant)return {};
  const revoked=await logout(grant);
  return serial(async state=>{
    if(!state.grant){
      await release([pattern(grant.serverUrl)]);
      if(revoked)await save(empty());
    }
    return {};
  });
}

async function panel(message){
  if(message.type==='pair')return pair(message.text);
  if(message.type==='disconnect'){
    if(pairingNow||disconnecting)return {error:'busy'};
    disconnecting=true;
    try{return await disconnect(message.credentialId);}finally{disconnecting=false;}
  }
  return serial(async state=>{
    const {grant}=state;
    if(message.type==='state'){
      const origin=siteOrigin(message.url,grant?.serverUrl);
      const page=origin&&conversation(new URL(message.url));
      const layout=layouts.get(message.tabId);
      const rejected=state.rejected[0];
      return {connected:!!grant,server:grant?.serverUrl,credentialId:grant?.credentialId,
        paused:state.paused,sites:Object.keys(state.sites),
        error:storageFailure?'unreadable':state.error,pressure:state.pressure,removed:state.removed,
        pending:state.pending.length,last:state.last,
        rejected:rejected&&{origin:rejected.origin,revision:rejected.item.revision,
          observedAt:rejected.item.observedAt,count:state.rejected.length},
        skipped:state.skipped?.origin,
        conversation:!!page,excluded:!!page&&state.excluded.includes(await key(page)),
        unsupported:!!origin&&(!cleanPage(message.url)||!!layout&&layout.page===cleanPage(message.url)&&layout.unsupported)};
    }
    if(!grant||message.server!==grant.serverUrl||message.credentialId!==grant.credentialId)throw Error('stopped');
    if(message.type==='retry'){void drain(true).catch(report);return {};}
    const origin=siteOrigin(message.origin,grant.serverUrl);
    if(message.type==='enable'){
      if(!origin||state.paused||!(await grants()).has(pattern(origin)))throw Error('denied');
      const tab=await chrome.tabs.get(message.tabId).catch(()=>null);
      if(!tab||tab.incognito||!tab.active||siteOrigin(tab.url)!==origin||
        Object.keys(state.sites).some(url=>url!==origin&&pattern(url)===pattern(origin))){
        if(!Object.keys(state.sites).some(url=>pattern(url)===pattern(origin)))await release([pattern(origin)]);
        throw Error('denied');
      }
      state.sites[origin]??=crypto.randomUUID();
      await save(state);
      try{await install(state);await activate(message.tabId,origin);}
      catch{
        withdraw(state,origin);await save(state);await release([pattern(origin)]);
        await install(state);throw Error('unavailable');
      }
    }else if(message.type==='disable'&&origin&&state.sites[origin]){
      withdraw(state,origin);
      if(flight?.origin===origin)flight.abort();
      await save(state);
      await stopPages([origin]);
      await release([pattern(origin)]);
      await install(state);
      kick();
    }else if(message.type==='pause'){
      flight?.abort();withdraw(state);
      await save(state);
      await stopPages(Object.keys(state.sites));
      layouts.clear();
      await install(state);
    }else if(message.type==='resume'){
      state.paused=false;await save(state);await install(state);
      if(origin&&state.sites[origin])await activate(message.tabId,origin);
    }else if(message.type==='exclude'&&origin&&state.sites[origin]){
      const tab=await chrome.tabs.get(message.tabId);
      const url=conversation(new URL(tab.url));
      if(tab.incognito||!tab.active||!url||siteOrigin(url)!==origin||url!==conversation(new URL(message.url)))throw Error('unavailable');
      const thread=await key(url);
      if(message.enabled){
        if(state.excluded.length>=2048)throw Error('full');
        if(state.pending[0]?.thread===thread)flight?.abort();
        withdraw(state,origin,thread);
      }else state.excluded=state.excluded.filter(value=>value!==thread);
      await save(state);
      // A second tab can show the same conversation. Reset each matching
      // baseline on exclusion and again when the owner opts back in.
      const matching=[...layouts].filter(([,entry])=>entry.page&&conversation(new URL(entry.page))===url);
      const targets=new Set([tab.id,...matching.map(([id])=>id)]);
      await Promise.allSettled([...targets].map(id=>chrome.tabs.sendMessage(id,{type:'reset'},{frameId:0})));
      kick();
    }else if(message.type==='discard'&&discardRejected(state,message.revision)){
      await save(state);
    }else if(message.type==='acknowledge'&&(state.pressure||state.removed||state.skipped)&&
      !state.pending.length&&!state.rejected.length){
      state.pressure=false;state.removed=false;delete state.skipped;await save(state);
    }else throw Error('unavailable');
    return {};
  });
}

async function pageMessage(message,sender){
  if(sender.frameId!==0||sender.tab?.incognito||!sender.documentId||!sender.url)return {stop:true};
  return serial(async state=>{
    const origin=siteOrigin(sender.url,state.grant?.serverUrl),epoch=state.sites[origin];
    if(!state.grant||!origin||!epoch||state.paused||!(await grants()).has(pattern(origin)))return {stop:true};
    // A same-document navigation keeps the content script and documentId.
    // Authorize its origin via Chrome, then agree on the current route with
    // the tab and that exact document. A late probe cannot stop the new route.
    const tab=await chrome.tabs.get(sender.tab.id);
    if(tab.incognito||!tab.url||siteOrigin(tab.url)!==origin)return {stop:true};
    const page=cleanPage(tab.url);
    if(message.page!==page)return {changed:true};
    const thread=conversation(new URL(tab.url));
    const excluded=thread&&state.excluded.includes(await key(thread));
    const allowed=!!page&&!excluded&&!state.pressure;
    if(message.type==='probe'){
      const known=layouts.get(sender.tab.id);
      if(!known||known.page!==page)layouts.set(sender.tab.id,{origin,page,unsupported:!page});
      return {epoch,allowed,page};
    }
    if(message.epoch!==epoch||message.page!==page)return {stop:true};
    if(message.type==='layout'){
      layouts.set(sender.tab.id,{origin,page,unsupported:message.unsupported===true});
      return {};
    }
    if(!allowed||message.type!=='observe')return {blocked:true};
    if(!tab.active||!(await chrome.tabs.sendMessage(tab.id,{type:'visible',page,epoch,sequence:message.sequence},
      {documentId:sender.documentId}).catch(()=>false)))return {blocked:true};
    const entry=await observation(state,{url:page,documentId:sender.documentId},message.body);
    if(!entry)return {blocked:true};
    const latest=await chrome.tabs.get(tab.id);
    if(!latest.active||latest.incognito||cleanPage(latest.url)!==page||
      !(await chrome.windows.get(latest.windowId)).focused||!(await grants()).has(pattern(origin)))return {blocked:true};
    const outcome=enqueue(state,entry);
    if(outcome==='accepted'||outcome==='full'||outcome==='skipped')await save(state);
    if(outcome==='accepted')kick();
    return {outcome};
  });
}

chrome.runtime.onMessage.addListener((message,sender,respond)=>{
  if(sender.id!==chrome.runtime.id||!message||typeof message.type!=='string')return;
  const request=sender.url===popup&&!sender.tab?panel(message):pageMessage(message,sender);
  request.then(respond,error=>{report();respond({error:['denied','unavailable','full','stopped'].includes(error.message)?error.message:'unreadable',stop:true});});
  return true;
});
chrome.tabs.onRemoved.addListener(id=>layouts.delete(id));
chrome.tabs.onActivated.addListener(({tabId})=>{
  // A permitted tab that was already open when we resumed won't receive
  // a document_start registration until its next navigation.
  void serial(async state=>{
    if(!state.grant||state.paused||!Object.keys(state.sites).length)return;
    const tab=await chrome.tabs.get(tabId);
    if(tab.incognito||!tab.url)return;
    const origin=siteOrigin(tab.url,state.grant.serverUrl);
    if(origin&&state.sites[origin]&&(await grants()).has(pattern(origin)))await activate(tabId,origin);
  }).catch(()=>{}); // The tab may already be closed.
});
chrome.permissions.onRemoved.addListener(({origins})=>{
  void serial(state=>checkGrants(state,origins??[])).then(kick,report);
});
chrome.alarms.onAlarm.addListener(event=>{if(event.name===alarm)void drain(true).catch(report);});
async function startup(){
  await serial(async state=>{
    await checkGrants(state);
    await install(current);
    if(!await chrome.alarms.get(alarm))await chrome.alarms.create(alarm,{periodInMinutes:0.5});
  });
  await drain(true);
}
chrome.runtime.onStartup.addListener(()=>{void startup().catch(report);});
chrome.runtime.onInstalled.addListener(()=>{void startup().catch(report);});
void startup().catch(report);
