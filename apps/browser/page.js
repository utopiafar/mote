import {cleanPage,conversation,conversationEntry,pageKind} from './policy.js';
import {readingAdapter} from './reading.js';
import {messagesAdapter} from './messages-adapter.js';

// One isolated controller per top-level document. Never publish an interface
// into the page world or listen for page-originated window messages.
if(window===top&&!chrome.extension.inIncognitoContext&&!globalThis.moteBrowserController){
  const events=new AbortController(),options={signal:events.signal};
  let adapter,epoch,route,allowed=false,status,lastProbe=0,probing=false,sequence=0,timer,assignment;
  const front=()=>document.visibilityState==='visible'&&document.hasFocus();
  function stop(){
    events.abort();
    clearInterval(timer);
    observer.disconnect();
    chrome.runtime.onMessage.removeListener(control);
    reset();
    delete globalThis.moteBrowserController;
  }
  function reset(){
    ++sequence;
    adapter=assignment=undefined;allowed=false;status=undefined;route=undefined;lastProbe=0;probing=false;
  }
  function send(data){
    const stamp=sequence;
    try{return chrome.runtime.sendMessage(data).catch(()=>{if(stamp===sequence)stop();});}
    catch{stop();return Promise.resolve();}
  }
  function control(message,sender,respond){
    if(sender.id!==chrome.runtime.id)return;
    if(message.type==='running'){respond(true);return;}
    if(message.type==='visible'){
      respond(allowed&&front()&&message.sequence===sequence&&message.epoch===epoch&&message.page===route&&route===cleanPage(location.href));
      return;
    }
    if(message.type==='stop')stop();
    if(message.type==='reset'){reset();sample();}
  }
  function create(page,stamp){
    const url=new URL(location.href);
    const kind=pageKind(url);
    const layout=unsupported=>{
      if(status===unsupported||stamp!==sequence)return;
      status=unsupported;
      void send({type:'layout',page,epoch,unsupported});
    };
    function emit(body){
      if(!allowed||stamp!==sequence||!front()||page!==cleanPage(location.href))return;
      void send({type:'observe',page,epoch,sequence:stamp,body}).then(result=>{
        if(stamp!==sequence)return;
        if(result?.stop)stop();
        else if(result?.changed||result?.blocked||result?.outcome==='full')reset();
      });
    }
    const entry=conversationEntry(url);
    if(entry||conversation(url)){
      const first=assignment?.epoch===epoch&&front()?assignment.first:undefined;
      return messagesAdapter(kind,emit,layout,{entry,first});
    }
    if(kind==='article'||kind==='answers')return readingAdapter(kind,emit,layout);
    layout(true);
  }
  function sample(){
    if(events.signal.aborted)return;
    const now=performance.now(),page=cleanPage(location.href);
    if(page!==route){
      // An entry page can acquire a conversation ID without replacing its
      // DOM. Never carry state from another thread or across account paths.
      const first=page&&front()&&route&&conversationEntry(new URL(route))&&conversation(new URL(page))&&
        new URL(page).pathname.replace(/\/[^/]+\/?$/,'')===new URL(route).pathname.replace(/\/$/,'')&&
        adapter?.handoff?.(now);
      reset();route=page;
      if(first)assignment={epoch,first};
    }
    if(!page)return;
    if(!probing&&(!lastProbe||now-lastProbe>12000)){
      lastProbe=now;probing=true;
      const stamp=sequence;
      void send({type:'probe',page}).then(reply=>{
        if(events.signal.aborted||stamp!==sequence)return;
        probing=false;
        if(!reply||reply.stop){stop();return;}
        if(reply.changed||reply.page!==cleanPage(location.href)){
          if(page===cleanPage(location.href)){lastProbe=0;return;}
          sample();return;
        }
        if(reply.epoch!==epoch||reply.allowed!==allowed){
          epoch=reply.epoch;allowed=reply.allowed;
          adapter=allowed?create(page,stamp):undefined;
        }else if(allowed&&status!==undefined)void send({type:'layout',page,epoch,unsupported:status});
        assignment=undefined;
        adapter?.sample(performance.now(),front());
      });
    }
    if(allowed)adapter?.sample(now,front());
  }
  // Record background identities before the next focus event. Page changes
  // also invalidate outstanding work synchronously. In the foreground let
  // layout settle before testing whether a newly inserted row is on screen.
  let frame;
  const observer=new MutationObserver(()=>{
    if(!front()||route!==cleanPage(location.href)){sample();return;}
    if(adapter?.messages&&!frame)frame=requestAnimationFrame(()=>{frame=undefined;sample();});
  });
  observer.observe(document,{childList:true,subtree:true,attributes:true,
    attributeFilter:['aria-busy','data-status','data-message-status','data-streaming','data-is-streaming','hidden']});
  globalThis.moteBrowserController=stop;
  chrome.runtime.onMessage.addListener(control);
  function action(event){
    if(allowed&&front()&&route===cleanPage(location.href))adapter?.action?.(event);
  }
  for(const type of ['click','submit'])window.addEventListener(type,action,{...options,capture:true});
  function suspend(){assignment=undefined;adapter?.suspend();}
  document.addEventListener('visibilitychange',()=>{if(document.hidden)suspend();sample();},options);
  window.addEventListener('blur',suspend,options);
  window.addEventListener('focus',sample,options);
  window.addEventListener('popstate',sample,options);
  window.addEventListener('pagehide',reset,options);
  window.addEventListener('pageshow',sample,options);
  timer=setInterval(sample,200);
  sample();
}
