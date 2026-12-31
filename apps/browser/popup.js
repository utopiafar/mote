import {messages} from './messages.js';
import {cleanPage,conversation,conversationEntry,pageKind,pairing,pattern,siteOrigin} from './policy.js';

const $=id=>document.getElementById(id);
const chinese=/^zh/i.test(navigator.language||chrome.i18n.getUILanguage());
document.documentElement.lang=chinese?'zh-CN':'en';
const copy=name=>(messages[name]??messages.unavailable)[chinese?1:0];
for(const element of document.querySelectorAll('[data-copy]'))element.textContent=copy(element.dataset.copy);
const message=data=>chrome.runtime.sendMessage(data);
let tab,state,busy=false,warning,revision=0,shownSites;

function url(){return tab?.url||$('site').value.trim();}
function origin(){return siteOrigin(url(),state?.server);}
function label(id,value){
  const el=$(id);
  if(el.textContent!==value)el.textContent=value;
}
function visible(id,on){$(id).hidden=!on;}
function redraw(){
  const issue=warning||state?.error;
  visible('error',!!issue);
  label('error',issue?copy(issue):'');
  if(!state)return;
  const {connected,paused,sites,pending,last}=state;
  visible('pairing',!connected);visible('paired',connected);visible('pause',connected);
  label('connection',copy(busy?'working':!connected?'disconnected':paused?'paused':'connected'));
  $('connection').dataset.active=String(connected&&!paused);
  for(const el of document.querySelectorAll('button,input,textarea'))el.disabled=busy;
  if(!connected){
    $('last').replaceChildren();
    $('list').replaceChildren();
    for(const id of ['origin','central','skipped','rejection'])label(id,'');
    shownSites=undefined;
    return;
  }
  label('pause',copy(paused?'resume':'pause'));
  label('central',state.server);
  $('manage').href=state.server+'/#/connections/add?setup=browser';
  const site=origin(),on=sites.includes(site);
  const kind=site?pageKind(new URL(site)):null;
  visible('manual',!tab?.url);
  label('origin',site??'');
  label('toggle',copy(on?'on':'off'));
  $('toggle').setAttribute('aria-label',copy('current')+' · '+copy(on?'on':'off'));
  $('toggle').setAttribute('aria-checked',String(on));
  $('toggle').disabled=busy||!site||(!on&&paused);
  const chat=kind==='doubao'||kind==='gemini';
  label('scope',!site?copy(tab?.url?'unavailable':'siteNotice'):
    copy(chat?'chat':kind==='answers'?'answers':kind==='article'?'article':'unsupported')+(on?'':' '+copy('siteNotice')));
  const canExclude=on&&chat&&!!cleanPage(url())&&!!conversation(new URL(url()));
  const waiting=chat&&conversationEntry(new URL(url()));
  const layout=on&&(state.excluded?'excluded':(!cleanPage(url())||state.unsupported||chat&&!canExclude&&!waiting)?
    'unsupported':waiting?'waiting':null);
  visible('layout',!!layout);label('layout',layout?copy(layout):'');
  visible('exclude',canExclude);label('exclude',copy(state.excluded?'include':'exclude'));
  visible('retry',pending>0);
  const {skipped,rejected}=state;
  visible('skipped',!!skipped);
  label('skipped',skipped?copy('skipped')+' · '+skipped:'');
  visible('rejections',!!rejected);
  label('rejection',rejected?[copy('heldCount'),rejected.count,rejected.origin,
    new Date(rejected.observedAt).toLocaleString()].join(' · '):'');
  visible('acknowledge',(state.pressure||state.removed||skipped)&&!pending&&!rejected);
  label('acknowledge',copy(state.pressure?'acknowledge':'dismiss'));
  label('delivery',[state.removed?copy('removed'):'',state.pressure?copy('full'):'',pending?copy('pending')+' · '+pending:''].filter(Boolean).join(' '));
  if(!last)label('last',copy('noAck'));
  else if($('last').dataset.receipt!==last.id||!$('last').querySelector('time')){
    const time=document.createElement('time');
    time.dateTime=last.at;time.textContent=new Date(last.at).toLocaleString();
    $('last').replaceChildren(copy('verified'),time,last.origin+' · '+last.id.slice(-8));
    $('last').dataset.receipt=last.id;
  }
  visible('hosts',!!sites.length);
  if(shownSites!==JSON.stringify(sites)){
    shownSites=JSON.stringify(sites);
    $('list').replaceChildren(...sites.map(site=>{
      const row=document.createElement('div'),button=document.createElement('button');
      row.className='line';button.textContent=copy('remove');
      button.setAttribute('aria-label',copy('remove')+' '+site);
      button.onclick=()=>act('disable',{origin:site});
      row.append(site,button);return row;
    }));
  }
}
async function refresh(){
  const stamp=++revision;
  try{
    const [next]=await chrome.tabs.query({active:true,lastFocusedWindow:true});
    if(!next||next.incognito)throw Error('unavailable');
    const data=await message({type:'state',url:cleanPage(next.url)??siteOrigin(next.url),tabId:next.id});
    if(stamp!==revision||busy)return;
    if(typeof data?.connected!=='boolean')throw Error('unreadable');
    tab=next;state=data;
  }catch(error){
    if(stamp!==revision||busy)return;
    warning=error.message==='unavailable'?'unavailable':'unreadable';
  }
  redraw();
}

// permissions.request must be called on the original button activation.
// The worker independently checks the result and the current tab.
async function act(type,fields={},permission){
  if(busy)return;
  ++revision;busy=true;warning=null;
  const selected={tabId:tab?.id,url:cleanPage(url()),origin:origin(),server:state?.server,credentialId:state?.credentialId};
  try{
    const approval=permission?chrome.permissions.request({origins:[pattern(permission)]}):true;
    redraw();
    if(!await approval)throw Error('denied');
    const reply=await message({type,...selected,...fields});
    if(reply?.error)warning=reply.error;
    if(type==='pair'&&!warning){$('invite').value='';label('address','');}
    if(type==='disconnect'){$('site').value='';tab=undefined;}
  }catch(e){warning=e.message==='denied'?'denied':'unavailable';}
  finally{busy=false;await refresh();}
}
$('invite').oninput=()=>{
  try{label('address',pairing($('invite').value).serverUrl);}
  catch{label('address','');}
};
$('pair').onclick=()=>{
  const text=$('invite').value;
  try{void act('pair',{text},pairing(text).serverUrl);}
  catch{warning='invitation';redraw();}
};
$('site').oninput=redraw;
$('toggle').onclick=()=>{
  const site=origin();
  if(state.sites.includes(site))void act('disable');
  else if(site)void act('enable',{},site);
};
$('pause').onclick=()=>act(state.paused?'resume':'pause');
$('exclude').onclick=()=>act('exclude',{enabled:!state.excluded});
$('discard').onclick=()=>act('discard',{revision:state.rejected?.revision});
for(const type of ['retry','disconnect','acknowledge'])$(type).onclick=()=>act(type);
void refresh();
setInterval(()=>{if(!busy)void refresh();},700);
